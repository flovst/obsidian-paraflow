import { EditorSelection } from '@codemirror/state';
import type { EditPlan, EditPlanFragment, EditRegionId } from './edit-plan.js';
import type { ListContext, ListExitCounts, ListExitGaps } from './model.js';
import { replaceListBlockPrefix } from './primitives.js';

export function precedingBlank(context: ListContext): boolean {
	const precedingStart = context.source.text.lastIndexOf('\n', context.current.lineFrom - 2) + 1;
	// HyperMD can include the existing separator in the preceding item's range.
	return context.current.lineFrom > 0 &&
		/^[ \t]*$/u.test(context.source.text.slice(precedingStart, context.current.lineFrom - 1));
}

/** Paragraphs use pairs of line breaks. Keep an unpaired break after the body,
 * so the live caret and a fresh projection identify the same empty paragraph. */
function paragraphAnchor(context: ListContext, before: number): number {
	const { lineFrom } = context.current;
	let from = lineFrom;
	while (from > 0 && context.source.text[from - 1] === '\n') from--;
	const breaks = lineFrom - from;
	return breaks >= 3 && breaks % 2 === 1 ? lineFrom - 1 : lineFrom + before;
}

export function emptyParagraphBeforeList(context: ListContext, item: EditRegionId): EditPlanFragment {
	const before = context.current.lineFrom > 0 && !precedingBlank(context) ? 1 : 0;
	// A promoted child follows the new paragraph immediately. Preserve the subtree's trailing gap.
	const following = context.topology.whitespaceBoundaries.find(boundary => boundary.fromAnchor === 'current-marker-line');
	const after = (following?.newlineCount ?? 1) < 2 ? 1 : 0;
	const replacement = replaceListBlockPrefix(context.source, context.editScope,
		item, context.current, '\n'.repeat(before + after));
	return { ...replacement, selection: EditorSelection.single(paragraphAnchor(context, before)), emptyParagraph: true };
}

export function exitsFirstTopLevelItem(context: ListContext): boolean {
	return context.topology.depth === 0 && context.topology.siblingPosition === 'first' &&
		context.topology.ownedBlocks.length === 0 && context.current.lineFrom === context.current.markerLine.from;
}

function pureGapCount(context: ListContext, fromAnchor: string, toAnchor: string): number | null {
	const boundary = context.topology.whitespaceBoundaries.find(candidate =>
		candidate.fromAnchor === fromAnchor && candidate.toAnchor === toAnchor);
	return boundary && /^[\n \t>]+$/u.test(context.source.slice(boundary.range))
		? boundary.newlineCount - 1
		: null;
}

function fallbackNestedFirstChildGapCount(context: ListContext): number | null {
	if (context.topology.depth === 0 || context.topology.previousSibling !== null || !context.topology.parent) {
		return null;
	}
	const parentStart = context.topology.parent.lineFrom;
	let cursor = context.current.lineFrom;
	let blanks = 0;
	while (cursor > parentStart) {
		const lineEnd = cursor - 1;
		const lineStart = context.source.text.lastIndexOf('\n', lineEnd - 1) + 1;
		if (lineStart <= parentStart) break;
		if (!/^[ \t]*(?:>[ \t]*)*$/u.test(context.source.text.slice(lineStart, lineEnd))) break;
		blanks += 1;
		cursor = lineStart;
	}
	return blanks;
}

function keepsListExitOwner(context: ListContext): boolean {
	return context.topology.ownedBlocks.length === 0 &&
		(context.topology.depth > 0 || context.topology.previousSibling !== null);
}

/** Keep authored separators distinct from the rows required by the new empty body. */
function exitGaps(context: ListContext): ListExitCounts | null {
	if (!keepsListExitOwner(context)) return null;
	const before = pureGapCount(context, 'previous-block', 'current-marker-line') ??
		fallbackNestedFirstChildGapCount(context);
	if (before === null) return null;
	if (context.topology.atDocumentEnd) return { before, after: 0 };
	const after = pureGapCount(context, 'current-marker-line', 'following-block');
	return after === null ? null : { before, after };
}

export function withEmptyExitRhythm(plan: EditPlan, context: ListContext): EditPlan {
	if (plan.emptyParagraph) return plan;
	const gaps = exitGaps(context);
	return gaps ? { ...plan, listExitGaps: gaps } : plan;
}

export function sameExitGaps(left: ListExitGaps | undefined, right: ListExitGaps | undefined): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	return left.before === right.before && left.after === right.after &&
		left.separators.length === right.separators.length &&
		left.separators.every((from, index) => from === right.separators[index]);
}
