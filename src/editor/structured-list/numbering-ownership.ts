import { EditorState, Prec, type ChangeSpec, type Extension, type Line, type Text, type Transaction } from '@codemirror/state';
import { compositionEnded, compositionStarted } from '../runtime/input-state.js';
import { getStructuredListNumberedPrefixes } from './projection.js';
import { numberingIntent, preservesListOwnership, type ExpectedNumber } from './numbering-intent.js';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';

const orderedMarkerPattern = /[0-9][.)]/u;
const blockAffectingChars = /[`~$<>]/u;
const nonPlainLineStart = /^(?:[ \t]{4,}|\t|[ \t]*(?:[#>*+\-=`~$<|[]|\d{1,9}[.)](?:[ \t]|$)))/u;
const unorderedOrTaskLinePrefix = /^((?:[ \t]*>[ \t]?)*[ \t]*[-+*][ \t]+(?:\[[ xX]\][ \t]+)?)/u;
const listMarkerCandidateStart = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/u;
const blockDelimiterLinePattern = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:`{3,}|~{3,}|\$\$|[-*_]{3,}[ \t]*$|=+[ \t]*$|-+[ \t]*$)/u;
const unsafeBodyOpenerPattern = /^(?:[ \t]{4,}|\t|[ \t]*(?:`{3,}|~{3,}|\$\$|<))/u;

function docMayContainOrderedMarker(doc: Text): boolean {
	const iter = doc.iter();
	let trailingDigit = false;
	while (!iter.next().done) {
		const chunk = iter.value;
		if (!chunk) continue;
		if (trailingDigit && (chunk[0] === '.' || chunk[0] === ')')) return true;
		if (orderedMarkerPattern.test(chunk)) return true;
		const last = chunk.charCodeAt(chunk.length - 1);
		trailingDigit = last >= 48 && last <= 57;
	}
	return false;
}

function changeCouldIntroduceOrderedList(transaction: Transaction): boolean {
	let possible = false;
	let delimiterTouched = false;
	transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (possible) return;
		const ins = inserted.toString();
		const oldSlice = fromA < toA ? transaction.startState.doc.sliceString(fromA, toA) : '';
		if (blockAffectingChars.test(ins) || blockAffectingChars.test(oldSlice)) delimiterTouched = true;
		const firstLine = transaction.newDoc.lineAt(fromB).number;
		const lastLine = transaction.newDoc.lineAt(toB).number;
		for (let n = firstLine; n <= lastLine; n++) {
			if (orderedMarkerPattern.test(transaction.newDoc.line(n).text)) {
				possible = true;
				return;
			}
		}
	});
	return possible || (delimiterTouched && docMayContainOrderedMarker(transaction.newDoc));
}

function captureNumbers(
	transaction: Transaction,
	previous: ReturnType<typeof getStructuredListNumberedPrefixes>,
): readonly ExpectedNumber[] {
	if (previous.length > 0 && !docMayContainOrderedMarker(transaction.newDoc)) return [];
	const stable = preservesNumberedOwnership(transaction, previous);
	const prefixes = stable ? previous.map(prefix => ({
		from: transaction.changes.mapPos(prefix.from, 1),
		to: transaction.changes.mapPos(prefix.to, 1),
	})) : getStructuredListNumberedPrefixes(transaction.state);
	if (prefixes.length === 0) return [];
	return prefixes.map(prefix => {
		const { from, to } = prefix;
		const text = transaction.newDoc.sliceString(from, to);
		const match = /^(.*?)(\d+)([.)][ \t])/u.exec(text)!;
		return { from, before: match[1]!, number: match[2]!, after: match[3]! };
	});
}

/** Plain body text cannot change a marker or open/close a Markdown container. */
function safeOrdinaryLine(line: Line): boolean {
	return line.text.trim().length > 0 && !nonPlainLineStart.test(line.text) && !blockAffectingChars.test(line.text);
}

