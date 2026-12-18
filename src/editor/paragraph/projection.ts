import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import {
	Facet,
	MapMode,
	RangeSet,
	RangeValue,
	StateField,
	type EditorState,
	type Extension,
	type Range,
	type Transaction,
} from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type { Tree } from '@lezer/common';
import { createEmptyBodies, emptyBodies } from '../runtime/empty-body-state.js';
import { compositionEnded, compositionStarted } from '../runtime/input-state.js';
import { codeDraft } from '../code-blocks/draft-state.js';
import { acceptedMath } from '../math/syntax.js';
import { pendingMathRanges } from '../math/candidate-ranges.js';
import { isNumberingIntentEffect } from '../structured-list/numbering-intent.js';
import type {
	ParagraphAuthority,
	ParagraphBlock,
	ParagraphEndpointIndex,
	ParagraphGap,
	ParagraphPhysicalRow,
	ParagraphRun,
	TopLevelBlockBoundary,
} from './model.js';
import { capabilitiesForTopLevelBlock, createParagraphEndpointIndex, paragraphGapTags } from './model.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';
import {
	recordPartialConfirmedTo,
	shouldDeferViewportBackgroundTick,
	viewportParseBudgetExtension,
} from './viewport-parse-budget.js';
import {
	confirmedSyntaxEnd,
	discoverParagraphAuthority,
	discoverParagraphAuthorityWithin,
	hypermdBlockRangesAround,
	retainParagraphAuthority,
	type ParagraphAuthoritySlice,
} from './syntax.js';

export interface ParagraphRangeIndex {
	readonly gaps: readonly ParagraphGap[];
	readonly editableAnchors: readonly number[];
	containingGap(position: number): ParagraphGap | null;
	mapEndpoint(position: number, bias: -1 | 1): number;
	normalize(position: number, bias: -1 | 1): number;
}

export interface ParagraphProjectionState {
	readonly authority: ParagraphAuthority;
	readonly decorations: DecorationSet;
	readonly atomicRanges: RangeSet<RangeValue>;
	readonly rangeIndex: ParagraphRangeIndex;
}

export interface ParagraphProjectionOptions {
	readonly isActive?: (view: EditorView) => boolean;
}

export type ParagraphProjectionWork =
	| 'analyze-full'
	| 'analyze-envelope'
	| 'build-entry'
	| 'map-entry';

interface ChangedSpan {
	readonly oldRange: ParagraphGap;
	readonly newRange: ParagraphGap;
}

interface ProjectionSyntaxAuthority {
	readonly complete: boolean;
	readonly documentLength: number;
	readonly parsedTo: number;
	readonly tree: Tree | null;
}

interface ParagraphProjectionEntry {
	readonly run: ParagraphRun;
	readonly envelope: ParagraphGap;
	readonly decorationValues: readonly Decoration[];
	readonly atomicValue: ParagraphGapRangeValue;
}

interface ParagraphProjectionFieldState extends ParagraphProjectionState {
	readonly runDecorations: DecorationSet;
	readonly emptyBodyBlocks: readonly TopLevelBlockBoundary[];
	readonly entries: readonly ParagraphProjectionEntry[];
	readonly syntax: ProjectionSyntaxAuthority;
}

class ParagraphGapRangeValue extends RangeValue {}

const paragraphProjectionWorkObservers = Facet.define<
	(work: ParagraphProjectionWork) => void
>();

function recordProjectionWork(state: EditorState, work: ParagraphProjectionWork): void {
	for (const observer of state.facet(paragraphProjectionWorkObservers)) observer(work);
}

export function observeParagraphProjectionWork(
	observer: (work: ParagraphProjectionWork) => void,
): Extension {
	return paragraphProjectionWorkObservers.of(observer);
}

function assertDocumentPosition(position: number, documentLength: number): void {
	if (!Number.isInteger(position) || position < 0 || position > documentLength) {
		throw new RangeError('Paragraph projection position is outside the document');
	}
}

export function createParagraphRangeIndex(
	documentLength: number,
	gaps: readonly ParagraphGap[],
	editableAnchors: readonly number[],
): ParagraphRangeIndex {
	if (!Number.isInteger(documentLength) || documentLength < 0) {
		throw new RangeError('Paragraph projection document length is invalid');
	}
	const sortedGaps = Object.freeze([...gaps]
		.sort((left, right) => left.from - right.from)
		.map((gap, index, sorted) => {
			assertDocumentPosition(gap.from, documentLength);
			assertDocumentPosition(gap.to, documentLength);
			if (gap.from >= gap.to) throw new RangeError('Paragraph gap must be non-empty');
			if (index > 0 && sorted[index - 1]!.to > gap.from) {
				throw new Error('Paragraph gaps overlap');
			}
			return Object.freeze({ ...gap });
		}));
	const sortedAnchors = Object.freeze([...editableAnchors].sort((left, right) => left - right));
	let gapIndex = 0;
	for (let index = 0; index < sortedAnchors.length; index += 1) {
		const anchor = sortedAnchors[index]!;
		assertDocumentPosition(anchor, documentLength);
		if (index > 0 && sortedAnchors[index - 1] === anchor) {
			throw new Error('Paragraph editable anchors must be unique');
		}
		while (gapIndex < sortedGaps.length && sortedGaps[gapIndex]!.to <= anchor) gapIndex += 1;
		const gap = sortedGaps[gapIndex];
		if (gap && gap.from < anchor && anchor < gap.to) {
			throw new Error('Paragraph editable anchor is inside a gap');
		}
	}
	return rangeIndexFromSortedFrozen(documentLength, sortedGaps, sortedAnchors);
}

function rangeIndexFromSortedFrozen(
	documentLength: number,
	sortedGaps: readonly ParagraphGap[],
	sortedAnchors: readonly number[],
): ParagraphRangeIndex {
	const hasZeroAnchor = sortedAnchors[0] === 0;
	const containingGap = (position: number): ParagraphGap | null => {
		assertDocumentPosition(position, documentLength);
		let low = 0, high = sortedGaps.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (sortedGaps[middle]!.from < position) low = middle + 1;
			else high = middle;
		}
		const gap = sortedGaps[position === 0 && !hasZeroAnchor ? 0 : low - 1];
		return gap && gap.from <= position && position < gap.to ? gap : null;
	};
	const normalize = (position: number, bias: -1 | 1): number => {
		const gap = containingGap(position);
		return gap ? (bias < 0 && (gap.from !== 0 || hasZeroAnchor) ? gap.from : gap.to) : position;
	};
	return Object.freeze({
		gaps: sortedGaps,
		editableAnchors: sortedAnchors,
		containingGap,
		mapEndpoint: normalize,
		normalize,
	});
}

