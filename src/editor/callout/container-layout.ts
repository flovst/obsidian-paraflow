import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { quoteContainers } from './presentation-model.js';
import { projectQuoteContent } from './projection.js';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { paragraphBoundaryTag } from '../paragraph/model.js';

interface ContainerLayout {
	readonly beforeRows: ReadonlySet<number>;
	readonly boundaries: ReadonlyMap<number, { readonly before: string; readonly after: string }>;
}
interface VirtualBoundary {
	readonly prevTo: number;
	readonly nextFrom: number;
	readonly before: string;
	readonly after: string;
}
const cache = new WeakMap<EditorState, ContainerLayout>();
const virtualBoundaryCache = new WeakMap<EditorState, readonly VirtualBoundary[]>();

function virtualBoundariesFor(virtualState: EditorState): readonly VirtualBoundary[] {
	const cached = virtualBoundaryCache.get(virtualState);
	if (cached) return cached;
	const list: VirtualBoundary[] = [];
	let precedingTo: number | null = null;
	let precedingTag = '';
	const blocks = getParagraphProjectionState(virtualState)!.authority.blocks;
	for (let child = syntaxTree(virtualState).topNode.firstChild; child; child = child.nextSibling) {
		const tag = paragraphBoundaryTag(blocks.find(block => block.from <= child.from && child.from < block.to));
		if (precedingTo !== null) {
			list.push({ prevTo: precedingTo, nextFrom: child.from, before: precedingTag, after: tag });
		}
		precedingTo = child.to;
		precedingTag = tag;
	}
	virtualBoundaryCache.set(virtualState, list);
	return list;
}

/** Direct children without a source separator still own a visual boundary. */
export function containerLayout(state: EditorState): ContainerLayout {
	const previous = cache.get(state);
	if (previous) return previous;
	const beforeRows = new Set<number>();
	const boundaries = new Map<number, { before: string; after: string }>();
	for (const card of quoteContainers(state)) {
		const content = projectQuoteContent(state, card.kind === 'callout' ? card.headerTo + 1 : card.from, card.to, card.depth);
		if (!content) continue;
		for (const vb of virtualBoundariesFor(content.state)) {
			const previousLine = state.doc.lineAt(content.toSource(vb.prevTo)).number;
			const nextLine = state.doc.lineAt(content.toSource(vb.nextFrom)).number;
			if (nextLine === previousLine + 1) {
				const row = state.doc.line(nextLine).from;
				beforeRows.add(row);
				boundaries.set(row, { before: vb.before, after: vb.after });
			}
		}
	}
	const result = { beforeRows, boundaries };
	cache.set(state, result);
	return result;
}
