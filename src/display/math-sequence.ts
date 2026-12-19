import type { MathFormula, MathOptions } from './math-location.js';
import type { MathLabels, MathTex, MathTexState } from './math-tex.js';

export interface MathPosition {
	/** Combine this with the formula source and display flag in both output caches. */
	readonly key: string;
	readonly state: MathTexState;
	readonly references?: MathLabels;
}

interface Step {
	readonly before: MathTexState;
	readonly after: MathTexState;
	readonly invalid: boolean;
}

interface Timeline {
	readonly formulas: readonly MathFormula[];
	readonly steps: (Step | undefined)[];
	/** Only [0, ready) is valid. Later steps may be reused after convergence. */
	ready: number;
}

function findFormula(formulas: readonly MathFormula[], from: number): number {
	let low = 0, high = formulas.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (formulas[mid]!.from < from) low = mid + 1;
		else high = mid;
	}
	return formulas[low]?.from === from ? low : -1;
}

function sameFormula(a: MathFormula, b: MathFormula): boolean {
	return a === b || (a.source === b.source && a.display === b.display);
}

function remap(previous: Timeline | undefined, formulas: readonly MathFormula[]): Timeline {
	if (!previous) return { formulas, steps: [], ready: 0 };
	const old = previous.formulas;
	let prefix = 0;
	while (prefix < old.length && prefix < formulas.length && sameFormula(old[prefix]!, formulas[prefix]!)) prefix++;
	if (prefix === old.length && prefix === formulas.length) return { ...previous, formulas };
	const steps = previous.steps.slice(0, prefix);
	// Carry only a common suffix. A changed macro, label or counter invalidates
	// its downstream consumers even when their own source has not changed.
	for (let a = old.length - 1, b = formulas.length - 1; a >= prefix && b >= prefix; a--, b--) {
		if (!sameFormula(old[a]!, formulas[b]!)) break;
		if (previous.steps[a]) steps[b] = previous.steps[a];
	}
	return { formulas, steps, ready: Math.min(previous.ready, prefix) };
}

function sameState(a: MathTexState, b: MathTexState): boolean {
	return a.macros === b.macros && a.counter === b.counter && a.labels === b.labels;
}

/** Owned by one renderer configuration. prepare runs in its serial TeX queue. */
export class MathSequence {
	private readonly notes = new WeakMap<object, Timeline>();
	private readonly ids = new WeakMap<object, number>();
	private readonly depths = new WeakMap<MathLabels, number>();
	private nextId = 0;

	constructor(
		private readonly tex: Pick<MathTex, 'initial' | 'analyze'>,
		private readonly options: MathOptions,
		private readonly yieldTask: () => Promise<void>,
	) {}

	private id(object: object): number {
		let value = this.ids.get(object);
		if (value === undefined) this.ids.set(object, value = ++this.nextId);
		return value;
	}

	private advance(formula: MathFormula, before: MathTexState): Step | Promise<boolean> {
		const { mathDocumentMacros, mathReferences, mathNumbering } = this.options;
		// Plain symbols cannot define macros or labels. In "all" mode even a
		// display containing just x consumes a number, subject to TeX validation.
		if (!formula.source.includes('\\') && !(formula.display && mathNumbering === 'all')) {
			return { before, after: before, invalid: false };
		}
		let result: MathTexState;
		try {
			result = this.tex.analyze(formula.source, formula.display, before);
		} catch (error) {
			// MathJax also throws ordinary JS exceptions (e.g. invalid Unicode).
			// Only a pending extension load asks us to replay this exact step.
			const retry = (error as { retry?: Promise<unknown> } | null)?.retry;
			if (typeof retry?.then === 'function') return Promise.resolve(retry).then(() => true, () => false);
			return { before, after: before, invalid: true };
		}
		if (result.invalid) return { before, after: before, invalid: true };
		const macros = mathDocumentMacros ? result.macros : this.tex.initial.macros;
		let labels = mathReferences ? result.labels : this.tex.initial.labels;
		if (labels !== before.labels) {
			// MathTex extends a label table by prototype. Bound lookup depth
			// without copying every label into the state for every equation.
			const depth = (this.depths.get(before.labels) ?? 0) + 1;
			if (depth >= 64) {
				const flat = Object.create(null) as Record<string, MathLabels[string]>;
				for (const name in labels) flat[name] = labels[name]!;
				labels = flat;
			} else this.depths.set(labels, depth);
		}
		const after = { macros, labels, counter: result.counter };
		return { before, after: sameState(before, after) ? before : after, invalid: false };
	}

	private position(line: Timeline, index: number): MathPosition | undefined {
		if (index < 0 || line.ready < index || (this.options.mathReferences && line.ready < line.formulas.length)) return;
		const state = index === 0 ? this.tex.initial : line.steps[index - 1]!.after;
		// Invalid input (including duplicate labels) must not be replayed as a
		// successful reference-update pass, which suppresses duplicate checks.
		const references = this.options.mathReferences && !line.steps[index]?.invalid
			? line.steps[line.formulas.length - 1]!.after.labels : undefined;
		const key = [this.id(state.macros), state.counter, this.id(state.labels), references ? this.id(references) : 0].join(':');
		return { key, state, references };
	}

	// Share remapping across synchronous cache probes and queued conversions.
	// A changed formula still has its previous input when the prefix is intact.
	private timeline(note: object, formulas: readonly MathFormula[]): Timeline {
		let line = this.notes.get(note);
		if (line?.formulas !== formulas) {
			line = remap(line, formulas);
			this.notes.set(note, line);
		}
		return line;
	}

	peek(note: object, formulas: readonly MathFormula[], from: number): MathPosition | undefined {
		if (!this.notes.has(note)) return;
		const index = findFormula(formulas, from);
		if (index < 0) return;
		return this.position(this.timeline(note, formulas), index);
	}

	async prepare(note: object, formulas: readonly MathFormula[], from: number, current: () => boolean): Promise<MathPosition> {
		const index = findFormula(formulas, from);
		if (index < 0) throw new Error('Missing formula at the requested document position');
		if (!current()) throw new Error('Obsolete math request');
		const line = this.timeline(note, formulas);
		// Without forward references the requested preview needs only its prefix.
		const end = this.options.mathReferences ? formulas.length : index;
		let deadline = performance.now() + 6;
		while (line.ready < end) {
			const i = line.ready;
			const before = i === 0 ? this.tex.initial : line.steps[i - 1]!.after;
			const step = line.steps[i];
			if (!step || !sameState(step.before, before)) {
				const next = this.advance(formulas[i]!, before);
				if (next instanceof Promise) {
					const retry = await next;
					if (!current()) throw new Error('Obsolete math request');
					if (retry) continue;
					line.steps[i] = { before, after: before, invalid: true };
				} else line.steps[i] = next;
			}
			line.ready++;
			if (line.ready < end && performance.now() >= deadline) {
				await this.yieldTask();
				if (!current()) throw new Error('Obsolete math request');
				deadline = performance.now() + 6;
			}
		}
		return this.position(line, index)!;
	}
}
