import type { EditorState } from '@codemirror/state';
import { createdBodyOwnership, unclosedListMathItems } from './runtime/empty-body-state.js';
import { planListIndentMaintenance } from './list-indent-maintenance.js';
import type { ListMaintenanceInsertion } from './structured-list/source-maintenance.js';
import { mathRangeIndex } from './math/syntax.js';

/** Persist only boundaries established by editing; imported whitespace has no inferred history. */
export function planManualSaveMaintenance(state: EditorState): readonly ListMaintenanceInsertion[] {
	const syntax = mathRangeIndex(state);
	const unclosedListMath = unclosedListMathItems(state);
	const unclosedOwners = new Set(unclosedListMath.map(item => item.ownerFrom));
	const protectedRanges = [...syntax.opaque, ...syntax.expressions, ...syntax.candidates, ...unclosedListMath];
	const insertions = new Map<number, string>();
	for (const change of planListIndentMaintenance(state)) {
		insertions.set(change.from, (insertions.get(change.from) ?? '') + change.insert);
	}
	const boundaries = new Set<number>();
	for (const { bodyFrom, ownerFrom } of createdBodyOwnership(state)) {
		if (ownerFrom !== null && unclosedOwners.has(ownerFrom)) continue;
		if (protectedRanges.some(range => range.from <= bodyFrom && bodyFrom < range.to)) continue;
		const body = state.sliceDoc(bodyFrom, state.doc.lineAt(bodyFrom).to);
		if (body === '' || /^[ \t]/u.test(body)) boundaries.add(bodyFrom);
	}
	for (const from of boundaries) {
		insertions.set(from, (insertions.get(from) ?? '') + '\u200b');
	}
	return [...insertions].sort(([left], [right]) => left - right).map(([from, insert]) => ({ from, insert }));
}
