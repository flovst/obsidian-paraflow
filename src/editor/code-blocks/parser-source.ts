import { Facet, type ChangeDesc, type EditorState, type Extension, type Text } from '@codemirror/state';
import { isSingleLineBlockStructureStable, markdownText, sourceMarkdownTree, sourceMarkdownTreeFromDoc } from '../runtime/source-markdown.js';
import { Parser, type Input, type TreeFragment } from '@lezer/common';
import { codeDraft, codeDraftState, type CodeDraft } from './draft-state.js';
import { codeBlocksIn, getCodeDocLineage, type CodeDocLineage } from './source-scan.js';

export interface CodeParserRange { from: number; to: number; fill?: ' ' }
export interface CodeParserSource { masks: readonly CodeParserRange[]; opaque: readonly CodeParserRange[] }
const empty: CodeParserSource = { masks: [], opaque: [] };
export const codeParserSource = Facet.define<CodeParserSource, CodeParserSource>({ combine: values => values[0] ?? empty });

/** Replace only payload bytes: Markdown container prefixes and UTF-16 offsets survive. */
export function maskCodeSource(source: string, ranges: readonly CodeParserRange[]): string {
	let result = '', position = 0;
	for (const range of ranges) {
		result += source.slice(position, range.from) + source.slice(range.from, range.to).replace(/[^\r\n]/gu, char => (range.fill ?? 'x').repeat(char.length));
		position = range.to;
	}
	return result + source.slice(position);
}

export function codeDraftMask(source: string, draft: CodeDraft | null): readonly CodeParserRange[] {
	if (!draft) return [];
	const opening = source.slice(draft.from, draft.to), fence = /`{3,}|~{3,}/u.exec(opening);
	return fence ? [{ from: draft.from + fence.index, to: draft.to }] : [];
}

/** Virtual content keeps its real document while parsing the same literal draft opener. */
export function codeDraftParser(native: Parser, masks: readonly CodeParserRange[]): Parser {
	if (!masks.length) return native;
	return new class extends Parser {
		createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly CodeParserRange[]) {
			const source = maskCodeSource(input.read(0, input.length), masks);
			return native.startParse({ length: source.length, lineChunks: false,
				chunk: from => source.slice(from), read: (from, to) => source.slice(from, to) }, fragments, ranges);
		}
	}();
}

/** Lezer proves code ownership without consulting the native tree or presentation fields. */
export function scanCodeParserSource(source: string, draft: CodeDraft | null): CodeParserSource {
	// Keep command ownership on the literal opener, without exposing its backticks to native styling.
	const masks = [...codeDraftMask(source, draft)], opaque: CodeParserRange[] = [...masks];
	if (!source.includes('>') || (!source.includes('```') && !source.includes('~~~'))) return { masks, opaque };
	const normalized = maskCodeSource(source, masks);
	sourceMarkdownTree(normalized).iterate({ enter(ref) {
		if (ref.name !== 'FencedCode') return;
		let quoted = false;
		for (let node = ref.node.parent; node; node = node.parent) if (node.name === 'Blockquote') quoted = true;
		if (!quoted) return false;
		const info = ref.node.getChild('CodeInfo');
		const language = info ? normalized.slice(info.from, info.to).trim().split(/\s/u)[0]! : '';
		if (/^(?:mermaid|math|latex|ad-|dataview|dataviewjs|query|tasks|chart|plantuml|excalidraw|transclusion)(?:$|-)/iu.test(language)) return false;
		for (let child = ref.node.firstChild; child; child = child.nextSibling) {
			if (!/^(?:CodeMark|CodeInfo|CodeText)$/u.test(child.name)) continue;
			masks.push({ from: child.from, to: child.to });
			opaque.push({ from: child.from, to: child.to });
		}
		return false;
	} });
	return { masks: masks.length ? masks.sort((a, b) => a.from - b.from) : empty.masks, opaque: opaque.length ? opaque : empty.opaque };
}

function docMayHaveQuotedFence(doc: Text): boolean {
	const iter = doc.iter();
	let hasQuote = false, hasFence = false, tail = '';
	while (!iter.next().done) {
		const chunk = iter.value;
		if (!hasQuote && chunk.includes('>')) hasQuote = true;
		if (!hasFence) {
			const buf = tail + chunk;
			if (buf.includes('```') || buf.includes('~~~')) hasFence = true;
			tail = chunk.slice(-3);
		}
		if (hasQuote && hasFence) return true;
	}
	return false;
}

