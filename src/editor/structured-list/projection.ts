import { sameExitGaps } from './empty-exit-rhythm.js';
import { createListContentCaret } from './content-caret.js';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import {
	Facet,
	Prec,
	RangeSet,
	RangeValue,
	StateField,
	type ChangeDesc,
	type EditorState,
	type Extension,
	type Range,
	type Transaction,
} from '@codemirror/state';
import {
	Decoration,
	EditorView,
	ViewPlugin,
	type DecorationSet,
	type ViewUpdate,
} from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import {
	recordPartialConfirmedTo,
	shouldDeferViewportBackgroundTick,
	viewportParseBudgetExtension,
} from '../paragraph/viewport-parse-budget.js';
import { buildProjectionContexts } from './context.js';
import { structuralEditAnnotation } from './edit-plan.js';
import { listBlankRuns, mapListBlankRuns, type ListBlankRun } from './blank-runs.js';
import { createListEmptyBodyState } from './empty-body-state.js';
import { emptyBodyState, createdBodyOwnershipState } from '../runtime/empty-body-state.js';
import { compositionEnded, compositionStarted } from '../runtime/input-state.js';
import { emptyVisualLineAnchor } from '../runtime/navigation-core.js';
import { isNumberingIntentEffect } from './numbering-intent.js';
import { recordCodeDocChange } from '../code-blocks/source-scan.js';
import { recordDetailsDocChange } from '../rendered-blocks/details-source.js';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';
import {
	markerForProjection,
	StructuredListMarkerWidget,
	StructuredListSeparatorWidget,
	StructuredListEmptyBodyWidget,
	TaskPrefixWidget,
	type StructuredListMarker,
} from './marker-widget.js';
import type {
	ProjectionInvalidation,
	ProjectionOwnedLine,
	SourceRange,
	StructuredListRangeIndex,
} from './model.js';
import { prefixPolicy } from './prefix.js';
import {
	discoverListItem,
	enumerateListItems,
	isObsidianListLineName,
	singleLinePrefixCandidate,
} from './syntax.js';

export interface StructuredListProjectionOptions {
	readonly isLivePreview: (state: EditorState) => boolean;
	readonly isActive?: (view: EditorView) => boolean;
}

export interface StructuredListProjectionState {
	readonly decorations: DecorationSet;
	readonly atomicRanges: RangeSet<RangeValue>;
	readonly rangeIndex: StructuredListRangeIndex;
}

export interface StructuredListTaskToken extends SourceRange {
	readonly checked: boolean;
}

export type StructuredListProjectionWork = 'authority' | 'contexts' | 'enumerate';

export interface ProjectionEntry extends ProjectionAuthorityItem {
	readonly collapsedSeparator: SourceRange | null;
	readonly widget: StructuredListMarkerWidget;
}

/** Containers contribute source-mapped entries; all list consumers share this index. */
export const containerListProjections = Facet.define<(state: EditorState) => readonly ProjectionEntry[]>();
const combinedProjections = new WeakMap<EditorState, ProjectionFieldState>();

interface ProjectionFieldState extends StructuredListProjectionState {
	readonly active: boolean;
	readonly authority: ProjectionAuthority | null;
	readonly entries: readonly ProjectionEntry[];
}

interface ChangedSpan {
	readonly oldRange: SourceRange;
	readonly newRange: SourceRange;
}

interface ListPathNode extends SourceRange {
	readonly name: string;
}

interface ListEnvelope extends SourceRange {
	readonly name: 'BulletList' | 'OrderedList';
}

interface ProjectionAuthorityItem {
	readonly blankRuns?: readonly ListBlankRun[];
	readonly item: SourceRange;
	readonly marker: StructuredListMarker;
	readonly ownedLines: readonly ProjectionOwnedLine[];
	readonly prefix: SourceRange;
	readonly replacement: SourceRange;
	readonly taskToken: SourceRange | null;
}

interface ProjectionAuthority {
	readonly envelopes: readonly ListEnvelope[];
	readonly envelopesComplete: boolean;
	readonly items: readonly ProjectionAuthorityItem[];
	readonly syntax: ProjectionSyntaxAuthority;
}

interface ProjectionSyntaxAuthority {
	readonly availableEnd: number;
	readonly complete: boolean;
	readonly parsedTo: number;
	readonly tree: Tree | null;
}

interface ProjectionAnalysis {
	readonly authority: ProjectionAuthority;
	readonly entries: readonly ProjectionEntry[];
}

interface ProjectionUpdateDecision {
	readonly analysis: ProjectionAnalysis | null;
	readonly invalidation: ProjectionInvalidation;
	readonly mappedSyntax?: ProjectionSyntaxAuthority;
}

interface SyntaxFingerprintNode extends SourceRange {
	readonly name: string;
}

type SpanSyntax =
	| { readonly kind: 'ambiguous' }
	| { readonly kind: 'outside' }
	| { readonly kind: 'list'; readonly path: readonly ListPathNode[] };

class PrefixRangeValue extends RangeValue {
	eq(other: RangeValue): boolean {
		return other instanceof PrefixRangeValue;
	}
}

const prefixRangeValue = new PrefixRangeValue();
const livePreviewPredicates = Facet.define<
	StructuredListProjectionOptions['isLivePreview']
>();
const projectionWorkObservers = Facet.define<
	(work: StructuredListProjectionWork) => void
>();
const inactiveProjectionUpdate = Symbol('inactive-projection-update');
const projectionFieldUpdateDecisions = new WeakMap<
	Transaction,
	typeof inactiveProjectionUpdate | ProjectionUpdateDecision
>();
const publicProjectionInvalidations = new WeakMap<Transaction, ProjectionInvalidation>();

function recordProjectionWork(state: EditorState, work: StructuredListProjectionWork): void {
	for (const observer of state.facet(projectionWorkObservers)) observer(work);
}

function enumerateProjectionItems(
	state: EditorState,
	within?: readonly SourceRange[],
): ReturnType<typeof enumerateListItems> {
	recordProjectionWork(state, 'enumerate');
	return enumerateListItems(state, within);
}

function projectionContexts(
	state: EditorState,
	items: ReturnType<typeof enumerateListItems>,
): ReturnType<typeof buildProjectionContexts> {
	recordProjectionWork(state, 'contexts');
	return buildProjectionContexts(state, items);
}

