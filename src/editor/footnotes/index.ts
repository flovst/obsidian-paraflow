import type { ChangeDesc, Text } from '@codemirror/state';
import { TreeFragment, type Tree } from '@lezer/common';
import { GFM, parser, type MarkdownConfig } from '@lezer/markdown';
import {
	changedSpanFromDocs,
	createStringLineInput,
	createTextInput,
	DOC_TOKEN_FOOTNOTE_REF,
	DOC_TOKEN_INLINE_NOTE,
	docTokenMask,
	isSingleLineBlockStructureStable,
} from '../runtime/source-markdown.js';

export interface FootnoteRange { readonly from: number; readonly to: number }
export interface FootnoteReference extends FootnoteRange {
	readonly id: string;
	readonly number: number;
	readonly occurrence: number;
	readonly status: 'resolved' | 'missing' | 'duplicate';
}
export interface FootnoteDefinition extends FootnoteRange {
	readonly id: string;
	readonly number: number | null;
	readonly status: 'resolved' | 'duplicate' | 'orphan';
	readonly references: readonly FootnoteReference[];
}
export interface FootnoteIndex {
	readonly references: readonly FootnoteReference[];
	readonly definitions: readonly FootnoteDefinition[];
	readonly inlineCount: number;
	readonly inlineNotes: readonly (FootnoteRange & { readonly number: number })[];
}

export const EMPTY_FOOTNOTE_INDEX: FootnoteIndex = {
	references: [],
	definitions: [],
	inlineCount: 0,
	inlineNotes: [],
};

/** Read a definition's text without absorbing the following ordinary paragraph. */
export function footnoteDefinitionContent(source: string, definition: FootnoteDefinition): string {
	const lineStart = source.lastIndexOf('\n', definition.from - 1) + 1;
	const prefix = source.slice(lineStart, definition.from);
	const lines = source.slice(definition.to).split(/\r?\n/u);
	const content = [lines[0]!.trimStart()];
	let pendingBlank = 0;
	for (const raw of lines.slice(1)) {
		if (prefix && !raw.startsWith(prefix)) break;
		const line = raw.slice(prefix.length);
		if (!line.trim()) { pendingBlank++; continue; }
		const match = /^(?: {4}|\t)(.*)$/u.exec(line);
		if (!match) break;
		while (pendingBlank-- > 0) content.push('');
		pendingBlank = 0;
		content.push(match[1]!);
	}
	return content.join('\n').trimEnd();
}

/** Read a definition's text directly from a CodeMirror Text without flattening the full document. */
export function footnoteDefinitionContentFromDoc(doc: Text, definition: FootnoteDefinition): string {
	const firstLine = doc.lineAt(definition.from);
	const prefix = doc.sliceString(firstLine.from, definition.from);
	const firstRest = doc.sliceString(definition.to, firstLine.to).replace(/\r$/u, '');
	const content = [firstRest.trimStart()];
	let pendingBlank = 0;
	for (let number = firstLine.number + 1; number <= doc.lines; number++) {
		const raw = doc.line(number).text.replace(/\r$/u, '');
		if (prefix && !raw.startsWith(prefix)) break;
		const line = raw.slice(prefix.length);
		if (!line.trim()) { pendingBlank++; continue; }
		const match = /^(?: {4}|\t)(.*)$/u.exec(line);
		if (!match) break;
		while (pendingBlank-- > 0) content.push('');
		pendingBlank = 0;
		content.push(match[1]!);
	}
	return content.join('\n').trimEnd();
}

const definitionPattern = /^\[\^([^\s[\]]+)\]:/u;

function mathClose(text: string, start: number, width: number): number {
	for (let pos = start; pos < text.length; pos += 1) {
		if (text[pos] === '\\') { pos += 1; continue; }
		if (text[pos] !== '$') continue;
		if (width === 2) { if (text[pos + 1] === '$') return pos; continue; }
		// A failed single-dollar closer cannot be crossed to pair separate currency amounts.
		return /\s/u.test(text[pos - 1] ?? '') || /\d/u.test(text[pos + 1] ?? '') ? -1 : pos;
	}
	return -1;
}

function codeSpanEnd(text: string): number {
	let width = 1;
	while (text[width] === '`') width += 1;
	for (let pos = width; pos < text.length; pos += 1) {
		if (text[pos] !== '`') continue;
		let end = pos + 1;
		while (text[end] === '`') end += 1;
		if (end - pos === width) return end;
		pos = end - 1;
	}
	return -1;
}