function rowClass(row: ParagraphPhysicalRow): string {
	switch (row.kind) {
		case 'gap-head': return 'paraflow-paragraph-gap-head';
		case 'editable': return 'paraflow-paragraph-empty-row';
		case 'folded': return 'paraflow-paragraph-folded-row';
	}
}

function syntaxAuthority(state: EditorState): ProjectionSyntaxAuthority {
	const tree = syntaxTree(state);
	return Object.freeze({
		complete: syntaxTreeAvailable(state, state.doc.length),
		documentLength: state.doc.length,
		parsedTo: confirmedSyntaxEnd(state),
		tree,
	});
}

function changedSpans(transaction: Transaction): readonly ChangedSpan[] {
	const spans: ChangedSpan[] = [];
	transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		spans.push({
			newRange: { from: fromB, to: toB },
			oldRange: { from: fromA, to: toA },
		});
	});
	return spans;
}

function rangesTouch(left: ParagraphGap, right: ParagraphGap): boolean {
	return left.from <= right.to && right.from <= left.to;
}

function rangesOverlap(left: ParagraphGap, right: ParagraphGap): boolean {
	return left.from < right.to && right.from < left.to;
}

function touchesAny(range: ParagraphGap, ranges: readonly ParagraphGap[]): boolean {
	return ranges.some((candidate) => rangesTouch(range, candidate));
}

function sameRange(left: ParagraphGap, right: ParagraphGap): boolean {
	return left.from === right.from && left.to === right.to;
}

function sameRun(left: ParagraphRun, right: ParagraphRun): boolean {
	return left.kind === right.kind &&
		left.from === right.from && left.to === right.to &&
		left.gaps.length === right.gaps.length &&
		left.gaps.every((gap, index) => {
			const candidate = right.gaps[index];
			return candidate?.from === gap.from && candidate.to === gap.to;
		}) &&
		left.editableAnchors.length === right.editableAnchors.length &&
		left.editableAnchors.every((anchor, index) => right.editableAnchors[index] === anchor) &&
		left.rows.length === right.rows.length &&
		left.rows.every((row, index) => {
			const candidate = right.rows[index];
			return candidate?.at === row.at && candidate.kind === row.kind;
		});
}

function runEnvelope(
	boundaries: ParagraphEndpointIndex<ParagraphBlock>,
	run: ParagraphRun,
	documentLength: number,
): ParagraphGap {
	if (run.kind === 'leading') {
		const right = boundaries.byStart.get(run.to);
		if (!right) throw new Error('Leading paragraph run has no right boundary envelope');
		return { from: 0, to: right.to };
	}
	if (run.kind === 'trailing') {
		const left = boundaries.byEnd.get(run.from);
		if (!left) throw new Error('Trailing paragraph run has no left boundary envelope');
		return { from: left.from, to: documentLength };
	}
	const left = boundaries.byEnd.get(run.from);
	const right = boundaries.byStart.get(run.to);
	if (!left || !right) throw new Error('Middle paragraph run has an incomplete boundary envelope');
	return { from: left.from, to: right.to };
}

function decorationRanges(entry: ParagraphProjectionEntry): readonly Range<Decoration>[] {
	return entry.run.rows.map((row, index) => entry.decorationValues[index]!.range(row.at));
}

function atomicRanges(entry: ParagraphProjectionEntry): readonly Range<RangeValue>[] {
	return entry.run.gaps.map((gap) => entry.atomicValue.range(gap.from, gap.to));
}

function buildEntry(
	state: EditorState,
	blocks: readonly TopLevelBlockBoundary[],
	blockEndpoints: ParagraphEndpointIndex<TopLevelBlockBoundary>,
	boundaries: ParagraphEndpointIndex<ParagraphBlock>,
	run: ParagraphRun,
): ParagraphProjectionEntry {
	recordProjectionWork(state, 'build-entry');
	const tags = paragraphGapTags(blocks, run, blockEndpoints);
	return Object.freeze({
		atomicValue: new ParagraphGapRangeValue(),
		decorationValues: Object.freeze(run.rows.map((row) => {
			const { before, after } = tags(row.at);
			return Decoration.line({ attributes: { class: rowClass(row),
				...(row.kind === 'gap-head'
					? { 'data-paraflow-before': before, 'data-paraflow-after': after } : {}) } });
		})),
		envelope: Object.freeze(runEnvelope(boundaries, run, state.doc.length)),
		run,
	});
}

function mapRun(run: ParagraphRun, transaction: Transaction, paragraphEndEdit = false): ParagraphRun {
	const map = (position: number, association: -1 | 1): number =>
		transaction.changes.mapPos(position, association);
	const mapped = Object.freeze({
		kind: run.kind,
		from: map(run.from, paragraphEndEdit ? 1 : -1),
		to: map(run.to, 1),
		gaps: Object.freeze(run.gaps.map((gap) => Object.freeze({
			from: map(gap.from, paragraphEndEdit ? 1 : -1),
			to: map(gap.to, 1),
		}))),
		editableAnchors: Object.freeze(run.editableAnchors.map((anchor) => map(anchor, 1))),
		rows: Object.freeze(run.rows.map((row) => Object.freeze({
			at: map(row.at, 1),
			kind: row.kind,
		}))),
	});
	return sameRun(mapped, run) ? run : mapped;
}

function mapEntry(
	state: EditorState,
	entry: ParagraphProjectionEntry,
	transaction: Transaction,
	paragraphEndEdit = false,
	firstChange = 0,
): ParagraphProjectionEntry {
	recordProjectionWork(state, 'map-entry');
	if (entry.envelope.to < firstChange) return entry;
	const run = mapRun(entry.run, transaction, paragraphEndEdit);
	const envelope = {
		from: transaction.changes.mapPos(entry.envelope.from, -1),
		to: transaction.changes.mapPos(entry.envelope.to, 1),
	};
	if (run === entry.run && sameRange(envelope, entry.envelope)) return entry;
	return Object.freeze({
		...entry,
		envelope: Object.freeze(envelope),
		run,
	});
}

