import { isSingleLineBlockStructureStable, markdownText } from '../runtime/source-markdown.js';
import { sameExitGaps } from '../structured-list/empty-exit-rhythm.js';
import { pendingMath, pendingMathAt, pendingMathRanges, type PendingMathRange } from '../math/candidate-ranges.js';
import { defineLanguageFacet, ensureSyntaxTree, Language, languageDataProp, syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Facet, Prec, StateField, Text, type ChangeDesc, type Extension, type Transaction } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';
import { paragraphProjectionField } from '../paragraph/projection.js';
import {emptyBodies,emptyBodyState,createdBodyOwnership,createdBodyOwnershipState,type CreatedBodyOwnership} from '../runtime/empty-body-state.js';
import { containerListGrammar, metadataGrammar, nativeInlineGrammarFor } from '../markdown-grammar.js';
import { hasNativeOwnership } from './syntax.js';
import { mathSyntaxTree } from '../math/semantic-tree.js';
import { acceptedMath, mathRangeIndex, sourceMathRangeIndex } from '../math/syntax.js';
import { mathQuotePrefix } from '../math/quote-prefix.js';
import { quoteDraftMasks, maskQuoteDraftSource } from './quote-draft.js';
import { scanMathRanges } from '../math/range-scanner.js';
import { codeDraft, type CodeDraft } from '../code-blocks/draft-state.js';
import { codeDraftMask, codeDraftParser, maskCodeSource } from '../code-blocks/parser-source.js';
import {quotePrefix} from './prefix.js';
import {quotedTabStarts} from './body-tab-source.js';
import {bodyTabParser} from './body-tab-parser.js';
import { containerBodyContext, sameContainerBody } from './source-context.js';
import { bodyOutline, type BodyOutline } from './body-outline.js';
import { detailsMarkdownSource, detailsSourceMasks } from '../rendered-blocks/details-source.js';
export {quotePrefix} from './prefix.js';

export interface CalloutDocLineage {
	readonly prevDoc: Text;
	readonly prevState: EditorState;
	readonly changes: ChangeDesc;
	readonly plainSingleLineChars: boolean;
}

interface StoredCalloutDocLineage {
	readonly prevDocRef: WeakRef<Text>;
	readonly prevStateRef: WeakRef<EditorState>;
	readonly changes: ChangeDesc;
	readonly plainSingleLineChars: boolean;
}