const footnoteGrammar: MarkdownConfig = {
	defineNodes: ['ParaflowReference', 'ParaflowInlineNote', 'ParaflowComment', 'ParaflowInlineMath',
		'ParaflowDefinitionMarker', { name: 'ParaflowDefinition', block: true },
		{ name: 'ParaflowMetadata', block: true }, { name: 'ParaflowBlockMath', block: true }],
	parseBlock: [{
		name: 'ParaflowBlockMath', before: 'FencedCode',
		parse(cx, line) {
			if (line.indent >= line.baseIndent + 4 || !line.text.startsWith('$$', line.pos) ||
				mathClose(line.text, line.pos + 2, 2) >= 0) return false;
			const start = cx.lineStart + line.pos;
			while (cx.nextLine()) {
				if (mathClose(line.text, line.pos, 2) < 0) continue;
				const end = cx.lineStart + line.text.length;
				cx.nextLine();
				cx.addElement(cx.elt('ParaflowBlockMath', start, end));
				return true;
			}
			cx.addElement(cx.elt('ParaflowBlockMath', start, cx.prevLineEnd()));
			return true;
		},
		endLeaf: (_cx, line) => line.text.startsWith('$$', line.pos),
	}, {
		name: 'ParaflowMetadata', before: 'HorizontalRule',
		parse(cx, line) {
			if (cx.lineStart !== 0 || line.text !== '---') return false;
			const start = cx.lineStart;
			while (cx.nextLine()) {
				if (line.text === '---' || line.text === '...') {
					const end = cx.lineStart + line.text.length;
					cx.nextLine();
					cx.addElement(cx.elt('ParaflowMetadata', start, end));
					return true;
				}
			}
			cx.addElement(cx.elt('ParaflowMetadata', start, cx.prevLineEnd()));
			return true;
		},
	}, {
		name: 'ParaflowDefinition', before: 'LinkReference',
		parse(cx, line) {
			if (line.indent >= line.baseIndent + 4 || line.text.charCodeAt(line.pos) !== 91 || line.text.charCodeAt(line.pos + 1) !== 94) return false;
			const match = definitionPattern.exec(line.text.slice(line.pos));
			if (!match) return false;
			const from = cx.lineStart + line.pos;
			const to = from + match[0].length;
			const end = cx.lineStart + line.text.length;
			const children = [cx.elt('ParaflowDefinitionMarker', from, to),
				...cx.parser.parseInline(line.text.slice(line.pos + match[0].length), to)];
			cx.nextLine();
			cx.addElement(cx.elt('ParaflowDefinition', from, end, children));
			return true;
		},
		endLeaf: (_cx, line) => line.text.charCodeAt(line.pos) === 91 && line.text.charCodeAt(line.pos + 1) === 94 &&
			definitionPattern.test(line.text.slice(line.pos)),
	}],
	parseInline: [{
		name: 'ParaflowInlineMath', before: 'Link',
		parse(cx, next, pos) {
			if (next !== 36) return -1;
			const width = cx.char(pos + 1) === 36 ? 2 : 1;
			if (width === 1 && /\s/u.test(cx.slice(pos + 1, pos + 2))) return -1;
			const close = mathClose(cx.slice(pos, cx.end), width, width);
			return close < 0 ? -1 : cx.addElement(cx.elt('ParaflowInlineMath', pos, pos + close + width));
		},
	}, {
		name: 'ParaflowComment', before: 'Link',
		parse(cx, next, pos) {
			if (next !== 37 || cx.char(pos + 1) !== 37) return -1;
			return cx.addElement(cx.elt('ParaflowComment', pos, pos + 2));
		},
	}, {
		name: 'ParaflowReference', before: 'Link',
		parse(cx, next, pos) {
			if (next !== 91 || cx.char(pos + 1) !== 94) return -1;
			const match = /^\[\^([^\s[\]]+)\]/u.exec(cx.slice(pos, cx.end));
			return match ? cx.addElement(cx.elt('ParaflowReference', pos, pos + match[0].length)) : -1;
		},
	}, {
		name: 'ParaflowInlineNote', before: 'Link',
		parse(cx, next, pos) {
			if (next !== 94 || cx.char(pos + 1) !== 91) return -1;
			let depth = 1;
			for (let end = pos + 2; end < cx.end; end += 1) {
				const char = cx.char(end);
				if (char === 92) { end += 1; continue; }
				if (char === 96) {
					const codeEnd = codeSpanEnd(cx.slice(end, cx.end));
					if (codeEnd >= 0) { end += codeEnd - 1; continue; }
				}
				if (char === 91) depth += 1;
				if (char === 93 && --depth === 0) {
					return cx.addElement(cx.elt('ParaflowInlineNote', pos, end + 1));
				}
			}
			return -1;
		},
	}],
};

