import { Text, type ChangeDesc, type EditorState } from '@codemirror/state';
import { parser } from '@lezer/markdown';
import { findTableSources, findTableSourcesInDoc } from '../table/edit-session.js';
import { metadataGrammar, nativeInlineGrammarFor, standaloneBreakGrammar } from '../markdown-grammar.js';
import { mathRangeIndex } from '../math/syntax.js';
import { codeDraft, type CodeDraft } from '../code-blocks/draft-state.js';
import { codeDraftMask, maskCodeSource } from '../code-blocks/parser-source.js';
import { codeBlocksIn, getCodeDocLineage } from '../code-blocks/source-scan.js';
import { peekCachedCodeBlocks } from '../code-blocks/model.js';
import type { Input } from '@lezer/common';
import { createStringLineInput, createTextInput, DOC_TOKEN_DETAILS, docTokenMask, isSingleLineBlockStructureStable, markdownText, sourceGfmTreeFromDoc } from '../runtime/source-markdown.js';
import { detailsContainersInDoc, detailsMarkdownSource, detailsMaskRangesInDoc, maskDetailsSlice } from './details-source.js';
export interface RenderedBlock {
	kind: 'html' | 'mermaid'; from: number; to: number; bodyFrom: number; bodyTo: number;
	lines: { from: number; to: number; contentFrom: number; number: number }[];
	/** Container prefixes are excluded from the independent Markdown render. */
	source: string;
	fence: { openingTo: number; closingFrom: number; continuation: string } | null;
}
const cache = new WeakMap<Text, { draft: CodeDraft | null; blocks: RenderedBlock[] }>();
const renderedLineage = new WeakMap<Text, { readonly oldDoc: Text; readonly changes: ChangeDesc }>();
const grammar = parser.configure([metadataGrammar, standaloneBreakGrammar]);
const plainGrammar = grammar.configure(nativeInlineGrammarFor([]));
const tagPattern = /<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z][\w:-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/gu;
const BR_TAG_RE = /<br[ \t]*\/?[ \t]*>/giu;
const MATH_SPLICE_HAZARD_RE = /[$`~<>\\[\]()]/u;

function hasNonBreakHtmlAngle(text: string): boolean {
	return text.includes('<') && text.replace(BR_TAG_RE, '').includes('<');
}

function isInsideClosedNonMermaidCodeBody(oldDoc: Text, newDoc: Text, fromA: number, toA: number, fromB: number, toB: number): boolean {
	const blocks = peekCachedCodeBlocks(oldDoc) ?? codeBlocksIn(oldDoc, false);
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.from <= fromA) lo = mid + 1;
		else hi = mid;
	}
	const block = lo > 0 ? blocks[lo - 1] : undefined;
	if (!block || block.indented || !block.closed || !block.lines.length) return false;
	if (fromA < block.lines[0]!.from || toA > block.lines[block.lines.length - 1]!.to) return false;
	if (oldDoc.lineAt(block.from).text.includes('>')) return false;
	const newEdited = newDoc.sliceString(newDoc.lineAt(fromB).from, newDoc.lineAt(toB).to);
	return !/`{3,}|~{3,}/u.test(newEdited);
}

export function recordRenderedDocChange(oldDoc: Text, newDoc: Text, changes: ChangeDesc): void {
	if (oldDoc === newDoc || changes.empty) return;
	renderedLineage.delete(oldDoc);
	renderedLineage.set(newDoc, { oldDoc, changes });
}

function shiftRenderedBlock(block: RenderedBlock, delta: number): RenderedBlock {
	if (delta === 0) return block;
	return {
		...block,
		from: block.from + delta,
		to: block.to + delta,
		bodyFrom: block.bodyFrom + delta,
		bodyTo: block.bodyTo + delta,
		lines: block.lines.map(line => ({
			...line,
			from: line.from + delta,
			contentFrom: line.contentFrom + delta,
			to: line.to + delta,
		})),
		fence: block.fence ? {
			openingTo: block.fence.openingTo + delta,
			closingFrom: block.fence.closingFrom + delta,
			continuation: block.fence.continuation,
		} : null,
	};
}

function tryMapRenderedBlocks(
	oldDoc: Text,
	newDoc: Text,
	changes: ChangeDesc,
	previous: readonly RenderedBlock[],
): RenderedBlock[] | null {
	const ranges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];
	changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
	if (!ranges.length) return [...previous];

	for (const { fromA, toA, fromB, toB } of ranges) {
		for (const block of previous) {
			if (block.kind === 'mermaid' && !block.fence && toA >= block.from) return null;
			const safeStart = oldDoc.line(Math.max(1, oldDoc.lineAt(block.from).number - 1)).from;
			const safeEnd = oldDoc.line(Math.min(oldDoc.lines, oldDoc.lineAt(block.to).number + 1)).to;
			if (fromA <= safeEnd && toA >= safeStart) return null;
		}
		if (isInsideClosedNonMermaidCodeBody(oldDoc, newDoc, fromA, toA, fromB, toB)) continue;
		if (!isSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB)) return null;
		const oldLine = oldDoc.lineAt(fromA);
		const newLine = newDoc.lineAt(fromB);
		const oldLineText = oldLine.text;
		const newLineText = newLine.text;
		if (oldLineText.includes('$') || newLineText.includes('$')) {
			const oldLocal = oldDoc.sliceString(Math.max(oldLine.from, fromA - 4), Math.min(oldLine.to, toA + 4));
			const newLocal = newDoc.sliceString(Math.max(newLine.from, fromB - 4), Math.min(newLine.to, toB + 4));
			if (MATH_SPLICE_HAZARD_RE.test(oldLocal) || MATH_SPLICE_HAZARD_RE.test(newLocal)) return null;
		}
		if (hasNonBreakHtmlAngle(oldLineText) || hasNonBreakHtmlAngle(newLineText)) return null;
	}

	if (!previous.length) return [];
	return previous.map(block => shiftRenderedBlock(block, changes.mapPos(block.from) - block.from));
}