function validateEntries(
	entries: readonly ParagraphProjectionEntry[],
	documentLength: number,
): readonly ParagraphProjectionEntry[] {
	const sorted = [...entries].sort((left, right) =>
		left.run.from - right.run.from || left.run.to - right.run.to);
	for (let index = 0; index < sorted.length; index += 1) {
		const entry = sorted[index]!;
		assertDocumentPosition(entry.run.from, documentLength);
		assertDocumentPosition(entry.run.to, documentLength);
		if (entry.run.from >= entry.run.to) throw new Error('Paragraph run must be non-empty');
		if (entry.envelope.from > entry.run.from || entry.envelope.to < entry.run.to) {
			throw new Error('Paragraph run escaped its syntax envelope');
		}
		const previous = sorted[index - 1];
		if (previous && previous.run.to > entry.run.from) {
			throw new Error('Conflicting complete paragraph run ownership');
		}
	}
	return Object.freeze(sorted);
}

function authorityFor(
	complete: boolean,
	blocks: readonly TopLevelBlockBoundary[],
	entries: readonly ParagraphProjectionEntry[],
): ParagraphAuthority {
	const frozenBlocks = Object.isFrozen(blocks) ? blocks : Object.freeze([...blocks]);
	let boundariesCache: readonly ParagraphBlock[] | undefined;
	let paragraphsCache: readonly ParagraphBlock[] | undefined;
	let runsCache: readonly ParagraphRun[] | undefined;
	let entriesRef: readonly ParagraphProjectionEntry[] | undefined = entries;
	const authority = {
		blocks: frozenBlocks,
		get boundaries(): readonly ParagraphBlock[] {
			return boundariesCache ??= Object.freeze(frozenBlocks
				.filter(({ kind }) => capabilitiesForTopLevelBlock(kind).gapBoundary)
				.map(({ from, to }) => Object.freeze({ from, to })));
		},
		complete,
		get paragraphs(): readonly ParagraphBlock[] {
			return paragraphsCache ??= Object.freeze(frozenBlocks
				.filter(({ kind }) => capabilitiesForTopLevelBlock(kind).paragraphEnter)
				.map(({ from, to }) => Object.freeze({ from, to })));
		},
		get runs(): readonly ParagraphRun[] {
			if (!runsCache) {
				runsCache = Object.freeze(entriesRef!.map((entry) => entry.run));
				entriesRef = undefined;
			}
			return runsCache;
		},
	};
	return Object.freeze(authority);
}

function isWhitespaceOnlyParagraph(state: EditorState, block: TopLevelBlockBoundary): boolean {
	if (block.kind !== 'paragraph') return false;
	if (block.from === block.to) return true;
	const head = state.doc.sliceString(block.from, Math.min(block.to, block.from + 4));
	if (!/^[ \t]+$/u.test(head)) return false;
	return /^[ \t]*$/u.test(state.sliceDoc(block.from, block.to));
}

function stateFromEntries(
	state: EditorState,
	complete: boolean,
	blocks: readonly TopLevelBlockBoundary[],
	entries: readonly ParagraphProjectionEntry[],
	syntax: ProjectionSyntaxAuthority,
	decorations?: DecorationSet,
	ownedAtomicRanges?: RangeSet<RangeValue>,
): ParagraphProjectionFieldState {
	const validated = validateEntries(entries, syntax.documentLength);
	const gaps = validated.flatMap((entry) => entry.run.gaps);
	const emptyBodies = blocks.filter(block => isWhitespaceOnlyParagraph(state, block));
	const editableAnchors = [...new Set([
		...validated.flatMap((entry) => entry.run.editableAnchors),
		...emptyBodies.map(block => block.to),
	])];
	const runDecorations = decorations ?? Decoration.set(validated.flatMap(decorationRanges), true);
	const authority = authorityFor(complete, blocks, validated);
	retainParagraphAuthority(state, authority, syntax.parsedTo);
	return Object.freeze({
		atomicRanges: ownedAtomicRanges ?? RangeSet.of(validated.flatMap(atomicRanges), true),
		authority,
		decorations: emptyBodies.length === 0
			? runDecorations
			: runDecorations.update({ add: emptyBodies.map(block =>
				Decoration.line({ attributes: { class: 'paraflow-paragraph-empty-row' } }).range(block.from)), sort: true }),
		runDecorations,
		emptyBodyBlocks: emptyBodies,
		entries: validated,
		rangeIndex: createParagraphRangeIndex(syntax.documentLength, gaps, editableAnchors),
		syntax,
	});
}

function rebuildAll(state: EditorState): ParagraphProjectionFieldState {
	recordProjectionWork(state, 'analyze-full');
	const syntax = syntaxAuthority(state);
	const authority = discoverParagraphAuthority(state);
	const blocks = createParagraphEndpointIndex(authority.blocks);
	const boundaries = createParagraphEndpointIndex(authority.boundaries);
	const entries = authority.runs.map((run) => buildEntry(state, authority.blocks, blocks, boundaries, run));
	return stateFromEntries(
		state,
		authority.complete,
		authority.blocks,
		entries,
		syntax,
	);
}

function localAuthority(
	state: EditorState,
	ranges: readonly ParagraphGap[],
): ParagraphAuthoritySlice {
	recordProjectionWork(state, 'analyze-envelope');
	return discoverParagraphAuthorityWithin(state, ranges);
}

function mapBlock(
	block: TopLevelBlockBoundary,
	transaction: Transaction,
): TopLevelBlockBoundary {
	return Object.freeze({
		...block,
		from: transaction.changes.mapPos(block.from, 1),
		kind: block.kind,
		to: transaction.changes.mapPos(block.to, -1),
	});
}

function mapContainingRange(
	range: ParagraphGap,
	transaction: Transaction,
): ParagraphGap {
	return Object.freeze({
		from: transaction.changes.mapPos(range.from, -1),
		to: transaction.changes.mapPos(range.to, 1),
	});
}