const footnoteParser = parser.configure([GFM, footnoteGrammar]);
const VOID_HTML_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const OPAQUE_FOOTNOTE_NODES = new Set([
	'InlineCode', 'FencedCode', 'CodeBlock', 'HTMLBlock', 'HTMLTag', 'Comment',
	'ParaflowComment', 'ParaflowMetadata', 'ParaflowInlineMath', 'ParaflowBlockMath',
	'Link', 'Image', 'Autolink', 'LinkReference',
]);

function collectFootnoteIndexFromTree(
	tree: Tree,
	length: number,
	slice: (from: number, to: number) => string,
	indexOfCommentClose: (from: number) => number,
): FootnoteIndex {
	const references: Array<FootnoteRange & { id: string; number: number; occurrence: number }> = [];
	const definitions: Array<FootnoteRange & { id: string }> = [];
	const numbers = new Map<string, number>();
	const occurrences = new Map<string, number>();
	let nextNumber = 1;
	let inlineCount = 0;
	const inlineNotes: Array<FootnoteRange & { number: number }> = [];
	let commentEnd = -1;
	const htmlTags: string[] = [];
	tree.iterate({ enter(node) {
		if (node.from < commentEnd && node.to <= commentEnd && node.name !== 'Document') return false;
		if (node.name === 'ParaflowComment') {
			if (htmlTags.length) return false;
			// A syntax-authorized opener may span multiple Markdown blocks.
			const close = indexOfCommentClose(node.to);
			commentEnd = close < 0 ? length : close + 2;
			return false;
		}
		if (node.name === 'HTMLTag') {
			const text = slice(node.from, node.to);
			const tag = /^<\/?([a-z][a-z0-9-]*)\b/iu.exec(text)?.[1]?.toLowerCase();
			if (tag && text.startsWith('</')) {
				const open = htmlTags.lastIndexOf(tag);
				if (open >= 0) htmlTags.splice(open);
			} else if (tag && !text.endsWith('/>') && !VOID_HTML_TAGS.has(tag)) htmlTags.push(tag);
			return false;
		}
		if (htmlTags.length && (node.name === 'ParaflowReference' || node.name === 'ParaflowInlineNote' || node.name === 'ParaflowDefinitionMarker')) return false;
		if (node.name === 'ParaflowInlineNote') {
			inlineNotes.push({ from: node.from, to: node.to, number: nextNumber });
			inlineCount += 1; nextNumber += 1; return false;
		}
		if (node.name === 'ParaflowDefinitionMarker') {
			definitions.push({ from: node.from, to: node.to, id: slice(node.from + 2, node.to - 2) });
		} else if (node.name === 'ParaflowReference') {
			const id = slice(node.from + 2, node.to - 1);
			let number = numbers.get(id);
			if (number === undefined) { number = nextNumber++; numbers.set(id, number); }
			const occurrence = (occurrences.get(id) ?? 0) + 1;
			occurrences.set(id, occurrence);
			references.push({ from: node.from, to: node.to, id, number, occurrence });
		}
		return !OPAQUE_FOOTNOTE_NODES.has(node.name);
	} });
	if (!references.length && !definitions.length && !inlineNotes.length) return EMPTY_FOOTNOTE_INDEX;
	const definitionCounts = new Map<string, number>();
	for (const definition of definitions) definitionCounts.set(definition.id, (definitionCounts.get(definition.id) ?? 0) + 1);
	const resolvedReferences: FootnoteReference[] = references.map(ref => ({ ...ref,
		status: !definitionCounts.has(ref.id) ? 'missing' : definitionCounts.get(ref.id) === 1 ? 'resolved' : 'duplicate',
	}));
	return { references: resolvedReferences, inlineCount, inlineNotes,
		definitions: definitions.map(def => ({ ...def, number: numbers.get(def.id) ?? null,
			status: definitionCounts.get(def.id)! > 1 ? 'duplicate' : numbers.has(def.id) ? 'resolved' : 'orphan',
			references: resolvedReferences.filter(ref => ref.id === def.id),
		})),
	};
}

