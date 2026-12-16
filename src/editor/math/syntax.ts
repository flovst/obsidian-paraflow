import { Facet, StateField, type EditorState, type Text } from '@codemirror/state';
import { pendingMathRanges } from './candidate-ranges.js';
import { scanMathRanges, type MathExpression, type MathRange, type MathRangeIndex } from './range-scanner.js';
import { codeDraft } from '../code-blocks/draft-state.js';
import { codeDraftMask, maskCodeSource } from '../code-blocks/parser-source.js';
import { createRangeQuery } from './range-query.js';
export type { MathExpression } from './range-scanner.js';

const indices = new WeakMap<Text, { from: number | undefined; to: number | undefined; index: MathRangeIndex }>();
const discoveries = new WeakMap<EditorState, readonly MathExpression[]>();
export const acceptedMath = Facet.define<readonly MathExpression[], readonly MathExpression[]>({ combine: values => values[0] ?? [] });

interface ProseEdit {
	readonly before: Text;
	readonly from: number;
	readonly to: number;
	readonly insert: string;
	readonly delta: number;
	readonly index: MathRangeIndex;
}

/** Only a single word edit in established prose can translate all later ranges. */
export const mathProseEdit = StateField.define<ProseEdit | null>({
	create: () => null,
	update(_, tr) {
		if (!tr.docChanged || !tr.isUserEvent('input.type')) return null;
		const before = tr.startState.doc, cached = indices.get(before);
		if (!cached || cached.from !== undefined || tr.startState.facet(codeDraft) || !cached.index.expressions.length) return null;
		let from = -1, to = -1, count = 0;
		tr.changes.iterChangedRanges((start, end) => { count++; from = start; to = end; });
		if (count !== 1) return null;
		const line = before.lineAt(from), offset = from - line.from;
		if (!offset || to > line.to || !/^[a-zA-Z\p{Script=Han}]/u.test(line.text) ||
			!/[a-zA-Z\p{Script=Han}]/u.test(line.text[offset - 1]!) ||
			/[<>[\]\x60~%\\]/u.test(line.text) || line.text[to - line.from] === '$') return null;
		const delta = tr.newDoc.length - before.length, insert = tr.newDoc.sliceString(from, to + delta);
		if (!/^[a-zA-Z\p{Script=Han}]*$/u.test(insert) || !/^[a-zA-Z\p{Script=Han}]*$/u.test(before.sliceString(from, to))) return null;
		const { expressions, candidates, opaque } = cached.index;
		const touched = (range: MathRange) => range.from <= to && range.to >= from;
		if (expressions.some(touched) || candidates.some(touched) || opaque.some(touched)) return null;
		const move = (range: MathRange) => range.from < from ? range : { from: range.from + delta, to: range.to + delta };
		const moveMath = (math: MathExpression) => math.from < from ? math : {
			from: math.from + delta, to: math.to + delta, contentFrom: math.contentFrom + delta, contentTo: math.contentTo + delta, display: math.display,
		};
		const index = !delta ? cached.index : {
			expressions: expressions.map(moveMath),
			candidates: candidates.map(range => 'display' in range ? moveMath(range as MathExpression) : move(range)),
			opaque: opaque.map(move),
		};
		return { before, from, to, insert, delta, index };
	},
});

export function mathRangeIndex(state: EditorState): MathRangeIndex {
	const draft = state.facet(codeDraft), cached = indices.get(state.doc);
	if (cached && cached.from === draft?.from && cached.to === draft?.to) return cached.index;
	const edit = !draft && state.field(mathProseEdit, false);
	if (edit) {
		indices.set(state.doc, { from: undefined, to: undefined, index: edit.index });
		return edit.index;
	}
	const source = state.sliceDoc();
	const index = scanMathRanges(maskCodeSource(source, codeDraftMask(source, draft)));
	indices.set(state.doc, { from: draft?.from, to: draft?.to, index });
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
	const pendingStarts = new Set(pendingRanges.map(range => range.from));
	const owners = createRangeQuery(accepted), pending = createRangeQuery(pendingRanges);
	const expressions = [...accepted, ...discoverParsedMath(state).filter(math =>
		!pendingStarts.has(math.from) && (!math.display || !pending.contains(math.from, math.to)) &&
		!owners.overlaps(math.from, math.to))].sort((a, b) => a.from - b.from);
	discoveries.set(state, expressions);
	return expressions;
}
export function discoverParsedMath(state: EditorState) { return mathRangeIndex(state).expressions; }
