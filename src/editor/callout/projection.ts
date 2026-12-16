import { sameExitGaps } from '../structured-list/empty-exit-rhythm.js';
import { pendingMath, pendingMathAt, pendingMathRanges, type PendingMathRange } from '../math/candidate-ranges.js';
import { defineLanguageFacet, ensureSyntaxTree, Language, languageDataProp, syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Facet, StateField, type Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';
import { paragraphProjectionField } from '../paragraph/projection.js';
import {emptyBodies,emptyBodyState,createdBodyOwnership,createdBodyOwnershipState,type CreatedBodyOwnership} from '../runtime/empty-body-state.js';
import { containerListGrammar, metadataGrammar, nativeInlineGrammarFor } from '../markdown-grammar.js';
import { hasNativeOwnership } from './syntax.js';
import { mathSyntaxTree } from '../math/semantic-tree.js';
import { mathRangeIndex } from '../math/syntax.js';
import { mathQuotePrefix } from '../math/quote-prefix.js';
import { quoteDraftMasks, maskQuoteDraftSource } from './quote-draft.js';
import { scanMathRanges } from '../math/range-scanner.js';
import { codeDraft, type CodeDraft } from '../code-blocks/draft-state.js';
import { codeDraftMask, codeDraftParser, maskCodeSource } from '../code-blocks/parser-source.js';
import {quotePrefix} from './prefix.js';
import {quotedTabStarts} from './body-tab-source.js';
import {bodyTabParser} from './body-tab-parser.js';
import { containerBodyContext, sameContainerBody } from './source-context.js';
import { detailsMarkdownSource, detailsSourceMasks } from '../rendered-blocks/details-source.js';
export {quotePrefix} from './prefix.js';

const languageData = defineLanguageFacet();
const grammar = parser.configure([GFM, containerListGrammar, {
	props: [languageDataProp.add((node) => node.isTop ? languageData : undefined)],
}]);
const documentGrammar = grammar.configure(metadataGrammar);
const trees = new WeakMap<Text, { ranges: readonly PendingMathRange[]; draft: CodeDraft | null; quotes: readonly PendingMathRange[]; tree: Tree }>();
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
	readonly inputs: BodyInputs;
	readonly state: EditorState;
}
const bodyKey = (from: number, to: number, depth: number): string => `${from}:${to}:${depth}`;

/** Retain only requested, untouched bodies; global source mappings are rebuilt by each caller. */
export const quoteContentReuse = StateField.define<Map<string, BodyCandidate>>({
	create: () => new Map(),
	update(value, transaction) {
		if (!transaction.docChanged) return value;
		const mapped = new Map<string, BodyCandidate>();
		for (const candidate of value.values()) {
			if (transaction.changes.touchesRange(candidate.rowFrom, candidate.rowTo)) continue;
			const from = transaction.changes.mapPos(candidate.from, 1), to = transaction.changes.mapPos(candidate.to, -1);
			mapped.set(bodyKey(from, to, candidate.depth), {...candidate, from, to,
				rowFrom: transaction.changes.mapPos(candidate.rowFrom, 1), rowTo: transaction.changes.mapPos(candidate.rowTo, -1)});
		}
		return mapped;
	},
});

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

