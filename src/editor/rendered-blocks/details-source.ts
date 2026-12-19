import type { ChangeDesc, Text } from '@codemirror/state';
import type { Input } from '@lezer/common';
import { parser } from '@lezer/markdown';
import { metadataGrammar } from '../markdown-grammar.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';

export interface DetailsContainer {
	from: number; to: number; headerTo: number; bodyFrom: number; bodyTo: number;
	closingFrom: number; titleFrom: number; titleTo: number; open: boolean;
}
const grammar = parser.configure(metadataGrammar);
const EMPTY_DETAILS: readonly DetailsContainer[] = Object.freeze([]);
// Raw and parser-masked string sources alternate for legacy string callers; Text callers use docDetails WeakMap.
const sources = new Map<string, readonly DetailsContainer[]>();
const docDetails = new WeakMap<Text, readonly DetailsContainer[]>();
const detailsLineage = new WeakMap<Text, { readonly oldDoc: Text; readonly changes: ChangeDesc }>();

class DocTextInput implements Input {
	private cursorPos = 0;
	private chunkText = '';
	private readonly cursor;
	readonly lineChunks = true;
	constructor(private readonly doc: Text) {
		this.cursor = doc.iter();
	}
	get length(): number {
		return this.doc.length;
	}
	chunk(from: number): string {
		if (from !== this.cursorPos) {
			this.chunkText = this.cursor.next(from - this.cursorPos).value;
			this.cursorPos = from + this.chunkText.length;
			return this.chunkText;
		}
		this.chunkText = this.cursor.next().value;
		this.cursorPos += this.chunkText.length;
		return this.chunkText;
	}
	read(from: number, to: number): string {
		return this.doc.sliceString(from, to);
	}
}

const DETAILS_TAG_RE = /<\/?(?:details|summary)\b/iu;

function docMayContainDetails(doc: Text): boolean {
	const iter = doc.iter();
	let tail = '';
	while (!iter.next().done) {
		const chunk = iter.value;
		if ((tail.includes('<') || chunk.includes('<')) && /<details(?:\s|>)/iu.test(tail + chunk)) return true;
		tail = chunk.slice(-16);
	}
	return false;
}

export function recordDetailsDocChange(oldDoc: Text, newDoc: Text, changes: ChangeDesc): void {
	if (oldDoc === newDoc || changes.empty) return;
	detailsLineage.delete(oldDoc);
	detailsLineage.set(newDoc, { oldDoc, changes });
}

function tryMapDetailsContainers(
	oldDoc: Text,
	newDoc: Text,
	changes: ChangeDesc,
	previous: readonly DetailsContainer[],
): readonly DetailsContainer[] | null {
	const ranges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];
	changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
	if (!ranges.length) return previous;

	for (const { fromA, toA, fromB, toB } of ranges) {
		for (const block of previous) {
			const headerStart = oldDoc.line(Math.max(1, oldDoc.lineAt(block.from).number - 1)).from;
			const headerEnd = oldDoc.line(Math.min(oldDoc.lines, oldDoc.lineAt(block.headerTo).number + 1)).to;
			if (fromA <= headerEnd && toA >= headerStart) return null;
			const closeStart = oldDoc.line(Math.max(1, oldDoc.lineAt(block.closingFrom).number - 1)).from;
			const closeEnd = oldDoc.line(Math.min(oldDoc.lines, oldDoc.lineAt(block.to).number + 1)).to;
			if (fromA <= closeEnd && toA >= closeStart) return null;
		}
		if (!isSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB)) return null;
		const oldLineText = oldDoc.lineAt(fromA).text;
		const newLineText = newDoc.lineAt(fromB).text;
		if (DETAILS_TAG_RE.test(oldLineText) || DETAILS_TAG_RE.test(newLineText)) return null;
	}

	if (!previous.length) return EMPTY_DETAILS;
	return previous.map(block => {
		const startDelta = changes.mapPos(block.from) - block.from;
		const endDelta = changes.mapPos(block.closingFrom) - block.closingFrom;
		if (startDelta === 0 && endDelta === 0) return block;
		return {
			from: block.from + startDelta,
			headerTo: block.headerTo + startDelta,
			bodyFrom: block.bodyFrom + startDelta,
			titleFrom: block.titleFrom + startDelta,
			titleTo: block.titleTo + startDelta,
			bodyTo: block.bodyTo + endDelta,
			closingFrom: block.closingFrom + endDelta,
			to: block.to + endDelta,
			open: block.open,
		};
	});
}