export function observeStructuredListProjectionWork(
	observer: (work: StructuredListProjectionWork) => void,
): Extension {
	return projectionWorkObservers.of(observer);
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

function changedTextHasNewline(transaction: Transaction, span: ChangedSpan): boolean {
	const oldText = transaction.startState.sliceDoc(span.oldRange.from, span.oldRange.to);
	const newText = transaction.state.sliceDoc(span.newRange.from, span.newRange.to);
	return oldText.includes('\n') || newText.includes('\n');
}

function intersectsChange(range: SourceRange, change: SourceRange): boolean {
	if (change.from === change.to) return range.from <= change.from && change.from < range.to;
	return range.from < change.to && change.from < range.to;
}

function discoveryPositions(state: EditorState, change: SourceRange): readonly number[] {
	const positions = new Set([
		change.from,
		change.to,
		change.from - 1,
		change.to - 1,
	]);
	return [...positions].map((position) => Math.max(0, Math.min(position, state.doc.length)));
}

function changeTouchesPrefix(state: EditorState, change: SourceRange): boolean {
	const line = state.doc.lineAt(change.from);
	if (change.to <= line.to) {
		const candidate = singleLinePrefixCandidate(state, change.from);
		if (!candidate || !intersectsChange(candidate, change)) return false;
	}
	return discoveryPositions(state, change).some((position) => {
		const item = discoverListItem(state, position);
		return item !== null && intersectsChange(item.prefix.full, change);
	});
}

function hasPrefixBoundaryChange(
	transaction: Transaction,
	spans: readonly ChangedSpan[],
): boolean {
	return spans.some((span) =>
		changeTouchesPrefix(transaction.startState, span.oldRange) ||
		changeTouchesPrefix(transaction.state, span.newRange));
}

function isListPathNode(node: SyntaxNode): boolean {
	return node.name === 'BulletList' || node.name === 'OrderedList' || node.name === 'ListItem' ||
		isObsidianListLineName(node.name);
}

function isListEnvelopeName(name: string): name is ListEnvelope['name'] {
	return name === 'BulletList' || name === 'OrderedList';
}

function hasListEnvelopeAncestor(node: SyntaxNode | null): boolean {
	for (let current = node; current; current = current.parent) {
		if (isListEnvelopeName(current.name)) return true;
	}
	return false;
}

const nonEnvelopeLeafBlocks = new Set([
	'Paragraph', 'FencedCode', 'CodeBlock', 'HTMLBlock', 'Table', 'HorizontalRule', 'LinkReference',
	'ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6',
	'SetextHeading1', 'SetextHeading2',
]);

function completeListEnvelopes(state: EditorState, availableEnd = state.doc.length): readonly ListEnvelope[] {
	const envelopes: ListEnvelope[] = [];
	syntaxTree(state).iterate({
		from: 0,
		to: availableEnd,
		enter: (node) => {
			if (nonEnvelopeLeafBlocks.has(node.name)) return false;
			if (!isListEnvelopeName(node.name)) return undefined;
			if (!hasListEnvelopeAncestor(node.node.parent)) {
				envelopes.push({ from: node.from, name: node.name, to: node.to });
			}
			return false;
		},
	});
	return envelopes;
}

function listPathAt(state: EditorState, position: number, side: -1 | 1): readonly ListPathNode[] {
	const path: ListPathNode[] = [];
	for (let node: SyntaxNode | null = syntaxTree(state).resolve(position, side); node; node = node.parent) {
		if (isListPathNode(node)) path.push({ from: node.from, name: node.name, to: node.to });
	}
	return path.reverse();
}

function samePath(left: readonly ListPathNode[], right: readonly ListPathNode[]): boolean {
	return left.length === right.length && left.every((node, index) => {
		const candidate = right[index];
		return candidate !== undefined && node.name === candidate.name &&
			node.from === candidate.from && node.to === candidate.to;
	});
}

function spanPaths(state: EditorState, range: SourceRange): readonly (readonly ListPathNode[])[] {
	if (range.from === range.to) {
		return [listPathAt(state, range.from, -1), listPathAt(state, range.from, 1)];
	}
	return [listPathAt(state, range.from, 1), listPathAt(state, range.to, -1)];
}

function syntaxForSpan(state: EditorState, range: SourceRange): SpanSyntax {
	const paths = spanPaths(state, range);
	const populated = paths.filter((path) => path.length > 0);
	if (populated.length === 0) return { kind: 'outside' };
	if (populated.length !== paths.length) return { kind: 'ambiguous' };
	const first = populated[0];
	if (!first || !populated.every((path) => samePath(first, path))) return { kind: 'ambiguous' };
	return { kind: 'list', path: first };
}

function mapRange(transaction: Transaction, range: SourceRange): SourceRange {
	const from = transaction.changes.mapPos(range.from, 1);
	const to = transaction.changes.mapPos(range.to, -1);
	return from === range.from && to === range.to ? range : { from, to };
}

function mapContainingRange(transaction: Transaction, range: SourceRange): SourceRange {
	return {
		from: transaction.changes.mapPos(range.from, -1),
		to: transaction.changes.mapPos(range.to, 1),
	};
}

function mappedPath(
	transaction: Transaction,
	path: readonly ListPathNode[],
): readonly ListPathNode[] {
	return path.map((node) => ({ ...mapRange(transaction, node), name: node.name }));
}

function outerEnvelope(path: readonly ListPathNode[]): SourceRange | null {
	const outer = path.find((node) => node.name === 'BulletList' || node.name === 'OrderedList');
	return outer ? { from: outer.from, to: outer.to } : null;
}

function expandBackwardItems(
	doc: EditorState['doc'],
	items: readonly ProjectionAuthority['items'][number][],
	hitIndex: number,
	bounds: { minFrom: number; maxTo: number },
): void {
	for (let i = hitIndex - 1; i >= 0; i--) {
		const prev = items[i]!.item;
		if (prev.to < bounds.minFrom && doc.lineAt(bounds.minFrom).number - doc.lineAt(prev.to).number > 2) break;
		if (prev.from < bounds.minFrom) bounds.minFrom = prev.from;
		if (prev.to > bounds.maxTo) bounds.maxTo = prev.to;
	}
}

function expandForwardItems(
	doc: EditorState['doc'],
	items: readonly ProjectionAuthority['items'][number][],
	hitIndex: number,
	bounds: { minFrom: number; maxTo: number },
): void {
	for (let i = hitIndex + 1; i < items.length; i++) {
		const next = items[i]!.item;
		if (next.from > bounds.maxTo && doc.lineAt(next.from).number - doc.lineAt(bounds.maxTo).number > 2) break;
		if (next.to > bounds.maxTo) bounds.maxTo = next.to;
	}
}

function expandBoundsAcrossNonBlankLines(
	doc: EditorState['doc'],
	bounds: { minFrom: number; maxTo: number },
): void {
	let startLine = doc.lineAt(bounds.minFrom).number;
	let endLine = doc.lineAt(bounds.maxTo).number;
	let steps = 0;
	while (startLine > 1 && steps < 128 && doc.line(startLine - 1).text.trim().length > 0) {
		startLine--;
		steps++;
	}
	while (endLine < doc.lines && steps < 128 && doc.line(endLine + 1).text.trim().length > 0) {
		endLine++;
		steps++;
	}
	bounds.minFrom = Math.min(bounds.minFrom, doc.line(startLine).from);
	bounds.maxTo = Math.max(bounds.maxTo, doc.line(endLine).to);
}

function hypermdCachedComponentEnvelope(
	transaction: Transaction,
	cachedOldAuthority: ProjectionAuthority | null,
	oldRange: SourceRange,
): SourceRange | null {
	if (!cachedOldAuthority || cachedOldAuthority.items.length === 0) return null;
	const items = cachedOldAuthority.items;
	const hitIndex = items.findIndex(({ item }) => item.from <= oldRange.to && oldRange.from <= item.to);
	if (hitIndex < 0) return null;
	const doc = transaction.startState.doc;
	const bounds = { minFrom: items[hitIndex]!.item.from, maxTo: items[hitIndex]!.item.to };
	expandBoundsAcrossNonBlankLines(doc, bounds);
	expandBackwardItems(doc, items, hitIndex, bounds);
	expandForwardItems(doc, items, hitIndex, bounds);
	expandBoundsAcrossNonBlankLines(doc, bounds);
	return mapContainingRange(transaction, { from: bounds.minFrom, to: bounds.maxTo });
}

function matchingEnvelope(
	transaction: Transaction,
	oldPath: readonly ListPathNode[],
	newPath: readonly ListPathNode[],
	cachedOldAuthority: ProjectionAuthority | null,
	oldRange: SourceRange,
): SourceRange | null {
	if (!samePath(mappedPath(transaction, oldPath), newPath)) return null;
	const oldEnvelope = outerEnvelope(oldPath);
	const newEnvelope = outerEnvelope(newPath);
	if (!oldEnvelope || !newEnvelope) {
		return !oldEnvelope && !newEnvelope
			? hypermdCachedComponentEnvelope(transaction, cachedOldAuthority, oldRange)
			: null;
	}
	const mappedEnvelope = mapRange(transaction, oldEnvelope);
	return mappedEnvelope.from === newEnvelope.from && mappedEnvelope.to === newEnvelope.to
		? newEnvelope
		: null;
}

function compareSpanSyntax(
	transaction: Transaction,
	span: ChangedSpan,
	cachedOldAuthority: ProjectionAuthority | null,
): { readonly kind: 'ambiguous' | 'outside' | 'range'; readonly range?: SourceRange } {
	const oldSyntax = syntaxForSpan(transaction.startState, span.oldRange);
	const newSyntax = syntaxForSpan(transaction.state, span.newRange);
	if (oldSyntax.kind === 'outside' && newSyntax.kind === 'outside') return { kind: 'outside' };
	if (oldSyntax.kind !== 'list' || newSyntax.kind !== 'list') return { kind: 'ambiguous' };
	const envelope = matchingEnvelope(transaction, oldSyntax.path, newSyntax.path, cachedOldAuthority, span.oldRange);
	return envelope ? { kind: 'range', range: envelope } : { kind: 'ambiguous' };
}

function mergeRanges(ranges: readonly SourceRange[]): readonly SourceRange[] {
	const sorted = [...ranges].sort((left, right) => left.from - right.from || left.to - right.to);
	const merged: SourceRange[] = [];
	for (const range of sorted) {
		const previous = merged.at(-1);
		if (!previous || previous.to < range.from) {
			merged.push({ ...range });
		} else {
			merged[merged.length - 1] = { from: previous.from, to: Math.max(previous.to, range.to) };
		}
	}
	return merged;
}

function classifySyntaxInvalidation(
	transaction: Transaction,
	spans: readonly ChangedSpan[],
	cachedOldAuthority: ProjectionAuthority | null,
): ProjectionInvalidation {
	const ranges: SourceRange[] = [];
	for (const span of spans) {
		const comparison = compareSpanSyntax(transaction, span, cachedOldAuthority);
		if (comparison.kind === 'ambiguous') return { kind: 'rebuild-all' };
		if (comparison.kind === 'range' && comparison.range) ranges.push(comparison.range);
	}
	return ranges.length === 0
		? { kind: 'map-only' }
		: { kind: 'rebuild-ranges', ranges: mergeRanges(ranges) };
}

export function entryForContext(
	context: ReturnType<typeof buildProjectionContexts>[number],
): ProjectionEntry {
	const marker = markerForProjection(context, prefixPolicy);
	const outerMarker = context.block.prefix.outerMarker;
	const markerEnd = outerMarker.to - context.block.prefix.separatorText.length;
	return {
		collapsedSeparator: null,
		blankRuns: context.blankRuns,
		item: { ...context.block.item },
		marker,
		ownedLines: context.ownedLines.map((line) => ({
			...line,
			prefix: { ...line.prefix },
			range: { ...line.range },
		})),
		prefix: { from: context.block.lineFrom, to: context.block.prefix.full.to },
		replacement: {
			from: markerEnd - context.block.prefix.markerText.length,
			to: markerEnd,
		},
		taskToken: context.block.prefix.taskToken
			? { ...context.block.prefix.taskToken }
			: null,
		widget: new StructuredListMarkerWidget(marker),
	};
}

function projectionAuthority(
	state: EditorState,
	entries: readonly ProjectionEntry[],
): ProjectionAuthority {
	recordProjectionWork(state, 'authority');
	const syntax = projectionSyntaxAuthority(state);
	return {
		envelopes: completeListEnvelopes(state, syntax.availableEnd),
		envelopesComplete: syntaxAuthorityCompletesDocument(syntax, state.doc.length),
		items: entries,
		syntax,
	};
}

function syntaxAvailableEnd(state: EditorState, tree: Tree): number {
	let low = 0, high = state.doc.length;
	if (syntaxTreeAvailable(state, high)) return high;
	const treeLen = tree.length;
	if (treeLen < high && syntaxTreeAvailable(state, treeLen) && !syntaxTreeAvailable(state, treeLen + 1)) {
		return treeLen;
	}
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (syntaxTreeAvailable(state, mid)) low = mid;
		else high = mid - 1;
	}
	return low;
}

function projectionSyntaxAuthority(state: EditorState): ProjectionSyntaxAuthority {
	const tree = syntaxTree(state);
	const availableEnd = syntaxAvailableEnd(state, tree);
	return {
		availableEnd,
		complete: availableEnd === state.doc.length,
		parsedTo: tree.length,
		tree,
	};
}

function sameSyntaxAuthority(
	left: ProjectionSyntaxAuthority,
	right: ProjectionSyntaxAuthority,
): boolean {
	return left.tree === right.tree &&
		left.parsedTo === right.parsedTo &&
		left.availableEnd === right.availableEnd &&
		left.complete === right.complete;
}

function syntaxAuthorityCompletesDocument(
	authority: ProjectionSyntaxAuthority,
	documentLength: number,
): boolean {
	return authority.complete && authority.parsedTo === documentLength;
}

export function projectionEntries(
	state: EditorState,
	within?: readonly SourceRange[],
	ownsLine: (lineFrom: number) => boolean = () => true,
): readonly ProjectionEntry[] {
	const mapped = state.facet(containerListProjections).flatMap(provider => provider(state));
	const mappedLines = new Set(mapped.map(entry => entry.prefix.from));
	const items = enumerateProjectionItems(state, within).filter(item => {
		const lineFrom = state.doc.lineAt(item.itemNode.from).from;
		return !mappedLines.has(lineFrom) && ownsLine(lineFrom);
	});
	return validatedEntries(state, projectionContexts(state, items).map(entryForContext));
}

function projectionAnalysis(state: EditorState): ProjectionAnalysis {
	const entries = projectionEntries(state);
	return { authority: projectionAuthority(state, entries), entries };
}

function mapAuthority(
	transaction: Transaction,
	authority: ProjectionAuthority,
	mappedSyntax: ProjectionSyntaxAuthority = authority.syntax,
): ProjectionAuthority {
	return {
		envelopes: authority.envelopes.map((envelope) => ({
			...mapRange(transaction, envelope),
			name: envelope.name,
		})),
		envelopesComplete: authority.envelopesComplete,
		items: authority.items.map((item) => ({
			blankRuns: item.blankRuns && mapListBlankRuns(item.blankRuns,at=>transaction.changes.mapPos(at)),
			item: mapRange(transaction, item.item),
			marker: item.marker,
			ownedLines: item.ownedLines.map((line) => ({
				...line,
				...(line.listExitGaps ? {listExitGaps:{...line.listExitGaps,separators:line.listExitGaps.separators.map(at=>transaction.changes.mapPos(at,1))}} : {}),
				prefix: mapRange(transaction, line.prefix),
				range: mapRange(transaction, line.range),
			})),
			prefix: mapRange(transaction, item.prefix),
			replacement: mapRange(transaction, item.replacement),
			taskToken: item.taskToken ? mapRange(transaction, item.taskToken) : null,
		})),
		syntax: mappedSyntax,
	};
}