function buildQuoteContent(state: EditorState, from: number, to: number, depth: number): CalloutProjection | null {
	if (from > to) return null;
	const first = state.doc.lineAt(from).number;
	const last = state.doc.lineAt(to).number;
	const lines: ProjectedLine[] = [];
	let virtualFrom = 0;
	for (let number = first; number <= last; number += 1) {
		const line = state.doc.line(number);
		let prefix = mathQuotePrefix(state, line.from, depth);
		if (prefix === null) {
			const container = containerAt(state, line.from);
			if (!container || quoteDepth(container) < depth) return null;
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
	let tabs=paragraphTabs.get(state.doc);
	if(!tabs){const found=quotedTabStarts(state.sliceDoc());tabs=[...found.paragraphs,...found.blocks].sort((a,b)=>a-b);paragraphTabs.set(state.doc,tabs);}
	const tabMasks=tabs.filter(at=>from<=at&&at<=to).map(at=>({from:toVirtual(at),to:toVirtual(at)+1,fill:' ' as const}));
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
	const inputs: BodyInputs = {source, pending, draft, quotes, tabs: tabMasks.map(mask => mask.from), empty: drafts, created};
	const candidates = state.field(quoteContentReuse, false), key = bodyKey(from, to, depth), candidate = candidates?.get(key);
	let parsed: EditorState;
	if (candidate && sameBodyInputs(candidate.inputs, inputs)) parsed = candidate.state;
	else {
		const masks = [...codeDraftMask(source, draft), ...quotes,...tabMasks, ...detailsSourceMasks(source)].sort((a, b) => a.from - b.from);
		const normalized = maskCodeSource(source, masks);
		const projectedLanguage = new Language(languageData, bodyTabParser(codeDraftParser(grammar.configure(nativeInlineGrammarFor(scanMathRanges(normalized).expressions, pending)), masks),inputs.tabs), [], 'paraflow-callout-content');
		const virtual = EditorState.create({ doc: source, extensions: [projectedLanguage,projectedContent.of(true),pendingMath.of(pending),codeDraft.of(draft),quoteDraftMasks.of(quotes),
			emptyBodyState.init(()=>drafts),createdBodyOwnershipState.init(()=>created),paragraphProjectionField] });
		ensureSyntaxTree(virtual, virtual.doc.length, Infinity);
		// Publish the completed parse context before consumers read syntaxTree(state).
		parsed = virtual.update({}).state;
	}
	candidates?.set(key, {from, to, depth, rowFrom: state.doc.line(first).from, rowTo: state.doc.line(last).to, inputs, state: parsed});
	return {
		depth, end: to, lines, state: parsed,
		toSource(position) {
			const line = parsed.doc.lineAt(position);
			const projected = lines[line.number - 1]!;
			return projected.from + projected.prefix.length + position - line.from;
		},
	};
}

function quoteDepth(node: SyntaxNode): number {
	let depth = 0;
	for (let current: SyntaxNode | null = node; current; current = current.parent) {
		if (current.name === 'Blockquote') depth += 1;
	}
	return depth;
}

function isCallout(node: SyntaxNode, state: EditorState): boolean {
	if (node.name !== 'Blockquote') return false;
	const text = state.doc.lineAt(node.from).text;
	const prefix = quotePrefix(text, quoteDepth(node));
	return prefix !== null && /^\[![^\]\r\n]+\][+-]?(?:\s|$)/u.test(text.slice(prefix.length));
}

export function contentSyntaxTree(state: EditorState): Tree {
	if(state.facet(projectedContent))return syntaxTree(state);
	return documentContentTree(state, pendingMathRanges(state));
}

/** Cards always use source math. Editing excludes pending expressions. */
export function documentContentTree(state: EditorState, pending: readonly PendingMathRange[] = []): Tree {
	const draft = state.facet(codeDraft), quotes = state.facet(quoteDraftMasks), cached = trees.get(state.doc);
	if (cached && (cached.ranges === pending || !cached.ranges.length && !pending.length) && cached.draft === draft && cached.quotes === quotes) return cached.tree;
	const source = state.doc.toString();
	const tree = documentGrammar.configure(nativeInlineGrammarFor(mathRangeIndex(state).expressions, pending)).parse(detailsMarkdownSource(maskQuoteDraftSource(maskCodeSource(source, codeDraftMask(source, draft)), quotes)));
	trees.set(state.doc, { ranges: pending, draft, quotes, tree });
	return tree;
}

function containerAt(state: EditorState, position: number): SyntaxNode | null {
	if (!hasQuoteMarker(state.doc)) return null;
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
	return candidate.node;
}

const quoteMarkers = new WeakMap<Text, boolean>();
export function hasQuoteMarker(doc: Text): boolean {
	let found = quoteMarkers.get(doc);
	if (found === undefined) {
		found = doc.toString().includes('>');
		quoteMarkers.set(doc, found);
	}
	return found;
}

/** Only the proven quote container is projected; native syntax and geometry stay intact. */
export function projectCallout(state: EditorState, selection = state.selection.main): CalloutProjection | null {
	const container = containerAt(state, selection.head);
	if (!container) return null;
	const depth = quoteDepth(container);
	const first = state.doc.lineAt(container.from).number + (isCallout(container, state) ? 1 : 0);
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