function scanDocComments(doc: Text, opaque: { from: number; to: number }[]): void {
	const iter = doc.iter();
	let mode: 'none' | 'html' | 'obs' = 'none';
	let openAt = 0;
	let carry = '';
	let chunkOffset = 0;
	while (!iter.next().done) {
		const chunk = iter.value;
		if (!chunk.length) continue;
		const buf = carry ? carry + chunk : chunk;
		const bufBase = chunkOffset - carry.length;
		let idx = 0;
		while (idx < buf.length) {
			if (mode === 'none') {
				const h = buf.indexOf('<!--', idx);
				const p = buf.indexOf('%%', idx);
				if (h < 0 && p < 0) {
					carry = buf.slice(Math.max(idx, buf.length - 3));
					idx = buf.length;
					break;
				}
				const useHtml = h >= 0 && (p < 0 || h < p);
				openAt = bufBase + (useHtml ? h : p);
				mode = useHtml ? 'html' : 'obs';
				idx = useHtml ? h + 4 : p + 2;
				if (idx >= buf.length) carry = '';
			} else if (mode === 'html') {
				const close = buf.indexOf('-->', idx);
				if (close < 0) {
					carry = buf.slice(Math.max(idx, buf.length - 2));
					idx = buf.length;
					break;
				}
				opaque.push({ from: openAt, to: bufBase + close + 3 });
				mode = 'none';
				idx = close + 3;
				if (idx >= buf.length) carry = '';
			} else {
				const close = buf.indexOf('%%', idx);
				if (close < 0) {
					carry = buf.slice(Math.max(idx, buf.length - 1));
					idx = buf.length;
					break;
				}
				opaque.push({ from: openAt, to: bufBase + close + 2 });
				mode = 'none';
				idx = close + 2;
				if (idx >= buf.length) carry = '';
			}
		}
		chunkOffset += chunk.length;
	}
	if (mode !== 'none') opaque.push({ from: openAt, to: doc.length });
}

