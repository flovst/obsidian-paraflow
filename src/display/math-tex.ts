import type { InputJax } from 'mathjax-full/js/core/InputJax.js';
import type { MathDocument } from 'mathjax-full/js/core/MathDocument.js';
import type { MmlFactory } from 'mathjax-full/js/core/MmlTree/MmlFactory.js';
import { HTMLMathItem } from 'mathjax-full/js/handlers/html/HTMLMathItem.js';
import type { TeX } from 'mathjax-full/js/input/tex.js';

type Input = InputJax<HTMLElement, Text, Document>;
type TexInput = TeX<HTMLElement, Text, Document>;
type Table = Map<string, unknown>;
interface Macros {
	readonly tables: readonly ReadonlyMap<string, unknown>[];
	readonly tagFormat: unknown;
	readonly mathtools?: Record<string, unknown>;
}
export type MathLabels = Readonly<Record<string, { tag: string; id: string }>>;
export interface MathTexState {
	readonly macros: object;
	readonly counter: number;
	readonly labels: MathLabels;
	readonly invalid?: true;
}

// MathJax 3 and 4 expose no public macro reset. Restrict access to the mutable
// tables of this dedicated input jax. Token objects belong to the host realm.
function mutableTables(input: TexInput): Table[] {
	const { handlers, packageData, tags } = input.parseOptions;
	const maps: Table[] = [];
	for (const name of ['new-Command', 'new-Delimiter', 'new-Environment', 'ams-declare-ops', 'mathtools-paired-delims']) {
		const handler = handlers.retrieve(name) as { map?: Table } | null;
		if (!handler) continue;
		if (typeof handler.map?.set !== 'function') throw new Error('Unsupported MathJax command table: ' + name);
		maps.push(handler.map);
	}
	const color = packageData.get('color') as { model?: { userColors?: Table } } | undefined;
	if (color?.model?.userColors) maps.push(color.model.userColors);
	const formats = (tags as { mtFormats?: Table }).mtFormats;
	if (formats) maps.push(formats);
	return maps;
}

function equals(table: Table, saved: ReadonlyMap<string, unknown>): boolean {
	if (table.size !== saved.size) return false;
	for (const [name, value] of table) if (saved.get(name) !== value) return false;
	return true;
}

// The semantic pass uses input filters only. Bussproofs runs its filters on
// every expression and requests geometry even though only SVG needs real widths.
const semanticDocument = {
	options: { MathItem: HTMLMathItem },
	outputJax: { getBBox: () => ({ w: 0 }) },
} as unknown as MathDocument<HTMLElement, Text, Document>;

class PhysicsRequired extends Error {}

// MathJax adds \require packages permanently to the input, even across reset().
// Intercept the actual TeX package request (including aliases), not the source
// string. Permit already enabled packages and route physics to a separate jax.
function restrictPackages(input: TexInput): void {
	const policy = input.parseOptions.options.require as {
		prefix: string; allow: Record<string, boolean>; defaultAllow: boolean;
	} | undefined;
	if (!policy) return;
	const enabled = new Set(input.options.packages as string[]);
	const allowed = (name: string) => policy.allow[policy.prefix + name] ?? policy.allow[name] ?? policy.defaultAllow;
	const allow: Record<string, boolean> = {};
	for (const name of enabled) allow[name] = allowed(name);
	if (!enabled.has('physics') && allowed('physics')) {
		Object.defineProperty(allow, 'physics', { get() { throw new PhysicsRequired(); } });
	}
	input.parseOptions.options.require = { ...policy, allow, defaultAllow: false };
}

class TexSession {
	private readonly input: TexInput;
	private readonly tables: Table[];
	private readonly base: MathTexState;
	private readonly duplicatePolicy: boolean;

	constructor(host: Input, factory: MmlFactory, configuration: Record<string, unknown>) {
		const NativeTex = host.constructor as new (configuration: Record<string, unknown>) => TexInput;
		this.input = new NativeTex(configuration);
		this.input.setMmlFactory(factory);
		this.duplicatePolicy = Boolean(this.input.parseOptions.options.ignoreDuplicateLabels);
		this.tables = mutableTables(this.input);
		this.base = { macros: this.snapshot(), counter: 0, labels: Object.create(null) as MathLabels };
		restrictPackages(this.input);
	}

	private snapshot(previous?: Macros): Macros {
		const tagFormat = (this.input.parseOptions.tags as { mtCurrent?: unknown }).mtCurrent;
		const mathtools = this.input.parseOptions.options.mathtools as Macros['mathtools'];
		const tables = this.tables.map((table, index) => {
			const saved = previous?.tables[index];
			return saved && equals(table, saved) ? saved : new Map(table);
		});
		if (previous && tagFormat === previous.tagFormat
			&& (!mathtools || Object.keys(mathtools).every(key => mathtools[key] === previous.mathtools?.[key]))
			&& tables.every((table, index) => table === previous.tables[index])) return previous;
		return { tables, tagFormat, mathtools: mathtools && { ...mathtools } };
	}

