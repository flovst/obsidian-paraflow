import { syntaxTree } from '@codemirror/language';
import type { EditorState, Text } from '@codemirror/state';
import type { HeadingBodyLine } from '../paragraph/syntax.js';
import { quoteContainerDelta, quoteContainers } from './presentation-model.js';
import { getCalloutLineage, hasQuoteMarker, projectQuoteContent } from './projection.js';
import { containerBodyContext, sameContainerBody } from './source-context.js';

const cache = new WeakMap<EditorState, readonly HeadingBodyLine[]>();
const sourceCache = new WeakMap<Text, { context: ReturnType<typeof containerBodyContext>; lines: readonly HeadingBodyLine[] }>();
const noLines: readonly HeadingBodyLine[] = [];

function tryShiftHeadingBodyLines(state: EditorState, context: ReturnType<typeof containerBodyContext>): readonly HeadingBodyLine[] | null {
	if (quoteContainerDelta(state).kind !== 'outside-shift') return null;
	const lineage = getCalloutLineage(state.doc);
	const prev = lineage ? (cache.get(lineage.prevState) ?? sourceCache.get(lineage.prevDoc)?.lines) : undefined;
	if (!lineage || !prev) return null;
	if (prev.length === 0) return noLines;
	const shift = state.doc.length - lineage.prevDoc.length;
	let firstChange = Infinity;
	lineage.changes.iterChangedRanges(fromA => { if (fromA < firstChange) firstChange = fromA; });
	const mapped = prev.map(line => line.to < firstChange ? line : {
		from: line.from + shift,
		to: line.to + shift,
		bodyFrom: line.bodyFrom + shift,
	});
	sourceCache.set(state.doc, { context, lines: mapped });
	return mapped;
}

/** Containers contribute semantic body offsets; the real editor keeps the single heading state. */
export function calloutHeadingBodyLines(state: EditorState): readonly HeadingBodyLine[] {
	const cached = cache.get(state);
	if (cached) return cached;
	if (!hasQuoteMarker(state.doc)) {
		cache.set(state, noLines);
		return noLines;
	}
	const context = containerBodyContext(state);
	const shared = sourceCache.get(state.doc);
	if (shared && sameContainerBody(shared.context, context)) {
		cache.set(state, shared.lines);
		return shared.lines;
	}
	const shifted = tryShiftHeadingBodyLines(state, context);
	if (shifted) {
		cache.set(state, shifted);
		return shifted;
	}
	const lines = new Map<number, HeadingBodyLine>();
	for (const card of quoteContainers(state)) {
		const first = state.doc.lineAt(card.from).number + (card.kind === 'callout' ? 1 : 0);
		if (first > state.doc.lineAt(card.to).number) continue;
		const projection = projectQuoteContent(state, state.doc.line(first).from, card.to, card.depth);
		if (!projection) continue;
		const outline = projection.outline;
		if (outline) {
			for (const at of outline.paragraphLines) {
				const bodyFrom = projection.toSource(at);
				const line = state.doc.lineAt(bodyFrom);
				lines.set(line.from, { from: line.from, to: line.to, bodyFrom });
			}
			continue;
		}
		const blocks = [];
		for (let node = syntaxTree(projection.state).topNode.firstChild; node; node = node.nextSibling) blocks.push(node);
		for (const line of projection.lines) {
			const block = blocks.find(block => block.from <= line.virtualFrom && line.virtualFrom < block.to);
			if (block ? !/^(?:Paragraph|ATXHeading[1-6])$/u.test(block.name) : line.text.trim()) continue;
			lines.set(line.from, { from: line.from, to: line.from + line.prefix.length + line.text.length,
				bodyFrom: line.from + line.prefix.length });
		}
	}
	const result = [...lines.values()].sort((a, b) => a.from - b.from);
	cache.set(state, result);
	sourceCache.set(state.doc, { context, lines: result });
	return result;
}