function mergeBlocks(
	previous: readonly TopLevelBlockBoundary[],
	replacements: readonly TopLevelBlockBoundary[],
	coveredRanges: readonly ParagraphGap[],
	transaction: Transaction,
	spans: readonly ChangedSpan[],
): readonly TopLevelBlockBoundary[] {
	const oldRanges = spans.map((span) => span.oldRange);
	const blocks = [
		...previous
			.filter((block) => !touchesAny(block, oldRanges))
			.map((block) => mapBlock(block, transaction))
			.filter((block) => !coveredRanges.some((covered) =>
				rangesOverlap(block, covered)))
			.filter((block) => !replacements.some((replacement) =>
				rangesOverlap(block, replacement) || sameRange(block, replacement))),
		...replacements,
	].sort((left, right) => left.from - right.from || left.to - right.to);
	for (let index = 1; index < blocks.length; index += 1) {
		if (blocks[index - 1]!.to > blocks[index]!.from) {
			throw new Error('Conflicting complete paragraph authority block ownership');
		}
	}
	return Object.freeze(blocks);
}

function updateRangeSets(
	value: ParagraphProjectionFieldState,
	transaction: Transaction,
	removed: readonly ParagraphProjectionEntry[],
	added: readonly ParagraphProjectionEntry[],
): { readonly atomicRanges: RangeSet<RangeValue>; readonly decorations: DecorationSet } {
	const removedDecorations = new Set(removed.flatMap((entry) => entry.decorationValues));
	const removedAtomicValues = new Set(removed.map((entry) => entry.atomicValue));
	return {
		atomicRanges: value.atomicRanges.map(transaction.changes).update({
			add: added.flatMap(atomicRanges),
			filter: (_from, _to, rangeValue) => !removedAtomicValues.has(rangeValue),
			sort: true,
		}),
		decorations: value.runDecorations.map(transaction.changes).update({
			add: added.flatMap(decorationRanges),
			filter: (_from, _to, decoration) => !removedDecorations.has(decoration),
			sort: true,
		}),
	};
}

const indentedCodeLineStart = /^(?: {4}|\t)/u;

function expandUpwardNonBlank(doc: Transaction['newDoc'], startLine: number): number {
	if (doc.line(startLine).text.trim().length === 0) return startLine;
	let lineNo = startLine;
	let steps = 0;
	while (lineNo > 1 && steps < 128 && doc.line(lineNo - 1).text.trim().length > 0) {
		lineNo--;
		steps++;
	}
	return lineNo;
}

function expandDownwardContiguousOrIndented(doc: Transaction['newDoc'], endLine: number): number {
	const startsNonBlank = doc.line(endLine).text.trim().length > 0;
	let lineNo = endLine;
	let steps = 0;
	while (lineNo < doc.lines && steps < 128) {
		const nextText = doc.line(lineNo + 1).text;
		if (nextText.trim().length > 0) {
			if (!startsNonBlank && lineNo === endLine && !indentedCodeLineStart.test(nextText)) break;
			lineNo++;
			steps++;
			continue;
		}
		let probe = lineNo + 1;
		while (probe < doc.lines && steps < 128 && doc.line(probe + 1).text.trim().length === 0) {
			probe++;
			steps++;
		}
		if (probe >= doc.lines || !indentedCodeLineStart.test(doc.line(probe + 1).text)) break;
		lineNo = probe + 1;
		steps++;
	}
	return lineNo;
}

function expandInvalidatedBlockWindow(doc: Transaction['newDoc'], range: ParagraphGap): ParagraphGap {
	const clampedFrom = Math.max(0, Math.min(range.from, doc.length));
	const clampedTo = Math.max(clampedFrom, Math.min(range.to, doc.length));
	const startLine = expandUpwardNonBlank(doc, doc.lineAt(clampedFrom).number);
	const endLine = expandDownwardContiguousOrIndented(doc, doc.lineAt(clampedTo).number);
	return { from: doc.line(startLine).from, to: doc.line(endLine).to };
}

function updateCompleteDocument(
	value: ParagraphProjectionFieldState,
	transaction: Transaction,
	spans: readonly ChangedSpan[],
	syntax: ProjectionSyntaxAuthority,
): ParagraphProjectionFieldState {
	const oldRanges = spans.map((span) => span.oldRange);
	const newRanges = spans.map((span) => span.newRange);
	const touchedOldBlocks = value.authority.blocks
		.filter((block) => touchesAny(block, oldRanges))
		.map((block) => mapContainingRange(block, transaction));
	const oldBlockRanges = hypermdBlockRangesAround(transaction.startState, oldRanges);
	const mappedOldBlockRanges = oldBlockRanges.map((range) =>
		mapContainingRange(range, transaction));
	const newBlockRanges = hypermdBlockRangesAround(transaction.state, newRanges);
	const expandedSeeds = [...newRanges, ...touchedOldBlocks].map((range) =>
		expandInvalidatedBlockWindow(transaction.newDoc, range));
	const invalidatedNewRanges = [
		...expandedSeeds,
		...mappedOldBlockRanges,
		...newBlockRanges,
	];
	const removed = value.entries.filter((entry) =>
		touchesAny(entry.envelope, oldRanges) ||
		invalidatedNewRanges.some((range) =>
			rangesOverlap(mapContainingRange(entry.envelope, transaction), range)));
	const removedValues = new Set(removed.map((entry) => entry.atomicValue));
	const mappedUnaffected = value.entries
		.filter((entry) => !removedValues.has(entry.atomicValue))
		.map((entry) => mapEntry(transaction.state, entry, transaction));
	const analysisRanges = [
		...invalidatedNewRanges,
		...removed.map((entry) => mapContainingRange(entry.envelope, transaction)),
	];
	const localSlice = localAuthority(transaction.state, analysisRanges);
	const local = localSlice.authority;
	if (!local.complete) throw new Error('Complete syntax authority became incomplete during analysis');
	const blockEndpoints = createParagraphEndpointIndex(local.blocks);
	const boundaries = createParagraphEndpointIndex(local.boundaries);
	const localRuns = local.runs
		.map((run) => ({ envelope: runEnvelope(boundaries, run, transaction.state.doc.length), run }));
	const reusedRuns = new Set<ParagraphRun>();
	const unaffected = mappedUnaffected.map((entry) => {
		const localRun = localRuns.find(({ run }) => sameRun(entry.run, run));
		if (!localRun) return entry;
		reusedRuns.add(localRun.run);
		if (sameRange(entry.envelope, localRun.envelope)) return entry;
		return Object.freeze({
			...entry,
			envelope: Object.freeze(localRun.envelope),
		});
	});
	const added = localRuns
		.filter(({ run }) => !reusedRuns.has(run))
		.map(({ run }) => buildEntry(transaction.state, local.blocks, blockEndpoints, boundaries, run));
	const rangeSets = updateRangeSets(value, transaction, removed, added);
	const blocks = mergeBlocks(
		value.authority.blocks,
		local.blocks,
		localSlice.coveredRanges,
		transaction,
		spans,
	);
	return stateFromEntries(
		transaction.state,
		true,
		blocks,
		[...unaffected, ...added],
		syntax,
		rangeSets.decorations,
		rangeSets.atomicRanges,
	);
}

