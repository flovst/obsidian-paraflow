import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { classifyCurrentSelectionMode, compositionStateField, selectionModeAnnotation } from '../runtime/input-state.js';
import { adjacentBlock, blockContinuationPrefix } from '../runtime/block-body.js';
import { codeBlockEdit, discoverCodeBlocks } from './model.js';
import { codeMarkersActive } from './editable-boundaries.js';

const BLANK_OR_QUOTE_GAP = /^[ \t>\r\n]*$/u;

export function deleteAdjacentCode(view: EditorView, forward: boolean): boolean {
	const state = view.state, selection = state.selection;
	if (!state.facet(codeMarkersActive) || state.readOnly || view.composing || state.field(compositionStateField, false) ||
		classifyCurrentSelectionMode(state) !== 'caret' || selection.ranges.length !== 1 || !selection.main.empty) return false;
	const head = selection.main.head;
	const headLine = state.doc.lineAt(head);
	if (forward) {
		if (head < headLine.to) return false;
	} else {
		const beforeCaret = state.sliceDoc(headLine.from, head);
		if (!/^[ \t>]*$/u.test(beforeCaret) &&
			!/^(?:[ \t]*>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?[ \t]*$/u.test(beforeCaret)) {
			return false;
		}
	}
	const discovered = discoverCodeBlocks(state);
	if (!discovered.length) return false;
	if (forward) {
		const nextClosed = discovered.find(b => b.closed && !b.indented && b.from > head);
		if (!nextClosed) return false;
		const nextFenceLineFrom = state.doc.lineAt(nextClosed.from).from;
		if (!BLANK_OR_QUOTE_GAP.test(state.sliceDoc(head, Math.min(nextFenceLineFrom, head + 128))) ||
			(nextFenceLineFrom - head > 128 && !BLANK_OR_QUOTE_GAP.test(state.sliceDoc(head, nextFenceLineFrom)))) {
			return false;
		}
	} else {
		let prevClosed: (typeof discovered)[number] | undefined;
		for (let i = discovered.length - 1; i >= 0; i--) {
			const b = discovered[i]!;
			if (b.closed && !b.indented && b.to < head) { prevClosed = b; break; }
		}
		if (!prevClosed) return false;
		if (!BLANK_OR_QUOTE_GAP.test(state.sliceDoc(Math.max(prevClosed.to, headLine.from - 128), headLine.from)) ||
			(headLine.from - prevClosed.to > 128 && !BLANK_OR_QUOTE_GAP.test(state.sliceDoc(prevClosed.to, headLine.from)))) {
			return false;
		}
	}
	const blocks = discovered.filter(block => block.closed && !block.indented).map(block => {
		const opening = state.doc.lineAt(block.from);
		return { ...block, from: opening.from + opening.text.search(/`{3,}|~{3,}/u) };
	});
	const adjacent = adjacentBlock(state, blocks, forward);
	if (!adjacent) return false;
	const { block, current, next } = adjacent;
	const annotations = [codeBlockEdit.of(true), isolateHistory.of('full'), selectionModeAnnotation.of('normal')];
	if (forward) view.dispatch({ changes: { from: head, to: next?.from ?? block.to }, selection: { anchor: head },
		userEvent: 'delete.code-forward', annotations });
	else {
		const bodyTo = block.lines.at(-1)?.to ?? state.doc.lineAt(block.from).to;
		const prefix = block.lines.length ? '' : '\n' + blockContinuationPrefix(state, block.from);
		view.dispatch({ changes: [{ from: bodyTo, insert: prefix + state.sliceDoc(current.from, current.to) }, { from: block.to, to: current.to }],
			selection: { anchor: bodyTo + prefix.length }, userEvent: 'delete.code-backward', annotations });
	}
	return true;
}
