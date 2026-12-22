import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { quoteContainers } from './presentation-model.js';
import { projectQuoteContent } from './projection.js';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { paragraphBoundaryTag } from '../paragraph/model.js';
import type { ProjectionEntry } from '../structured-list/projection.js';
import { bodyListEntries } from './list-presentation.js';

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

function listVisualEnd(
	virtualState: EditorState,
	entries: readonly ProjectionEntry[],
	from: number,
	to: number,
): number {
	let end = to;
	for (const entry of entries) {
		if (entry.prefix.from < from || entry.prefix.from >= to) continue;
		for (const line of entry.ownedLines) {
			if (line.kind !== 'blank' && line.range.to > end) end = line.range.to;
		}
		for (const run of entry.blankRuns ?? []) {
			let afterBody = 0;
			for (let i = 0; i < run.rows.length; i++) if (run.rows[i]!.kind === 'editable') afterBody = i + 1;
			if (run.rows.slice(afterBody).some(row => row.kind === 'gap-head')) continue;
			const lastRow = run.rows.at(-1);
			if (lastRow) end = Math.max(end, virtualState.doc.lineAt(lastRow.at).to);
		}
	}
	return end;
}

function virtualBoundariesFor(virtualState: EditorState): readonly VirtualBoundary[] {
	const cached = virtualBoundaryCache.get(virtualState);
	if (cached) return cached;
	const list: VirtualBoundary[] = [];
	let precedingTo: number | null = null;
	let precedingTag = '';
	const blocks = getParagraphProjectionState(virtualState)!.authority.blocks;
	let entries: readonly ProjectionEntry[] | undefined;
	for (let child = syntaxTree(virtualState).topNode.firstChild; child; child = child.nextSibling) {
		const tag = paragraphBoundaryTag(blocks.find(block => block.from <= child.from && child.from < block.to));
		if (precedingTo !== null) {
			list.push({ prevTo: precedingTo, nextFrom: child.from, before: precedingTag, after: tag });
		}
		precedingTo = child.name === 'BulletList' || child.name === 'OrderedList'
			? listVisualEnd(virtualState, entries ??= bodyListEntries(virtualState), child.from, child.to)
			: child.to;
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
		for (const vb of content.outline?.boundaries ?? virtualBoundariesFor(content.state)) {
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