const unsafeInteriorSlicePattern = /[\n*_`~$<>|[\]\\]| {2}/u;
const legacyPlainParagraphLine = /^\p{L}[\p{L}\p{N} .,，。!?！？]*$/u;
const listMarkerPrefixOnLine = /^([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/u;
const atxHeadingPrefixOnLine = /^([ \t]{0,3}#{1,6}[ \t]+)/u;
const codeFenceLineStart = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:`{3,}|~{3,})/u;
const detailsTagPattern = /<\s*\/?\s*details\b/iu;
const paragraphForbiddenStart = /^[ \t]{0,3}[#!>*+\-|`~$<]/u;
const delimiterOnlyTrimmedLine = /^[ \t]*(?:[-=*_#>`~$<|]+|\d+[.)])$/u;
const listBodySentinelHazard = /^(?: {4}|\t|\u200b)/u;

function changedSlices(transaction: Transaction, span: ChangedSpan): { removed: string; inserted: string } {
	const removed = span.oldRange.from < span.oldRange.to
		? transaction.startState.doc.sliceString(span.oldRange.from, span.oldRange.to)
		: '';
	const inserted = span.newRange.from < span.newRange.to
		? transaction.newDoc.sliceString(span.newRange.from, span.newRange.to)
		: '';
	return { removed, inserted };
}

function isSafeInteriorSlice(
	transaction: Transaction,
	span: ChangedSpan,
	afterLineText: string,
): boolean {
	const { removed, inserted } = changedSlices(transaction, span);
	if (unsafeInteriorSlicePattern.test(removed) || unsafeInteriorSlicePattern.test(inserted)) return false;
	return !/(?:\\| {2})$/u.test(afterLineText);
}

function isSafeCodeBlockInteriorEdit(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	span: ChangedSpan,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	if (beforeLine.from <= block.from || beforeLine.to >= block.to) return false;
	if (!codeFenceLineStart.test(transaction.startState.doc.lineAt(block.from).text)) return false;
	if (codeFenceLineStart.test(beforeLine.text) || codeFenceLineStart.test(afterLine.text)) return false;
	if (detailsTagPattern.test(beforeLine.text) || detailsTagPattern.test(afterLine.text)) return false;
	const { removed, inserted } = changedSlices(transaction, span);
	return !removed.includes('\n') && !inserted.includes('\n');
}

function findContainingBlock(blocks: readonly TopLevelBlockBoundary[], from: number, to: number): TopLevelBlockBoundary | undefined {
	let low = 0, high = blocks.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (blocks[mid]!.to < from) low = mid + 1;
		else high = mid;
	}
	const candidate = blocks[low];
	return candidate && candidate.from < from && to <= candidate.to ? candidate : undefined;
}

function isLegacySingleLinePlainParagraph(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	return beforeLine.from === block.from && beforeLine.to === block.to &&
		beforeLine.text.trim() === beforeLine.text && legacyPlainParagraphLine.test(beforeLine.text) &&
		afterLine.text.trim() === afterLine.text && legacyPlainParagraphLine.test(afterLine.text) &&
		afterLine.to === transaction.changes.mapPos(block.to, 1);
}

function isSafeParagraphBlockEdit(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	span: ChangedSpan,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	if (isLegacySingleLinePlainParagraph(transaction, block, beforeLine, afterLine)) return true;
	const oldIndent = /^[ \t]*/u.exec(beforeLine.text)![0];
	const newIndent = /^[ \t]*/u.exec(afterLine.text)![0];
	if (span.oldRange.from <= beforeLine.from + oldIndent.length || oldIndent !== newIndent) return false;
	if (beforeLine.text.trim().length === 0 || afterLine.text.trim().length === 0) return false;
	if (paragraphForbiddenStart.test(beforeLine.text) || paragraphForbiddenStart.test(afterLine.text)) return false;
	if (!isSafeInteriorSlice(transaction, span, afterLine.text)) return false;
	return !delimiterOnlyTrimmedLine.test(afterLine.text.trim());
}

function isSafeListItemBlockEdit(
	transaction: Transaction,
	span: ChangedSpan,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	if (!isSafeInteriorSlice(transaction, span, afterLine.text)) return false;
	const markerMatch = listMarkerPrefixOnLine.exec(beforeLine.text);
	const minBodyOffset = markerMatch ? markerMatch[1]!.length : (/^[ \t\u200b]+/u.exec(beforeLine.text)?.[0].length ?? 0) + 1;
	if (span.oldRange.from < beforeLine.from + minBodyOffset) return false;
	const oldBody = beforeLine.text.slice(minBodyOffset);
	const newBody = afterLine.text.slice(minBodyOffset);
	if (oldBody.trim().length === 0 || newBody.trim().length === 0) return false;
	return !listBodySentinelHazard.test(oldBody) && !listBodySentinelHazard.test(newBody);
}

function isSafeHeadingBlockEdit(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	span: ChangedSpan,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	if (beforeLine.from !== block.from || beforeLine.to !== block.to) return false;
	const headingMatch = atxHeadingPrefixOnLine.exec(beforeLine.text);
	if (!headingMatch || span.oldRange.from <= beforeLine.from + headingMatch[1]!.length) return false;
	if (!isSafeInteriorSlice(transaction, span, afterLine.text)) return false;
	return afterLine.text.slice(headingMatch[1]!.length).trim().length > 0;
}

function isSafeBlockquoteBlockEdit(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	span: ChangedSpan,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	const quoteMatch = /^((?:[ \t]*>[ \t]?)+)/u.exec(beforeLine.text);
	const afterQuoteMatch = /^((?:[ \t]*>[ \t]?)+)/u.exec(afterLine.text);
	if (!quoteMatch || !afterQuoteMatch || afterQuoteMatch[1] !== quoteMatch[1]) return false;
	const prefixLen = quoteMatch[1]!.length;
	if (span.oldRange.from < beforeLine.from + prefixLen) return false;
	if (!isSafeInteriorSlice(transaction, span, afterLine.text)) return false;
	const oldBody = beforeLine.text.slice(prefixLen);
	const newBody = afterLine.text.slice(prefixLen);
	if (beforeLine.from === block.from && (oldBody.includes('[!') || newBody.includes('[!'))) return false;
	return oldBody.trim().length > 0 && newBody.trim().length > 0;
}

function isBlockSpineStableForSpan(
	transaction: Transaction,
	span: ChangedSpan,
	hull: ChangedSpan | null,
): boolean {
	const range = hull ?? span;
	return isSingleLineBlockStructureStable(
		transaction.startState.doc,
		transaction.newDoc,
		range.oldRange.from,
		range.oldRange.to,
		range.newRange.from,
		range.newRange.to,
	);
}

function isSafeNonCodeInteriorKind(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	span: ChangedSpan,
	beforeLine: { readonly from: number; readonly to: number; readonly text: string },
	afterLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	if (block.kind === 'paragraph') return isSafeParagraphBlockEdit(transaction, block, span, beforeLine, afterLine);
	if (block.kind === 'list-item') return isSafeListItemBlockEdit(transaction, span, beforeLine, afterLine);
	if (block.kind === 'heading') return isSafeHeadingBlockEdit(transaction, block, span, beforeLine, afterLine);
	if (block.kind === 'blockquote') return isSafeBlockquoteBlockEdit(transaction, block, span, beforeLine, afterLine);
	return false;
}

function isSafeBlockInteriorEdit(
	transaction: Transaction,
	block: TopLevelBlockBoundary,
	span: ChangedSpan,
	singleLineHull: ChangedSpan | null,
	multiSpan: boolean,
): boolean {
	const beforeLine = transaction.startState.doc.lineAt(span.oldRange.from);
	if (span.oldRange.to > beforeLine.to) return false;
	const newFrom = transaction.changes.mapPos(beforeLine.from, 1);
	const afterLine = transaction.newDoc.lineAt(newFrom);
	if (afterLine.from !== newFrom || span.newRange.to > afterLine.to) return false;
	if (block.kind === 'code-block') {
		return isSafeCodeBlockInteriorEdit(transaction, block, span, beforeLine, afterLine);
	}
	if (multiSpan && singleLineHull === null) {
		return block.kind === 'paragraph' && isLegacySingleLinePlainParagraph(transaction, block, beforeLine, afterLine);
	}
	if (!isBlockSpineStableForSpan(transaction, span, singleLineHull)) return false;
	return isSafeNonCodeInteriorKind(transaction, block, span, beforeLine, afterLine);
}

function shiftRunByDelta(run: ParagraphRun, delta: number): ParagraphRun {
	if (delta === 0) return run;
	return Object.freeze({
		kind: run.kind,
		from: run.from + delta,
		to: run.to + delta,
		gaps: Object.freeze(run.gaps.map(g => Object.freeze({ from: g.from + delta, to: g.to + delta }))),
		editableAnchors: run.editableAnchors.length === 0 ? run.editableAnchors : Object.freeze(run.editableAnchors.map(a => a + delta)),
		rows: Object.freeze(run.rows.map(r => Object.freeze({ at: r.at + delta, kind: r.kind }))),
	});
}

function shiftSingleSpanPlainEdit(
	value: ParagraphProjectionFieldState,
	transaction: Transaction,
	containingBlock: TopLevelBlockBoundary,
	span: ChangedSpan,
	syntax: ProjectionSyntaxAuthority,
): ParagraphProjectionFieldState {
	const oldFrom = span.oldRange.from;
	const blockFrom = containingBlock.from;
	const delta = (span.newRange.to - span.newRange.from) - (span.oldRange.to - span.oldRange.from);
	const hasObservers = transaction.state.facet(paragraphProjectionWorkObservers).length > 0;
	if (hasObservers) {
		for (let i = 0; i < value.entries.length; i++) recordProjectionWork(transaction.state, 'map-entry');
	}
	const runDecorations = value.runDecorations.map(transaction.changes);
	const decorations = value.emptyBodyBlocks.length === 0
		? runDecorations
		: value.decorations.map(transaction.changes);
	const ownedAtomicRanges = value.atomicRanges.map(transaction.changes);
	if (delta === 0) {
		retainParagraphAuthority(transaction.state, value.authority, syntax.parsedTo);
		return Object.freeze({
			atomicRanges: ownedAtomicRanges,
			authority: value.authority,
			decorations,
			runDecorations,
			emptyBodyBlocks: value.emptyBodyBlocks,
			entries: value.entries,
			rangeIndex: syntax.documentLength === value.syntax.documentLength
				? value.rangeIndex
				: rangeIndexFromSortedFrozen(syntax.documentLength, value.rangeIndex.gaps, value.rangeIndex.editableAnchors),
			syntax,
		});
	}
	const blocks = Object.freeze(value.authority.blocks.map(b => {
		if (b.to < oldFrom) return b;
		if (b === containingBlock) return Object.freeze({ ...b, to: b.to + delta });
		return Object.freeze({ ...b, from: b.from + delta, to: b.to + delta });
	}));
	const entries = Object.freeze(value.entries.map((entry) => {
		if (entry.envelope.to < oldFrom) return entry;
		if (entry.run.to <= blockFrom) {
			return Object.freeze({
				...entry,
				envelope: Object.freeze({ from: entry.envelope.from, to: entry.envelope.to + delta }),
			});
		}
		return Object.freeze({
			...entry,
			envelope: Object.freeze({
				from: entry.envelope.from < oldFrom ? entry.envelope.from : entry.envelope.from + delta,
				to: entry.envelope.to + delta,
			}),
			run: shiftRunByDelta(entry.run, delta),
		});
	}));
	const emptyBodyBlocks = value.emptyBodyBlocks.length === 0
		? value.emptyBodyBlocks
		: value.emptyBodyBlocks.map(b => b.to < oldFrom ? b : Object.freeze({ ...b, from: b.from + delta, to: b.to + delta }));
	const gaps = Object.freeze(value.rangeIndex.gaps.map(g =>
		g.to < oldFrom ? g : Object.freeze({ from: g.from + delta, to: g.to + delta })));
	const editableAnchors = value.rangeIndex.editableAnchors.length === 0
		? value.rangeIndex.editableAnchors
		: Object.freeze(value.rangeIndex.editableAnchors.map(a => a < oldFrom ? a : a + delta));
	const authority = authorityFor(value.authority.complete, blocks, entries);
	retainParagraphAuthority(transaction.state, authority, syntax.parsedTo);
	return Object.freeze({
		atomicRanges: ownedAtomicRanges,
		authority,
		decorations,
		runDecorations,
		emptyBodyBlocks,
		entries,
		rangeIndex: rangeIndexFromSortedFrozen(syntax.documentLength, gaps, editableAnchors),
		syntax,
	});
}

function computeSameLineHull(transaction: Transaction, spans: readonly ChangedSpan[]): ChangedSpan | null {
	if (spans.length === 0) return null;
	if (spans.length === 1) return spans[0]!;
	const firstOldLine = transaction.startState.doc.lineAt(spans[0]!.oldRange.from);
	const firstNewLine = transaction.newDoc.lineAt(spans[0]!.newRange.from);
	for (let i = 1; i < spans.length; i++) {
		const s = spans[i]!;
		if (transaction.startState.doc.lineAt(s.oldRange.from).from !== firstOldLine.from ||
			transaction.newDoc.lineAt(s.newRange.from).from !== firstNewLine.from) {
			return null;
		}
	}
	const last = spans[spans.length - 1]!;
	return {
		oldRange: { from: spans[0]!.oldRange.from, to: last.oldRange.to },
		newRange: { from: spans[0]!.newRange.from, to: last.newRange.to },
	};
}

function isSafeUnparsedSuffixSpan(
	transaction: Transaction,
	span: ChangedSpan,
	hull: ChangedSpan | null,
	confirmedEnd: number,
): boolean {
	if (hull === null || span.oldRange.from <= confirmedEnd + 2) return false;
	const oldLine = transaction.startState.doc.lineAt(span.oldRange.from);
	if (oldLine.from <= confirmedEnd || span.oldRange.to > oldLine.to) return false;
	const newLine = transaction.newDoc.lineAt(span.newRange.from);
	if (span.newRange.to > newLine.to) return false;
	if (!isBlockSpineStableForSpan(transaction, span, hull)) return false;
	const { removed, inserted } = changedSlices(transaction, span);
	return !removed.includes('\n') && !inserted.includes('\n');
}

function tryReuseUnparsedSuffixEdit(
	value: ParagraphProjectionFieldState,
	transaction: Transaction,
	spans: readonly ChangedSpan[],
	hull: ChangedSpan | null,
): ParagraphProjectionFieldState | null {
	if (value.syntax.complete) return null;
	if (!spans.every(span => isSafeUnparsedSuffixSpan(transaction, span, hull, value.syntax.parsedTo))) return null;
	const documentLength = transaction.newDoc.length;
	const syntax: ProjectionSyntaxAuthority = Object.freeze({
		complete: false,
		documentLength,
		parsedTo: value.syntax.parsedTo,
		tree: null,
	});
	retainParagraphAuthority(transaction.state, value.authority, syntax.parsedTo);
	return Object.freeze({
		...value,
		rangeIndex: documentLength === value.syntax.documentLength
			? value.rangeIndex
			: rangeIndexFromSortedFrozen(documentLength, value.rangeIndex.gaps, value.rangeIndex.editableAnchors),
		syntax,
	});
}

function mathRangesOnlyShifted(
	transaction: Transaction,
	oldMath: readonly { readonly from: number; readonly to: number }[],
	newMath: readonly { readonly from: number; readonly to: number }[],
): boolean {
	if (oldMath === newMath || (oldMath.length === 0 && newMath.length === 0)) return true;
	if (!transaction.docChanged || oldMath.length !== newMath.length) return false;
	let firstChange = Infinity;
	transaction.changes.iterChangedRanges((fromA) => {
		if (fromA < firstChange) firstChange = fromA;
	});
	for (let i = 0; i < oldMath.length; i++) {
		const prev = oldMath[i]!, next = newMath[i]!;
		if (prev.to < firstChange) {
			if (prev.from !== next.from || prev.to !== next.to) return false;
			continue;
		}
		if (transaction.changes.touchesRange(prev.from, prev.to)) return false;
		if (next.from !== transaction.changes.mapPos(prev.from, 1) ||
			next.to !== transaction.changes.mapPos(prev.to, -1)) return false;
	}
	return true;
}

function hasDisallowedParagraphEffects(transaction: Transaction): boolean {
	return transaction.reconfigured || transaction.effects.some(effect =>
		!isNumberingIntentEffect(effect) && !effect.is(compositionStarted) && !effect.is(compositionEnded));
}

function fastMappedSyntaxFor(value: ParagraphProjectionFieldState, transaction: Transaction): ProjectionSyntaxAuthority {
	const documentLength = transaction.newDoc.length;
	return Object.freeze({
		complete: value.syntax.complete,
		documentLength,
		parsedTo: value.syntax.complete ? documentLength : transaction.changes.mapPos(value.syntax.parsedTo, 1),
		tree: null,
	});
}

/** Plain-text edits after the first character preserve confirmed block and gap structure without forcing LanguageState. */
function mapPlainParagraphEdit(
	value: ParagraphProjectionFieldState,
	transaction: Transaction,
	spans: readonly ChangedSpan[],
): ParagraphProjectionFieldState | null {
	if (hasDisallowedParagraphEffects(transaction)) return null;
	const hull = computeSameLineHull(transaction, spans);
	const unparsedReuse = tryReuseUnparsedSuffixEdit(value, transaction, spans, hull);
	if (unparsedReuse) return unparsedReuse;
	let firstChange = Infinity;
	let singleBlock: TopLevelBlockBoundary | undefined;
	const multiSpan = spans.length > 1;
	for (const span of spans) {
		if (span.oldRange.from < firstChange) firstChange = span.oldRange.from;
		const block = findContainingBlock(value.authority.blocks, span.oldRange.from, span.oldRange.to);
		if (!block || !isSafeBlockInteriorEdit(transaction, block, span, hull, multiSpan)) return null;
		singleBlock = block;
	}
	const syntax = fastMappedSyntaxFor(value, transaction);
	if (spans.length === 1 && singleBlock) {
		return shiftSingleSpanPlainEdit(value, transaction, singleBlock, spans[0]!, syntax);
	}
	const entries = value.entries.map(entry => mapEntry(transaction.state, entry, transaction, true, firstChange));
	const mappedBlocks = value.authority.blocks.map(block => block.to < firstChange
		? block
		: Object.freeze({
			...mapBlock(block, transaction),
			to: transaction.changes.mapPos(block.to, 1),
		}));
	const mapped = stateFromEntries(
		transaction.state,
		value.authority.complete,
		mappedBlocks,
		entries,
		syntax,
		value.runDecorations.map(transaction.changes),
		value.atomicRanges.map(transaction.changes),
	);
	retainParagraphAuthority(transaction.state, mapped.authority, syntax.parsedTo);
	return mapped;
}

function finalizeParagraphProjectionState(
	state: EditorState,
	next: ParagraphProjectionFieldState,
): ParagraphProjectionFieldState {
	if (!next.syntax.complete) {
		recordPartialConfirmedTo(state, next.syntax.parsedTo);
	}
	return next;
}

function updateNonDocChangedParagraphProjection(
	value: ParagraphProjectionFieldState,
	transaction: Transaction,
): ParagraphProjectionFieldState {
	if (value.syntax.complete && !transaction.reconfigured) {
		retainParagraphAuthority(transaction.state, value.authority, value.syntax.parsedTo);
		return value;
	}
	const syntax = syntaxAuthority(transaction.state);
	if (value.syntax.tree !== null &&
		value.syntax.tree === syntax.tree &&
		value.syntax.complete === syntax.complete &&
		value.syntax.documentLength === syntax.documentLength &&
		value.syntax.parsedTo === syntax.parsedTo) return value;
	if (!syntax.complete &&
		shouldDeferViewportBackgroundTick(transaction, value.syntax.parsedTo, syntax.parsedTo)) {
		retainParagraphAuthority(transaction.state, value.authority, value.syntax.parsedTo);
		return value;
	}
	return rebuildAll(transaction.state);
}

function hasInvalidatingParagraphFacets(transaction: Transaction): { bail: boolean; mathChanged: boolean } {
	const oldAccepted = transaction.startState.facet(acceptedMath);
	const newAccepted = transaction.state.facet(acceptedMath);
	const acceptedChanged = oldAccepted !== newAccepted && (oldAccepted.length > 0 || newAccepted.length > 0);
	if (acceptedChanged && !mathRangesOnlyShifted(transaction, oldAccepted, newAccepted)) {
		return { bail: true, mathChanged: true };
	}
	const oldMath = pendingMathRanges(transaction.startState), newMath = pendingMathRanges(transaction.state);
	const mathChanged = acceptedChanged || (oldMath !== newMath && (oldMath.length > 0 || newMath.length > 0));
	if (oldMath !== newMath && !mathRangesOnlyShifted(transaction, oldMath, newMath)) return { bail: true, mathChanged: true };
	const oldDraft = transaction.startState.facet(codeDraft), newDraft = transaction.state.facet(codeDraft);
	if (oldDraft && newDraft) {
		if (transaction.docChanged || oldDraft.from !== newDraft.from || oldDraft.to !== newDraft.to || oldDraft.end !== newDraft.end) {
			return { bail: true, mathChanged };
		}
	} else if (oldDraft || newDraft) {
		return { bail: true, mathChanged };
	}
	const oldBodies = emptyBodies(transaction.startState), newBodies = emptyBodies(transaction.state);
	if (oldBodies.length !== newBodies.length || oldBodies.some((anchor, index) =>
		transaction.changes.mapPos(anchor, 1, MapMode.TrackDel) !== newBodies[index])) {
		return { bail: true, mathChanged };
	}
	return { bail: false, mathChanged };
}

export const paragraphProjectionField = StateField.define<ParagraphProjectionFieldState>({
	create(state) {
		return finalizeParagraphProjectionState(state, rebuildAll(state));
	},
	update(value, transaction) {
		const { bail, mathChanged } = hasInvalidatingParagraphFacets(transaction);
		if (bail) return finalizeParagraphProjectionState(transaction.state, rebuildAll(transaction.state));
		if (!transaction.docChanged) {
			return finalizeParagraphProjectionState(transaction.state, updateNonDocChangedParagraphProjection(value, transaction));
		}
		const spans = changedSpans(transaction);
		const mapped = mapPlainParagraphEdit(value, transaction, spans);
		if (mapped) return finalizeParagraphProjectionState(transaction.state, mapped);
		const syntax = syntaxAuthority(transaction.state);
		if (mathChanged || !syntax.complete || !value.authority.complete) {
			return finalizeParagraphProjectionState(transaction.state, rebuildAll(transaction.state));
		}
		return finalizeParagraphProjectionState(transaction.state, updateCompleteDocument(value, transaction, spans, syntax));
	},
});

export function getParagraphProjectionState(
	state: EditorState,
): ParagraphProjectionState | null {
	return state.field(paragraphProjectionField, false) ?? null;
}

export function requireParagraphProjectionState(state: EditorState): ParagraphProjectionState {
	const value = getParagraphProjectionState(state);
	if (!value) throw new Error('Paragraph projection state is required');
	return value;
}

export function createParagraphProjection(
	options: ParagraphProjectionOptions = {},
): Extension {
	const isActive = options.isActive ?? (() => true);
	return [
		viewportParseBudgetExtension,
		createEmptyBodies(),
		paragraphProjectionField,
		EditorView.decorations.of((view) =>
			isActive(view) ? requireParagraphProjectionState(view.state).decorations : Decoration.none),
		EditorView.atomicRanges.of((view) =>
			isActive(view) ? requireParagraphProjectionState(view.state).atomicRanges : RangeSet.empty),
	];
}