function sameRange(left: SourceRange, right: SourceRange): boolean {
	return left.from === right.from && left.to === right.to;
}

function pairwiseEqual<T>(
	left: readonly T[],
	right: readonly T[],
	equal: (leftValue: T, rightValue: T) => boolean,
): boolean {
	return left.length === right.length && left.every((value, index) => {
		const candidate = right[index];
		return candidate !== undefined && equal(value, candidate);
	});
}

function sameEnvelope(left: ListEnvelope, right: ListEnvelope): boolean {
	return left.name === right.name && sameRange(left, right);
}

function sameMarker(left: StructuredListMarker, right: StructuredListMarker): boolean {
	const leftFacts = [left.depth, left.kind, left.label, left.shape];
	const rightFacts = [right.depth, right.kind, right.label, right.shape];
	return leftFacts.every((value, index) => value === rightFacts[index]);
}

function sameBlankRuns(left: readonly ListBlankRun[] = [], right: readonly ListBlankRun[] = []): boolean {
	return pairwiseEqual(left,right,(a,b)=>sameRange(a.range,b.range) &&
		pairwiseEqual(a.rows,b.rows,(x,y)=>x.at===y.at && x.kind===y.kind) &&
		pairwiseEqual(a.editableBodies,b.editableBodies,sameRange) &&
		pairwiseEqual(a.transparentRanges,b.transparentRanges,sameRange));
}

function sameOwnedLine(left: ProjectionOwnedLine, right: ProjectionOwnedLine): boolean {
	const leftFacts = [left.depth, left.kind, left.ownerKind, left.rendering];
	const rightFacts = [right.depth, right.kind, right.ownerKind, right.rendering];
	return leftFacts.every((value, index) => value === rightFacts[index]) &&
		sameExitGaps(left.listExitGaps, right.listExitGaps) &&
		sameRange(left.prefix, right.prefix) && sameRange(left.range, right.range);
}

function sameAuthorityItem(
	left: ProjectionAuthorityItem,
	right: ProjectionAuthorityItem,
): boolean {
	if (!sameBlankRuns(left.blankRuns,right.blankRuns)) return false;
	const leftRanges = [left.item, left.prefix, left.replacement];
	const rightRanges = [right.item, right.prefix, right.replacement];
	return pairwiseEqual(leftRanges, rightRanges, sameRange) && sameMarker(left.marker, right.marker) &&
		(left.taskToken === null
			? right.taskToken === null
			: right.taskToken !== null && sameRange(left.taskToken, right.taskToken)) &&
		pairwiseEqual(left.ownedLines, right.ownedLines, sameOwnedLine);
}

function mapOnlyAuthorityAgrees(
	transaction: Transaction,
	oldAuthority: ProjectionAuthority,
	newAuthority: ProjectionAuthority,
): boolean {
	const mappedOld = mapAuthority(transaction, oldAuthority);
	return pairwiseEqual(mappedOld.envelopes, newAuthority.envelopes, sameEnvelope) &&
		pairwiseEqual(mappedOld.items, newAuthority.items, sameAuthorityItem);
}

function topLevelBlockAt(
	state: EditorState,
	position: number,
	side: -1 | 1,
): SyntaxNode | null {
	let node = syntaxTree(state).resolve(position, side);
	while (node.parent?.parent) node = node.parent;
	return node.parent ? node : null;
}

function blocksAroundSpan(state: EditorState, range: SourceRange): readonly SyntaxNode[] {
	const positions = range.from === range.to
		? [[range.from, -1], [range.from, 1]] as const
		: [
			[range.from, -1],
			[range.from, 1],
			[range.to, -1],
			[range.to, 1],
		] as const;
	const blocks = new Map<string, SyntaxNode>();
	for (const [position, side] of positions) {
		const block = topLevelBlockAt(state, position, side);
		if (block) blocks.set(`${block.from}:${block.to}:${block.name}`, block);
	}
	return [...blocks.values()].sort((left, right) => left.from - right.from || left.to - right.to);
}

function matchesMappedChildNode(
	transaction: Transaction,
	oldNode: SyntaxFingerprintNode,
	newNode: SyntaxFingerprintNode,
): boolean {
	if (oldNode.name !== newNode.name) return false;
	return sameRange(mapContainingRange(transaction, oldNode), newNode) ||
		sameRange(mapRange(transaction, oldNode), newNode);
}

function sameSyntaxSubtree(
	transaction: Transaction,
	oldNode: SyntaxNode,
	newNode: SyntaxNode,
): boolean {
	if (!matchesMappedChildNode(transaction, oldNode, newNode)) return false;
	if (oldNode.tree !== null && oldNode.tree === newNode.tree) return true;
	let oldChild = oldNode.firstChild;
	let newChild = newNode.firstChild;
	while (oldChild && newChild) {
		if (!sameSyntaxSubtree(transaction, oldChild, newChild)) return false;
		oldChild = oldChild.nextSibling;
		newChild = newChild.nextSibling;
	}
	return oldChild === null && newChild === null;
}

function sameSyntaxFingerprint(
	transaction: Transaction,
	oldBlock: SyntaxNode,
	newBlock: SyntaxNode,
): boolean {
	if (oldBlock.name !== newBlock.name ||
		!sameRange(mapContainingRange(transaction, oldBlock), newBlock)) return false;
	return sameSyntaxSubtree(transaction, oldBlock, newBlock);
}

function spanHasStableBlockFingerprint(
	transaction: Transaction,
	span: ChangedSpan,
	availableEnd: number,
): boolean {
	const oldBlocks = blocksAroundSpan(transaction.startState, span.oldRange);
	const newBlocks = blocksAroundSpan(transaction.state, span.newRange);
	if (oldBlocks.length === 0 || newBlocks.length === 0) return false;
	if (newBlocks.some((block) => block.to > availableEnd)) return false;
	if (oldBlocks.some((block) => isListEnvelopeName(block.name)) ||
		newBlocks.some((block) => isListEnvelopeName(block.name))) return false;
	return pairwiseEqual(oldBlocks, newBlocks, (oldBlock, newBlock) =>
		sameSyntaxFingerprint(transaction, oldBlock, newBlock));
}

function changeCanAlterEnvelope(change: SourceRange, envelope: SourceRange): boolean {
	if (change.from === change.to) {
		return envelope.from <= change.from && change.from <= envelope.to;
	}
	return change.from <= envelope.to && envelope.from <= change.to;
}

function isHypermdOutsideSpanStable(
	transaction: Transaction,
	authority: ProjectionAuthority,
	spans: readonly ChangedSpan[],
): boolean {
	if (authority.envelopes.length > 0) return true;
	if (spans.length !== 1) return false;
	const s = spans[0]!;
	return isSingleLineBlockStructureStable(
		transaction.startState.doc,
		transaction.newDoc,
		s.oldRange.from,
		s.oldRange.to,
		s.newRange.from,
		s.newRange.to,
	);
}

function cachedAuthoritySupportsBoundedMap(
	transaction: Transaction,
	authority: ProjectionAuthority,
	availableEnd: number,
): boolean {
	const spans = changedSpans(transaction);
	if (!isHypermdOutsideSpanStable(transaction, authority, spans)) return false;
	const mappedEnvelopes = authority.envelopes.map((envelope) => mapRange(transaction, envelope));
	return spans.every((span) =>
		!authority.envelopes.some((envelope) => changeCanAlterEnvelope(span.oldRange, envelope)) &&
		!mappedEnvelopes.some((envelope) => changeCanAlterEnvelope(span.newRange, envelope)) &&
		!authority.items.some((item) => changeCanAlterEnvelope(span.oldRange, item.item)) &&
		spanHasStableBlockFingerprint(transaction, span, availableEnd));
}

