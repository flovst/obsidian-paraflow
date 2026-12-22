import type { EditorState, Text } from '@codemirror/state';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { discoverParagraphAuthority } from '../paragraph/syntax.js';
import type { ThematicBreakRange } from '../paragraph/thematic-break-projection.js';
import { quoteContainerDelta, quoteContainers } from './presentation-model.js';
import { getCalloutLineage, hasQuoteMarker, projectQuoteContent } from './projection.js';
import { containerBodyContext, sameContainerBody } from './source-context.js';

const cache = new WeakMap<EditorState, readonly ThematicBreakRange[]>();
const sourceCache = new WeakMap<Text, { context: ReturnType<typeof containerBodyContext>; ranges: readonly ThematicBreakRange[] }>();
const noBreaks: readonly ThematicBreakRange[] = [];

function tryShiftThematicBreaks(state: EditorState, context: ReturnType<typeof containerBodyContext>): readonly ThematicBreakRange[] | null {
	if (quoteContainerDelta(state).kind !== 'outside-shift') return null;
	const lineage = getCalloutLineage(state.doc);
	const prev = lineage ? (cache.get(lineage.prevState) ?? sourceCache.get(lineage.prevDoc)?.ranges) : undefined;
	if (!lineage || !prev) return null;
	if (prev.length === 0) return noBreaks;
	const shift = state.doc.length - lineage.prevDoc.length;
	let firstChange = Infinity;
	lineage.changes.iterChangedRanges(fromA => { if (fromA < firstChange) firstChange = fromA; });
	const mapped = prev.map(r => r.to < firstChange ? r : { from: r.from + shift, to: r.to + shift });
	sourceCache.set(state.doc, { context, ranges: mapped });
	return mapped;
}

export function calloutThematicBreaks(state: EditorState): readonly ThematicBreakRange[] {
	const cached = cache.get(state);
	if (cached) return cached;
	if (!hasQuoteMarker(state.doc)) {
		cache.set(state, noBreaks);
		return noBreaks;
	}
	const context = containerBodyContext(state);
	const shared = sourceCache.get(state.doc);
	if (shared && sameContainerBody(shared.context, context)) {
		cache.set(state, shared.ranges);
		return shared.ranges;
	}
	const shifted = tryShiftThematicBreaks(state, context);
	if (shifted) {
		cache.set(state, shifted);
		return shifted;
	}
	const ranges = new Map<number, ThematicBreakRange>();
	for (const card of quoteContainers(state)) {
		const content = projectQuoteContent(state, card.kind === 'callout' ? card.headerTo + 1 : card.from, card.to, card.depth);
		if (!content || content.outline) continue;
		const authority = getParagraphProjectionState(content.state)?.authority ?? discoverParagraphAuthority(content.state);
		for (const block of authority.blocks) {
			if (block.kind !== 'thematic-break') continue;
			const from = content.toSource(block.from);
			ranges.set(from, { from, to: content.toSource(block.to) });
		}
	}
	const result = [...ranges.values()].sort((a, b) => a.from - b.from);
	cache.set(state, result);
	sourceCache.set(state.doc, { context, ranges: result });
	return result;
}