	private restore(saved: Macros): void {
		this.tables.forEach((table, i) => {
			const source = saved.tables[i]!;
			if (equals(table, source)) return;
			table.clear();
			for (const [name, value] of source) table.set(name, value);
		});
		// \mathtoolsset writes directly into the parser's persistent options.
		if (saved.mathtools) this.input.parseOptions.options.mathtools = { ...saved.mathtools };
		const tags = this.input.parseOptions.tags;
		if ('mtCurrent' in tags) tags.mtCurrent = saved.tagFormat;
	}

	readPreamble(source: string): MathTexState {
		if (!source.trim()) return this.base;
		const state = this.analyze(source, false, this.base, true);
		if (state.invalid) throw new Error('Invalid MathJax preamble. Expected TeX definitions only.');
		return { ...this.base, macros: state.macros };
	}

	prepare(before: MathTexState, references?: MathLabels): Input {
		this.input.reset(before.counter);
		this.restore(before.macros as Macros);
		const { tags, options } = this.input.parseOptions;
		// The root is null-prototyped. MathJax commits only this formula's labels
		// as own properties, leaving the previous checkpoint untouched.
		tags.allLabels = Object.create(references ?? before.labels) as typeof tags.allLabels;
		// The second pass sees the completed label table (including this very
		// formula). Duplicates have already been checked in source order.
		options.ignoreDuplicateLabels = !!references || this.duplicatePolicy;
		return this.input;
	}

	analyze(source: string, display: boolean, before: MathTexState, preamble = false): MathTexState {
		try {
			this.prepare(before);
			const item = new HTMLMathItem(source, this.input, display);
			const root = this.input.compile(item, semanticDocument);
			const { tags, error } = this.input.parseOptions;
			if (error || (preamble && root.childNodes.some(child => child.childNodes.length))) {
				return { ...before, invalid: true };
			}
			const macros = this.snapshot(before.macros as Macros);
			const counter = (tags as typeof tags & { allCounter: number }).allCounter;
			const labels = Object.keys(tags.allLabels).length ? tags.allLabels : before.labels;
			return macros === before.macros && counter === before.counter && labels === before.labels
				? before : { macros, counter, labels };
		} finally {
			this.finish();
		}
	}

	finish(): void {
		this.input.reset();
		this.restore(this.base.macros as Macros);
		this.input.parseOptions.options.ignoreDuplicateLabels = this.duplicatePolicy;
		// TagsFactory can outlive an owner window. Remove the last item's DOM
		// references even on a conversion error or after an async retry.
		const transient = this.input as unknown as { adaptor: unknown; mathNode: unknown; latex: string };
		transient.adaptor = transient.mathNode = null;
		transient.latex = '';
		const options = this.input.parseOptions;
		options.clear();
		(options as { mathItem?: unknown }).mathItem = null;
		// Text and equation numbers use a second parser. Its stack and nodes
		// can survive the main reset, particularly when parsing throws.
		const text = options.packageData.get('textmacros') as {
			parseOptions: typeof options; texParser: unknown;
		} | undefined;
		if (text) {
			text.parseOptions.clear();
			text.texParser = null;
		}
	}
}

/** One dedicated input and an optional physics variant per configuration. */
export class MathTex {
	private readonly base: TexSession;
	private physics?: TexSession;
	private active: TexSession;
	private current: MathTexState;

	constructor(
		private readonly host: Input, private readonly factory: MmlFactory,
		private readonly configuration: Record<string, unknown>, preamble = '',
	) {
		this.active = this.base = new TexSession(host, factory, configuration);
		this.current = this.base.readPreamble('');
		if (preamble) this.loadPreamble(preamble);
	}

	get initial(): MathTexState { return this.current; }

	private run<T>(session: TexSession, work: (tex: TexSession) => T): T {
		try {
			return work(session);
		} catch (error) {
			if (!(error instanceof PhysicsRequired) || session !== this.base) throw error;
			const packages = this.configuration.packages as string[];
			this.physics ??= new TexSession(this.host, this.factory, {
				...this.configuration, packages: [...packages, 'physics'],
			});
			return work(this.physics);
		}
	}

	validatePreamble(source: string): void {
		this.run(this.base, tex => tex.readPreamble(source));
	}

	loadPreamble(source: string): void {
		this.run(this.base, tex => {
			this.current = tex.readPreamble(source);
			this.active = tex;
		});
	}

	analyze(source: string, display: boolean, before: MathTexState): MathTexState {
		return this.run(this.active, tex => tex.analyze(source, display, before));
	}

	convert<T>(before: MathTexState, references: MathLabels | undefined, convert: (input: Input) => T): T {
		return this.run(this.active, tex => {
			try { return convert(tex.prepare(before, references)); }
			finally { tex.finish(); }
		});
	}
}