const unsafeOutsideListSliceChars = /[\n*_~\x60$<>[\]&\\!|#]| {2}/u;
const angleOrEntityNeighbor = /[<>&]/u;
const splittablePairedDelimiter = /[*_~=$\x60]/u;
const listOrBlockLineStart = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)]|#{1,6}[ \t]|`{3,}|~{3,}|<|<!--|\$\$|\|)/u;
const codeFenceLinePattern = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:`{3,}|~{3,})/u;
const detailsTagLinePattern = /<\s*\/?\s*details\b/iu;

function isOutsideAllCachedLists(authority: ProjectionAuthority, range: SourceRange): boolean {
	return !authority.envelopes.some(e => changeCanAlterEnvelope(range, e)) &&
		!authority.items.some(i => changeCanAlterEnvelope(range, i.item));
}

function findContainingTopLevelCodeBlock(state: EditorState, from: number) {
	const blocks = getParagraphProjectionState(state)?.authority.blocks;
	if (!blocks || blocks.length === 0) return null;
	let low = 0, high = blocks.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (blocks[mid]!.to < from) low = mid + 1;
		else high = mid;
	}
	const block = blocks[low];
	return block?.kind === 'code-block' ? block : null;
}

function isFencedCodeBlockInteriorLine(
	blockFirstLineText: string,
	oldLineText: string,
	newLineText: string,
): boolean {
	if (!codeFenceLinePattern.test(blockFirstLineText)) return false;
	if (codeFenceLinePattern.test(oldLineText) || codeFenceLinePattern.test(newLineText)) return false;
	return !detailsTagLinePattern.test(oldLineText) && !detailsTagLinePattern.test(newLineText);
}

function isInsideConfirmedTopLevelCodeBlock(
	transaction: Transaction,
	span: ChangedSpan,
	oldLine: { readonly from: number; readonly to: number; readonly text: string },
	newLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	const block = findContainingTopLevelCodeBlock(transaction.startState, span.oldRange.from);
	if (!block || oldLine.from <= block.from || oldLine.to >= block.to) return false;
	const openerText = transaction.startState.doc.lineAt(block.from).text;
	if (!isFencedCodeBlockInteriorLine(openerText, oldLine.text, newLine.text)) return false;
	return !changedTextHasNewline(transaction, span);
}

function hasUnsafeOutsideListChangedSlices(transaction: Transaction, span: ChangedSpan): boolean {
	const removed = span.oldRange.from < span.oldRange.to
		? transaction.startState.doc.sliceString(span.oldRange.from, span.oldRange.to)
		: '';
	const inserted = span.newRange.from < span.newRange.to
		? transaction.newDoc.sliceString(span.newRange.from, span.newRange.to)
		: '';
	return unsafeOutsideListSliceChars.test(removed) || unsafeOutsideListSliceChars.test(inserted);
}

function isInsideAngleTagOnLine(lineText: string, relFrom: number, relTo: number): boolean {
	const ltBefore = lineText.lastIndexOf('<', relFrom);
	return ltBefore >= 0 && lineText.indexOf('>', ltBefore) >= relTo;
}

function isSplitPairedDelimiter(before: string, after: string): boolean {
	return before.length > 0 && before === after && splittablePairedDelimiter.test(before);
}

function hasUnsafeOutsideListNeighbor(
	doc: EditorState['doc'],
	oldLine: { readonly from: number; readonly to: number; readonly text: string },
	oldRange: SourceRange,
): boolean {
	const before = oldRange.from > oldLine.from ? doc.sliceString(oldRange.from - 1, oldRange.from) : '';
	const after = oldRange.to < oldLine.to ? doc.sliceString(oldRange.to, oldRange.to + 1) : '';
	if (before === '\\' || angleOrEntityNeighbor.test(before + after)) return true;
	if (isSplitPairedDelimiter(before, after)) return true;
	return isInsideAngleTagOnLine(oldLine.text, oldRange.from - oldLine.from, oldRange.to - oldLine.from);
}

function isSafeOutsideListProseChange(
	transaction: Transaction,
	span: ChangedSpan,
	hull: ChangedSpan,
	oldLine: { readonly from: number; readonly to: number; readonly text: string },
	newLine: { readonly from: number; readonly to: number; readonly text: string },
): boolean {
	if (!isSingleLineBlockStructureStable(
		transaction.startState.doc,
		transaction.newDoc,
		hull.oldRange.from,
		hull.oldRange.to,
		hull.newRange.from,
		hull.newRange.to,
	)) {
		return false;
	}
	if (hasUnsafeOutsideListChangedSlices(transaction, span)) return false;
	if (/(?:\\| {2})$/u.test(oldLine.text) || /(?:\\| {2})$/u.test(newLine.text)) return false;
	return !hasUnsafeOutsideListNeighbor(transaction.startState.doc, oldLine, span.oldRange);
}

function isSafeSyntaxFreeSpan(
	transaction: Transaction,
	authority: ProjectionAuthority,
	span: ChangedSpan,
	hull: ChangedSpan,
): boolean {
	if (!isOutsideAllCachedLists(authority, span.oldRange)) return false;
	const oldLine = transaction.startState.doc.lineAt(span.oldRange.from);
	if (span.oldRange.to > oldLine.to) return false;
	const newLine = transaction.newDoc.lineAt(span.newRange.from);
	if (span.newRange.to > newLine.to) return false;
	if (isInsideConfirmedTopLevelCodeBlock(transaction, span, oldLine, newLine)) return true;
	if (span.oldRange.from === oldLine.from) return false;
	if (listOrBlockLineStart.test(oldLine.text) || listOrBlockLineStart.test(newLine.text)) return false;
	return isSafeOutsideListProseChange(transaction, span, hull, oldLine, newLine);
}

function allowsFastOutsideEffects(transaction: Transaction): boolean {
	if (transaction.annotation(structuralEditAnnotation) !== undefined || transaction.reconfigured) return false;
	return !transaction.effects.some(e =>
		!isNumberingIntentEffect(e) && !e.is(compositionStarted) && !e.is(compositionEnded));
}

function spanCoveredByPartialAuthority(authority: ProjectionAuthority, span: ChangedSpan): boolean {
	const availableEnd = authority.syntax.availableEnd;
	return span.oldRange.to < availableEnd || span.oldRange.from > availableEnd + 2;
}

function authorityCoversOutsideSpans(authority: ProjectionAuthority, spans: readonly ChangedSpan[]): boolean {
	if (authority.envelopesComplete) return true;
	if (authority.syntax.availableEnd < 4096) return false;
	return spans.every(span => spanCoveredByPartialAuthority(authority, span));
}

function buildFastOutsideMappedSyntax(
	transaction: Transaction,
	authority: ProjectionAuthority,
): ProjectionSyntaxAuthority {
	const docLen = transaction.newDoc.length;
	if (authority.envelopesComplete) {
		return { availableEnd: docLen, complete: true, parsedTo: docLen, tree: null };
	}
	return {
		availableEnd: transaction.changes.mapPos(authority.syntax.availableEnd, 1),
		complete: false,
		parsedTo: transaction.changes.mapPos(authority.syntax.parsedTo, 1),
		tree: null,
	};
}

function computeSingleLineSpanHull(transaction: Transaction, spans: readonly ChangedSpan[]): ChangedSpan | null {
	if (spans.length === 0) return null;
	if (spans.length === 1) return spans[0]!;
	const firstOldLine = transaction.startState.doc.lineAt(spans[0]!.oldRange.from).from;
	const firstNewLine = transaction.newDoc.lineAt(spans[0]!.newRange.from).from;
	for (let i = 1; i < spans.length; i++) {
		const s = spans[i]!;
		if (transaction.startState.doc.lineAt(s.oldRange.from).from !== firstOldLine ||
			transaction.newDoc.lineAt(s.newRange.from).from !== firstNewLine) {
			return null;
		}
	}
	const last = spans[spans.length - 1]!;
	return {
		oldRange: { from: spans[0]!.oldRange.from, to: last.oldRange.to },
		newRange: { from: spans[0]!.newRange.from, to: last.newRange.to },
	};
}

function areAllOutsideSpansSyntaxFree(
	transaction: Transaction,
	authority: ProjectionAuthority,
	spans: readonly ChangedSpan[],
): boolean {
	const hull = computeSingleLineSpanHull(transaction, spans);
	if (!hull) return false;
	return authorityCoversOutsideSpans(authority, spans) &&
		spans.every(span => isSafeSyntaxFreeSpan(transaction, authority, span, hull));
}

function tryFastSyntaxFreeOutsideMap(
	transaction: Transaction,
	cachedOldAuthority: ProjectionAuthority | null,
): ProjectionUpdateDecision | null {
	if (!cachedOldAuthority || !transaction.docChanged || !allowsFastOutsideEffects(transaction)) {
		return null;
	}
	const spans = changedSpans(transaction);
	if (!areAllOutsideSpansSyntaxFree(transaction, cachedOldAuthority, spans)) return null;
	return {
		analysis: null,
		invalidation: { kind: 'map-only' },
		mappedSyntax: buildFastOutsideMappedSyntax(transaction, cachedOldAuthority),
	};
}

function localProjectionInvalidation(
	transaction: Transaction,
	cachedOldAuthority: ProjectionAuthority | null,
): ProjectionInvalidation {
	if (!transaction.docChanged) return { kind: 'map-only' };
	if (transaction.annotation(structuralEditAnnotation) !== undefined) return { kind: 'rebuild-all' };
	const spans = changedSpans(transaction);
	if (spans.some((span) => changedTextHasNewline(transaction, span))) return { kind: 'rebuild-all' };
	if (hasPrefixBoundaryChange(transaction, spans)) return { kind: 'rebuild-all' };
	return classifySyntaxInvalidation(transaction, spans, cachedOldAuthority);
}

function emptyBodyOwnershipChanged(transaction: Transaction): boolean {
	return transaction.startState.field(emptyBodyState, false) !== transaction.state.field(emptyBodyState, false) ||
		transaction.startState.field(createdBodyOwnershipState, false) !== transaction.state.field(createdBodyOwnershipState, false);
}

function isCompletedBackgroundRefresh(
	oldAuthority: ProjectionAuthority,
	currentSyntax: ProjectionSyntaxAuthority,
	reconfigured: boolean,
): boolean {
	if (!oldAuthority.envelopesComplete || reconfigured) return false;
	return currentSyntax.complete && (oldAuthority.syntax.tree === null || !oldAuthority.syntax.complete);
}

function isNoOpCompleteNonDocUpdate(oldAuthority: ProjectionAuthority, transaction: Transaction): boolean {
	return oldAuthority.envelopesComplete &&
		oldAuthority.syntax.complete &&
		!transaction.reconfigured;
}

function shouldDeferIncompleteListBgTick(
	oldAuthority: ProjectionAuthority,
	currentSyntax: ProjectionSyntaxAuthority,
	transaction: Transaction,
): boolean {
	if (currentSyntax.complete) return false;
	return shouldDeferViewportBackgroundTick(
		transaction,
		oldAuthority.syntax.availableEnd,
		currentSyntax.availableEnd,
	);
}

function classifyCompleteEnvelopeNonDocUpdate(
	transaction: Transaction,
	oldAuthority: ProjectionAuthority,
	invalidation: ProjectionInvalidation,
): ProjectionUpdateDecision {
	const currentSyntax = projectionSyntaxAuthority(transaction.state);
	if (isCompletedBackgroundRefresh(oldAuthority, currentSyntax, false)) {
		return { analysis: null, invalidation, mappedSyntax: currentSyntax };
	}
	return { analysis: null, invalidation };
}

function classifyNonDocumentProjectionUpdate(
	transaction: Transaction,
	cachedOldAuthority: ProjectionAuthority | null,
	invalidation: ProjectionInvalidation,
): ProjectionUpdateDecision {
	if (emptyBodyOwnershipChanged(transaction)) {
		return { analysis: projectionAnalysis(transaction.state), invalidation: { kind: 'rebuild-all' } };
	}
	if (!cachedOldAuthority || isNoOpCompleteNonDocUpdate(cachedOldAuthority, transaction)) {
		return { analysis: null, invalidation };
	}
	if (cachedOldAuthority.envelopesComplete && !transaction.reconfigured) {
		return classifyCompleteEnvelopeNonDocUpdate(transaction, cachedOldAuthority, invalidation);
	}
	const currentSyntax = projectionSyntaxAuthority(transaction.state);
	if (sameSyntaxAuthority(cachedOldAuthority.syntax, currentSyntax) ||
		shouldDeferIncompleteListBgTick(cachedOldAuthority, currentSyntax, transaction)) {
		return { analysis: null, invalidation };
	}
	return {
		analysis: projectionAnalysis(transaction.state),
		invalidation: { kind: 'rebuild-all' },
	};
}

function classifyCachedDocumentMap(
	transaction: Transaction,
	cachedOldAuthority: ProjectionAuthority,
	invalidation: ProjectionInvalidation,
): ProjectionUpdateDecision {
	const mappedSyntax = projectionSyntaxAuthority(transaction.state);
	const spans = changedSpans(transaction);
	if (authorityCoversOutsideSpans(cachedOldAuthority, spans) &&
		cachedAuthoritySupportsBoundedMap(transaction, cachedOldAuthority, mappedSyntax.availableEnd)) {
		return { analysis: null, invalidation, mappedSyntax };
	}
	return {
		analysis: projectionAnalysis(transaction.state),
		invalidation: { kind: 'rebuild-all' },
	};
}

function classifyProjectionUpdate(
	transaction: Transaction,
	cachedOldAuthority: ProjectionAuthority | null,
): ProjectionUpdateDecision {
	const fastOutside = tryFastSyntaxFreeOutsideMap(transaction, cachedOldAuthority);
	if (fastOutside) return fastOutside;
	const invalidation = localProjectionInvalidation(transaction, cachedOldAuthority);
	if (!transaction.docChanged) {
		return classifyNonDocumentProjectionUpdate(
			transaction,
			cachedOldAuthority,
			invalidation,
		);
	}
	if (invalidation.kind !== 'map-only') {
		return { analysis: null, invalidation };
	}
	if (cachedOldAuthority) {
		return classifyCachedDocumentMap(transaction, cachedOldAuthority, invalidation);
	}
	const oldAuthority = projectionAnalysis(transaction.startState).authority;
	const analysis = projectionAnalysis(transaction.state);
	return {
		analysis,
		invalidation: mapOnlyAuthorityAgrees(transaction, oldAuthority, analysis.authority)
			? invalidation
			: { kind: 'rebuild-all' },
	};
}

export function classifyProjectionInvalidation(
	transaction: Transaction,
): ProjectionInvalidation {
	const cached = publicProjectionInvalidations.get(transaction);
	if (cached) return cached;
	const field = transaction.startState.field(structuredListProjectionField, false);
	if (!field) {
		const invalidation = classifyProjectionUpdate(transaction, null).invalidation;
		publicProjectionInvalidations.set(transaction, invalidation);
		return invalidation;
	}
	transaction.state.field(structuredListProjectionField, false);
	const fieldDecision = projectionFieldUpdateDecisions.get(transaction);
	const invalidation = fieldDecision === inactiveProjectionUpdate
		? classifyProjectionUpdate(transaction, null).invalidation
		: fieldDecision?.invalidation ?? { kind: 'rebuild-all' };
	publicProjectionInvalidations.set(transaction, invalidation);
	return invalidation;
}

export function validateProjectionOwnedLineRange(
	state: EditorState,
	ownerItem: SourceRange,
	range: SourceRange,
): void {
	if (range.from < 0 || range.from > range.to) {
		throw new Error('Invalid projection-owned line range');
	}
	if (range.to > state.doc.length) {
		throw new Error('Projection-owned line range is outside the editor document');
	}
	if (range.from < ownerItem.from || range.to > ownerItem.to) {
		throw new Error('Projection-owned line must remain inside its owner item');
	}
	const physicalLine = state.doc.lineAt(range.from);
	if (physicalLine.from !== range.from) {
		throw new Error('Projection-owned line must start at a physical source line boundary');
	}
	if (physicalLine.to !== range.to) {
		throw new Error('Projection-owned line must cover one complete physical source line');
	}
}

function validateOwnedLine(
	state: EditorState,
	entry: ProjectionEntry,
	line: ProjectionOwnedLine,
	ownedLineStarts: Set<number>,
): void {
	validateProjectionOwnedLineRange(state, entry.item, line.range);
	if (ownedLineStarts.has(line.range.from)) {
		throw new Error('Duplicate projection-owned physical line start');
	}
	ownedLineStarts.add(line.range.from);
}

function validateTaskToken(entry: ProjectionEntry): void {
	if ((entry.marker.kind === 'task') !== (entry.taskToken !== null)) {
		throw new Error('Task projection must retain exactly one task token');
	}
	if (!entry.taskToken) return;
	if (entry.taskToken.from < entry.prefix.from ||
		entry.taskToken.from >= entry.taskToken.to ||
		entry.taskToken.to > entry.prefix.to) {
		throw new Error('Task token must remain inside its protected prefix');
	}
}

function validateEntry(
	state: EditorState,
	entry: ProjectionEntry,
	previous: ProjectionEntry | undefined,
	ownedLineStarts: Set<number>,
): void {
	if (entry.prefix.from >= entry.prefix.to) throw new Error('Invalid prefix projection range');
	if (previous && entry.prefix.from < previous.prefix.to) {
		throw new Error('Duplicate or overlapping prefix projection ranges');
	}
	if (entry.replacement.from < entry.prefix.from || entry.replacement.to > entry.prefix.to) {
		throw new Error('Marker replacement must remain inside its protected prefix');
	}
	validateTaskToken(entry);
	for (const line of entry.ownedLines) {
		validateOwnedLine(state, entry, line, ownedLineStarts);
	}
}

function validatedEntries(
	state: EditorState,
	entries: readonly ProjectionEntry[],
): readonly ProjectionEntry[] {
	const sorted = [...entries].sort((left, right) => left.prefix.from - right.prefix.from);
	const ownedLineStarts = new Set<number>();
	for (let index = 0; index < sorted.length; index += 1) {
		const entry = sorted[index];
		if (!entry) throw new Error('Projection entry vanished during validation');
		validateEntry(state, entry, sorted[index - 1], ownedLineStarts);
	}
	return Object.freeze(sorted);
}

function ownedLineClass(line: ProjectionOwnedLine, emptyBody: boolean, orderedTask: boolean): string {
	const kind = emptyBody ? 'paraflow-list-continuation-line' : line.kind === 'blank'
		? 'paraflow-list-owned-blank-line'
		: `paraflow-list-${line.kind}-line`;
	const rendering = line.rendering === 'projected'
		? `paraflow-list-owned-line-${line.depth + 1}`
		: 'paraflow-list-owned-line--native-depth';
	return [
		'paraflow-list-owned-line',
		kind,
		`paraflow-list-owned-line--${line.ownerKind}`,
		...(orderedTask ? ['paraflow-list-owned-line--ordered-task'] : []),
		rendering,
	].join(' ');
}

function emptyBodyLine(_entry: ProjectionEntry, line: ProjectionOwnedLine): boolean {
	return line.rendering === 'projected' && line.kind !== 'blank' &&
		line.prefix.to === line.range.to && line.prefix.from < line.prefix.to;
}

function sentinelDecorations(entry: ProjectionEntry) {
	const from = entry.taskToken?.to ?? entry.replacement.to + 1;
	return from < entry.prefix.to ? [Decoration.replace({}).range(from, entry.prefix.to)] : [];
}

function markerLineDecorations(entry: ProjectionEntry): Range<Decoration>[] {
	const projectedDepth = entry.marker.depth < 6;
	const orderedTask = entry.marker.kind === 'task' && entry.marker.label !== null;
	if (!projectedDepth && !orderedTask) return [];
	const classes = [];
	if (projectedDepth) classes.push('paraflow-list-marker-line');
	if (orderedTask) classes.push('paraflow-list-owned-line--ordered-task');
	return [Decoration.line({ attributes: {
		class: classes.join(' '),
		...(projectedDepth ? { style: `--paraflow-list-depth:${entry.marker.depth}` } : {}),
	} }).range(entry.prefix.from)];
}

function bodySeparatorClass(line: ProjectionOwnedLine): string {
	return 'paraflow-list-body-separator' + (line.prefix.from === line.prefix.to
		? ' paraflow-list-paragraph-separator paraflow-list-owned-blank-line' : '');
}

function exitBodyClasses(line: ProjectionOwnedLine): string {
	return (line.listExitGaps ? ' paraflow-list-exit-body' : '') +
		(line.listExitGaps?.before ? ' paraflow-list-exit-gap-before' : '') +
		(line.listExitGaps?.after ? ' paraflow-list-exit-gap-after' : '');
}

function blankRowClasses(line: ProjectionOwnedLine, blankRows: ReadonlyMap<number, string>): string {
	if ((line.kind !== 'blank' && line.createdBody) || !blankRows.has(line.range.from)) return '';
	return `${line.kind === 'blank' ? '' : ' paraflow-list-owned-blank-line'} paraflow-list-blank-${blankRows.get(line.range.from)!}`;
}

function ownedLineDecorationClass(
	entry: ProjectionEntry,
	line: ProjectionOwnedLine,
	bodySeparators: ReadonlySet<number>,
	blankRows: ReadonlyMap<number, string>,
): string {
	if (bodySeparators.has(line.range.from)) return bodySeparatorClass(line);
	const emptyBody = emptyBodyLine(entry, line);
	return ownedLineClass(line, emptyBody, entry.marker.kind === 'task' && entry.marker.label !== null) +
		exitBodyClasses(line) + (emptyBody ? ' paraflow-list-empty-body-line' : '') +
		blankRowClasses(line, blankRows);
}

type BlankRunRow = ListBlankRun['rows'][number];

function blankRowKindClass(kind: BlankRunRow['kind'], compact: boolean): string {
	return kind === 'gap-head' && compact ? 'gap-head paraflow-list-compact-edge' : kind;
}

function collectRunBlankRows(
	rows: readonly BlankRunRow[],
	exits: ReadonlySet<number>,
	out: Map<number, string>,
): void {
	for (let start = 0; start < rows.length;) {
		if (exits.has(rows[start]!.at)) {
			out.set(rows[start]!.at, rows[start]!.kind);
			start++;
			continue;
		}
		let end = start + 1;
		while (end < rows.length && !exits.has(rows[end]!.at)) end++;
		const compact = !rows.slice(start, end).some(row => row.kind === 'editable');
		for (let index = start; index < end; index++) {
			out.set(rows[index]!.at, blankRowKindClass(rows[index]!.kind, compact));
		}
		start = end;
	}
}

export function decorationsFor(entries: readonly ProjectionEntry[]): DecorationSet {
	const ownedLines = entries.flatMap(entry => entry.ownedLines);
	const exits = new Set(ownedLines.filter(line => line.listExitGaps).map(line => line.range.from));
	const blankRows = new Map<number, string>();
	for (const run of listBlankRuns(entries)) collectRunBlankRows(run.rows, exits, blankRows);
	const bodySeparators = new Set(ownedLines.filter(line => line.createdBody && !line.listExitGaps?.before).flatMap(body =>
		ownedLines.filter(line => line.range.to + 1 === body.range.from && line.prefix.to === line.range.to && !line.createdBody)
			.map(line => line.range.from)));
	const ownedStarts = new Set(entries.flatMap(entry=>entry.ownedLines.map(line=>line.range.from)));
	const ranges = entries.flatMap((entry) => [
		...markerLineDecorations(entry),
		...(entry.taskToken
			? []
			: [Decoration.replace({ widget: entry.widget }).range(
				entry.replacement.from,
				entry.replacement.to,
			)]),
		...(!entry.taskToken && entry.replacement.to < entry.prefix.to
			? [Decoration.replace({ widget: new StructuredListSeparatorWidget() }).range(
				entry.replacement.to, entry.replacement.to + 1,
			)] : []),
		...sentinelDecorations(entry),
		...(entry.collapsedSeparator
			? [Decoration.replace({}).range(
				entry.collapsedSeparator.from,
				entry.collapsedSeparator.to,
			)]
			: []),
		...entry.ownedLines.map((line) =>
			Decoration.line({ attributes: { class: ownedLineDecorationClass(entry, line, bodySeparators, blankRows) } }).range(line.range.from)),
		...entry.ownedLines.filter(line => emptyBodyLine(entry, line) && !bodySeparators.has(line.range.from)).map(line =>
			Decoration.replace({ widget: new StructuredListEmptyBodyWidget() }).range(line.prefix.from, line.prefix.to)),
		...entry.ownedLines.flatMap((line) => line.rendering === 'projected' && !emptyBodyLine(entry, line) && line.prefix.from < line.prefix.to
			? [Decoration.replace({}).range(line.prefix.from, line.prefix.to)]
			: []),
	]);
	for (const [at,kind] of blankRows) if (!ownedStarts.has(at)) {
		ranges.push(Decoration.line({attributes:{class:`paraflow-list-owned-blank-line paraflow-list-blank-${kind}`}}).range(at));
	}
	return Decoration.set(ranges, true);
}

function visibleEntriesForRanges(
	state: EditorState,
	entries: readonly ProjectionEntry[],
	visibleRanges: readonly { readonly from: number; readonly to: number }[],
): readonly ProjectionEntry[] {
	if (entries.length === 0 || visibleRanges.length === 0) return [];
	const selected: ProjectionEntry[] = [];
	let lastAdded = -1;
	for (const range of visibleRanges) {
		const from = state.doc.lineAt(range.from).from;
		const to = state.doc.lineAt(range.to).to;
		let low = 0, high = entries.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (entries[mid]!.prefix.to < from) low = mid + 1;
			else high = mid;
		}
		for (let i = Math.max(low, lastAdded + 1); i < entries.length; i++) {
			const entry = entries[i]!;
			if (entry.prefix.from > to) break;
			selected.push(entry);
			lastAdded = i;
		}
	}
	return selected;
}

function taskPrefixDecorations(view: EditorView, active: boolean): DecorationSet {
	if (!active) return Decoration.none;
	const projection = view.state.field(structuredListProjectionField, false);
	if (!projection?.active) return Decoration.none;
	return taskDecorationsFor(view.state, visibleEntriesForRanges(view.state, projection.entries, view.visibleRanges));
}

export function taskDecorationsFor(state: EditorState, entries: readonly ProjectionEntry[]): DecorationSet {
	return Decoration.set(entries.flatMap((entry) => {
		const token = entry.taskToken;
		if (!token) return [];
		const tokenSource = state.doc.sliceString(token.from, token.to);
		const tokenMatch = /^\[([ xX])\]([ \t]+)$/u.exec(tokenSource);
		if (!tokenMatch) throw new Error('Projected task token must include its content separator');
		return [
			Decoration.line({ class: 'paraflow-task-prefix-line' }).range(entry.prefix.from),
			Decoration.replace({
				widget: new TaskPrefixWidget(
					entry.marker,
					state.doc.sliceString(entry.replacement.to, token.from),
					tokenMatch[1]!.toLowerCase() === 'x',
					tokenMatch[2]!,
					token.from,
				),
			}).range(entry.replacement.from, token.to),
		];
	}), true);
}

function createTaskPrefixProjection(isActive: (view: EditorView) => boolean): Extension {
	return Prec.highest(ViewPlugin.fromClass(class {
		decorations: DecorationSet;
		private active: boolean;

		constructor(readonly view: EditorView) {
			this.active = isActive(view);
			this.decorations = taskPrefixDecorations(view, this.active);
		}

		update(update: ViewUpdate): void {
			const active = isActive(this.view);
			if (!update.docChanged &&
				!update.viewportChanged &&
				getStructuredListProjectionState(update.startState) ===
					getStructuredListProjectionState(update.state) &&
				active === this.active) return;
			this.active = active;
			this.decorations = taskPrefixDecorations(this.view, active);
		}
	}, {
		decorations: (value) => value.decorations,
	}));
}

function rangeIndexFor(entries: readonly ProjectionEntry[]): StructuredListRangeIndex {
	const protectedRanges = Object.freeze(entries.flatMap((entry) => [
		entry.prefix,
		...entry.ownedLines.filter((line) => line.prefix.from < line.prefix.to)
			.map((line) => line.prefix),
	]).sort((left, right) => left.from - right.from).map((range) => Object.freeze({ ...range })));
	return indexForProtectedRanges(protectedRanges);
}

function indexForProtectedRanges(protectedRanges: readonly SourceRange[]): StructuredListRangeIndex {
	const containing = (position: number): SourceRange | null => {
		let low = 0, high = protectedRanges.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (protectedRanges[mid]!.from < position) low = mid + 1;
			else high = mid;
		}
		const range = low > 0 ? protectedRanges[low - 1] : undefined;
		return range && range.from < position && position < range.to ? range : null;
	};
	return Object.freeze({
		containing,
		mapEndpoint: (position: number, bias: -1 | 1): number => {
			const range = containing(position);
			if (!range) return position;
			return bias < 0 ? range.from : range.to;
		},
		protectedRanges,
	});
}

function stateFromProjection(
	entries: readonly ProjectionEntry[],
	authority: ProjectionAuthority | null,
	active: boolean,
): ProjectionFieldState {
	const decorations = decorationsFor(entries);
	const rangeIndex = rangeIndexFor(entries);
	const atomicRanges = RangeSet.of(rangeIndex.protectedRanges.map((range) =>
		prefixRangeValue.range(range.from, range.to)));
	return Object.freeze({
		active,
		atomicRanges,
		authority,
		decorations,
		entries,
		rangeIndex,
	});
}

function stateFromAnalysis(analysis: ProjectionAnalysis): ProjectionFieldState {
	return stateFromProjection(analysis.entries, analysis.authority, true);
}

function emptyProjection(): ProjectionFieldState {
	return stateFromProjection([], null, false);
}

function livePreviewEnabled(state: EditorState): boolean {
	const predicates = state.facet(livePreviewPredicates);
	return predicates.length === 1 && predicates[0]?.(state) === true;
}

function mapEntry(transaction: Transaction, entry: ProjectionEntry): ProjectionEntry {
	return {
		blankRuns: entry.blankRuns && mapListBlankRuns(entry.blankRuns,at=>transaction.changes.mapPos(at)),
		collapsedSeparator: entry.collapsedSeparator
			? mapRange(transaction, entry.collapsedSeparator)
			: null,
		item: mapRange(transaction, entry.item),
		marker: entry.marker,
		ownedLines: entry.ownedLines.map((line) => ({
			...line,
			...(line.listExitGaps ? {listExitGaps:{...line.listExitGaps,separators:line.listExitGaps.separators.map(at=>transaction.changes.mapPos(at,1))}} : {}),
			prefix: mapRange(transaction, line.prefix),
			range: mapRange(transaction, line.range),
		})),
		prefix: mapRange(transaction, entry.prefix),
		replacement: mapRange(transaction, entry.replacement),
		taskToken: entry.taskToken ? mapRange(transaction, entry.taskToken) : null,
		widget: entry.widget,
	};
}

function intersectsAny(range: SourceRange, regions: readonly SourceRange[]): boolean {
	return regions.some((region) => range.from < region.to && region.from < range.to);
}

function rebuildAll(state: EditorState): ProjectionFieldState {
	return stateFromAnalysis(projectionAnalysis(state));
}

function firstChangedPosition(transaction: Transaction): number {
	let first = Infinity;
	transaction.changes.iterChangedRanges((fromA) => {
		if (fromA < first) first = fromA;
	});
	return first;
}

function entryMinExtent(entry: ProjectionEntry): number {
	return Math.min(entry.prefix.from, entry.blankRuns?.[0]?.range.from ?? entry.prefix.from);
}

function entryMaxExtent(entry: ProjectionEntry): number {
	const lastBlank = entry.blankRuns?.at(-1)?.range.to ?? -1;
	return Math.max(entry.item.to, lastBlank);
}

function pushDisjointEntry(merged: ProjectionEntry[], next: ProjectionEntry): void {
	const prev = merged.at(-1);
	if (prev && next.prefix.from < prev.prefix.to) {
		throw new Error('Duplicate or overlapping prefix projection ranges');
	}
	merged.push(next);
}

function mergeSortedEntries(
	left: readonly ProjectionEntry[],
	right: readonly ProjectionEntry[],
): readonly ProjectionEntry[] {
	if (right.length === 0) return Object.freeze([...left]);
	if (left.length === 0) return Object.freeze([...right]);
	const merged: ProjectionEntry[] = [];
	let i = 0, j = 0;
	while (i < left.length && j < right.length) {
		const takeLeft = left[i]!.prefix.from <= right[j]!.prefix.from;
		pushDisjointEntry(merged, takeLeft ? left[i++]! : right[j++]!);
	}
	while (i < left.length) pushDisjointEntry(merged, left[i++]!);
	while (j < right.length) pushDisjointEntry(merged, right[j++]!);
	return Object.freeze(merged);
}

function rebuildRangesAuthority(
	value: ProjectionFieldState,
	transaction: Transaction,
	entries: readonly ProjectionEntry[],
): ProjectionAuthority {
	if (!value.authority) return projectionAuthority(transaction.state, entries);
	recordProjectionWork(transaction.state, 'authority');
	return {
		envelopes: value.authority.envelopes.map((envelope) => ({
			...mapRange(transaction, envelope),
			name: envelope.name,
		})),
		envelopesComplete: value.authority.envelopesComplete,
		items: entries,
		syntax: projectionSyntaxAuthority(transaction.state),
	};
}

function computeRebuildSpliceBounds(
	ranges: readonly SourceRange[],
	changedEntries: readonly ProjectionEntry[],
): { filterFrom: number; filterTo: number } {
	let filterFrom = Math.min(...ranges.map(r => r.from));
	let filterTo = Math.max(...ranges.map(r => r.to));
	for (const entry of changedEntries) {
		filterFrom = Math.min(filterFrom, entryMinExtent(entry));
		filterTo = Math.max(filterTo, entryMaxExtent(entry));
	}
	return { filterFrom, filterTo };
}

function trySpliceRebuiltProjectionState(
	value: ProjectionFieldState,
	transaction: Transaction,
	ranges: readonly SourceRange[],
	unaffected: readonly ProjectionEntry[],
	removed: readonly ProjectionEntry[],
	rebuilt: readonly ProjectionEntry[],
	entries: readonly ProjectionEntry[],
	authority: ProjectionAuthority,
): ProjectionFieldState | null {
	if (unaffected.length === 0 || (removed.length + rebuilt.length) * 2 >= entries.length) return null;
	const { filterFrom, filterTo } = computeRebuildSpliceBounds(ranges, [...removed, ...rebuilt]);
	const overlapsUnaffected = unaffected.some(entry =>
		entryMinExtent(entry) <= filterTo && entryMaxExtent(entry) >= filterFrom);
	if (overlapsUnaffected) return null;
	const rebuiltDecos: Range<Decoration>[] = [];
	decorationsFor(rebuilt).between(0, transaction.state.doc.length, (from, to, dec) => {
		rebuiltDecos.push(dec.range(from, to));
	});
	const decorations = value.decorations.map(transaction.changes).update({
		filterFrom,
		filterTo,
		filter: () => false,
		add: rebuiltDecos,
		sort: true,
	});
	const rangeIndex = rangeIndexFor(entries);
	const rebuiltProtected = rangeIndexFor(rebuilt).protectedRanges.map(r => prefixRangeValue.range(r.from, r.to));
	const atomicRanges = value.atomicRanges.map(transaction.changes).update({
		filterFrom,
		filterTo,
		filter: () => false,
		add: rebuiltProtected,
		sort: true,
	});
	return Object.freeze({
		active: true,
		atomicRanges,
		authority,
		decorations,
		entries,
		rangeIndex,
	});
}

function expandRebuildRangesToOverlappingEntries(
	mappedEntries: readonly ProjectionEntry[],
	ranges: readonly SourceRange[],
): readonly SourceRange[] {
	const extra: SourceRange[] = [];
	for (const entry of mappedEntries) {
		const full = { from: entryMinExtent(entry), to: entryMaxExtent(entry) };
		if (intersectsAny(full, ranges)) extra.push(full);
	}
	return extra.length === 0 ? ranges : mergeRanges([...ranges, ...extra]);
}

function rebuildRanges(
	value: ProjectionFieldState,
	transaction: Transaction,
	ranges: readonly SourceRange[],
): ProjectionFieldState {
	const firstChange = firstChangedPosition(transaction);
	const mappedAll = value.entries.map(original =>
		entryMaxExtent(original) < firstChange ? original : mapEntry(transaction, original));
	const effectiveRanges = expandRebuildRangesToOverlappingEntries(mappedAll, ranges);
	const unaffected: ProjectionEntry[] = [];
	const removed: ProjectionEntry[] = [];
	for (const entry of mappedAll) {
		const full = { from: entryMinExtent(entry), to: entryMaxExtent(entry) };
		if (intersectsAny(full, effectiveRanges)) removed.push(entry);
		else unaffected.push(entry);
	}
	const rebuilt = projectionEntries(transaction.state, effectiveRanges);
	const entries = mergeSortedEntries(unaffected, rebuilt);
	const authority = rebuildRangesAuthority(value, transaction, entries);
	return trySpliceRebuiltProjectionState(
		value,
		transaction,
		effectiveRanges,
		unaffected,
		removed,
		rebuilt,
		entries,
		authority,
	) ?? stateFromProjection(entries, authority, true);
}

function createProjectionState(state: EditorState): ProjectionFieldState {
	return livePreviewEnabled(state) ? rebuildAll(state) : emptyProjection();
}

function mapOnlyProjectionState(
	value: ProjectionFieldState,
	transaction: Transaction,
	analysis: ProjectionAnalysis | null,
	mappedSyntax?: ProjectionSyntaxAuthority,
): ProjectionFieldState {
	const firstChange = firstChangedPosition(transaction);
	const mappedEntries = value.entries.map((entry) =>
		entryMaxExtent(entry) < firstChange || (mappedSyntax && mapRange(transaction, entry.item) === entry.item && !entry.blankRuns?.length)
			? entry : mapEntry(transaction, entry));
	const entries = value.authority && !analysis
		? Object.freeze(mappedEntries)
		: validatedEntries(transaction.state, mappedEntries);
	if (!analysis && !value.authority) return rebuildAll(transaction.state);
	// The map-only decision proves list structure and rendered roles unchanged.
	// Reuse persistent range trees instead of recreating every widget decoration.
	const authority = analysis?.authority ?? {
		envelopes: value.authority!.envelopes.map(envelope => ({
			...mapRange(transaction, envelope), name: envelope.name,
		})),
		envelopesComplete: value.authority!.envelopesComplete,
		items: entries,
		syntax: mappedSyntax ?? value.authority!.syntax,
	};
	return Object.freeze({
		active: true,
		entries,
		authority,
		decorations: value.decorations.map(transaction.changes),
		atomicRanges: value.atomicRanges.map(transaction.changes),
		rangeIndex: indexForProtectedRanges(Object.freeze(value.rangeIndex.protectedRanges
			.map(range => {
				if (range.to < firstChange) return range;
				const next = mapRange(transaction, range);
				return next === range ? range : Object.freeze(next);
			}))),
	});
}

function canReuseProjectionState(
	value: ProjectionFieldState,
	transaction: Transaction,
	decision: ProjectionUpdateDecision,
): boolean {
	return !transaction.docChanged &&
		value.authority !== null &&
		decision.analysis === null &&
		decision.invalidation.kind === 'map-only' &&
		decision.mappedSyntax === undefined;
}

function applyProjectionDecision(
	value: ProjectionFieldState,
	transaction: Transaction,
	decision: ProjectionUpdateDecision,
): ProjectionFieldState {
	if (canReuseProjectionState(value, transaction, decision)) return value;
	if (decision.invalidation.kind === 'rebuild-all') {
		return decision.analysis ? stateFromAnalysis(decision.analysis) : rebuildAll(transaction.state);
	}
	if (decision.invalidation.kind === 'rebuild-ranges') {
		return rebuildRanges(value, transaction, decision.invalidation.ranges);
	}
	return mapOnlyProjectionState(
		value,
		transaction,
		decision.analysis,
		decision.mappedSyntax,
	);
}

interface StoredListTransition {
	readonly prevStateRef: WeakRef<EditorState>;
	readonly changes: ChangeDesc;
}

const stateTransitions = new WeakMap<EditorState, StoredListTransition>();
const containerEntryCounts = new WeakMap<EditorState, readonly ProjectionEntry[]>();

function updateProjectionState(
	value: ProjectionFieldState,
	transaction: Transaction,
): ProjectionFieldState {
	if (transaction.docChanged) {
		recordDetailsDocChange(transaction.startState.doc, transaction.newDoc, transaction.changes);
		recordCodeDocChange(transaction.startState.doc, transaction.newDoc, transaction.changes);
		stateTransitions.delete(transaction.startState);
	}
	const active = livePreviewEnabled(transaction.state);
	if (!active) {
		projectionFieldUpdateDecisions.set(transaction, inactiveProjectionUpdate);
		return emptyProjection();
	}
	if (!value.active) {
		const analysis = projectionAnalysis(transaction.state);
		projectionFieldUpdateDecisions.set(transaction, {
			analysis,
			invalidation: { kind: 'rebuild-all' },
		});
		return stateFromAnalysis(analysis);
	}
	const decision = classifyProjectionUpdate(transaction, value.authority);
	projectionFieldUpdateDecisions.set(transaction, decision);
	if (transaction.docChanged && decision.invalidation.kind === 'map-only') {
		stateTransitions.set(transaction.state, {
			prevStateRef: new WeakRef(transaction.startState),
			changes: transaction.changes,
		});
	}
	return applyProjectionDecision(value, transaction, decision);
}

function finalizeListProjectionState(state: EditorState, next: ProjectionFieldState): ProjectionFieldState {
	if (next.authority && !next.authority.envelopesComplete) {
		recordPartialConfirmedTo(state, next.authority.syntax.availableEnd);
	}
	return next;
}

export const structuredListProjectionField = StateField.define<ProjectionFieldState>({
	create(state) {
		return finalizeListProjectionState(state, createProjectionState(state));
	},
	update(value, transaction) {
		return finalizeListProjectionState(transaction.state, updateProjectionState(value, transaction));
	},
});

const combinedDecosReady = new WeakMap<ProjectionFieldState, DecorationSet>();

function hasSameContainerShape(a: ProjectionEntry, b: ProjectionEntry): boolean {
	if (a.prefix.to - a.prefix.from !== b.prefix.to - b.prefix.from) return false;
	if (a.ownedLines.length !== b.ownedLines.length) return false;
	return (a.blankRuns?.length ?? 0) === (b.blankRuns?.length ?? 0);
}

function isShiftedContainerEntry(a: ProjectionEntry, b: ProjectionEntry, changes: ChangeDesc): boolean {
	if (a === b) return true;
	if (!hasSameContainerShape(a, b) || !sameMarker(a.marker, b.marker)) return false;
	return changes.mapPos(a.prefix.from, 1) === b.prefix.from;
}

function containerEntriesOnlyShifted(
	prevContainer: readonly ProjectionEntry[],
	nextContainer: readonly ProjectionEntry[],
	changes: ChangeDesc,
): boolean {
	if (prevContainer.length !== nextContainer.length) return false;
	for (let i = 0; i < prevContainer.length; i++) {
		if (!isShiftedContainerEntry(prevContainer[i]!, nextContainer[i]!, changes)) return false;
	}
	return true;
}

function buildLazyCombinedState(
	entries: readonly ProjectionEntry[],
	rangeIndex: StructuredListRangeIndex,
	atomicRanges: RangeSet<RangeValue>,
	computeDecorations: () => DecorationSet,
): ProjectionFieldState {
	let computed: DecorationSet | undefined;
	let compute: (() => DecorationSet) | undefined = computeDecorations;
	const stateObj = {
		active: true,
		atomicRanges,
		authority: null,
		entries,
		rangeIndex,
	} as ProjectionFieldState;
	Object.defineProperty(stateObj, 'decorations', {
		enumerable: true,
		configurable: true,
		get() {
			if (!computed) {
				computed = compute!();
				compute = undefined;
				combinedDecosReady.set(stateObj, computed);
			}
			return computed;
		},
	});
	return Object.freeze(stateObj);
}

function mapRangeByChanges(changes: ChangeDesc, range: SourceRange): SourceRange {
	const from = changes.mapPos(range.from, 1);
	const to = changes.mapPos(range.to, -1);
	return from === range.from && to === range.to ? range : { from, to };
}

function mapCombinedProtectedIndex(
	prevCombined: ProjectionFieldState,
	changes: ChangeDesc,
): StructuredListRangeIndex {
	let firstChange = Infinity;
	changes.iterChangedRanges((fromA) => {
		if (fromA < firstChange) firstChange = fromA;
	});
	return indexForProtectedRanges(Object.freeze(prevCombined.rangeIndex.protectedRanges.map(range => {
		if (range.to < firstChange) return range;
		const next = mapRangeByChanges(changes, range);
		return next === range ? range : Object.freeze(next);
	})));
}

function tryIncrementalCombinedProjection(
	state: EditorState,
	ordinary: ProjectionFieldState,
	containerEntries: readonly ProjectionEntry[],
): ProjectionFieldState | null {
	const transition = stateTransitions.get(state);
	if (!transition) return null;
	stateTransitions.delete(state);
	const prevState = transition.prevStateRef.deref();
	if (!prevState) return null;
	const prevCombined = combinedProjections.get(prevState);
	const prevContainer = containerEntryCounts.get(prevState);
	if (!prevCombined || !prevContainer) return null;
	const { changes } = transition;
	if (!containerEntriesOnlyShifted(prevContainer, containerEntries, changes)) return null;
	const entries = mergeSortedEntries(ordinary.entries, containerEntries);
	const rangeIndex = mapCombinedProtectedIndex(prevCombined, changes);
	const atomicRanges = prevCombined.atomicRanges.map(changes);
	const prevReady = combinedDecosReady.get(prevCombined);
	return buildLazyCombinedState(
		entries,
		rangeIndex,
		atomicRanges,
		prevReady ? () => prevReady.map(changes) : () => decorationsFor(entries),
	);
}

function buildFullCombinedProjection(
	state: EditorState,
	ordinary: ProjectionFieldState | undefined,
	containerEntries: readonly ProjectionEntry[],
): ProjectionFieldState {
	const baseEntries = ordinary ? ordinary.entries : [];
	const entries = validatedEntries(state, [...baseEntries, ...containerEntries]);
	const rangeIndex = rangeIndexFor(entries);
	const atomicRanges = RangeSet.of(rangeIndex.protectedRanges.map((range) =>
		prefixRangeValue.range(range.from, range.to)));
	return buildLazyCombinedState(entries, rangeIndex, atomicRanges, () => decorationsFor(entries));
}

function resolveActiveCombinedProjection(
	state: EditorState,
	ordinary: ProjectionFieldState | undefined,
	containerEntries: readonly ProjectionEntry[],
): ProjectionFieldState {
	if (ordinary?.active) {
		if (containerEntries.length === 0) {
			combinedDecosReady.set(ordinary, ordinary.decorations);
			return ordinary;
		}
		const incremental = tryIncrementalCombinedProjection(state, ordinary, containerEntries);
		if (incremental) return incremental;
	}
	return buildFullCombinedProjection(state, ordinary, containerEntries);
}

function combinedProjection(state: EditorState): ProjectionFieldState | null {
	const ordinary = state.field(structuredListProjectionField, false);
	const providers = state.facet(containerListProjections);
	if (!providers.length) return ordinary ?? null;
	const cached = combinedProjections.get(state);
	if (cached) return cached;
	const containerEntries = providers.flatMap(provider => provider(state));
	containerEntryCounts.set(state, containerEntries);
	const result = resolveActiveCombinedProjection(state, ordinary, containerEntries);
	combinedProjections.set(state, result);
	return result;
}

const entryMaxToCache = new WeakMap<readonly ProjectionEntry[], readonly number[]>();
const outsideListCandidateGuard = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/u;

function maxItemToPrefixForEntries(entries: readonly ProjectionEntry[]): readonly number[] {
	let cached = entryMaxToCache.get(entries);
	if (cached) return cached;
	const prefix = new Array<number>(entries.length);
	let maxTo = -1;
	for (let i = 0; i < entries.length; i++) {
		const to = entries[i]!.item.to;
		if (to > maxTo) maxTo = to;
		prefix[i] = maxTo;
	}
	cached = prefix;
	entryMaxToCache.set(entries, cached);
	return cached;
}

function entriesContainPosition(entries: readonly ProjectionEntry[], position: number): boolean {
	if (entries.length === 0) return false;
	let low = 0, high = entries.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (entries[mid]!.item.from <= position) low = mid + 1;
		else high = mid;
	}
	return low > 0 && maxItemToPrefixForEntries(entries)[low - 1]! >= position;
}

function couldBeLazyQuoteListContinuation(state: EditorState, lineNumber: number): boolean {
	if (state.facet(containerListProjections).length === 0) return false;
	const minLine = Math.max(1, lineNumber - 16);
	for (let n = lineNumber - 1; n >= minLine; n--) {
		const prevText = state.doc.line(n).text;
		if (prevText.trim().length === 0) return false;
		if (/^[ \t]*>/u.test(prevText)) return true;
	}
	return lineNumber > 17 && state.doc.line(minLine).text.trim().length > 0;
}

function hasCompleteActiveOrdinaryListField(field: ProjectionFieldState | undefined): field is ProjectionFieldState {
	return Boolean(field?.active && field.authority?.envelopesComplete);
}

/** O(log N) check returning true when `position` is provably outside every top-level or quoted list item. */
export function isPositionDefinitelyOutsideProjectedLists(state: EditorState, position: number): boolean {
	const field = state.field(structuredListProjectionField, false);
	if (!hasCompleteActiveOrdinaryListField(field)) return false;
	const line = state.doc.lineAt(Math.max(0, Math.min(position, state.doc.length)));
	if (line.text.trim().length === 0 || outsideListCandidateGuard.test(line.text)) return false;
	if (entriesContainPosition(field.entries, position)) return false;
	if (field.authority!.envelopes.some(e => e.from <= position && position <= e.to)) return false;
	return !couldBeLazyQuoteListContinuation(state, line.number);
}

export function getStructuredListProjectionState(state: EditorState): StructuredListProjectionState | null {
	return combinedProjection(state);
}

/** Source prefixes whose ordered numbering is owned by the active list projection. */
export function getStructuredListNumberedPrefixes(state: EditorState): readonly SourceRange[] {
	const projection = combinedProjection(state);
	return projection?.active ? projection.entries.filter(entry => entry.marker.label !== null).map(entry => entry.prefix) : [];
}

/** Source offset of a proven marker inside an active quote projection. */
export function projectedQuoteMarkerOffset(state: EditorState, position: number): number | null {
	const projection = combinedProjection(state);
	if (!projection?.active) return null;
	const line = state.doc.lineAt(position);
	const entry = projection.entries.find(entry => entry.prefix.from === line.from &&
		entry.prefix.to <= position && position <= entry.item.to);
	if (!entry) return null;
	const container = state.sliceDoc(line.from, entry.replacement.from);
	return /^ {0,3}(?:> ?)+/u.exec(container)?.[0].length ?? null;
}

export function getStructuredListTaskTokens(
	state: EditorState,
): readonly StructuredListTaskToken[] {
	const projection = combinedProjection(state);
	if (!projection?.active) return [];
	return projection.entries.flatMap(({ taskToken }) => {
		if (!taskToken) return [];
		return [{
			...taskToken,
			checked: /^\[[xX]\]/u.test(state.doc.sliceString(taskToken.from, taskToken.to)),
		}];
	});
}

interface ProjectionLookupCache {
	readonly contentStarts: ReadonlySet<number>;
	readonly emptyVisualLines: ReadonlySet<number>;
	transparentRanges?: readonly SourceRange[];
	deadEndFrom?: number | null;
}
const projectionLookups = new WeakMap<ProjectionFieldState, ProjectionLookupCache>();

function isProjectedNonBlankOwnedLine(line: ProjectionOwnedLine): boolean {
	return line.rendering === 'projected' && line.kind !== 'blank' && line.prefix.from < line.prefix.to;
}

function collectEntryLookupFacts(
	entry: ProjectionEntry,
	contentStarts: Set<number>,
	emptyVisualLines: Set<number>,
): void {
	contentStarts.add(entry.prefix.to);
	for (const line of entry.ownedLines) {
		if (isProjectedNonBlankOwnedLine(line)) contentStarts.add(line.prefix.to);
		if (line.createdBody && emptyBodyLine(entry, line)) emptyVisualLines.add(line.range.from);
	}
}

function computeTransparentRanges(entries: readonly ProjectionEntry[]): readonly SourceRange[] {
	return Object.freeze(listBlankRuns(entries)
		.flatMap(run => run.transparentRanges)
		.sort((a, b) => a.from - b.from || a.to - b.to));
}

function isTerminalDeadEndRun(run: ListBlankRun, lastLineFrom: number, docLength: number): boolean {
	const lastRow = run.rows.at(-1);
	const lastGap = run.transparentRanges.at(-1);
	return lastRow !== undefined && lastRow.kind !== 'editable' && lastRow.at === lastLineFrom &&
		lastGap !== undefined && lastGap.from < lastGap.to && lastGap.to === docLength;
}

function computeDeadEndFrom(state: EditorState, entries: readonly ProjectionEntry[]): number | null {
	const docLength = state.doc.length;
	if (docLength === 0) return null;
	const lastLineFrom = state.doc.lineAt(docLength).from;
	const match = listBlankRuns(entries).find(run => isTerminalDeadEndRun(run, lastLineFrom, docLength));
	return match ? match.transparentRanges.at(-1)!.from : null;
}

function lookupCacheFor(projection: ProjectionFieldState): ProjectionLookupCache {
	const cached = projectionLookups.get(projection);
	if (cached) return cached;
	const contentStarts = new Set<number>();
	const emptyVisualLines = new Set<number>();
	for (const entry of projection.entries) {
		collectEntryLookupFacts(entry, contentStarts, emptyVisualLines);
	}
	const result: ProjectionLookupCache = { contentStarts, emptyVisualLines };
	projectionLookups.set(projection, result);
	return result;
}

export function getStructuredListSelectionTransparentRanges(
	state: EditorState,
): readonly SourceRange[] {
	const projection = combinedProjection(state);
	if (!projection?.active) return [];
	const cache = lookupCacheFor(projection);
	return cache.transparentRanges ??= computeTransparentRanges(projection.entries);
}

export function getStructuredListDeadEndFrom(state: EditorState): number | null {
	const projection = combinedProjection(state);
	if (!projection?.active) return null;
	const cache = lookupCacheFor(projection);
	return cache.deadEndFrom === undefined
		? (cache.deadEndFrom = computeDeadEndFrom(state, projection.entries))
		: cache.deadEndFrom;
}

export function hasProjectedTopLevelMarkerLine(state: EditorState, lineFrom: number): boolean {
	const field = state.field(structuredListProjectionField, false);
	if (!field?.active) return false;
	const entries = field.entries;
	let low = 0, high = entries.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (entries[mid]!.prefix.from < lineFrom) low = mid + 1;
		else high = mid;
	}
	return entries[low]?.prefix.from === lineFrom;
}

export function getStructuredListBlankRuns(state: EditorState): readonly ListBlankRun[] {
	const projection = combinedProjection(state);
	return listBlankRuns(projection?.active ? projection.entries : projectionEntries(state));
}

function hasEmptyPrefixOnlyEntryAtLine(
	entries: readonly ProjectionEntry[],
	lineFrom: number,
	lineTo: number,
): boolean {
	let low = 0, high = entries.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (entries[mid]!.prefix.from < lineFrom) low = mid + 1;
		else high = mid;
	}
	const entry = entries[low];
	return entry !== undefined && entry.prefix.from === lineFrom && entry.prefix.to === lineTo;
}

function resolveListEmptyVisualLineAnchor(
	state: EditorState,
	position: number,
	isLivePreview: (state: EditorState) => boolean,
): number | null {
	if (!isLivePreview(state)) return null;
	const line = state.doc.lineAt(position);
	if (!outsideListCandidateGuard.test(line.text) || isPositionDefinitelyOutsideProjectedLists(state, position)) {
		return null;
	}
	const projection = combinedProjection(state);
	if (!projection) return null;
	if (lookupCacheFor(projection).emptyVisualLines.has(line.from)) return line.to;
	return hasEmptyPrefixOnlyEntryAtLine(projection.entries, line.from, line.to) ? line.to : null;
}

function isListContentStartPosition(state: EditorState, head: number): boolean {
	const line = state.doc.lineAt(head);
	if (head === line.from || !outsideListCandidateGuard.test(line.text)) return false;
	if (isPositionDefinitelyOutsideProjectedLists(state, head)) return false;
	const projection = combinedProjection(state);
	return !!projection?.active && lookupCacheFor(projection).contentStarts.has(head);
}

export function createStructuredListProjection(
	options: StructuredListProjectionOptions,
): Extension {
	const isActive = options.isActive ?? (() => true);
	return [
		viewportParseBudgetExtension,
		livePreviewPredicates.of(options.isLivePreview),
		createListEmptyBodyState(),
		structuredListProjectionField,
		emptyVisualLineAnchor.of((state, position) =>
			resolveListEmptyVisualLineAnchor(state, position, options.isLivePreview)),
		EditorView.decorations.of((view) => isActive(view)
			? view.state.field(structuredListProjectionField).decorations
			: Decoration.none),
		EditorView.atomicRanges.of((view) => isActive(view)
			? view.state.field(structuredListProjectionField).atomicRanges
			: RangeSet.empty),
		createTaskPrefixProjection(isActive),
		createListContentCaret(isActive, isListContentStartPosition),
	];
}
