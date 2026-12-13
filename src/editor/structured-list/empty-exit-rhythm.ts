import type { EditPlan } from './edit-plan.js';
import type { ListContext, ListExitCounts, ListExitGaps } from './model.js';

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
