import { EditorState, Text } from '@codemirror/state';
import type { MathFormula, MathLocation } from '../display/math-location.js';
import { mathFormulas } from '../editor/math/document.js';
import { mathRangeIndex } from '../editor/math/syntax.js';
import { scanMathRanges, type MathRangeIndex } from '../editor/math/range-scanner.js';
import type { ReadingSectionSource } from './section-rhythm.js';

export interface ReadingDocument {
	readonly text: string;
	readonly ranges?: MathRangeIndex;
	readonly document: object;
	readonly formulas: readonly MathFormula[];
	readonly inline: readonly MathFormula[];
	readonly native: ReadonlyMap<number, readonly MathFormula[]>;
	version: { current: boolean };
}

function indexDocument(text: string, document: object): ReadingDocument {
	// CodeMirror normalizes CRLF. Both rendered source and positions use this same snapshot.
	const state = EditorState.create({ doc: text });
	const ranges = mathRangeIndex(state);
	const expressions = ranges.expressions;
	const formulas = mathFormulas(state, expressions);
	const inline: MathFormula[] = [];
	const native = new Map<number, MathFormula[]>();
	for (const [i, formula] of formulas.entries()) {
		if (!formula.display && expressions[i]!.contentFrom === formula.from + 2) {
			inline.push(formula);
			continue;
		}
		const line = state.doc.lineAt(formula.from).number - 1;
		let row = native.get(line);
		if (!row) native.set(line, row = []);
		row.push(formula);
	}
	return { text, document, formulas, native, inline, ranges: text.includes('\r') ? undefined : ranges, version: { current: true } };
}

export interface ReadingFormula extends MathFormula {
	readonly location: MathLocation & { readonly current: () => boolean };
}

type Context = Pick<ReadingDocument, 'document' | 'formulas' | 'version'>;

function located(note: Context, formula: MathFormula): ReadingFormula {
	const { document, formulas, version } = note;
	return { ...formula, location: { document, formulas, from: formula.from, current: () => version.current } };
}

interface Binding { readonly note: Context; readonly formulas: readonly MathFormula[] }
const bindings = new WeakMap<HTMLElement, Binding>();

// Long-lived preview sections must not hold a full Markdown snapshot for each edit.
function bind(root: HTMLElement, { document, formulas, version }: Context, candidates: readonly MathFormula[]): void {
	bindings.set(root, { note: { document, formulas, version }, formulas: candidates });
}

/** Bind before MarkdownRenderer runs. Nested renders can receive only a fragment of the source. */
export function bindReadingSection(root: HTMLElement, note: ReadingDocument, section: ReadingSectionSource): void {
	const formulas: MathFormula[] = [];
	for (let line = section.lineStart; line <= section.lineEnd; line++) {
		const row = note.native.get(line);
		if (row) formulas.push(...row);
	}
	bind(root, note, formulas);
}

/** The host orders the appendix by first reference. Keep original source positions. */
export function bindReadingAppendix(root: HTMLElement, note: ReadingDocument, adapted: string,
	definitions: readonly { from: number; content: string; inline: boolean }[]): void {
	if (!note.native.size) return;
	const text = Text.of(adapted.split('\n'));
	const native = scanMathRanges(adapted).expressions.filter(item => item.display || item.contentFrom === item.from + 1);
	const original = [...note.native.values()].flat();
	const formulas: MathFormula[] = [];
	for (const def of definitions) {
		const line = text.lineAt(def.from).number;
		const end = def.inline ? def.from + 2 + def.content.length : text.line(Math.min(text.lines, line + def.content.split('\n').length - 1)).to;
		let lo = 0, hi = native.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (native[mid]!.from < def.from) lo = mid + 1;
			else hi = mid;
		}
		for (let i = lo; i < native.length && native[i]!.from < end; i++) {
			const formula = original[i];
			if (formula) formulas.push(formula);
		}
	}
	bind(root, note, formulas);
}

export function readingInline(note: ReadingDocument | undefined, ordinal: number): ReadingFormula | undefined {
	const formula = note?.inline[ordinal];
	return note && formula ? located(note, formula) : undefined;
}

function bindingRoot(element: HTMLElement): HTMLElement | undefined {
	for (let node: HTMLElement | null = element; node; node = node.parentElement) {
		if (bindings.has(node)) return node;
		if (node.matches('.internal-embed, .markdown-embed')) break;
	}
	return undefined;
}

/** Capture can start at any child. Resolve in the bound section's DOM order, never in call order. */
export function readingCursor(readSource: (element: HTMLElement) => string | undefined) {
	const sections = new Map<HTMLElement, Map<HTMLElement, ReadingFormula>>();
	return (element: HTMLElement): ReadingFormula | undefined => {
		const root = bindingRoot(element);
		if (!root) return;
		const previous = sections.get(root);
		if (previous) return previous.get(element);
		const binding = bindings.get(root)!;
		const found = new Map<HTMLElement, ReadingFormula>();
		sections.set(root, found);
		const nodes = root.matches('.math') ? [root] : root.querySelectorAll<HTMLElement>('.math');
		let cursor = 0;
		for (const node of nodes) {
			if (bindingRoot(node) !== root) continue;
			const tex = readSource(node)?.trim().replace(/\r\n?/gu, '\n');
			if (tex === undefined) continue;
			const display = node.classList.contains('math-block');
			for (let i = cursor; i < binding.formulas.length; i++) {
				const formula = binding.formulas[i]!;
				if (formula.display !== display || formula.source.trim() !== tex) continue;
				cursor = i + 1;
				found.set(node, located(binding.note, formula));
				break;
			}
		}
		return found.get(element);
	};
}

export function createReadingDocuments(onMathChange?: (path: string) => void) {
	// Sections and pending renders own the identity. Even an infrequently rendered
	// note must be invalidated on edit, while detached previews have no unload event.
	const identities = new Map<string, WeakRef<object>>();
	const snapshots = new WeakMap<object, ReadingDocument>();
	const released = new FinalizationRegistry<string>(key => {
		if (!identities.get(key)?.deref()) identities.delete(key);
	});
	return {
		bind(root: HTMLElement, section: ReadingSectionSource | null, path: string, id: string): ReadingDocument | undefined {
			bindings.delete(root);
			if (!section) return;
			const key = JSON.stringify([id, path]);
			const identity = identities.get(key)?.deref();
			const previous = identity && snapshots.get(identity);
			if (previous?.text !== section.text && !section.text.includes('$')) {
				if (previous?.formulas.length) {
					previous.version.current = false;
					onMathChange?.(path);
				}
				if (identity) snapshots.delete(identity);
				return;
			}
			const note = previous?.text === section.text ? previous : indexDocument(section.text, identity ?? {});
			if (previous && note !== previous && (note.formulas.length !== previous.formulas.length ||
				note.formulas.some((item, i) => item.source !== previous.formulas[i]!.source ||
					item.display !== previous.formulas[i]!.display))) {
				previous.version.current = false;
				onMathChange?.(path);
			} else if (previous) {
				note.version = previous.version;
			}
			if (!identity) {
				identities.set(key, new WeakRef(note.document));
				released.register(note.document, key);
			}
			snapshots.set(note.document, note);
			bindReadingSection(root, note, section);
			return note;
		},
		clear() {
			for (const reference of identities.values()) {
				const identity = reference.deref();
				if (!identity) continue;
				const note = snapshots.get(identity);
				if (note) note.version.current = false;
				snapshots.delete(identity);
			}
			identities.clear();
		},
	};
}