function parseDetailsContainersFromDoc(doc: Text): readonly DetailsContainer[] {
	const tree = grammar.parse(new DocTextInput(doc));

	const result: DetailsContainer[] = [], opaque: { from: number; to: number }[] = [];
	scanDocComments(doc, opaque);
	tree.iterate({ enter(node) {
		if (/^(?:FencedCode|CodeBlock|CommentBlock|Comment|CalloutNativeMetadata)$/u.test(node.name)) {
			opaque.push({ from: node.from, to: node.to }); return false;
		}
		return undefined;
	} });
	const stack: { from: number; lineFrom: number; tagTo: number; open: boolean }[] = [];
	let offset = 0, fence: { marker: string; size: number } | null = null;
	const lineIter = doc.iterLines();
	while (!lineIter.next().done) {
		const line = lineIter.value;
		const at = offset; offset += line.length + 1;
		if (opaque.some(range => range.from <= at && at < range.to)) continue;
		const content = line.replace(/^(?:[ \t]*>[ \t]?)+/u, '').trimStart();
		const code = /^(`{3,}|~{3,})(.*)$/u.exec(content);
		if (code) {
			if (!fence) fence = { marker: code[1]![0]!, size: code[1]!.length };
			else if (code[1]![0] === fence.marker && code[1]!.length >= fence.size && !code[2]!.trim()) fence = null;
			continue;
		}
		if (fence || !line.includes('<')) continue;
		for (const token of line.matchAll(/<\/?details\b(?:"[^"]*"|'[^']*'|[^'">])*>/giu)) {
			const from = at + token.index, to = from + token[0].length;
			if (opaque.some(range => range.from <= from && from < range.to)) continue;
			if (token[0].startsWith('</')) {
				if (!/^(?:[ \t]|>)*$/u.test(line.slice(0, token.index)) || line.slice(token.index + token[0].length).trim()) continue;
				const opening = stack.pop();
				if (!opening) continue;
				const headerSlice = doc.sliceString(opening.tagTo, from);
				const summary = /^(?:[ \t\r\n]|>)*<summary\b[^>]*>([\s\S]*?)<\/summary[ \t]*>/iu.exec(headerSlice);
				if (!summary) continue;
				const summaryTag = /<summary\b[^>]*>/iu.exec(summary[0])!;
				const titleOffset = summaryTag.index + summaryTag[0].length;
				const headerTo = opening.tagTo + summary[0].length;
				const headerEndLine = doc.lineAt(headerTo);
				if (doc.sliceString(headerTo, headerEndLine.to).trim()) continue;
				result.push({
					from: opening.lineFrom, to, headerTo, bodyFrom: headerTo + 1, bodyTo: at,
					closingFrom: at, titleFrom: opening.tagTo + titleOffset, titleTo: opening.tagTo + summary[0].lastIndexOf('</'), open: opening.open,
				});
			} else if (/^(?:[ \t]|>)*$/u.test(line.slice(0, token.index))) {
				stack.push({ from, lineFrom: at, tagTo: to, open: /\sopen(?:\s|=|>)/iu.test(token[0]) });
			}
		}
	}
	result.sort((a, b) => a.from - b.from || b.to - a.to);
	return result.length ? result : EMPTY_DETAILS;
}

export function detailsContainersInDoc(doc: Text): readonly DetailsContainer[] {
	const cached = docDetails.get(doc);
	if (cached) return cached;
	const lineage = detailsLineage.get(doc);
	if (lineage) {
		detailsLineage.delete(doc);
		const previous = docDetails.get(lineage.oldDoc);
		if (previous) {
			const mapped = tryMapDetailsContainers(lineage.oldDoc, doc, lineage.changes, previous);
			if (mapped) {
				docDetails.set(doc, mapped);
				return mapped;
			}
		}
	}
	if (!docMayContainDetails(doc)) {
		docDetails.set(doc, EMPTY_DETAILS);
		return EMPTY_DETAILS;
	}
	const result = parseDetailsContainersFromDoc(doc);
	docDetails.set(doc, result);
	return result;
}

export function detailsMaskRangesInDoc(doc: Text, blocks = detailsContainersInDoc(doc)): readonly { from: number; to: number }[] {
	if (!blocks.length) return [];
	return blocks.flatMap(block => [
		{ from: block.from, to: block.headerTo }, { from: block.closingFrom, to: block.to },
	]).sort((a, b) => a.from - b.from);
}

export function maskDetailsSlice(doc: Text, from: number, to: number, maskRanges: readonly { from: number; to: number }[]): string {
	const raw = doc.sliceString(from, to);
	if (!maskRanges.length || to <= maskRanges[0]!.from || from >= maskRanges[maskRanges.length - 1]!.to) return raw;
	let out = '';
	let cursor = from;
	for (const range of maskRanges) {
		if (range.to <= cursor) continue;
		if (range.from >= to) break;
		const overlapStart = Math.max(cursor, range.from);
		const overlapEnd = Math.min(to, range.to);
		if (overlapStart > cursor) out += raw.slice(cursor - from, overlapStart - from);
		const lineFrom = doc.lineAt(overlapStart).from;
		const fullSlice = doc.sliceString(lineFrom, overlapEnd);
		const maskedFull = fullSlice.split('\n').map(line => {
			const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(line)?.[0] ?? '';
			return prefix + line.slice(prefix.length).replace(/[^\r]/g, ' ');
		}).join('\n');
		out += maskedFull.slice(overlapStart - lineFrom);
		cursor = overlapEnd;
	}
	if (cursor < to) out += raw.slice(cursor - from);
	return out;
}

/** Balanced structural tags keep Markdown body offsets in the primary document. */
export function detailsContainers(source: string): readonly DetailsContainer[] {
	if (!source.includes('<') || !/<details(?:\s|>)/iu.test(source)) return EMPTY_DETAILS;
	const cached = sources.get(source);
	if (cached) {
		sources.delete(source); sources.set(source, cached);
		return cached;
	}
	const result: DetailsContainer[] = [], opaque: { from: number; to: number }[] = [];
	for (const match of source.matchAll(/<!--[\s\S]*?(?:-->|$)|%%[\s\S]*?(?:%%|$)/gu)) opaque.push({ from: match.index, to: match.index + match[0].length });
	grammar.parse(source).iterate({ enter(node) {
		if (/^(?:FencedCode|CodeBlock|CommentBlock|Comment|CalloutNativeMetadata)$/u.test(node.name)) {
			opaque.push({ from: node.from, to: node.to }); return false;
		}
		return undefined;
	} });
	const stack: { from: number; tagTo: number; open: boolean }[] = [];
	let offset = 0, fence: { marker: string; size: number } | null = null;
	for (const line of source.split('\n')) {
		const at = offset; offset += line.length + 1;
		if (opaque.some(range => range.from <= at && at < range.to)) continue;
		const content = line.replace(/^(?:[ \t]*>[ \t]?)+/u, '').trimStart();
		const code = /^(`{3,}|~{3,})(.*)$/u.exec(content);
		if (code) {
			if (!fence) fence = { marker: code[1]![0]!, size: code[1]!.length };
			else if (code[1]![0] === fence.marker && code[1]!.length >= fence.size && !code[2]!.trim()) fence = null;
			continue;
		}
		if (fence) continue;
		for (const token of line.matchAll(/<\/?details\b(?:"[^"]*"|'[^']*'|[^'">])*>/giu)) {
			const from = at + token.index, to = from + token[0].length;
			if (opaque.some(range => range.from <= from && from < range.to)) continue;
			if (token[0].startsWith('</')) {
				if (!/^(?:[ \t]|>)*$/u.test(line.slice(0, token.index)) || line.slice(token.index + token[0].length).trim()) continue;
				const opening = stack.pop();
				if (!opening) continue;
				const summary = /^(?:[ \t\r\n]|>)*<summary\b[^>]*>([\s\S]*?)<\/summary[ \t]*>/iu.exec(source.slice(opening.tagTo, from));
				if (!summary) continue;
				const summaryTag = /<summary\b[^>]*>/iu.exec(summary[0])!;
				const titleOffset = summaryTag.index + summaryTag[0].length;
				const headerTo = opening.tagTo + summary[0].length, endLine = source.indexOf('\n', headerTo);
				if (source.slice(headerTo, endLine < 0 ? source.length : endLine).trim()) continue;
				const lineFrom = source.lastIndexOf('\n', opening.from - 1) + 1;
				const closingFrom = source.lastIndexOf('\n', from - 1) + 1;
				result.push({ from: lineFrom, to, headerTo, bodyFrom: headerTo + 1, bodyTo: closingFrom,
					closingFrom, titleFrom: opening.tagTo + titleOffset, titleTo: opening.tagTo + summary[0].lastIndexOf('</'), open: opening.open });
			} else if (/^(?:[ \t]|>)*$/u.test(source.slice(at, from))) {
				stack.push({ from, tagTo: to, open: /\sopen(?:\s|=|>)/iu.test(token[0]) });
			}
		}
	}
	result.sort((a, b) => a.from - b.from || b.to - a.to);
	sources.set(source, result);
	if (sources.size > 4) sources.delete(sources.keys().next().value!);
	return result;
}

