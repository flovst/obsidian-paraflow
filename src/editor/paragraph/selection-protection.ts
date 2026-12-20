import {
	EditorSelection,
	EditorState,
	Transaction,
	type Extension,
	type SelectionRange,
} from '@codemirror/state';
import {
	compositionStarted,
	compositionStateField,
	excludedSelectionModeForTransaction,
	recognizedNormalSelectionTransaction,
	requireCompositionState,
	selectionHeadMovementBias,
	selectionModeAnnotation,
} from '../runtime/input-state.js';
import type { ParagraphRangeIndex } from './projection.js';
import {
	getParagraphProjectionState,
	requireParagraphProjectionState,
} from './projection.js';
import {
	normalizeStructuredListCaretEndpoint,
	normalizeStructuredListSelectionEndpoint,
} from '../structured-list/selection-protection.js';
import { getStructuredListSelectionTransparentRanges } from '../structured-list/projection.js';
import { normalizeHeadingSelectionEndpoint } from './heading-projection.js';
import { editableEndpoint, codeMarkersActive } from '../code-blocks/editable-boundaries.js';
import { discoverCodeBlocks } from '../code-blocks/model.js';
import { creationHistory } from '../runtime/creation-history.js';
import {documentBodyStart,documentContentStart,isVirtualEdgeActive} from '../runtime/virtual-tail.js';
import {discoverMath} from '../math/syntax.js';
import { mathEditingActivation } from '../math/activation.js';
import {clampMathBody, projectMathSource} from '../math/source.js';
import { normalizeContainerBodyEndpoint } from '../runtime/container-body-boundaries.js';
import { paragraphNavigationAnnotation } from './edit-plan.js';

export interface ParagraphSelectionProtectionOptions {
	readonly isLivePreview: (state: EditorState) => boolean;
	readonly isSurfaceState?: (state: EditorState) => boolean;
}

function exactWholeDocument(state: EditorState): boolean {
	const selection = state.selection;
	return selection.ranges.length === 1 && !selection.main.empty &&
		selection.main.from === 0 && selection.main.to === state.doc.length;
}

function resultCompositionActive(transaction: Transaction): boolean {
	const runtime = transaction.state.field(
		// The result state may intentionally remove the runtime in the same reconfiguration.
		compositionStateField,
		false,
	);
	return runtime ?? false;
}

function endpointBias(transaction: Transaction, range: SelectionRange): -1 | 1 {
	const event = transaction.annotation(Transaction.userEvent);
	if (!range.empty) return range.anchor < range.head ? 1 : -1;
	const movement = event === 'move.character' || event === 'move.line' || event === 'select' ||
		(!transaction.docChanged && !transaction.isUserEvent('select.pointer') &&
			transaction.annotation(selectionModeAnnotation) === 'normal');
	if (movement && range.head !== transaction.startState.selection.main.head) {
		return range.head < transaction.startState.selection.main.head ? -1 : 1;
	}
	return range.assoc < 0 ? -1 : 1;
}

function recognizedParagraphSelectionTransaction(transaction: Transaction): boolean {
	const event = transaction.annotation(Transaction.userEvent);
	return recognizedNormalSelectionTransaction(transaction) ||
		event === 'move.character' || event === 'move.line';
}

function pointerEndpoint(
	position: number,
	index: ParagraphRangeIndex,
	listGaps: readonly { readonly from: number; readonly to: number }[],
	bodyStart: number,
): {
	readonly assoc: -1 | 1;
	readonly position: number;
} {
	const leadingGap = position === bodyStart && !index.editableAnchors.includes(bodyStart)
		? index.gaps.find((gap) => gap.from === bodyStart)
		: undefined;
	if (leadingGap) return { assoc: 1, position: leadingGap.to };
	const gap = index.containingGap(position) ?? listGaps.find((candidate) =>
		candidate.from < position && position < candidate.to);
	if (!gap) return { assoc: 1, position };
	const leftDistance = position - gap.from;
	const rightDistance = gap.to - position;
	return leftDistance < rightDistance
		? { assoc: -1, position: gap.from }
		: { assoc: 1, position: gap.to };
}

function normalizedGapEndpoint(
	position: number,
	bias: -1 | 1,
	index: ParagraphRangeIndex,
	listGaps: readonly { readonly from: number; readonly to: number }[],
): number {
	const paragraphPosition = index.normalize(position, bias);
	if (paragraphPosition !== position) return paragraphPosition;
	const gap = listGaps.find((candidate) =>
		candidate.from < position && position < candidate.to);
	if (!gap) return position;
	return bias < 0 ? gap.from : gap.to;
}