function docHasRenderedCandidates(doc: Text): boolean {
	const iter = doc.iter();
	let tail = '';
	while (!iter.next().done) {
		const chunk = iter.value;
		if (chunk.includes('<')) return true;
		if (/mermaid/iu.test(tail + chunk)) return true;
		tail = chunk.slice(-8);
	}
	return false;
}

export function discoverRenderedBlocks(state: EditorState): RenderedBlock[] {
	const cached = cache.get(state.doc);
	const draft = state.facet(codeDraft);
	if (cached?.draft === draft) return cached.blocks;
	const ownLineage = renderedLineage.get(state.doc);
	if (ownLineage) renderedLineage.delete(state.doc);
	const lineage = ownLineage ?? getCodeDocLineage(state.doc);
	if (!draft && lineage) {
		const previous = cache.get(lineage.oldDoc);
		if (previous && !previous.draft) {
			const mapped = tryMapRenderedBlocks(lineage.oldDoc, state.doc, lineage.changes, previous.blocks);
			if (mapped) {
				cache.set(state.doc, { draft: null, blocks: mapped });
				return mapped;
			}
		}
	}
	// HTML blocks require '<'; the only rendered fence owned here is Mermaid.
	// Avoid table discovery and a full grammar pass for ordinary editing documents.
	if (!docHasRenderedCandidates(state.doc)) {
		cache.set(state.doc, { draft, blocks: [] });
		return [];
	}
	const hasDetails = (docTokenMask(state.doc) & DOC_TOKEN_DETAILS) !== 0;
	const blocks: RenderedBlock[] = [];
	const draftText = draft ? markdownText(state.doc) : null;
	const draftMasks = draftText ? codeDraftMask(draftText, draft) : [];
	const maskedSource = draftMasks.length ? maskCodeSource(draftText!, draftMasks) : null;
	const tables = maskedSource !== null
		? (maskedSource.includes('<') ? findTableSources(maskedSource) : [])
		: findTableSourcesInDoc(state.doc, sourceGfmTreeFromDoc(state.doc, lineage?.changes, lineage?.oldDoc));
	let consumedTo = 0, tableIndex = 0;
	const mathExpressions = mathRangeIndex(state).expressions;
	const activeGrammar = mathExpressions.length ? grammar.configure(nativeInlineGrammarFor(mathExpressions)) : plainGrammar;
	const parseInput: Input = maskedSource === null
		? (hasDetails ? (() => {
			const maskRanges = detailsMaskRangesInDoc(state.doc, detailsContainersInDoc(state.doc));
			if (!maskRanges.length) return createTextInput(state.doc);
			return {
				length: state.doc.length,
				lineChunks: true,
				chunk(from: number): string {
					const line = state.doc.lineAt(from);
					return from > line.to ? '\n' : maskDetailsSlice(state.doc, from, line.to, maskRanges);
				},
				read(from: number, to: number): string {
					return maskDetailsSlice(state.doc, from, to, maskRanges);
				},
			};
		})() : createTextInput(state.doc))
		: createStringLineInput(hasDetails ? detailsMarkdownSource(maskedSource) : maskedSource);
	const readSlice = (from: number, to: number): string =>
		maskedSource !== null ? maskedSource.slice(from, to) : state.doc.sliceString(from, to);
	activeGrammar.parse(parseInput).iterate({ enter(node) {
		if (node.from < consumedTo) return false;
		while (tableIndex < tables.length && tables[tableIndex]!.to <= node.from) tableIndex++;
		if (tableIndex < tables.length && tables[tableIndex]!.from <= node.from) return false;
		if (node.name !== 'HTMLBlock' && node.name !== 'FencedCode') return;
		const mermaid = node.name === 'FencedCode';
		const info = node.node.getChild('CodeInfo');
		if (mermaid && (!info || readSlice(info.from, info.to).trim().split(/\s/u)[0]!.toLowerCase() !== 'mermaid')) return false;
		if (!mermaid && /^<\/?table(?:\s|>)/iu.test(readSlice(node.from, Math.min(state.doc.length, node.from + 16)))) return false;
		const opening = state.doc.lineAt(node.from);
		const prefix = readSlice(opening.from, node.from);
		const quoteDepth = [...prefix.matchAll(/>/gu)].length;
		const prefixLength = (line: string): number => {
			if (!quoteDepth) return line.startsWith(prefix) ? prefix.length : 0;
			let offset = 0;
			for (let index = 0; index < quoteDepth; index++) {
				const quote = /^ {0,3}> ?/u.exec(line.slice(offset));
				if (!quote) break;
				offset += quote[0].length;
			}
			return offset;
		};
		const to = node.to;
		const closing = mermaid ? node.node.getChildren('CodeMark')[1] : null;
		const first = opening.number + (mermaid ? 1 : 0);
		const last = closing ? state.doc.lineAt(closing.from).number - 1 : state.doc.lineAt(to).number;
		const lines: RenderedBlock['lines'] = [];
		for (let index = first; index <= last; index++) {
			const line = state.doc.line(index);
			lines.push({ from: line.from, contentFrom: line.from + prefixLength(line.text), to: Math.min(line.to, to), number: index - first + 1 });
		}
		const bodyFrom = lines[0]?.contentFrom ?? opening.to;
		const bodyTo = lines.at(-1)?.to ?? bodyFrom;
		const markdown = readSlice(opening.from, to).split('\n').map(line => line.slice(prefixLength(line))).join('\n');
		blocks.push({ kind: mermaid ? 'mermaid' : 'html', from: opening.from, to, bodyFrom, bodyTo, lines, source: markdown,
			fence: closing ? { openingTo: opening.to, closingFrom: state.doc.lineAt(closing.from).from, continuation: prefix } : null });
		consumedTo = to;
		return false;
	} });
	cache.set(state.doc, { draft, blocks });
	return blocks;
}