function plainParagraph(before: Line, after: Line): boolean {
	return safeOrdinaryLine(before) && safeOrdinaryLine(after);
}

function paragraphSplit(transaction: Transaction, line: Line, from: number): boolean {
	const paragraph = getParagraphProjectionState(transaction.startState)?.authority.blocks.find(block =>
		block.kind === 'paragraph' && block.from === line.from && block.to === line.to);
	return paragraph !== undefined && from > line.from && safeOrdinaryLine(line);
}

function isCleanSingleLineSpan(
	transaction: Transaction,
	before: Line,
	after: Line,
	from: number,
	to: number,
	newTo: number,
	inserted: string,
): boolean {
	if (to > before.to || newTo > after.to || inserted.includes('\n') || blockAffectingChars.test(inserted)) return false;
	if (from >= to) return true;
	const oldRemoved = transaction.startState.doc.sliceString(from, to);
	return !oldRemoved.includes('\n') && !blockAffectingChars.test(oldRemoved);
}

function isSafeEditedListBody(oldBody: string, newBody: string): boolean {
	if (oldBody.trim().length === 0 || newBody.trim().length === 0) return false;
	return !unsafeBodyOpenerPattern.test(oldBody) && !unsafeBodyOpenerPattern.test(newBody);
}

function stableUnorderedListBody(before: Line, after: Line, from: number): boolean {
	const match = unorderedOrTaskLinePrefix.exec(before.text);
	if (!match) return false;
	const prefixText = match[1]!;
	if (from < before.from + prefixText.length || !after.text.startsWith(prefixText)) return false;
	return isSafeEditedListBody(before.text.slice(prefixText.length), after.text.slice(prefixText.length));
}

function isNonBlankNonMarkerPair(before: Line, after: Line): boolean {
	if (before.text.trim().length === 0 || after.text.trim().length === 0) return false;
	return !listMarkerCandidateStart.test(before.text) && !listMarkerCandidateStart.test(after.text);
}

function stableNonMarkerInteriorEdit(before: Line, after: Line, from: number): boolean {
	if (!isNonBlankNonMarkerPair(before, after)) return false;
	if (blockDelimiterLinePattern.test(before.text) || blockDelimiterLinePattern.test(after.text)) return false;
	const oldLead = /^[ \t>]*/u.exec(before.text)![0];
	const newLead = /^[ \t>]*/u.exec(after.text)![0];
	return from > before.from + oldLead.length && oldLead === newLead;
}

function stableSingleLineNonSplitEdit(
	transaction: Transaction,
	byLine: ReadonlyMap<number, { from: number; to: number }>,
	before: Line,
	after: Line,
	from: number,
): boolean {
	const prefix = byLine.get(before.from);
	if (prefix) return stableListBody(transaction, prefix.to, before, after, from);
	if (plainParagraph(before, after)) return true;
	return stableUnorderedListBody(before, after, from) || stableNonMarkerInteriorEdit(before, after, from);
}

function stableBodyChange(transaction: Transaction, byLine: ReadonlyMap<number, { from: number; to: number }>,
	from: number, to: number, newFrom: number, newTo: number, inserted: string): boolean {
	const before = transaction.startState.doc.lineAt(from);
	const after = transaction.newDoc.lineAt(newFrom);
	if (from === to && /^\n+$/u.test(inserted)) return paragraphSplit(transaction, before, from) &&
		splitStaysParagraph(transaction, after.number, transaction.newDoc.lineAt(newTo).number);
	if (!isCleanSingleLineSpan(transaction, before, after, from, to, newTo, inserted)) return false;
	if (!isSingleLineBlockStructureStable(transaction.startState.doc, transaction.newDoc, from, to, newFrom, newTo)) {
		return false;
	}
	return stableSingleLineNonSplitEdit(transaction, byLine, before, after, from);
}

function splitStaysParagraph(transaction: Transaction, first: number, last: number): boolean {
	for (let number = first; number <= last; number++) {
		const line = transaction.newDoc.line(number);
		if (line.text !== '' && !safeOrdinaryLine(line)) return false;
	}
	return true;
}