function cursorSelection(
	range: SelectionRange,
	position: number,
	assoc: -1 | 1,
): EditorSelection {
	return EditorSelection.create([EditorSelection.cursor(
		position,
		assoc,
		range.bidiLevel ?? undefined,
		range.goalColumn,
	)]);
}

function normalizeBlockEndpoint(
	state: EditorState,
	position: number,
	bias: -1 | 1,
	endpoint: 'cursor' | 'range',
	leaveHeadingPrefix = false,
	moveContainerBody = true,
	preserveEofAnchor = false,
): { readonly assoc: -1 | 1; readonly position: number } {
	if (moveContainerBody) position = normalizeContainerBodyEndpoint(state, position, bias);
	const codePosition=endpoint==='cursor'&&state.facet(codeMarkersActive)
		? editableEndpoint(state,discoverCodeBlocks(state),position,bias,EditorSelection.cursor(position)) : position;
	const headingPosition = normalizeHeadingSelectionEndpoint(state, codePosition, bias,leaveHeadingPrefix);
	const gapPosition=getParagraphProjectionState(state)?.rangeIndex.normalize(headingPosition,bias)??headingPosition;
	const bodyPosition=endpoint==='cursor'&&state.facet(codeMarkersActive)
		? editableEndpoint(state,discoverCodeBlocks(state),gapPosition,bias,EditorSelection.cursor(gapPosition)):gapPosition;
	const math = endpoint === 'cursor' && state.facet(mathEditingActivation).some(active => active(state)) ? discoverMath(state).find(item =>
		item.display && item.from <= bodyPosition && bodyPosition <= item.to) : null;
	const mathPosition = math ? clampMathBody(projectMathSource(state, math), bodyPosition) : bodyPosition;
	const listPosition = endpoint === 'cursor'
		? normalizeStructuredListCaretEndpoint(state, mathPosition, bias)
		: normalizeStructuredListSelectionEndpoint(state, mathPosition, bias, preserveEofAnchor);
	return {
		assoc: headingPosition !== position || listPosition > headingPosition ? 1 : bias,
		position: listPosition,
	};
}

