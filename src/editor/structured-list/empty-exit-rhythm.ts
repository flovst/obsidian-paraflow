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

/** Keep authored separators distinct from the rows required by the new empty body. */
function exitGaps(context: ListContext): ListExitCounts | null {
	if (!context.topology.nextSibling || context.topology.ownedBlocks.length !== 0) return null;
	const boundaries = context.topology.whitespaceBoundaries;
	const before = boundaries.find(boundary =>
		boundary.fromAnchor === 'previous-block' && boundary.toAnchor === 'current-marker-line');
	const after = boundaries.find(boundary =>
		boundary.fromAnchor === 'current-marker-line' && boundary.toAnchor === 'following-block');
	if (!before || !after || [before, after].some(boundary =>
		!/^[\n \t>]+$/u.test(context.source.slice(boundary.range)))) return null;
	return { before: before.newlineCount - 1, after: after.newlineCount - 1 };
}

export function withEmptyExitRhythm(plan: EditPlan, context: ListContext): EditPlan {
	const gaps = exitGaps(context);
	if (!gaps || (context.topology.depth === 0 && (gaps.before || gaps.after))) return plan;
	return { ...plan, listExitGaps: gaps };
}

export function sameExitGaps(left: ListExitGaps | undefined, right: ListExitGaps | undefined): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	return left.before === right.before && left.after === right.after &&
		left.separators.length === right.separators.length &&
		left.separators.every((from, index) => from === right.separators[index]);
}
