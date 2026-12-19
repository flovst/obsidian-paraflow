import { countColumn, EditorSelection, Facet, type EditorState, type SelectionRange, type Transaction } from '@codemirror/state';
import type { CodeBlock } from './source-scan.js';
import { containerBlockFrame } from '../callout/container-surface.js';
import { projectQuoteContent } from '../callout/projection.js';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { discoverCodeBlocks } from './model.js';
import {documentBodyStart,documentContentStart,isVirtualEdgeActive} from '../runtime/virtual-tail.js';
import {calloutGaps} from '../callout/gaps.js';
import {quoteContainers} from '../callout/presentation-model.js';

export const codeMarkersActive = Facet.define<boolean,boolean>({combine:values=>values.some(Boolean)});
import {codeDraftStart} from './draft-state.js';
export {codeDraftStart} from './draft-state.js';

/** Match the same container prefix used when the virtual code body materializes. */
export function codeContinuationPrefix(state: EditorState, block: CodeBlock): string {
	const text = state.doc.lineAt(block.closed ? block.barAt : block.from).text;
	return text.slice(0, text.search(/`{3,}|~{3,}/u)).replace(/(?:[-+*]|\d+[.)])[ \t]+$/u,
		marker => ' '.repeat(countColumn(marker, 4)));
}

const quoteLinePrefixPattern = /^(?:[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)*[ \t]*>/u;

/** Metadata navigation enters content after structural container prefixes. */
export function codeBodyStart(state: EditorState, block: CodeBlock): number {
	if (!block.lines.length) return state.doc.lineAt(block.from).to;
	const first = block.lines[0]!;
	if(first.contentFrom !== undefined)return first.contentFrom;
	if(!quoteLinePrefixPattern.test(state.doc.lineAt(block.from).text))return first.from;
	const frame = containerBlockFrame(state, first.from, first.to);
	return frame ? projectQuoteContent(state, first.from, first.to, frame.rails.cards.at(-1)!.depth)!.toSource(0) : first.from;
}

function findBlockContaining(blocks: readonly CodeBlock[], pos: number): CodeBlock | undefined {
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.from <= pos) lo = mid + 1;
		else hi = mid;
	}
	const block = lo > 0 ? blocks[lo - 1] : undefined;
	return block && pos <= block.to ? block : undefined;
}

/** Fences include their adjacent newline positions, but actual body blank rows remain editable. */
export function editableEndpoint(state: EditorState, blocks: readonly CodeBlock[], position: number, direction: number, range: SelectionRange): number {
	if(isVirtualEdgeActive(state)&&position===range.head)return position;
	if(!range.empty&&position===documentBodyStart(state)&&documentContentStart(state)>documentBodyStart(state))return position;
	const candidate = findBlockContaining(blocks, position);
	if (candidate && !candidate.indented && state.facet(codeDraftStart) !== candidate.from && (range.empty || range.from > candidate.from || range.to < candidate.to)) {
		const first = codeBodyStart(state, candidate), last = candidate.lines.at(-1)?.to ?? first;
		if (position >= candidate.from && position < first) {
			if (direction < 0 && candidate.from > 0) return editableEndpoint(state, blocks, candidate.from - 1, direction, range);
			return first;
		}
		if (position > last && position <= candidate.to) {
			if (direction > 0 && candidate.to < state.doc.length) return editableEndpoint(state, blocks, state.doc.lineAt(candidate.to).to + 1, direction, range);
			return last;
		}
	}
	const index=getParagraphProjectionState(state)?.rangeIndex;
	const normalized = direction && index ? index.normalize(position,direction<0?-1:1) : position;
	const inContainer = direction !== 0 && quoteLinePrefixPattern.test(state.doc.lineAt(normalized).text) &&
		quoteContainers(state).some(card => card.from <= normalized && normalized <= card.to);
	const gap = inContainer ? calloutGaps(state).find(gap => gap.from < normalized && normalized < gap.to) : undefined;
	return gap ? direction < 0 ? gap.from : gap.to : normalized;
}

function isLinePlainNonGapText(text: string): boolean {
	if (text.includes('```') || text.includes('~~~')) return false;
	const payload = quoteLinePrefixPattern.test(text)
		? text.replace(/^(?:[ \t]*>[ \t]?)+/u, '')
		: text;
	return /\S/u.test(payload);
}

function isSafeInteriorBodyPosition(doc: EditorState['doc'], block: CodeBlock, pos: number): boolean {
	return !block.indented &&
		block.closed &&
		block.lines.length > 0 &&
		pos >= block.lines[0]!.from &&
		pos <= block.lines.at(-1)!.to &&
		!quoteLinePrefixPattern.test(doc.lineAt(block.from).text);
}

function isSafeNonCodeSelectionMove(transaction: Transaction, blocks: readonly CodeBlock[]): boolean {
	if (transaction.effects.length > 0) return false;
	const sel = transaction.newSelection;
	if (sel.ranges.length !== 1 || !sel.main.empty) return false;
	const head = sel.main.head;
	const doc = transaction.startState.doc;
	const line = doc.lineAt(head);
	if (!isLinePlainNonGapText(line.text)) return false;
	const hit = findBlockContaining(blocks, head);
	return !hit || isSafeInteriorBodyPosition(doc, hit, head);
}

function isSafeNonCodeBackwardDelete(transaction: Transaction, blocks: readonly CodeBlock[]): boolean {
	const sel = transaction.newSelection;
	if (sel.ranges.length !== 1 || !sel.main.empty) return false;
	const head = sel.main.head;
	const newLine = transaction.newDoc.lineAt(head);
	if (!isLinePlainNonGapText(newLine.text)) return false;
	let safe = true;
	transaction.changes.iterChangedRanges((fromA, toA) => {
		if (!safe) return;
		const oldStart = transaction.startState.doc.lineAt(fromA);
		if (toA > oldStart.to) { safe = false; return; }
		let lo = 0, hi = blocks.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (blocks[mid]!.to + 1 < fromA) lo = mid + 1;
			else hi = mid;
		}
		for (let i = lo; i < blocks.length && blocks[i]!.from - 1 <= toA; i++) {
			const block = blocks[i]!;
			if (block.indented) continue;
			if (isSafeInteriorBodyPosition(transaction.startState.doc, block, fromA) && toA <= block.lines.at(-1)!.to) {
				continue;
			}
			safe = false;
			return;
		}
	});
	return safe;
}

export function codeEditableSelection(transaction: Transaction, blocks: readonly CodeBlock[], activating = false): EditorSelection | null {
	if ((!transaction.selection && !activating) || (transaction.docChanged && !transaction.isUserEvent('delete.backward'))) return null;
	if (!activating) {
		if (!transaction.docChanged && isSafeNonCodeSelectionMove(transaction, blocks)) return null;
		if (transaction.docChanged && isSafeNonCodeBackwardDelete(transaction, blocks)) return null;
	}
	if (transaction.docChanged) {
		blocks = discoverCodeBlocks(transaction.state);
	}
	const keyboard = (transaction.isUserEvent('select') && !transaction.isUserEvent('select.pointer')) || transaction.isUserEvent('move.character') || transaction.isUserEvent('move.line');
	const previous = transaction.startState.selection.ranges;
	let changed = false;
	const ranges = transaction.newSelection.ranges.map((range, index) => {
		const direction = keyboard ? Math.sign(range.head - (previous[index] ?? transaction.startState.selection.main).head) : 0;
		const head = editableEndpoint(transaction.state, blocks, range.head, direction, range);
		const anchor = range.empty ? head : editableEndpoint(transaction.state, blocks, range.anchor, 0, range);
		if (anchor === range.anchor && head === range.head) return range;
		changed = true;
		return anchor === head
			? EditorSelection.cursor(head, range.assoc, range.bidiLevel ?? undefined, range.goalColumn)
			: EditorSelection.range(anchor, head, range.goalColumn, range.bidiLevel ?? undefined);
	});
	return changed ? EditorSelection.create(ranges, transaction.newSelection.mainIndex) : null;
}
