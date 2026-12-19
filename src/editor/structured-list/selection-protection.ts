import {
	EditorSelection,
	EditorState,
	type Extension,
	type SelectionRange,
	Transaction,
} from '@codemirror/state';
import {
	compositionStarted,
	compositionStateField,
	excludedSelectionModeForTransaction,
	recognizedNormalSelectionTransaction,
	selectionHeadMovementBias,
	selectionModeAnnotation,
} from '../runtime/input-state.js';
import type { SourceRange, StructuredListRangeIndex } from './model.js';
import { paragraphNavigationAnnotation } from '../paragraph/edit-plan.js';
import {
	getStructuredListProjectionState,
	getStructuredListSelectionTransparentRanges,
} from './projection.js';

function sharedProtectedBoundary(
	rangeIndex: StructuredListRangeIndex,
	anchor: number,
	head: number,
): number | null {
	const anchorRange = rangeIndex.containing(anchor);
	const headRange = rangeIndex.containing(head);
	return anchorRange && headRange &&
		anchorRange.from === headRange.from && anchorRange.to === headRange.to
		? anchorRange.to
		: null;
}

function findStrictlyContaining(ranges: readonly SourceRange[], position: number): SourceRange | undefined {
	let low = 0, high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]!.from < position) low = mid + 1;
		else high = mid;
	}
	const candidate = low > 0 ? ranges[low - 1] : undefined;
	return candidate && candidate.from < position && position < candidate.to ? candidate : undefined;
}

function findHalfOpenContaining(ranges: readonly SourceRange[], position: number): SourceRange | undefined {
	let low = 0, high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]!.from <= position) low = mid + 1;
		else high = mid;
	}
	const candidate = low > 0 ? ranges[low - 1] : undefined;
	return candidate && candidate.from <= position && position < candidate.to ? candidate : undefined;
}

function findStartingAt(ranges: readonly SourceRange[], position: number): SourceRange | null {
	let low = 0, high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]!.from < position) low = mid + 1;
		else high = mid;
	}
	const candidate = ranges[low];
	return candidate && candidate.from === position ? candidate : null;
}

function hasEndingAt(ranges: readonly SourceRange[], position: number): boolean {
	let low = 0, high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]!.to < position) low = mid + 1;
		else high = mid;
	}
	return ranges[low]?.to === position;
}

function mappedEndpoint(
	rangeIndex: StructuredListRangeIndex,
	transparentRanges: readonly SourceRange[],
	position: number,
	bias: -1 | 1,
	gapBias: -1 | 1 = bias,
): number {
	const transparentRange = findStrictlyContaining(transparentRanges, position);
	if (transparentRange) bias = gapBias;
	const gapPosition = transparentRange
		? bias < 0 ? transparentRange.from : transparentRange.to
		: position;
	const startBoundary = bias === 1
		? findStartingAt(rangeIndex.protectedRanges, gapPosition)
		: null;
	if (startBoundary) return startBoundary.to;
	return rangeIndex.mapEndpoint(gapPosition, bias);
}

function mappedCaretEndpoint(
	rangeIndex: StructuredListRangeIndex,
	transparentRanges: readonly SourceRange[],
	position: number,
	bias: -1 | 1,
): number {
	const gap = findStrictlyContaining(transparentRanges, position);
	const gapPosition = gap ? bias < 0 ? gap.from : gap.to : position;
	const prefix = findHalfOpenContaining(rangeIndex.protectedRanges, gapPosition);
	return prefix?.to ?? gapPosition;
}

function pointerEndpoint(
	position: number,
	transparentRanges: readonly SourceRange[],
): { readonly assoc: -1 | 1; readonly position: number } | null {
	const range = findStrictlyContaining(transparentRanges, position);
	if (!range) return null;
	const leftDistance = position - range.from;
	const rightDistance = range.to - position;
	return leftDistance < rightDistance
		? { assoc: -1, position: range.from }
		: { assoc: 1, position: range.to };
}

export function normalizeStructuredListSelectionEndpoint(
	state: EditorState,
	position: number,
	bias: -1 | 1,
): number {
	const rangeIndex = getStructuredListProjectionState(state)?.rangeIndex;
	return rangeIndex
		? mappedEndpoint(
			rangeIndex,
			getStructuredListSelectionTransparentRanges(state),
			position,
			bias,
		)
		: position;
}

export function normalizeStructuredListCaretEndpoint(
	state: EditorState,
	position: number,
	bias: -1 | 1,
): number {
	const rangeIndex = getStructuredListProjectionState(state)?.rangeIndex;
	return rangeIndex
		? mappedCaretEndpoint(
			rangeIndex,
			getStructuredListSelectionTransparentRanges(state),
			position,
			bias,
		)
		: position;
}

function caretBias(transaction: Transaction, range: SelectionRange): -1 | 1 {
	if (!transaction.docChanged && transaction.annotation(selectionModeAnnotation) === 'normal' &&
		range.head !== transaction.startState.selection.main.head) {
		return range.head < transaction.startState.selection.main.head ? -1 : 1;
	}
	return range.assoc < 0 ? -1 : 1;
}

function preservedCursorSelection(
	range: SelectionRange,
	position: number,
	assoc: number = range.assoc,
): EditorSelection {
	return EditorSelection.create([EditorSelection.cursor(
		position,
		assoc,
		range.bidiLevel ?? undefined,
		range.goalColumn,
	)]);
}

function preservedRangeSelection(
	range: SelectionRange,
	anchor: number,
	head: number,
): EditorSelection {
	return EditorSelection.create([EditorSelection.range(
		anchor,
		head,
		range.goalColumn,
		range.bidiLevel ?? undefined,
	)]);
}