/** The Lezer grammar identifies inline text; code, HTML and destinations never enter the scanner. */
export function buildFootnoteIndex(source: string): FootnoteIndex {
	if (!source.includes('[^') && !source.includes('^[')) return EMPTY_FOOTNOTE_INDEX;
	return collectFootnoteIndexFromTree(
		footnoteParser.parse(createStringLineInput(source)),
		source.length,
		(from, to) => source.slice(from, to),
		(from) => source.indexOf('%%', from),
	);
}

const docFootnoteTrees = new WeakMap<Text, Tree>();
const docFootnoteIndices = new WeakMap<Text, FootnoteIndex>();
const docFootnoteRefs = new WeakMap<Text, WeakRef<Text>>();
const recentFootnoteDocs: WeakRef<Text>[] = [];

function trackFootnoteDoc(doc: Text, before?: Text): void {
	let ref = docFootnoteRefs.get(doc);
	if (!ref) { ref = new WeakRef(doc); docFootnoteRefs.set(doc, ref); }
	for (let i = recentFootnoteDocs.length - 1; i >= 0; i--) {
		if (recentFootnoteDocs[i] === ref) {
			if (i !== recentFootnoteDocs.length - 1) {
				recentFootnoteDocs.splice(i, 1);
				recentFootnoteDocs.push(ref);
			}
			return;
		}
	}
	if (before) {
		const beforeRef = docFootnoteRefs.get(before);
		if (beforeRef) {
			for (let i = recentFootnoteDocs.length - 1; i >= 0; i--) {
				if (recentFootnoteDocs[i] === beforeRef) {
					recentFootnoteDocs.splice(i, 1);
					recentFootnoteDocs.push(ref);
					return;
				}
			}
		}
	}
	recentFootnoteDocs.push(ref);
	if (recentFootnoteDocs.length > 12) recentFootnoteDocs.shift();
}
const FOOTNOTE_WINDOW_SENSITIVE_RE = /[[\]^`$%~<>()\\:|]/u;
const FOOTNOTE_HTML_ATTR_RE = /['"=/]/u;

function findCommentCloseInDoc(doc: Text, from: number): number {
	let offset = from;
	let prevEndsWithPercent = false;
	const cursor = doc.iterRange(from);
	while (!cursor.next().done) {
		const chunk = cursor.value;
		if (!chunk.length) continue;
		if (prevEndsWithPercent && chunk.charCodeAt(0) === 37) return offset - 1;
		const idx = chunk.indexOf('%%');
		if (idx >= 0) return offset + idx;
		prevEndsWithPercent = chunk.charCodeAt(chunk.length - 1) === 37;
		offset += chunk.length;
	}
	return -1;
}

function shiftFootnoteIndex(index: FootnoteIndex, boundary: number, delta: number): FootnoteIndex {
	if (delta === 0 || (!index.references.length && !index.definitions.length && !index.inlineNotes.length)) return index;
	let refChanged = false;
	const references = index.references.map(ref => {
		if (ref.from < boundary) return ref;
		refChanged = true;
		return { ...ref, from: ref.from + delta, to: ref.to + delta };
	});
	let noteChanged = false;
	const inlineNotes = index.inlineNotes.map(note => {
		if (note.from < boundary) return note;
		noteChanged = true;
		return { ...note, from: note.from + delta, to: note.to + delta };
	});
	let defChanged = false;
	let refsById: Map<string, FootnoteReference[]> | undefined;
	if (refChanged) {
		refsById = new Map();
		for (const ref of references) {
			let list = refsById.get(ref.id);
			if (!list) { list = []; refsById.set(ref.id, list); }
			list.push(ref);
		}
	}
	const definitions = index.definitions.map(def => {
		const shiftedSelf = def.from >= boundary;
		const nextRefs = refChanged && def.references.some(r => r.from >= boundary)
			? (refsById!.get(def.id) ?? [])
			: def.references;
		if (!shiftedSelf && nextRefs === def.references) return def;
		defChanged = true;
		return {
			...def,
			from: shiftedSelf ? def.from + delta : def.from,
			to: shiftedSelf ? def.to + delta : def.to,
			references: nextRefs,
		};
	});
	return !refChanged && !noteChanged && !defChanged ? index : {
		references: refChanged ? references : index.references,
		definitions: defChanged ? definitions : index.definitions,
		inlineCount: index.inlineCount,
		inlineNotes: noteChanged ? inlineNotes : index.inlineNotes,
	};
}

function tryIncrementalFootnoteShift(before: Text, after: Text, prevIndex: FootnoteIndex, changes: ChangeDesc): FootnoteIndex | null {
	let count = 0, fromA = 0, toA = 0, fromB = 0, toB = 0;
	changes.iterChangedRanges((fA, tA, fB, tB) => { count++; fromA = fA; toA = tA; fromB = fB; toB = tB; });
	if (count !== 1) return null;
	const oldLine = before.lineAt(fromA);
	if (toA > oldLine.to) return null;
	const newLine = after.lineAt(fromB);
	if (toB > newLine.to) return null;
	const touches = (range: FootnoteRange) => range.from <= toA && range.to >= fromA;
	if (prevIndex.references.some(touches) || prevIndex.definitions.some(touches) || prevIndex.inlineNotes.some(touches)) return null;

	const oldWindow = before.sliceString(Math.max(oldLine.from, fromA - 2), Math.min(oldLine.to, toA + 2));
	const newWindow = after.sliceString(Math.max(newLine.from, fromB - 2), Math.min(newLine.to, toB + 2));
	if (FOOTNOTE_WINDOW_SENSITIVE_RE.test(oldWindow) || FOOTNOTE_WINDOW_SENSITIVE_RE.test(newWindow)) return null;
	if ((FOOTNOTE_HTML_ATTR_RE.test(oldWindow) || FOOTNOTE_HTML_ATTR_RE.test(newWindow)) &&
		before.sliceString(Math.max(0, oldLine.from - 512), oldLine.to).includes('<')) return null;

	// Whitespace edited inside an existing link destination `](url)` could break Link ownership.
	const firstLinkDest = oldLine.text.indexOf('](');
	if (firstLinkDest >= 0 && fromA > oldLine.from + firstLinkDest) {
		const deleted = before.sliceString(fromA, toA);
		const inserted = after.sliceString(fromB, toB);
		if (/\s/u.test(deleted) || /\s/u.test(inserted)) return null;
	}
	if (!isSingleLineBlockStructureStable(before, after, fromA, toA, fromB, toB)) return null;

	return shiftFootnoteIndex(prevIndex, toA, toB - toA);
}

/** Incremental Text-backed footnote indexing with O(1) empty skip, O(F) prose shift, and Lezer fragment reuse. */
export function buildFootnoteIndexFromDoc(
	doc: Text,
	previous?: { readonly doc: Text; readonly index: FootnoteIndex; readonly changes: ChangeDesc },
): FootnoteIndex {
	const cached = docFootnoteIndices.get(doc);
	if (cached) return cached;
	if ((docTokenMask(doc) & (DOC_TOKEN_FOOTNOTE_REF | DOC_TOKEN_INLINE_NOTE)) === 0) {
		docFootnoteIndices.set(doc, EMPTY_FOOTNOTE_INDEX);
		return EMPTY_FOOTNOTE_INDEX;
	}
	if (previous) {
		const shifted = tryIncrementalFootnoteShift(previous.doc, doc, previous.index, previous.changes);
		if (shifted) {
			docFootnoteIndices.set(doc, shifted);
			return shifted;
		}
	}
	let parentTree: Tree | undefined;
	let fragments: readonly TreeFragment[] = [];
	if (previous && docFootnoteTrees.has(previous.doc)) {
		parentTree = docFootnoteTrees.get(previous.doc)!;
		const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
		previous.changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
		fragments = ranges.length ? TreeFragment.applyChanges(TreeFragment.addTree(parentTree), ranges) : TreeFragment.addTree(parentTree);
	} else {
		for (let i = recentFootnoteDocs.length - 1; i >= 0; i--) {
			const candidate = recentFootnoteDocs[i]!.deref();
			if (!candidate) { recentFootnoteDocs.splice(i, 1); continue; }
			const prevTree = docFootnoteTrees.get(candidate);
			if (prevTree) {
				const { from, oldTo, newTo } = changedSpanFromDocs(candidate, doc);
				fragments = from === oldTo && oldTo === newTo
					? TreeFragment.addTree(prevTree)
					: TreeFragment.applyChanges(TreeFragment.addTree(prevTree), [{ fromA: from, toA: oldTo, fromB: from, toB: newTo }]);
				break;
			}
		}
	}
	const tree = footnoteParser.parse(createTextInput(doc), fragments);
	docFootnoteTrees.set(doc, tree);
	trackFootnoteDoc(doc, previous?.doc);

	const index = collectFootnoteIndexFromTree(
		tree,
		doc.length,
		(from, to) => doc.sliceString(from, to),
		(from) => findCommentCloseInDoc(doc, from),
	);
	docFootnoteIndices.set(doc, index);
	return index;
}
