import { EditorState, type ChangeSpec, type Extension, type Text, Transaction } from '@codemirror/state';
import {
	classifyCurrentSelectionMode,
	compositionStarted,
	excludedSelectionModeForTransaction,
	requireCompositionState,
} from '../runtime/input-state.js';
import { prefixPolicy } from './prefix.js';
import { discoverListItem } from './syntax.js';
import { structuralEditAnnotation } from './edit-plan.js';
import { hasProjectedTopLevelMarkerLine, projectedQuoteMarkerOffset } from './projection.js';

interface ChangedMarkerLine { readonly number: number; readonly offset: number }

const candidateListLinePattern = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]/u;

function provenMarkerOffset(state: EditorState, position: number): number | null {
	const line = state.doc.lineAt(position);
	if (!candidateListLinePattern.test(line.text)) return null;
	if (hasProjectedTopLevelMarkerLine(state, line.from)) return 0;
	const owner = discoverListItem(state, position);
	if (owner && state.doc.lineAt(owner.markerLine.from).number === line.number &&
		/^[ \t]*$/u.test(state.sliceDoc(line.from, owner.markerLine.from))) return 0;
	return projectedQuoteMarkerOffset(state, position);
}

function changedMarkerLines(transaction: Transaction): readonly ChangedMarkerLine[] {
	const lines = new Map<number, number>();
	transaction.changes.iterChangedRanges((from, _to, newFrom) => {
		const offset = provenMarkerOffset(transaction.startState, from);
		if (offset === null) return;
		const newLine = transaction.newDoc.lineAt(newFrom);
		lines.set(newLine.number, offset);
	});
	return [...lines].map(([number, offset]) => ({ number, offset }));
}

function needsSentinel(body: string): boolean {
	const leading = /^[ \t]*/u.exec(body)![0];
	return leading.includes('\t') || leading.length >= 4;
}

function sentinelChange(at: number, present: boolean, required: boolean): ChangeSpec | null {
	if (present === required) return null;
	return present ? { from: at, to: at + 1, insert: '' } : { from: at, insert: '\u200b' };
}

function markerSentinelChange(doc: Text, { number, offset }: ChangedMarkerLine): ChangeSpec | null {
	const line = doc.line(number);
	const prefix = prefixPolicy.parse(line.text.slice(offset), line.from + offset);
	if (!prefix) return null;
	const at = prefix.taskToken?.to ?? prefix.outerMarker.to;
	const hasSentinel = doc.sliceString(at, at + 1) === '\u200b';
	const body = doc.sliceString(at + (hasSentinel ? 1 : 0), line.to);
	const required = needsSentinel(body);
	return sentinelChange(at, hasSentinel, required);
}

/** Maintain only changed, proven marker bodies in the same input transaction. */
function isBodyEdit(transaction: Transaction): boolean {
	return transaction.isUserEvent('input') || transaction.isUserEvent('delete') ||
		transaction.annotation(structuralEditAnnotation) !== undefined;
}

function startsComposition(transaction: Transaction): boolean {
	return transaction.effects.some(effect => effect.is(compositionStarted));
}

function normalOwner(transaction: Transaction): boolean {
	if (requireCompositionState(transaction.startState) || startsComposition(transaction)) return false;
	const mode = classifyCurrentSelectionMode(transaction.startState);
	if (mode !== 'caret' && mode !== 'continuous') return false;
	return excludedSelectionModeForTransaction(transaction) === null;
}

function eligiblePreStateEdit(transaction: Transaction, isActive: (state: EditorState) => boolean): boolean {
	if (!transaction.docChanged || !isBodyEdit(transaction)) return false;
	return isActive(transaction.startState) &&
		!requireCompositionState(transaction.startState) &&
		!startsComposition(transaction);
}

function collectSentinelChanges(doc: Text, markerLines: readonly ChangedMarkerLine[]): readonly ChangeSpec[] {
	return markerLines.flatMap(line => {
		const change = markerSentinelChange(doc, line);
		return change ? [change] : [];
	});
}

export function createListBodyPrefixMaintenance(isActive: (state: EditorState) => boolean): Extension {
	return EditorState.transactionFilter.of(transaction => {
		if (!eligiblePreStateEdit(transaction, isActive)) return transaction;
		const markerLines = changedMarkerLines(transaction);
		if (markerLines.length === 0) return transaction;
		const changes = collectSentinelChanges(transaction.newDoc, markerLines);
		return changes.length > 0 && normalOwner(transaction)
			? [transaction, { changes, sequential: true }]
			: transaction;
	});
}