function stableListBody(transaction: Transaction, prefixEnd: number, before: Line, after: Line, from: number): boolean {
	if (from < prefixEnd) return false;
	const oldBody = transaction.startState.doc.sliceString(prefixEnd, before.to);
	const newBody = transaction.newDoc.sliceString(transaction.changes.mapPos(prefixEnd, -1), after.to);
	return isSafeEditedListBody(oldBody, newBody);
}

function hasDisallowedOwnershipEffects(transaction: Transaction): boolean {
	return transaction.effects.some(effect => !effect.is(compositionStarted) && !effect.is(compositionEnded));
}

function preservesNumberedOwnership(transaction: Transaction, prefixes: readonly { from: number; to: number }[]): boolean {
	if (hasDisallowedOwnershipEffects(transaction)) return false;
	if (validatedOpaqueReplacement(transaction)) return !prefixes.some(prefix => transaction.changes.touchesRange(prefix.from, prefix.to));
	const byLine = new Map(prefixes.map(prefix => [prefix.from, prefix]));
	let stable = true;
	transaction.changes.iterChanges((from, to, newFrom, newTo, inserted) => {
		if (!stable) return;
		stable = stableBodyChange(transaction, byLine, from, to, newFrom, newTo, inserted.toString());
	});
	return stable;
}

function validatedOpaqueReplacement(transaction: Transaction): boolean {
	const expected = transaction.annotation(preservesListOwnership);
	if (!expected) return false;
	let count = 0, matches = false;
	transaction.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
		count++;
		matches = from === expected.from && to === expected.to && inserted.toString() === expected.insert;
	});
	return count === 1 && matches;
}

function restoreNumbers(transaction: Transaction, expected: readonly ExpectedNumber[]): readonly ChangeSpec[] {
	return expected.flatMap(number => {
		const line = transaction.newDoc.lineAt(number.from);
		if (line.from !== number.from) return [];
		const text = transaction.newDoc.sliceString(number.from + number.before.length, line.to);
		const digits = /^\d+/u.exec(text)?.[0];
		if (!digits || digits === number.number ||
			transaction.newDoc.sliceString(number.from, number.from + number.before.length) !== number.before ||
			!text.slice(digits.length).startsWith(number.after)) return [];
		const from = number.from + number.before.length;
		return [{ from, to: from + digits.length, insert: number.number }];
	});
}

/** Preserve the editor's planned numbering while host filters process the same edit. */
export function createNumberingOwnership(isActive: (state: EditorState) => boolean): Extension {
	return [
		Prec.lowest(EditorState.transactionFilter.of(transaction => {
			if (!transaction.docChanged || !isActive(transaction.startState)) return transaction;
			const previous = getStructuredListNumberedPrefixes(transaction.startState);
			if (!previous.length && !changeCouldIntroduceOrderedList(transaction)) return transaction;
			// Reading transaction.state here would build every projection before CM
			// merges the intent, even when the host leaves the document untouched.
			const intent = numberingIntent.of(filtered => {
				// A filter can return a single replacement spec with the original
				// effects. CM skips effect mapping in that case.
				if (filtered && (filtered.changes === transaction.changes || filtered.newDoc.eq(transaction.newDoc))) return [];
				return captureNumbers(transaction, previous);
			});
			return [transaction, { effects: intent, sequential: true }];
		})),
		// Filters execute in reverse precedence. Effects map through every intervening edit.
		Prec.highest(EditorState.transactionFilter.of(transaction => {
			const intent = transaction.effects.find(effect => effect.is(numberingIntent));
			if (!intent) return transaction;
			const numbers = typeof intent.value === 'function' ? intent.value(transaction) : intent.value;
			if (!numbers.length) return transaction;
			const changes = restoreNumbers(transaction, numbers);
			return changes.length ? [transaction, { changes, sequential: true }] : transaction;
		})),
	];
}
