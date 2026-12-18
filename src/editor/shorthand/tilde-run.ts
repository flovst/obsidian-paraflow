import { Facet, StateField, type ChangeSet, type EditorState, type Text, type Transaction } from '@codemirror/state';
import { compositionStateField, compositionEnded } from '../runtime/input-state.js';
import { shorthandAnalysis, type ShorthandAnalysis, type ShorthandSettings, type TildeRun } from './syntax.js';

const deferredCompositionOrigins = new WeakMap<Text, { readonly baseDoc: Text; readonly changes: ChangeSet }>();

export function recordDeferredShorthandChange(tr: Transaction): void {
	if (!tr.docChanged || deferredCompositionOrigins.has(tr.newDoc)) return;
	const prev = deferredCompositionOrigins.get(tr.startState.doc);
	// Drop intermediate preedit chain links so preedit Text snapshots can be collected immediately.
	if (prev) deferredCompositionOrigins.delete(tr.startState.doc);
	deferredCompositionOrigins.set(tr.newDoc, prev
		? { baseDoc: prev.baseDoc, changes: prev.changes.compose(tr.changes) }
		: { baseDoc: tr.startState.doc, changes: tr.changes });
}

export function resolveShorthandFromTransaction(tr: Transaction): ShorthandAnalysis {
	if (tr.docChanged) {
		const already = deferredCompositionOrigins.get(tr.newDoc);
		if (already) {
			return shorthandAnalysis(tr.newDoc, already.baseDoc, already.changes);
		}
		const prev = deferredCompositionOrigins.get(tr.startState.doc);
		if (prev) {
			deferredCompositionOrigins.delete(tr.startState.doc);
			return shorthandAnalysis(tr.newDoc, prev.baseDoc, prev.changes.compose(tr.changes));
		}
		return shorthandAnalysis(tr.newDoc, tr.startState.doc, tr.changes);
	}
	const prev = deferredCompositionOrigins.get(tr.newDoc);
	if (prev) {
		deferredCompositionOrigins.delete(tr.newDoc);
		return shorthandAnalysis(tr.newDoc, prev.baseDoc, prev.changes);
	}
	return shorthandAnalysis(tr.newDoc);
}

export const shorthandSettings = Facet.define<() => ShorthandSettings, (() => ShorthandSettings) | null>({
	combine: values => values[0] ?? null,
});
export const tildeRuns = StateField.define<readonly TildeRun[]>({
	create: state => shorthandAnalysis(state.doc).tildeRuns,
	update(value, tr) {
		if (deferShorthand(tr, value)) {
			recordDeferredShorthandChange(tr);
			if (!value.length) return value;
			return value.map(run => ({ ...mapRange(run, tr), parts: run.parts.map(part => ({
				...mapRange(part, tr), bodyFrom: tr.changes.mapPos(part.bodyFrom, 1), bodyTo: tr.changes.mapPos(part.bodyTo, -1),
			})) }));
		}
		if (tr.docChanged) return resolveShorthandFromTransaction(tr).tildeRuns;
		return tr.effects.some(effect => effect.is(compositionEnded)) ? resolveShorthandFromTransaction(tr).tildeRuns : value;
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