function pointerCaretEndpoint(transaction: Transaction, index: StructuredListRangeIndex, transparent: readonly SourceRange[]) {
	if (!transaction.isUserEvent('select.pointer')) return null;
	const head = transaction.newSelection.main.head;
	const prefix = findHalfOpenContaining(index.protectedRanges, head);
	return pointerEndpoint(prefix?.to ?? head,transparent) ?? (prefix ? {position:prefix.to,assoc:1 as const} : null);
}

function mappedCursorSelection(
	transaction: Transaction,
	range: SelectionRange,
	rangeIndex: StructuredListRangeIndex,
	transparentRanges: readonly SourceRange[],
): EditorSelection {
	const pointer = pointerCaretEndpoint(transaction,rangeIndex,transparentRanges);
	const bias = pointer?.assoc ?? caretBias(transaction, range);
	const requested = pointer?.position ?? range.head;
	const position = mappedCaretEndpoint(rangeIndex, transparentRanges, requested, bias);
	const visibleStart = hasEndingAt(rangeIndex.protectedRanges, position);
	const assoc = visibleStart ? 1 : position === range.head ? range.assoc : bias;
	return preservedCursorSelection(range, position, assoc);
}

function crossedPrefixHead(transaction: Transaction, index: StructuredListRangeIndex, head: number): number | null {
	if (selectionHeadMovementBias(transaction) !== -1 || transaction.annotation(paragraphNavigationAnnotation) === 'home') return null;
	const prefix = findHalfOpenContaining(index.protectedRanges, head);
	if (!prefix || transaction.startState.selection.main.head !== prefix.to) return null;
	return prefix.from === 0 ? prefix.to : transaction.state.doc.lineAt(prefix.from).from - 1;
}

function mappedSelection(transaction: Transaction): EditorSelection | null {
	const projection = getStructuredListProjectionState(transaction.state);
	if (!projection) return null;
	const rangeIndex = projection.rangeIndex;
	const transparentRanges = getStructuredListSelectionTransparentRanges(transaction.state);
	const range = transaction.newSelection.main;
	const { anchor, head } = range;
	if (anchor === head) {
		return mappedCursorSelection(transaction, range, rangeIndex, transparentRanges);
	}
	const sharedBoundary = sharedProtectedBoundary(rangeIndex, anchor, head);
	if (sharedBoundary !== null) {
		return preservedCursorSelection(range, sharedBoundary);
	}
	const direction = anchor < head ? 1 : -1;
	const mappedHead = mappedRangeHead(transaction, rangeIndex, transparentRanges, head, direction);
	return preservedRangeSelection(
		range,
		mappedEndpoint(rangeIndex, transparentRanges, anchor, direction),
		mappedHead,
	);
}

function mappedRangeHead(transaction: Transaction, index: StructuredListRangeIndex, transparent: readonly SourceRange[], head: number, direction: -1 | 1): number {
	const bias = direction === 1 ? -1 : 1;
	return crossedPrefixHead(transaction, index, head) ?? mappedEndpoint(index, transparent, head, bias,
		selectionHeadMovementBias(transaction) ?? bias);
}

function compositionActive(transaction: Transaction): boolean {
	return transaction.startState.field(compositionStateField) ||
		transaction.effects.some(effect => effect.is(compositionStarted));
}

function geometryExcluded(transaction: Transaction): boolean {
	const selection = transaction.newSelection;
	return selection.ranges.length !== 1 ||
		(!selection.main.empty &&
			selection.main.from === 0 &&
			selection.main.to === transaction.newDoc.length &&
			!transaction.isUserEvent('select.pointer'));
}

function selectionModeExcluded(transaction: Transaction): boolean {
	if (transaction.effects.length > 0) void transaction.state;
	return excludedSelectionModeForTransaction(transaction) !== null;
}

const listOrContainerStartPattern = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/u;

function isPlainMidLineNonListSelection(transaction: Transaction): boolean {
	if (transaction.docChanged || transaction.effects.length > 0) return false;
	const ranges = transaction.newSelection.ranges;
	if (ranges.length !== 1 || !ranges[0]!.empty) return false;
	const head = ranges[0]!.head;
	const line = transaction.newDoc.lineAt(head);
	return head > line.from && head < line.to &&
		line.text.trim().length > 0 &&
		!listOrContainerStartPattern.test(line.text);
}

function passesPreStateListSelectionGuards(
	transaction: Transaction,
	isLivePreview: (state: EditorState) => boolean,
): boolean {
	if (!recognizedNormalSelectionTransaction(transaction)) return false;
	if (!isLivePreview(transaction.startState)) return false;
	if (compositionActive(transaction) || geometryExcluded(transaction)) return false;
	return !isPlainMidLineNonListSelection(transaction);
}

function selectionFilter(
	transaction: Transaction,
	isLivePreview: (state: EditorState) => boolean,
) {
	if (!passesPreStateListSelectionGuards(transaction, isLivePreview)) return transaction;
	if (selectionModeExcluded(transaction)) return transaction;
	const selection = mappedSelection(transaction);
	return selection && !selection.eq(transaction.newSelection, true)
		? [transaction, { selection, sequential: true }] : transaction;
}

export interface SelectionProtectionOptions {
	readonly isLivePreview: (state: EditorState) => boolean;
}

export function createSelectionProtection(options: SelectionProtectionOptions): Extension {
	return EditorState.transactionFilter.of((transaction) =>
		selectionFilter(transaction, options.isLivePreview));
}
