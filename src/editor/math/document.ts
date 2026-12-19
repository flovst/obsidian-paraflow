import { StateEffect, StateField, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { MathFormula, MathLocation } from '../../display/math-location.js';
import { mathCandidatesActive } from './candidate-ranges.js';
import { projectMathSource } from './source.js';
import { discoverMath, fastShiftForDoc, mathRangeIndex, type MathExpression } from './syntax.js';

/** Same source order and container stripping for editor widgets and reading views. */
export function mathFormulas(state: EditorState, expressions = discoverMath(state)): readonly MathFormula[] {
	return indexMath(state, expressions).formulas;
}

function indexMath(state: EditorState, expressions: readonly MathExpression[]) {
	// A block replacement may include its opening quote/list prefix. Keep only the
	// relative offset so that a prose edit can remap without projecting TeX again.
	const previewOffsets: number[] = [];
	const formulas = expressions.map(math => {
		const mapped = math.display || state.doc.lineAt(math.from).to < math.to ? projectMathSource(state, math) : null;
		const opening = mapped?.lines[0];
		previewOffsets.push(math.display && opening?.prefixTo === math.from ? opening.prefixFrom - math.from : 0);
		return {
			from: math.from,
			display: math.display,
			source: mapped?.source ?? state.sliceDoc(math.contentFrom, math.contentTo),
		};
	});
	return { formulas, previewOffsets };
}

interface MathDocument {
	readonly document: object;
	readonly expressions: readonly MathExpression[];
	readonly formulas: readonly MathFormula[];
	readonly previewOffsets: readonly number[];
	readonly version: object;
}

const empty: readonly MathExpression[] = [];
export const refreshMathContext = StateEffect.define<null>();

/** The version follows formula content and order, independent of Markdown offsets. */
export const mathDocument = StateField.define<MathDocument>({
	create(state) {
		const expressions = state.facet(mathCandidatesActive) ? discoverMath(state) : empty;
		return { document: {}, expressions, ...indexMath(state, expressions), version: {} };
	},
	update(value, tr) {
		const refresh = tr.effects.some(effect => effect.is(refreshMathContext));
		const expressions = tr.state.facet(mathCandidatesActive) ? discoverMath(tr.state) : empty;
		if (expressions === value.expressions && tr.startState.doc === tr.newDoc)
			return refresh ? { ...value, version: {} } : value;
		const shift = tr.docChanged ? fastShiftForDoc(tr.newDoc) : undefined;
		const previous = value.formulas;
		if (shift?.before === tr.startState.doc && shift.index.expressions === expressions &&
			value.expressions === mathRangeIndex(tr.startState).expressions && expressions.length === previous.length) {
			const formulas = expressions.map(({ from }, i) => {
				const old = previous[i]!;
				return from === old.from ? old : { ...old, from };
			});
			return { ...value, expressions, formulas, version: refresh ? {} : value.version };
		}
		const { formulas, previewOffsets } = indexMath(tr.state, expressions);
		const same = !refresh && formulas.length === previous.length && formulas.every((math, i) =>
			math.display === previous[i]!.display && math.source === previous[i]!.source);
		return { document: value.document, expressions, formulas, previewOffsets, version: same ? value.version : {} };
	},
});

export function mathLocation(view: EditorView, index: number): MathLocation & { readonly current: () => boolean } {
	const { document, formulas, version } = view.state.field(mathDocument);
	return { document, formulas, version, from: formulas[index]!.from,
		current: () => view.state.field(mathDocument, false)?.version === version };
}