export interface HtmlSourceToken { from: number; to: number; kind: 'tag' | 'attribute' | 'string' | 'punctuation' | 'comment' }
export function htmlSourceTokens(source: string): HtmlSourceToken[] {
	const tokens: HtmlSourceToken[] = [];
	for (const tag of source.matchAll(tagPattern)) {
		const at = tag.index;
		if (tag[0].startsWith('<!--')) { tokens.push({ from: at, to: at + tag[0].length, kind: 'comment' }); continue; }
		const opening = /^<(\/?)([\w:-]+)/u.exec(tag[0])!;
		tokens.push({ from: at, to: at + 1 + opening[1]!.length, kind: 'punctuation' },
			{ from: at + 1 + opening[1]!.length, to: at + opening[0].length, kind: 'tag' });
		const tail = /\/?>(?:$)/u.exec(tag[0])!;
		tokens.push({ from: at + tail.index, to: at + tag[0].length, kind: 'punctuation' });
		const attributes = tag[0].slice(opening[0].length, tail.index);
		for (const attr of attributes.matchAll(/([^\s=]+)(?:\s*(=)\s*("[^"]*"|'[^']*'|[^\s]+))?/gu)) {
			const start = at + opening[0].length + attr.index;
			tokens.push({ from: start, to: start + attr[1]!.length, kind: 'attribute' });
			if (attr[2]) {
				const equal = start + attr[0].indexOf('=');
				tokens.push({ from: equal, to: equal + 1, kind: 'punctuation' });
				const valueFrom = start + attr[0].lastIndexOf(attr[3]!);
				tokens.push({ from: valueFrom, to: valueFrom + attr[3]!.length, kind: 'string' });
			}
		}
	}
	return tokens.sort((a, b) => a.from - b.from);
}