const structuralEditChars = /[\n>`~$<\t]/u;
const docLineage = new WeakMap<Text, StoredCalloutDocLineage>();

function hasOnlyPlainSingleLineChanges(prevDoc: Text, newDoc: Text, changes: ChangeDesc): boolean {
	let safe = true;
	changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		if (!safe) return;
		const oldSlice = fromA < toA ? prevDoc.sliceString(fromA, toA) : '';
		const newSlice = fromB < toB ? newDoc.sliceString(fromB, toB) : '';
		if (structuralEditChars.test(oldSlice) || structuralEditChars.test(newSlice)) { safe = false; return; }
		const oldLine = prevDoc.lineAt(fromA);
		const newLine = newDoc.lineAt(fromB);
		if (toA > oldLine.to || toB > newLine.to) safe = false;
	});
	return safe;
}

export function isPlainSingleLineCalloutTransaction(transaction: Transaction): boolean {
	if (!transaction.docChanged) return true;
	if (transaction.startState.facet(codeDraft) !== transaction.state.facet(codeDraft)) return false;
	if (transaction.startState.facet(quoteDraftMasks).length > 0 || transaction.state.facet(quoteDraftMasks).length > 0) return false;
	return hasOnlyPlainSingleLineChanges(transaction.startState.doc, transaction.newDoc, transaction.changes);
}

/** Record doc lineage without evaluating transaction.state or pinning predecessor states. */
export function recordCalloutLineage(transaction: Transaction): void {
	if (!transaction.docChanged || docLineage.has(transaction.newDoc)) return;
	docLineage.delete(transaction.startState.doc);
	docLineage.set(transaction.newDoc, {
		prevDocRef: new WeakRef(transaction.startState.doc),
		prevStateRef: new WeakRef(transaction.startState),
		changes: transaction.changes,
		plainSingleLineChars: hasOnlyPlainSingleLineChanges(transaction.startState.doc, transaction.newDoc, transaction.changes),
	});
}

export const calloutLineageExtension: Extension = Prec.highest(EditorState.transactionFilter.of(transaction => {
	recordCalloutLineage(transaction);
	return transaction;
}));

export function getCalloutLineage(doc: Text): CalloutDocLineage | undefined {
	const stored = docLineage.get(doc);
	if (!stored) return undefined;
	const prevDoc = stored.prevDocRef.deref();
	const prevState = stored.prevStateRef.deref();
	if (!prevDoc || !prevState) {
		docLineage.delete(doc);
		return undefined;
	}
	return {
		prevDoc,
		prevState,
		changes: stored.changes,
		plainSingleLineChars: stored.plainSingleLineChars,
	};
}

export function isPlainSingleLineLineage(state: EditorState, lineage: CalloutDocLineage): boolean {
	return lineage.plainSingleLineChars &&
		lineage.prevState.facet(codeDraft) === state.facet(codeDraft) &&
		lineage.prevState.facet(quoteDraftMasks).length === 0 &&
		state.facet(quoteDraftMasks).length === 0;
}

export interface ProvenQuoteContainerSpan {
	readonly from: number;
	readonly to: number;
	readonly depth: number;
}

type ProvenContainersResolver = (state: EditorState) => readonly ProvenQuoteContainerSpan[] | null;
function provenResolverStore(): { current?: ProvenContainersResolver } {
	const fn = provenResolverStore as unknown as { box?: { current?: ProvenContainersResolver } };
	return fn.box ??= {};
}
export function registerProvenContainersResolver(resolver: ProvenContainersResolver): void {
	provenResolverStore().current = resolver;
}

const languageData = defineLanguageFacet();
const grammar = parser.configure([GFM, containerListGrammar, {
	props: [languageDataProp.add((node) => node.isTop ? languageData : undefined)],
}]);
const documentGrammar = grammar.configure(metadataGrammar);
const trees = new WeakMap<Text, { ranges: readonly PendingMathRange[]; draft: CodeDraft | null; quotes: readonly PendingMathRange[]; tree: WeakRef<Tree> }>();
const paragraphTabs = new WeakMap<Text, readonly number[]>();
const projectedContent=Facet.define<boolean,boolean>({combine:values=>values.some(Boolean)});

interface ProjectedLine {
	readonly from: number;
	readonly prefix: string;
	readonly virtualFrom: number;
	readonly text: string;
}

export interface CalloutProjection {
	readonly state: EditorState;
	readonly outline: BodyOutline | null;
	readonly lines: readonly ProjectedLine[];
	readonly depth: number;
	readonly end: number;
	toSource(position: number): number;
}

const projections = new WeakMap<EditorState, Map<string, CalloutProjection | null>>();
const sourceProjections = new WeakMap<Text, { context: ReturnType<typeof containerBodyContext>; ranges: Map<string, CalloutProjection | null> }>();

interface BodyInputs {
	readonly source: string;
	readonly pending: readonly PendingMathRange[];
	readonly draft: CodeDraft | null;
	readonly quotes: readonly PendingMathRange[];
	readonly tabs: readonly number[];
	readonly empty: readonly number[];
	readonly created: readonly CreatedBodyOwnership[];
}
interface BodyCandidate {
	readonly from: number;
	readonly to: number;
	readonly depth: number;
	readonly rowFrom: number;
	readonly rowTo: number;
	readonly lines: readonly ProjectedLine[];
	readonly pureFastReuse: boolean;
	readonly hadAcceptedMath: boolean;
	readonly inputs: BodyInputs;
	readonly body: QuoteBody;
}

/** Keep source mapping and layout available without creating editing state for every card. */
class QuoteBody {
	readonly doc: Text;
	private parsed?: WeakRef<EditorState>;
	private layout?: BodyOutline | null;

	constructor(private readonly inputs: BodyInputs) {
		this.doc = Text.of(inputs.source.split('\n'));
	}

	get outline(): BodyOutline | null {
		if (this.layout !== undefined) return this.layout;
		if (this.parsed?.deref()) return null;
		const { draft, quotes, tabs, pending, created, empty, source } = this.inputs;
		return this.layout = draft || quotes.length || tabs.length || pending.length || created.length || empty.length
			? null : bodyOutline(this.doc, source, grammar);
	}

	get state(): EditorState {
		const cached = this.parsed?.deref();
		if (cached) return cached;
		const { source, draft, quotes, tabs, pending, empty, created } = this.inputs;
		const tabMasks = tabs.map(from => ({ from, to: from + 1, fill: ' ' as const }));
		const masks = [...codeDraftMask(source, draft), ...quotes, ...tabMasks, ...detailsSourceMasks(source)].sort((a, b) => a.from - b.from);
		const math = masks.length ? scanMathRanges(maskCodeSource(source, masks)) : sourceMathRangeIndex(this.doc);
		const parser = grammar.configure(nativeInlineGrammarFor(math.expressions, pending));
		const language = new Language(languageData, bodyTabParser(codeDraftParser(parser, masks), tabs), [], 'paraflow-callout-content');
		const virtual = EditorState.create({ doc: this.doc, extensions: [
			language, projectedContent.of(true), pendingMath.of(pending), codeDraft.of(draft), quoteDraftMasks.of(quotes),
			emptyBodyState.init(() => empty), createdBodyOwnershipState.init(() => created), paragraphProjectionField,
		] });
		ensureSyntaxTree(virtual, virtual.doc.length, Infinity);
		// Publish the completed parse context before consumers read syntaxTree(state).
		const parsed = virtual.update({}).state;
		this.parsed = new WeakRef(parsed);
		return parsed;
	}
}

function mapBody(body: QuoteBody, depth: number, end: number, lines: readonly ProjectedLine[]): CalloutProjection {
	return {
		depth, end, lines,
		get state() { return body.state; },
		get outline() { return body.outline; },
		toSource(position) {
			const line = body.doc.lineAt(position);
			const projected = lines[line.number - 1]!;
			return projected.from + projected.prefix.length + position - line.from;
		},
	};
}
const bodyKey = (from: number, to: number, depth: number): string => `${from}:${to}:${depth}`;

function hasStableSingleLineChanges(prevDoc: Text, newDoc: Text, changes: ChangeDesc): boolean {
	let minFromA = Infinity, maxToA = -1, minFromB = Infinity, maxToB = -1;
	changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		if (fromA < minFromA) minFromA = fromA;
		if (toA > maxToA) maxToA = toA;
		if (fromB < minFromB) minFromB = fromB;
		if (toB > maxToB) maxToB = toB;
	});
	if (minFromA > maxToA) return true;
	return isSingleLineBlockStructureStable(prevDoc, newDoc, minFromA, maxToA, minFromB, maxToB);
}

/** Retain only requested, untouched bodies; global source mappings are rebuilt by each caller. */
export const quoteContentReuse = StateField.define<Map<string, BodyCandidate>>({
	create: () => new Map(),
	update(value, transaction) {
		recordCalloutLineage(transaction);
		if (!transaction.docChanged) return value;
		const plain = isPlainSingleLineCalloutTransaction(transaction) &&
			hasStableSingleLineChanges(transaction.startState.doc, transaction.newDoc, transaction.changes);
		const mapped = new Map<string, BodyCandidate>();
		for (const candidate of value.values()) {
			if (transaction.changes.touchesRange(candidate.rowFrom, candidate.rowTo)) continue;
			const from = transaction.changes.mapPos(candidate.from, 1), to = transaction.changes.mapPos(candidate.to, -1);
			const rowFrom = transaction.changes.mapPos(candidate.rowFrom, 1), rowTo = transaction.changes.mapPos(candidate.rowTo, -1);
			mapped.set(bodyKey(from, to, candidate.depth), {
				...candidate,
				from,
				to,
				rowFrom,
				rowTo,
				pureFastReuse: candidate.pureFastReuse && plain &&
					to - from === candidate.to - candidate.from &&
					rowTo - rowFrom === candidate.rowTo - candidate.rowFrom,
			});
		}
		return mapped;
	},
});

function getParagraphTabs(state: EditorState): readonly number[] {
	let tabs = paragraphTabs.get(state.doc);
	if (tabs) return tabs;
	const lineage = getCalloutLineage(state.doc);
	if (lineage && isPlainSingleLineLineage(state, lineage) &&
		hasStableSingleLineChanges(lineage.prevDoc, state.doc, lineage.changes)) {
		const prevTabs = paragraphTabs.get(lineage.prevDoc);
		if (prevTabs) {
			if (prevTabs.length === 0) {
				paragraphTabs.set(state.doc, prevTabs);
				return prevTabs;
			}
			let touchesTabLine = false;
			let firstChange = Infinity;
			lineage.changes.iterChangedRanges((fromA) => {
				if (fromA < firstChange) firstChange = fromA;
				const line = lineage.prevDoc.lineAt(fromA);
				if (prevTabs.some(at => line.from <= at && at <= line.to)) touchesTabLine = true;
			});
			if (!touchesTabLine) {
				tabs = prevTabs.map(at => at < firstChange ? at : lineage.changes.mapPos(at, 1));
				paragraphTabs.set(state.doc, tabs);
				return tabs;
			}
		}
	}
	const found = quotedTabStarts(markdownText(state.doc));
	tabs = [...found.paragraphs, ...found.blocks].sort((a, b) => a - b);
	paragraphTabs.set(state.doc, tabs);
	return tabs;
}

function sameBodyInputs(a: BodyInputs, b: BodyInputs): boolean {
	const numbers = (left: readonly number[], right: readonly number[]) => left.length === right.length && left.every((value, index) => value === right[index]);
	const ranges = (left: readonly PendingMathRange[], right: readonly PendingMathRange[]) => left.length === right.length &&
		left.every((value, index) => value.from === right[index]!.from && value.to === right[index]!.to);
	return a.source === b.source && ranges(a.pending, b.pending) && ranges(a.quotes, b.quotes) && numbers(a.tabs, b.tabs) && numbers(a.empty, b.empty) &&
		(a.draft === b.draft || !!a.draft && !!b.draft && a.draft.from === b.draft.from && a.draft.to === b.draft.to && a.draft.end === b.draft.end && a.draft.typed === b.draft.typed) &&
		a.created.length === b.created.length && a.created.every((value, index) => {
			const other = b.created[index]!;
			return value.lineFrom === other.lineFrom && value.bodyFrom === other.bodyFrom && value.ownerFrom === other.ownerFrom &&
				value.prefix === other.prefix && value.ownerPrefix === other.ownerPrefix && value.maintenanceFrom === other.maintenanceFrom &&
				sameExitGaps(value.listExitGaps, other.listExitGaps);
		});
}

/** Closed source-row containment, including prefix positions and the final row endpoint. */
function projectedLineAt(lines: readonly ProjectedLine[], position: number): ProjectedLine | undefined {
	let low = 0, high = lines.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (lines[middle]!.from <= position) low = middle + 1;
		else high = middle;
	}
	const line = lines[low - 1];
	return line && position <= line.from + line.prefix.length + line.text.length ? line : undefined;
}

/** A selection-independent content view used by the shared list presentation. */
export function projectQuoteContent(state: EditorState, from: number, to: number, depth: number): CalloutProjection | null {
	let ranges = projections.get(state);
	if (!ranges) {
		const context = containerBodyContext(state), shared = sourceProjections.get(state.doc);
		ranges = shared && sameContainerBody(shared.context, context) ? shared.ranges : new Map();
		sourceProjections.set(state.doc, { context, ranges });
		projections.set(state, ranges);
	}
	const key = bodyKey(from, to, depth);
	const cached = ranges.get(key);
	if (cached !== undefined) return cached;
	// Source and ownership facets are immutable here; host syntax progress is not an input.
	const projection = buildQuoteContent(state, from, to, depth);
	ranges.set(key, projection);
	return projection;
}

function tryFastReuseCandidate(
	state: EditorState,
	candidates: Map<string, BodyCandidate> | undefined,
	key: string,
	from: number,
	to: number,
): CalloutProjection | null {
	const candidate = candidates?.get(key);
	if (!candidate || !candidate.pureFastReuse || candidate.hadAcceptedMath || candidate.lines.length === 0) return null;
	const { inputs, rowFrom, rowTo } = candidate;
	if (inputs.pending.length || inputs.draft !== null || inputs.quotes.length || inputs.tabs.length || inputs.empty.length || inputs.created.length) return null;
	if (state.facet(acceptedMath).some(m => m.from <= to && m.to >= from)) return null;
	if (pendingMathRanges(state).some(r => r.from <= to && r.to >= from)) return null;
	const sourceDraft = state.facet(codeDraft);
	if (sourceDraft && from <= sourceDraft.from && sourceDraft.from <= to) return null;
	if (state.facet(quoteDraftMasks).some(r => from <= r.from && r.to <= to)) return null;
	if (getParagraphTabs(state).some(at => from <= at && at <= to)) return null;
	if (emptyBodies(state).some(a => rowFrom <= a && a <= rowTo)) return null;
	if (createdBodyOwnership(state).some(b => rowFrom <= b.lineFrom && b.lineFrom <= rowTo)) return null;
	const delta = rowFrom - candidate.lines[0]!.from;
	const lines = delta === 0 ? candidate.lines : candidate.lines.map(l => ({ ...l, from: l.from + delta }));
	if (delta !== 0) candidates!.set(key, { ...candidate, lines });
	return mapBody(candidate.body, candidate.depth, to, lines);
}

function buildQuoteContent(state: EditorState, from: number, to: number, depth: number): CalloutProjection | null {
	if (from > to) return null;
	const candidates = state.field(quoteContentReuse, false), key = bodyKey(from, to, depth);
	const reused = tryFastReuseCandidate(state, candidates, key, from, to);
	if (reused) return reused;
	const first = state.doc.lineAt(from).number;
	const last = state.doc.lineAt(to).number;
	const lines: ProjectedLine[] = [];
	let virtualFrom = 0;
	let hadLazyLine = false;
	for (let number = first; number <= last; number += 1) {
		const line = state.doc.line(number);
		let prefix = mathQuotePrefix(state, line.from, depth);
		if (prefix === null) {
			hadLazyLine = true;
			const container = containerSpanAt(state, line.from);
			if (!container || container.depth < depth) return null;
			// A parser-proven lazy continuation may omit some or all ancestor markers.
			for (let partial = depth - 1; partial >= 0 && prefix === null; partial -= 1) prefix = quotePrefix(line.text, partial);
		}
		if (prefix === null) throw new Error('A proven quote continuation must have a source prefix');
		const text = line.text.slice(prefix.length);
		lines.push({ from: line.from, prefix, text, virtualFrom });
		virtualFrom += text.length + 1;
	}
	const drafts=emptyBodies(state).flatMap(anchor=>{
		const line=projectedLineAt(lines,anchor);
		return line?[line.virtualFrom+anchor-line.from-line.prefix.length]:[];
	});
	const toVirtual = (position: number): number => {
		const line = projectedLineAt(lines,position)!;
		return line.virtualFrom + Math.max(0, position - line.from - line.prefix.length);
	};
	const pending = pendingMathRanges(state).filter(range => range.from <= to && range.to >= from)
		.map(range => ({ from: toVirtual(Math.max(from, range.from)), to: toVirtual(Math.min(to, range.to)) }));
	const source = lines.map(line => line.text).join('\n');
	const sourceDraft = state.facet(codeDraft);
	const draft = sourceDraft && from <= sourceDraft.from && sourceDraft.from <= to ? {
		...sourceDraft, from: toVirtual(sourceDraft.from), to: toVirtual(Math.min(to, sourceDraft.to)), end: source.length,
	} : null;
	const quotes = state.facet(quoteDraftMasks).filter(range => from <= range.from && range.to <= to).flatMap(range => {
		const line = projectedLineAt(lines,range.from)!;
		return range.from < line.from + line.prefix.length ? [] : [{ from: toVirtual(range.from), to: toVirtual(range.to) }];
	});
	const tabs = getParagraphTabs(state).filter(at => from <= at && at <= to).map(toVirtual);
	const byStart = new Map(lines.map(line => [line.from, line]));
	const created = createdBodyOwnership(state).flatMap(body => {
            const line=byStart.get(body.lineFrom);
            if(!line)return [];
            const owner=body.ownerFrom===null?null:byStart.get(body.ownerFrom);
            return [{...body,lineFrom:line.virtualFrom,bodyFrom:toVirtual(body.bodyFrom),prefix:body.prefix.slice(line.prefix.length),
                ...(body.maintenanceFrom===undefined?{}:{maintenanceFrom:toVirtual(body.maintenanceFrom)}),
                ...(body.listExitGaps?{listExitGaps:{...body.listExitGaps,separators:body.listExitGaps.separators.filter(at=>byStart.has(at)).map(toVirtual)}}:{}),
                ownerFrom:owner?.virtualFrom??null,ownerPrefix:owner?body.ownerPrefix.slice(owner.prefix.length):''}];
        });
	const inputs: BodyInputs = {source, pending, draft, quotes, tabs, empty: drafts, created};
	const candidate = candidates?.get(key);
	const body = candidate && sameBodyInputs(candidate.inputs, inputs) ? candidate.body : new QuoteBody(inputs);
	const rowFrom = state.doc.line(first).from, rowTo = state.doc.line(last).to;
	const hadAcceptedMath = state.facet(acceptedMath).some(m => m.from <= to && m.to >= from) || source.includes('$$');
	candidates?.set(key, {
		from,
		to,
		depth,
		rowFrom,
		rowTo,
		lines,
		pureFastReuse: !hadLazyLine && !hadAcceptedMath,
		hadAcceptedMath,
		inputs,
		body,
	});
	return mapBody(body, depth, to, lines);
}

function quoteDepth(node: SyntaxNode): number {
	let depth = 0;
	for (let current: SyntaxNode | null = node; current; current = current.parent) {
		if (current.name === 'Blockquote') depth += 1;
	}
	return depth;
}

function isCalloutHeaderAt(state: EditorState, lineFrom: number, depth: number): boolean {
	const text = state.doc.lineAt(lineFrom).text;
	const prefix = quotePrefix(text, depth);
	return prefix !== null && /^\[![^\]\r\n]+\][+-]?(?:\s|$)/u.test(text.slice(prefix.length));
}

export function contentSyntaxTree(state: EditorState): Tree {
	if(state.facet(projectedContent))return syntaxTree(state);
	return documentContentTree(state, pendingMathRanges(state));
}

/** Cards always use source math. Editing excludes pending expressions. */
export function documentContentTree(state: EditorState, pending: readonly PendingMathRange[] = []): Tree {
	const draft = state.facet(codeDraft), quotes = state.facet(quoteDraftMasks), cached = trees.get(state.doc);
	const cachedTree = cached?.tree.deref();
	if (cached && cachedTree && (cached.ranges === pending || !cached.ranges.length && !pending.length) && cached.draft === draft && cached.quotes === quotes) return cachedTree;
	const source = markdownText(state.doc);
	const codeMasks = draft ? codeDraftMask(source, draft) : [];
	let masked = codeMasks.length ? maskCodeSource(source, codeMasks) : source;
	if (quotes.length) masked = maskQuoteDraftSource(masked, quotes);
	if (/<details\b/iu.test(masked)) masked = detailsMarkdownSource(masked);
	const tree = documentGrammar.configure(nativeInlineGrammarFor(mathRangeIndex(state).expressions, pending)).parse(masked);
	trees.set(state.doc, { ranges: pending, draft, quotes, tree: new WeakRef(tree) });
	return tree;
}

function quoteMarkOffsetOnFirstLine(state: EditorState, cardFrom: number, depth: number): number {
	const line = state.doc.lineAt(cardFrom);
	const outer = depth > 1 ? quotePrefix(line.text, depth - 1) : '';
	if (outer === null) return cardFrom;
	const markerIndex = line.text.indexOf('>', outer.length);
	return markerIndex < 0 ? cardFrom : line.from + markerIndex;
}

function containerSpanAt(state: EditorState, position: number): { from: number; to: number; depth: number; callout: boolean } | null {
	if (!hasQuoteMarker(state.doc)) return null;
	const resolver = provenResolverStore().current;
	if (!state.facet(projectedContent) && pendingMathRanges(state).length === 0 && resolver) {
		const spans = resolver(state);
		if (spans) {
			let best: ProvenQuoteContainerSpan | null = null;
			for (const span of spans) {
				if (span.from > position) break;
				if (span.to >= position && (!best || span.depth >= best.depth)) {
					if (position >= quoteMarkOffsetOnFirstLine(state, span.from, span.depth)) best = span;
				}
			}
			return best ? { from: best.from, to: best.to, depth: best.depth, callout: isCalloutHeaderAt(state, best.from, best.depth) } : null;
		}
	}
	const tree = contentSyntaxTree(state);
	const candidate: { node: SyntaxNode | null } = { node: null };
	tree.iterate({ from: position, to: position, enter(node) {
		if (node.from > position || node.to < position) return false;
		if (node.name === 'Blockquote') candidate.node = node.node;
		return undefined;
	} });
	if (!candidate.node) return null;
	for (let node: SyntaxNode | null = candidate.node; node; node = node.parent) {
		if (node.name === 'ListItem' && state.doc.lineAt(node.from).number === state.doc.lineAt(candidate.node.from).number) return null;
	}
	const depth = quoteDepth(candidate.node);
	return {
		from: candidate.node.from,
		to: candidate.node.to,
		depth,
		callout: isCalloutHeaderAt(state, candidate.node.from, depth),
	};
}

const quoteMarkers = new WeakMap<Text, boolean>();
export function hasQuoteMarker(doc: Text): boolean {
	let found = quoteMarkers.get(doc);
	if (found !== undefined) return found;
	const lineage = getCalloutLineage(doc);
	if (lineage) {
		const prev = quoteMarkers.get(lineage.prevDoc);
		if (prev !== undefined && lineage.plainSingleLineChars) {
			quoteMarkers.set(doc, prev);
			return prev;
		}
	}
	found = false;
	const iter = doc.iter();
	while (!iter.next().done) {
		if (iter.value.includes('>')) {
			found = true;
			break;
		}
	}
	quoteMarkers.set(doc, found);
	return found;
}

/** Only the proven quote container is projected; native syntax and geometry stay intact. */
export function projectCallout(state: EditorState, selection = state.selection.main): CalloutProjection | null {
	const container = containerSpanAt(state, selection.head);
	if (!container) return null;
	const depth = container.depth;
	const first = state.doc.lineAt(container.from).number + (container.callout ? 1 : 0);
	const last = state.doc.lineAt(container.to).number;
	if (first > last) return null;
	const projection = projectQuoteContent(state, state.doc.line(first).from, state.doc.line(last).to, depth);
	if (!projection) return null;
	function toVirtual(position: number): number | null {
		const line = projectedLineAt(projection!.lines,position);
		return line && line.from + line.prefix.length <= position ? line.virtualFrom + position - line.from - line.prefix.length : null;
	}
	const anchor = toVirtual(selection.anchor);
	const head = toVirtual(selection.head);
	if (anchor === null || head === null) return null;
	if (!pendingMathAt(state, selection.from, selection.to) && hasNativeOwnership(mathSyntaxTree(projection.state),Math.min(anchor,head),Math.max(anchor,head))) return null;
	const mappedSelection = selection.empty
		? EditorSelection.cursor(head, selection.assoc, selection.bidiLevel ?? undefined, selection.goalColumn)
		: EditorSelection.range(anchor, head, selection.goalColumn, selection.bidiLevel ?? undefined);
	return { ...projection, state: projection.state.update({ selection: EditorSelection.create([mappedSelection]) }).state };
}
