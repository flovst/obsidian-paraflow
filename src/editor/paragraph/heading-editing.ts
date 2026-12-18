import { EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import { keymap, EditorView } from '@codemirror/view';
import { createHeadingProjection, getHeadingProjectionState, normalizeHeadingSelectionEndpoint } from './heading-projection.js';
import { isPotentialSetextUnderlineText } from './setext.js';
import { planHeadingBackspace, planHeadingEnter } from './operations.js';
import { dispatchParagraphEditPlan } from './edit-plan.js';
import { classifyCurrentSelectionMode, compositionStarted, excludedSelectionModeForTransaction, requireCompositionState, recognizedNormalSelectionTransaction } from '../runtime/input-state.js';
import { isVirtualEdgeActive } from '../runtime/virtual-tail.js';

function lineMayInvolveHeadingEndpoint(doc: EditorState['doc'], position: number): boolean {
	const line = doc.lineAt(position);
	if (line.text.includes('#') || isPotentialSetextUnderlineText(line.text)) return true;
	if (line.number > 1 && isPotentialSetextUnderlineText(doc.line(line.number - 1).text)) return true;
	return line.number < doc.lines && isPotentialSetextUnderlineText(doc.line(line.number + 1).text);
}

/** Heading ownership is independent of ordinary paragraph editing. */
export function createHeadingEditing(isActive: (view: EditorView) => boolean, isStateActive: (state: EditorState) => boolean): Extension {
	return [createHeadingProjection(isActive, isStateActive),
		EditorView.editorAttributes.of(view => ({ class: isActive(view) ? 'paraflow-headings-active' : '' })),
		Prec.highest(keymap.of(['Enter', 'Shift-Enter', 'Backspace'].map(key => ({ key, run: (view: EditorView) => {
			if (!isActive(view) || view.composing || requireCompositionState(view.state)) return false;
			if (!view.state.selection.main.empty || view.state.selection.ranges.length !== 1) return false;
			if (!lineMayInvolveHeadingEndpoint(view.state.doc, view.state.selection.main.head)) return false;
			if (classifyCurrentSelectionMode(view.state) !== 'caret') return false;
			const plan = key === 'Backspace' ? planHeadingBackspace(view.state) : planHeadingEnter(view.state, key === 'Enter' ? 'enter' : 'shift-enter');
			if (!plan) return false;
			dispatchParagraphEditPlan(view, plan, plan.operation);
			return true;
		} })))),
		EditorState.transactionFilter.of(transaction => {
			if (!transaction.selection || transaction.docChanged ||
				!recognizedNormalSelectionTransaction(transaction) || transaction.newSelection.ranges.length !== 1 ||
				!isStateActive(transaction.startState) ||
				requireCompositionState(transaction.startState) ||
				transaction.effects.some(effect => effect.is(compositionStarted))) return transaction;
			const range = transaction.newSelection.main;
			if (!range.empty && range.from === 0 && range.to === transaction.newDoc.length) return transaction;
			if (transaction.effects.length === 0 && range.empty &&
				!lineMayInvolveHeadingEndpoint(transaction.newDoc, range.head) &&
				!lineMayInvolveHeadingEndpoint(transaction.startState.doc, transaction.startState.selection.main.head)) {
				return transaction;
			}
			if (excludedSelectionModeForTransaction(transaction) !== null) return transaction;
			if (isVirtualEdgeActive(transaction.state)) return transaction;
			const previous = transaction.startState.selection.main;
			const bias = range.head < previous.head ? -1 : 1;
			const leavingStart = range.empty && previous.empty && !transaction.isUserEvent('select.pointer') && bias < 0 &&
				getHeadingProjectionState(transaction.startState)?.headings.some(heading => heading.contentFrom === previous.head);
			const head = normalizeHeadingSelectionEndpoint(transaction.state, range.head, bias, leavingStart);
			const anchor = range.empty ? head : normalizeHeadingSelectionEndpoint(transaction.state, range.anchor, range.anchor < range.head ? 1 : -1);
			if (head === range.head && anchor === range.anchor) return transaction;
			return [transaction, { selection: EditorSelection.create([range.empty ? EditorSelection.cursor(head, bias)
				: EditorSelection.range(anchor, head, range.goalColumn, range.bidiLevel ?? undefined)]), sequential: true }];
		})];
}
