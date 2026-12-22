import type { EditorState } from '@codemirror/state';
import type { ContainerBodyLine } from '../runtime/container-body-boundaries.js';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { bodyTabDelimiterOffset } from '../literal-tab.js';
import { quoteContainers } from './presentation-model.js';
import { projectQuoteContent } from './projection.js';

const cache = new WeakMap<EditorState, Map<number, ContainerBodyLine | null>>();

/** Use projected paragraph ownership; code, math, tables and header metadata keep their own boundaries. */
export function calloutBodyLine(state: EditorState, position: number): ContainerBodyLine | null {
	let lines = cache.get(state);
	if (!lines) cache.set(state, lines = new Map<number, ContainerBodyLine | null>());
	const target = state.doc.lineAt(position);
	const cached = lines.get(target.from);
	if (cached !== undefined) return cached;
	let result: ContainerBodyLine | null = null;
	for (const card of quoteContainers(state)) {
		const from = card.kind === 'callout' ? card.headerTo + 1 : card.from;
		if (card.from > target.from) break;
		if (from > target.from || card.to < target.from) continue;
		const first = state.doc.lineAt(from).number;
		const projection = projectQuoteContent(state, from, card.to, card.depth);
		if (!projection) continue;
		const line = projection.lines[target.number - first]!;
		const { authority, rangeIndex } = getParagraphProjectionState(projection.state)!;
		const to = line.virtualFrom + line.text.length;
		const paragraph = authority.paragraphs.some(block => block.from <= to && line.virtualFrom <= block.to);
		const anchor = rangeIndex.editableAnchors.find(anchor => line.virtualFrom <= anchor && anchor <= to);
		if (!paragraph && anchor === undefined) continue;
		const bodyFrom = line.from + line.prefix.length + (paragraph && bodyTabDelimiterOffset(line.text) === 0 ? 1 : 0);
		result = { from: line.from, to: target.to, bodyFrom,
			emptyAnchor: !line.text.length && anchor !== undefined ? projection.toSource(anchor) : null };
	}
	lines.set(target.from, result);
	return result;
}