function scanCodeParserSourceFromDoc(doc: Text, draft: CodeDraft | null, lineage: CodeDocLineage | undefined): CodeParserSource {
	if (draft) return scanCodeParserSource(markdownText(doc), draft);
	if (!docMayHaveQuotedFence(doc)) return empty;
	const masks: CodeParserRange[] = [], opaque: CodeParserRange[] = [];
	sourceMarkdownTreeFromDoc(doc, lineage?.changes, lineage?.oldDoc).iterate({ enter(ref) {
		if (ref.name !== 'FencedCode') return;
		let quoted = false;
		for (let node = ref.node.parent; node; node = node.parent) if (node.name === 'Blockquote') quoted = true;
		if (!quoted) return false;
		const info = ref.node.getChild('CodeInfo');
		const language = info ? doc.sliceString(info.from, info.to).trim().split(/\s/u)[0]! : '';
		if (/^(?:mermaid|math|latex|ad-|dataview|dataviewjs|query|tasks|chart|plantuml|excalidraw|transclusion)(?:$|-)/iu.test(language)) return false;
		for (let child = ref.node.firstChild; child; child = child.nextSibling) {
			if (!/^(?:CodeMark|CodeInfo|CodeText)$/u.test(child.name)) continue;
			masks.push({ from: child.from, to: child.to });
			opaque.push({ from: child.from, to: child.to });
		}
		return false;
	} });
	return { masks: masks.length ? masks.sort((a, b) => a.from - b.from) : empty.masks, opaque: opaque.length ? opaque : empty.opaque };
}

export function isInsideTopLevelClosedFencedBody(oldDoc: Text, newDoc: Text, fromA: number, toA: number, fromB: number, toB: number): boolean {
	const blocks = codeBlocksIn(oldDoc, false);
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.from <= fromA) lo = mid + 1;
		else hi = mid;
	}
	const block = lo > 0 ? blocks[lo - 1] : undefined;
	// List-owned fences remain container content even when an edit removes their indentation.
	if (!block || block.indented || block.listDepth || !block.closed || !block.lines.length) return false;
	if (fromA < block.lines[0]!.from || toA > block.lines[block.lines.length - 1]!.to) return false;
	if (oldDoc.lineAt(block.from).text.includes('>')) return false;
	const newEdited = newDoc.sliceString(newDoc.lineAt(fromB).from, newDoc.lineAt(toB).to);
	return !/`{3,}|~{3,}/u.test(newEdited);
}

function tryMapCodeParserSource(oldDoc: Text, newDoc: Text, changes: ChangeDesc, previous: CodeParserSource): CodeParserSource | null {
	const ranges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];
	changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
	if (!ranges.length) return previous;
	for (const { fromA, toA, fromB, toB } of ranges) {
		for (const mask of previous.masks) {
			const safeStart = oldDoc.line(Math.max(1, oldDoc.lineAt(mask.from).number - 1)).from;
			const safeEnd = oldDoc.line(Math.min(oldDoc.lines, oldDoc.lineAt(mask.to).number + 1)).to;
			if (fromA <= safeEnd && toA >= safeStart) return null;
		}
		if (isSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB)) continue;
		if (!isInsideTopLevelClosedFencedBody(oldDoc, newDoc, fromA, toA, fromB, toB)) return null;
	}
	if (!previous.masks.length && !previous.opaque.length) return empty;
	const shiftRange = (r: CodeParserRange): CodeParserRange => {
		const delta = changes.mapPos(r.from) - r.from;
		return delta === 0 ? r : { ...r, from: r.from + delta, to: r.to + delta };
	};
	return { masks: previous.masks.map(shiftRange), opaque: previous.opaque.map(shiftRange) };
}

const sources = new WeakMap<Text, { from: number | undefined; to: number | undefined; source: CodeParserSource }>();
export function createCodeParserSource(): Extension {
	return codeParserSource.compute(['doc', codeDraftState], (state: EditorState) => {
		if (!state.field(codeDraftState).active) return empty;
		const draft = state.facet(codeDraft), cached = sources.get(state.doc);
		if (cached && cached.from === draft?.from && cached.to === draft?.to) return cached.source;
		const lineage = getCodeDocLineage(state.doc);
		if (!draft && lineage) {
			const prev = sources.get(lineage.oldDoc);
			if (prev && prev.from === undefined && prev.to === undefined) {
				const mapped = tryMapCodeParserSource(lineage.oldDoc, state.doc, lineage.changes, prev.source);
				if (mapped) {
					sources.set(state.doc, { from: undefined, to: undefined, source: mapped });
					return mapped;
				}
			}
		}
		const parsed = scanCodeParserSourceFromDoc(state.doc, draft, lineage);
		const source = !parsed.masks.length && !parsed.opaque.length ? empty : parsed;
		sources.set(state.doc, { from: draft?.from, to: draft?.to, source });
		return source;
	});
}
