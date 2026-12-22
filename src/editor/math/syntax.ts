import { Facet, StateField, type ChangeDesc, type EditorState, type Text } from '@codemirror/state';
import { pendingMathRanges } from './candidate-ranges.js';
import { scanMathRanges, type MathExpression, type MathRange, type MathRangeIndex } from './range-scanner.js';
import { codeDraft } from '../code-blocks/draft-state.js';
import { codeDraftMask, maskCodeSource } from '../code-blocks/parser-source.js';
import { createRangeQuery } from './range-query.js';
import { DOC_TOKEN_DOLLAR, docTokenMask, isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';
export type { MathExpression } from './range-scanner.js';

const EMPTY_EXPRESSIONS: readonly MathExpression[] = [];
const EMPTY_RANGES: readonly MathRange[] = [];

const indices = new WeakMap<Text, { from: number | undefined; to: number | undefined; index: MathRangeIndex; hasDollars: boolean }>();
const discoveries = new WeakMap<EditorState, readonly MathExpression[]>();
export const acceptedMath = Facet.define<readonly MathExpression[], readonly MathExpression[]>({ combine: values => values[0] ?? [] });

export interface ProseEdit {
	readonly before: Text;
	readonly from: number;
	readonly to: number;
	readonly insert: string;
	readonly delta: number;
	readonly index: MathRangeIndex;
}

function shiftRangeIndex(prev: MathRangeIndex, from: number, to: number, delta: number): MathRangeIndex {
	if (!delta) return prev;
	const move = (range: MathRange): MathRange =>
		range.to <= from ? range
		: range.from >= to ? { from: range.from + delta, to: range.to + delta }
		: { from: range.from, to: range.to + delta };
	const moveMath = (math: MathExpression): MathExpression => math.from < from ? math : {
		from: math.from + delta,
		to: math.to + delta,
		contentFrom: math.contentFrom + delta,
		contentTo: math.contentTo + delta,
		display: math.display,
	};
	return {
		expressions: prev.expressions.map(moveMath),
		candidates: prev.candidates.map(range => 'display' in range ? moveMath(range as MathExpression) : move(range)),
		opaque: prev.opaque.map(move),
	};
}

const fastShiftsByDoc = new WeakMap<Text, ProseEdit>();

function recordFastShift(after: Text, shift: ProseEdit): void {
	// Break backward Text -> Text chains so historical documents can be collected immediately.
	fastShiftsByDoc.delete(shift.before);
	fastShiftsByDoc.set(after, shift);
}

/** Only a single word edit in established prose can translate all later ranges. */
export const mathProseEdit = StateField.define<ProseEdit | null>({
	create: () => null,
	update(_, tr) {
		if (!tr.docChanged || !tr.isUserEvent('input.type')) return null;
		const before = tr.startState.doc, cached = indices.get(before);
		if (!cached || cached.from !== undefined || tr.startState.facet(codeDraft) || !cached.index.expressions.length) return null;
		let from = -1, to = -1, fromB = -1, toB = -1, count = 0;
		tr.changes.iterChangedRanges((start, end, startB, endB) => { count++; from = start; to = end; fromB = startB; toB = endB; });
		if (count !== 1) return null;
		const line = before.lineAt(from), offset = from - line.from;
		if (!offset || to > line.to || !/^[a-zA-Z\p{Script=Han}]/u.test(line.text) ||
			!/[a-zA-Z\p{Script=Han}]/u.test(line.text[offset - 1]!) ||
			line.text.includes('$$') || /[<>[\]\x60~%\\|]/u.test(line.text) || line.text[to - line.from] === '$') return null;
		const delta = tr.newDoc.length - before.length, insert = tr.newDoc.sliceString(from, to + delta);
		if (!/^[a-zA-Z\p{Script=Han}]*$/u.test(insert) || !/^[a-zA-Z\p{Script=Han}]*$/u.test(before.sliceString(from, to))) return null;
		const existing = fastShiftsByDoc.get(tr.newDoc);
		if (existing && existing.before === before) return existing;
		const { expressions, candidates, opaque } = cached.index;
		const touched = (range: MathRange) => range.from <= to && range.to >= from;
		if (expressions.some(touched) || candidates.some(touched) || opaque.some(touched)) return null;
		if (!isSingleLineBlockStructureStable(before, tr.newDoc, from, to, fromB, toB)) return null;
		const index = shiftRangeIndex(cached.index, from, to, delta);
		const result: ProseEdit = { before, from, to, insert, delta, index };
		recordFastShift(tr.newDoc, result);
		indices.set(tr.newDoc, { from: undefined, to: undefined, index, hasDollars: true });
		return result;
	},
});

const QUOTE_PREFIX_RE = /^(?:[ \t]*>[ \t]*)*/u;
const MATH_WINDOW_SENSITIVE_RE = /[$`~%<>\\|[\]()]/u;
const HTML_ATTR_SENSITIVE_RE = /['"=/]/u;
const FENCE_OPEN_LINE_RE = /^((?:[ \t]*>[ \t]*)*)[ \t]{0,3}(`{3,}|~{3,})/u;

function quoteDepthOf(prefix: string): number {
	let depth = 0;
	for (let i = 0; i < prefix.length; i++) if (prefix.charCodeAt(i) === 62) depth++;
	return depth;
}

function isInteriorClosedFenceEdit(
	before: Text,
	oldLine: { readonly from: number; readonly to: number; readonly number: number; readonly text: string },
	newLineText: string,
	fromA: number,
	toA: number,
	deleted: string,
	inserted: string,
	opaque: readonly MathRange[],
): boolean {
	if (deleted.includes('$') || inserted.includes('$') || deleted.includes('<') || inserted.includes('<')) return false;
	let enclosing: MathRange | null = null;
	for (let i = 0; i < opaque.length; i++) {
		const r = opaque[i]!;
		if (r.to <= fromA) continue;
		if (r.from >= toA) break;
		if (enclosing !== null || !(r.from < oldLine.from && oldLine.to < r.to)) return false;
		enclosing = r;
	}
	if (!enclosing) return false;
	const openLine = before.lineAt(enclosing.from);
	const closeLine = before.lineAt(enclosing.to);
	if (oldLine.number <= openLine.number || oldLine.number >= closeLine.number) return false;
	const openMatch = FENCE_OPEN_LINE_RE.exec(openLine.text);
	if (!openMatch) return false;
	const fenceRun = openMatch[2]!;
	const fenceChar = fenceRun[0]!;
	const fenceLen = fenceRun.length;
	const expectedDepth = quoteDepthOf(openMatch[1]!);
	const closePrefix = QUOTE_PREFIX_RE.exec(closeLine.text)![0];
	if (quoteDepthOf(closePrefix) < expectedDepth) return false;
	const closeRest = closeLine.text.slice(closePrefix.length);
	const closeTrim = closeRest.replace(/^[ \t]{0,3}/u, '').replace(/[ \t]*$/u, '');
	if (closeTrim.length < fenceLen || !closeTrim.startsWith(fenceRun)) return false;
	for (let i = 0; i < closeTrim.length; i++) if (closeTrim[i] !== fenceChar) return false;

	const oldQuote = QUOTE_PREFIX_RE.exec(oldLine.text)![0];
	const newQuote = QUOTE_PREFIX_RE.exec(newLineText)![0];
	if (quoteDepthOf(oldQuote) < expectedDepth || quoteDepthOf(newQuote) < expectedDepth) return false;
	if (expectedDepth > 0 && (oldQuote !== newQuote || fromA < oldLine.from + oldQuote.length)) return false;

	const newBody = newLineText.slice(newQuote.length);
	const candidateClose = newBody.replace(/^[ \t]{0,3}/u, '');
	if (candidateClose.startsWith(fenceRun)) {
		const trimmed = candidateClose.replace(/[ \t]*$/u, '');
		let allFence = trimmed.length >= fenceLen;
		for (let i = 0; allFence && i < trimmed.length; i++) if (trimmed[i] !== fenceChar) allFence = false;
		if (allFence) return false;
	}
	return true;
}

export function fastShiftForDoc(doc: Text): ProseEdit | undefined {
	return fastShiftsByDoc.get(doc);
}

export function resolveFastShift(before: Text, after: Text, changes: ChangeDesc): ProseEdit | null {
	const existing = fastShiftsByDoc.get(after);
	if (existing && existing.before === before) return existing;
	const shift = tryComputeFastShift(before, after, changes);
	if (shift) {
		recordFastShift(after, shift);
		indices.set(after, { from: undefined, to: undefined, index: shift.index, hasDollars: true });
	}
	return shift;
}

function tryComputeFastShift(before: Text, after: Text, changes: ChangeDesc): ProseEdit | null {
	const cached = indices.get(before);
	if (!cached || cached.from !== undefined || !cached.hasDollars) return null;
	let count = 0, fromA = 0, toA = 0, fromB = 0, toB = 0;
	changes.iterChangedRanges((fA, tA, fB, tB) => { count++; fromA = fA; toA = tA; fromB = fB; toB = tB; });
	if (count !== 1 || fromA !== fromB) return null;
	const oldLine = before.lineAt(fromA);
	if (toA > oldLine.to) return null;
	const newLine = after.lineAt(fromB);
	if (toB > newLine.to) return null;
	const { expressions, candidates, opaque } = cached.index;
	const touched = (range: MathRange) => range.from <= toA && range.to >= fromA;
	if (expressions.some(touched) || candidates.some(touched)) return null;

	const deleted = before.sliceString(fromA, toA);
	const insert = after.sliceString(fromB, toB);
	const delta = toB - toA;

	if (opaque.some(touched)) {
		if (!isInteriorClosedFenceEdit(before, oldLine, newLine.text, fromA, toA, deleted, insert, opaque)) return null;
		const index = shiftRangeIndex(cached.index, fromA, toA, delta);
		return { before, from: fromA, to: toA, insert, delta, index };
	}

	if (oldLine.text.includes('$$') || newLine.text.includes('$$')) return null;
	const oldWindow = before.sliceString(Math.max(oldLine.from, fromA - 2), Math.min(oldLine.to, toA + 2));
	const newWindow = after.sliceString(Math.max(newLine.from, fromB - 2), Math.min(newLine.to, toB + 2));
	if (MATH_WINDOW_SENSITIVE_RE.test(oldWindow) || MATH_WINDOW_SENSITIVE_RE.test(newWindow)) return null;
	if ((HTML_ATTR_SENSITIVE_RE.test(oldWindow) || HTML_ATTR_SENSITIVE_RE.test(newWindow)) &&
		before.sliceString(Math.max(0, oldLine.from - 512), oldLine.to).includes('<')) return null;
	const firstLinkDest = oldLine.text.indexOf('](');
	if (firstLinkDest >= 0 && fromA > oldLine.from + firstLinkDest && (/\s/u.test(deleted) || /\s/u.test(insert))) return null;
	if (!isSingleLineBlockStructureStable(before, after, fromA, toA, fromB, toB)) return null;

	const index = shiftRangeIndex(cached.index, fromA, toA, delta);
	return { before, from: fromA, to: toA, insert, delta, index };
}

/** Broader internal single-line prose translation covering spaces, numbers, punctuation, and deletions. */
export const mathFastShift = StateField.define<ProseEdit | null>({
	create: () => null,
	update(_, tr) {
		if (!tr.docChanged || tr.startState.facet(codeDraft)) return null;
		const prose = tr.state.field(mathProseEdit, false);
		if (prose) {
			recordFastShift(tr.newDoc, prose);
			indices.set(tr.newDoc, { from: undefined, to: undefined, index: prose.index, hasDollars: true });
			return prose;
		}
		const shift = resolveFastShift(tr.startState.doc, tr.newDoc, tr.changes);
		return shift;
	},
});

function createZeroDollarIndex(doc: Text): MathRangeIndex {
	let opaqueCache: readonly MathRange[] | undefined;
	return {
		expressions: EMPTY_EXPRESSIONS,
		candidates: EMPTY_RANGES,
		get opaque() {
			opaqueCache ??= scanMathRanges(doc).opaque;
			return opaqueCache;
		},
	};
}

/** A projected body needs its math grammar before its EditorState exists. */
export function sourceMathRangeIndex(doc: Text): MathRangeIndex {
	const cached = indices.get(doc);
	if (cached && cached.from === undefined) return cached.index;
	const hasDollars = (docTokenMask(doc) & DOC_TOKEN_DOLLAR) !== 0;
	const index = hasDollars ? scanMathRanges(doc) : createZeroDollarIndex(doc);
	indices.set(doc, { from: undefined, to: undefined, index, hasDollars });
	return index;
}

export function mathRangeIndex(state: EditorState): MathRangeIndex {
	const draft = state.facet(codeDraft), cached = indices.get(state.doc);
	if (cached && cached.from === draft?.from && cached.to === draft?.to) return cached.index;
	if (!draft) {
		const edit = state.field(mathProseEdit, false) || state.field(mathFastShift, false) || fastShiftsByDoc.get(state.doc);
		if (edit) {
			indices.set(state.doc, { from: undefined, to: undefined, index: edit.index, hasDollars: true });
			return edit.index;
		}
		return sourceMathRangeIndex(state.doc);
	}
	const source = state.sliceDoc();
	const input = maskCodeSource(source, codeDraftMask(source, draft));
	const index = scanMathRanges(input);
	indices.set(state.doc, { from: draft.from, to: draft.to, index, hasDollars: input.includes('$') });
	return index;
}

export function discoverMath(state: EditorState): readonly MathExpression[] {
	const cached = discoveries.get(state);
	if (cached) return cached;
	const accepted = state.facet(acceptedMath);
	const pendingRanges = pendingMathRanges(state);
	if (!accepted.length && !pendingRanges.length) {
		const parsed = discoverParsedMath(state);
		discoveries.set(state, parsed);
		return parsed;
	}
	const parsed = discoverParsedMath(state);
	// Fast check when pendingRanges is empty and accepted is identical to display formulas in parsed!
	if (!pendingRanges.length) {
		let exactDisplayMatch = true;
		let ai = 0;
		for (let i = 0; i < parsed.length; i++) {
			const m = parsed[i]!;
			if (!m.display) continue;
			const a = accepted[ai++];
			if (!a || a.from !== m.from || a.to !== m.to || a.contentFrom !== m.contentFrom || a.contentTo !== m.contentTo || !a.display) {
				exactDisplayMatch = false;
				break;
			}
		}
		if (exactDisplayMatch && ai === accepted.length) {
			discoveries.set(state, parsed);
			return parsed;
		}
	}
	const pendingStarts = new Set(pendingRanges.map(range => range.from));
	const owners = createRangeQuery(accepted), pending = createRangeQuery(pendingRanges);
	const expressions = [...accepted, ...parsed.filter(math =>
		!pendingStarts.has(math.from) && (!math.display || !pending.contains(math.from, math.to)) &&
		!owners.overlaps(math.from, math.to))].sort((a, b) => a.from - b.from);
	discoveries.set(state, expressions);
	return expressions;
}

export function discoverParsedMath(state: EditorState) { return mathRangeIndex(state).expressions; }
