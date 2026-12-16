import { Facet, StateField, type EditorState, type Transaction } from '@codemirror/state';
import { compositionStateField, compositionEnded } from '../runtime/input-state.js';
import { shorthandAnalysis, type ShorthandSettings, type TildeRun } from './syntax.js';

export const shorthandSettings = Facet.define<() => ShorthandSettings, (() => ShorthandSettings) | null>({
	combine: values => values[0] ?? null,
});
export const tildeRuns = StateField.define<readonly TildeRun[]>({
	create: state => shorthandAnalysis(state.doc).tildeRuns,
	update(value, tr) {
		if (deferShorthand(tr, value)) {
			if (!value.length) return value;
			return value.map(run => ({ ...mapRange(run, tr), parts: run.parts.map(part => ({
				...mapRange(part, tr), bodyFrom: tr.changes.mapPos(part.bodyFrom, 1), bodyTo: tr.changes.mapPos(part.bodyTo, -1),
			})) }));
		}
		return tr.docChanged || tr.effects.some(effect => effect.is(compositionEnded)) ? shorthandAnalysis(tr.newDoc).tildeRuns : value;
	},
});

/** Preedit preserves unrelated owners. Replacing a delimiter needs fresh coordinates. */
export function deferShorthand(tr: Transaction, ranges: readonly { from: number; to: number }[]): boolean {
	return tr.docChanged && tr.isUserEvent('input.type.compose') && !!tr.startState.field(compositionStateField, false) &&
		!tr.reconfigured && !tr.effects.some(effect => effect.is(compositionEnded)) &&
		!ranges.some(range => tr.changes.touchesRange(range.from, range.to));
}

export function mapRange<T extends { from: number; to: number }>(range: T, tr: Transaction): T {
	return { ...range, from: tr.changes.mapPos(range.from, 1), to: tr.changes.mapPos(range.to, -1) };
}

export function ownsTildeRun(state: EditorState, from: number, to: number): boolean {
	return Boolean(state.facet(shorthandSettings)?.().subscript &&
		state.field(tildeRuns).some(run => run.from <= from && run.to >= to));
}