function rangeSelection(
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

/** Resolve an owner-proven block exit through the same gap and hidden-prefix policy. */
export function normalizeParagraphSelectionEndpoint(
	state: EditorState,
	position: number,
	bias: -1 | 1,
	endpoint: 'cursor' | 'range' = 'cursor',
	moveContainerBody = true,
): number {
	const projection = getParagraphProjectionState(state);
	if (!projection) return position;
	const mapped = normalizedGapEndpoint(position, bias, projection.rangeIndex,
		getStructuredListSelectionTransparentRanges(state));
	return normalizeBlockEndpoint(state, mapped, bias, endpoint, false, moveContainerBody).position;
}

function normalizedSelection(transaction: Transaction): EditorSelection | null {
	const projection = getParagraphProjectionState(transaction.state);
	if (!projection) return null;
	const index = projection.rangeIndex;
	const listGaps = getStructuredListSelectionTransparentRanges(transaction.state);
	const range = transaction.newSelection.main;
	const pointer = transaction.isUserEvent('select.pointer');
	// A programmatic destination has no travel direction, unlike an arrow key.
	const absolute = transaction.annotation(Transaction.userEvent) === 'select';
	const moveContainerBody = !transaction.docChanged && range.empty &&
		(pointer || range.head !== transaction.startState.selection.main.head);
	const leaveHeadingPrefix=!pointer&&!transaction.docChanged&&range.head<transaction.startState.selection.main.head&&
		(transaction.isUserEvent('select')||transaction.isUserEvent('move.character'));
	if (range.empty) {
		const gap = index.containingGap(range.head) ?? listGaps.find((candidate) =>
			candidate.from < range.head && range.head < candidate.to);
		const bias = absolute && normalizeContainerBodyEndpoint(transaction.state, range.head, 1) !== range.head
			? 1 : endpointBias(transaction, range);
		const directBlock = normalizeBlockEndpoint(
			transaction.state,
			range.head,
			bias,
			'cursor',
			leaveHeadingPrefix,
			moveContainerBody,
		);
		const bodyStart = documentBodyStart(transaction.state);
		const onLeadingGapHead = pointer && range.head === bodyStart && !index.editableAnchors.includes(bodyStart) &&
			index.gaps.some((candidate) => candidate.from === bodyStart);
		if (!gap && !onLeadingGapHead && directBlock.position === range.head) return null;
		const mapped = pointer
			? pointerEndpoint(range.head, index, listGaps, bodyStart)
			: {
				assoc: bias,
				position: index.normalize(range.head, bias),
			};
		const block = normalizeBlockEndpoint(
			transaction.state,
			mapped.position,
			mapped.assoc,
			'cursor',
			leaveHeadingPrefix,
			moveContainerBody,
		);
		return cursorSelection(range, block.position, block.assoc);
	}
	const direction = range.anchor < range.head ? 1 : -1;
	const headBias = direction === 1 ? -1 : 1;
	const gapBias = transaction.annotation(paragraphNavigationAnnotation) === 'home'
		? 1
		: selectionHeadMovementBias(transaction) ?? headBias;
	const headPosition = normalizedGapEndpoint(range.head, gapBias, index, listGaps);
	const anchor = normalizeBlockEndpoint(
		transaction.state,
		normalizedGapEndpoint(range.anchor, direction, index, listGaps),
		direction,
		'range',
		false,
		false,
		range.anchor === transaction.newDoc.length,
	);
	const head = normalizeBlockEndpoint(
		transaction.state,
		headPosition,
		headPosition === range.head ? headBias : gapBias,
		'range',
		false,
		false,
	);
	if (anchor.position === range.anchor && head.position === range.head) return null;
	return rangeSelection(range, anchor.position, head.position);
}

function startsCompositionInTransaction(transaction: Transaction): boolean {
	return transaction.effects.some(effect => effect.is(compositionStarted));
}

function isCreatedCodeBodyEdit(transaction: Transaction): boolean {
	if (!transaction.docChanged || transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) return false;
	return transaction.effects.some(effect =>
		effect.is(creationHistory) && effect.value.owner === 'code' && effect.value.created);
}

const structuredOrPrefixStartPattern = /^(?:[ \t>]|#{1,6}[ \t]|(?:[-+*]|\d{1,9}[.)])[ \t]|=+|-+|<)/u;

function isPlainMidLineSelectionTx(transaction: Transaction): boolean {
	if (transaction.docChanged || transaction.effects.length > 0) return false;
	const range = transaction.newSelection.main;
	if (!range.empty || range.head <= 0 || range.head >= transaction.newDoc.length) return false;
	const line = transaction.newDoc.lineAt(range.head);
	if (range.head <= line.from || range.head >= line.to || line.text.trim().length === 0) return false;
	if (structuredOrPrefixStartPattern.test(line.text)) return false;
	return line.number === transaction.newDoc.lines ||
		!/^[ \t]{0,3}(?:=+|-+)[ \t\r]*$/u.test(transaction.newDoc.line(line.number + 1).text);
}

function passesPreStateSelectionGuards(
	transaction: Transaction,
	options: ParagraphSelectionProtectionOptions,
): boolean {
	if (transaction.newSelection.ranges.length !== 1 || isCreatedCodeBodyEdit(transaction)) return false;
	if (!options.isLivePreview(transaction.startState)) return false;
	if (options.isSurfaceState && !options.isSurfaceState(transaction.startState)) return false;
	if (requireCompositionState(transaction.startState) || startsCompositionInTransaction(transaction)) return false;
	if (isPlainMidLineSelectionTx(transaction)) return false;
	if (excludedSelectionModeForTransaction(transaction) !== null) return false;
	return recognizedParagraphSelectionTransaction(transaction);
}

function isOwnedLeadingSeparatorRange(state: EditorState, transaction: Transaction): boolean {
	if (transaction.newSelection.main.empty) return false;
	const bodyStart = documentBodyStart(state);
	return transaction.newSelection.main.head === bodyStart && documentContentStart(state) > bodyStart;
}

function filterSelection(
	transaction: Transaction,
	options: ParagraphSelectionProtectionOptions,
) {
	if (!passesPreStateSelectionGuards(transaction, options)) return transaction;
	if (isVirtualEdgeActive(transaction.state) || !options.isLivePreview(transaction.state)) return transaction;
	if (resultCompositionActive(transaction) || exactWholeDocument(transaction.state)) return transaction;
	// The root edge extender owns a selected leading separator endpoint too.
	if (isOwnedLeadingSeparatorRange(transaction.state, transaction)) return transaction;
	requireParagraphProjectionState(transaction.startState);
	const selection = normalizedSelection(transaction);
	return selection ? [transaction, { selection, sequential: true }] : transaction;
}

export function createParagraphSelectionProtection(
	options: ParagraphSelectionProtectionOptions,
): Extension {
	return EditorState.transactionFilter.of((transaction) => filterSelection(transaction, options));
}