/** Structure is projected separately; spaces preserve every body source coordinate. */
export function detailsMarkdownSource(source: string): string {
	const blocks = detailsContainers(source);
	if (!blocks.length) return source;
	const ranges = blocks.flatMap(block => [
		{ from: block.from, to: block.headerTo }, { from: block.closingFrom, to: block.to },
	]).sort((a, b) => a.from - b.from);
	let result = '', cursor = 0;
	for (const range of ranges) {
		result += source.slice(cursor, range.from) + source.slice(range.from, range.to).split('\n').map(line => {
			const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(line)?.[0] ?? '';
			// Parser offsets count UTF-16 units, including both halves of an emoji.
			return prefix + line.slice(prefix.length).replace(/[^\r]/g, ' ');
		}).join('\n');
		cursor = range.to;
	}
	return result + source.slice(cursor);
}

/** Projected quote bodies retain the same tag masks and source coordinates. */
export function detailsSourceMasks(source: string): { from: number; to: number; fill: ' ' }[] {
	const normalized = detailsMarkdownSource(source), masks: { from: number; to: number; fill: ' ' }[] = [];
	if (normalized === source) return masks;
	for (let from = 0; from < source.length; from++) {
		if (source[from] === normalized[from]) continue;
		let to = from + 1;
		while (to < source.length && source[to] !== normalized[to]) to++;
		masks.push({ from, to, fill: ' ' }); from = to - 1;
	}
	return masks;
}
