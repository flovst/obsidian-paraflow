import type { ChangeDesc, Text } from '@codemirror/state';
import { TreeFragment, type Input, type Tree } from '@lezer/common';
import { parser } from '@lezer/markdown';
import { DOC_TOKEN_DETAILS, docTokenMask, isSingleLineBlockStructureStable, sourceMarkdownTreeFromDoc } from '../runtime/source-markdown.js';
import { detailsContainersInDoc, detailsMaskRangesInDoc, maskDetailsSlice } from '../rendered-blocks/details-source.js';

export interface CodeBlock {
	from: number;
	to: number;
	barAt: number;
	closed: boolean;
	indented: boolean;
	listDepth?: number;
	listTask?: boolean;
	listOrderedTask?: boolean;
	lines: Array<{from: number; to: number; number: number; contentFrom?: number}>;
}

const stableIds = new WeakMap<CodeBlock, number>();
let nextSyntheticCodeBlockId = 1_000_000_000;

export function codeBlockId(block: CodeBlock): number {
	return stableIds.get(block) ?? block.from;
}

export function reconcileCodeBlockIds(
	previous: readonly CodeBlock[] | undefined,
	next: readonly CodeBlock[],
	changes?: ChangeDesc,
): void {
	const used = new Set<number>();
	const matched = new WeakSet<CodeBlock>();
	if (previous?.length && changes) {
		let cursor = 0;
		for (let i = 0; i < next.length; i++) {
			const block = next[i]!;
			for (let j = cursor; j < previous.length; j++) {
				const prev = previous[j]!;
				const mappedFwd = changes.mapPos(prev.from, 1);
				const mappedBwd = changes.mapPos(prev.from, -1);
				if (Math.min(mappedFwd, mappedBwd) > block.from) break;
				if (prev.indented === block.indented && (mappedFwd === block.from || mappedBwd === block.from)) {
					const prevId = codeBlockId(prev);
					if (!used.has(prevId)) {
						stableIds.set(block, prevId);
						matched.add(block);
						used.add(prevId);
						cursor = j + 1;
						break;
					}
				}
			}
		}
	}
	for (let i = 0; i < next.length; i++) {
		const block = next[i]!;
		if (matched.has(block)) continue;
		const preferred = stableIds.get(block) ?? block.from;
		if (!used.has(preferred)) {
			stableIds.set(block, preferred);
			used.add(preferred);
		} else {
			while (used.has(nextSyntheticCodeBlockId)) nextSyntheticCodeBlockId++;
			const id = nextSyntheticCodeBlockId++;
			stableIds.set(block, id);
			used.add(id);
		}
	}
}

export interface CodeDocLineage {
	readonly oldDoc: Text;
	readonly changes: ChangeDesc;
}

export function isRenderedCodeLanguage(language: string): boolean {
	return /^(?:mermaid|math|latex|ad-|dataview|dataviewjs|query|tasks|chart|plantuml|excalidraw|transclusion)(?:$|-)/iu.test(language);
}

const discovered = new WeakMap<Text, CodeBlock[]>();
const authoring = new WeakMap<Text, CodeBlock[]>();
const docLineage = new WeakMap<Text, CodeDocLineage>();
const maskedDetailsFragments = new WeakMap<Text, readonly TreeFragment[]>();

const LEADING_WS = /^[ \t]*/u;
const DETAILS_TAG_RE = /<\/?(?:details|summary)\b/iu;
const MATH_SPLICE_HAZARD_RE = /[$`~<>\\[\]()]/u;

export function recordCodeDocChange(oldDoc: Text, newDoc: Text, changes: ChangeDesc): void {
	if (oldDoc === newDoc || changes.empty) return;
	// Keep at most one hop so older Text snapshots never chain in WeakMaps.
	docLineage.delete(oldDoc);
	docLineage.set(newDoc, { oldDoc, changes });
}

export function getCodeDocLineage(doc: Text): CodeDocLineage | undefined {
	return docLineage.get(doc);
}

function shiftCodeBlock(block: CodeBlock, delta: number): CodeBlock {
	if (delta === 0) return block;
	const shifted: CodeBlock = {
		...block,
		from: block.from + delta,
		to: block.to + delta,
		barAt: block.barAt + delta,
		lines: block.lines.map(line => ({
			...line,
			from: line.from + delta,
			to: line.to + delta,
			...(line.contentFrom !== undefined ? { contentFrom: line.contentFrom + delta } : {}),
		})),
	};
	stableIds.set(shifted, codeBlockId(block));
	return shifted;
}

export function tryMapCodeBlocks(
	oldDoc: Text,
	newDoc: Text,
	changes: ChangeDesc,
	prevBlocks: readonly CodeBlock[],
	forbidDollar = false,
): CodeBlock[] | null {
	const ranges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];
	changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		ranges.push({ fromA, toA, fromB, toB });
	});
	if (!ranges.length) return [...prevBlocks];

	// Fast-path B: local edit strictly inside the body of a closed top-level fenced code block.
	if (ranges.length === 1) {
		const { fromA, toA, fromB, toB } = ranges[0]!;
		let low = 0, high = prevBlocks.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (prevBlocks[mid]!.from <= fromA) low = mid + 1;
			else high = mid;
		}
		const targetIndex = low - 1;
		const target = targetIndex >= 0 ? prevBlocks[targetIndex] : undefined;
		if (
			target && !target.indented && target.closed && !target.listDepth && target.lines.length > 0 &&
			target.lines[0]!.contentFrom === undefined &&
			fromA >= target.lines[0]!.from && toA <= target.lines[target.lines.length - 1]!.to &&
			!oldDoc.lineAt(target.from).text.includes('>') &&
			!/^(?: {4}|\t)/u.test(oldDoc.lineAt(target.from).text)
		) {
			const oldEdited = oldDoc.sliceString(oldDoc.lineAt(fromA).from, oldDoc.lineAt(toA).to);
			const newEdited = newDoc.sliceString(newDoc.lineAt(fromB).from, newDoc.lineAt(toB).to);
			if (!/`{3,}|~{3,}/u.test(newEdited) && (!forbidDollar || (!oldEdited.includes('$') && !newEdited.includes('$')))) {
				const delta = (toB - fromB) - (toA - fromA);
				const newBarAt = target.barAt + delta;
				const newTo = target.to + delta;
				const first = newDoc.lineAt(target.from).number + 1;
				const last = newDoc.lineAt(newBarAt).number - 1;
				const lines: CodeBlock['lines'] = [];
				for (let ln = first; ln <= last; ln++) {
					const line = newDoc.line(ln);
					lines.push({ from: line.from, to: line.to, number: ln - first + 1 });
				}
				const updated: CodeBlock = { ...target, to: newTo, barAt: newBarAt, lines };
				stableIds.set(updated, codeBlockId(target));
				return prevBlocks.map((block, index) =>
					index < targetIndex ? block : index === targetIndex ? updated : shiftCodeBlock(block, delta),
				);
			}
		}
	}

	// Fast-path A: single-line block-spine-stable edit outside all existing code blocks (with 1-line boundary margin).
	for (const { fromA, toA, fromB, toB } of ranges) {
		for (const block of prevBlocks) {
			if (!block.closed && toA >= block.from) return null;
			const safeStartLine = Math.max(1, oldDoc.lineAt(block.from).number - 1);
			const safeEndLine = Math.min(oldDoc.lines, oldDoc.lineAt(block.to).number + 1);
			if (fromA <= oldDoc.line(safeEndLine).to && toA >= oldDoc.line(safeStartLine).from) return null;
		}
		if (!isSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB)) return null;
		const oldLine = oldDoc.lineAt(fromA);
		const newLine = newDoc.lineAt(fromB);
		const oldLineText = oldLine.text;
		const newLineText = newLine.text;
		if (LEADING_WS.exec(oldLineText)![0] !== LEADING_WS.exec(newLineText)![0]) return null;
		if (DETAILS_TAG_RE.test(oldLineText) || DETAILS_TAG_RE.test(newLineText)) return null;
		if (forbidDollar && (oldLineText.includes('$') || newLineText.includes('$'))) {
			const oldLocal = oldDoc.sliceString(Math.max(oldLine.from, fromA - 4), Math.min(oldLine.to, toA + 4));
			const newLocal = newDoc.sliceString(Math.max(newLine.from, fromB - 4), Math.min(newLine.to, toB + 4));
			if (MATH_SPLICE_HAZARD_RE.test(oldLocal) || MATH_SPLICE_HAZARD_RE.test(newLocal)) return null;
		}
	}

	return prevBlocks.map(block => shiftCodeBlock(block, changes.mapPos(block.from) - block.from));
}

function createDetailsMaskedInput(doc: Text, maskRanges: readonly { from: number; to: number }[]): Input {
	return {
		length: doc.length,
		lineChunks: true,
		chunk(from: number): string {
			const line = doc.lineAt(from);
			if (from > line.to) return '\n';
			return maskDetailsSlice(doc, from, line.to, maskRanges);
		},
		read(from: number, to: number): string {
			return maskDetailsSlice(doc, from, to, maskRanges);
		},
	};
}

function parseDetailsMaskedTree(doc: Text, lineage: CodeDocLineage | undefined): Tree {
	const blocks = detailsContainersInDoc(doc);
	if (!blocks.length) return sourceMarkdownTreeFromDoc(doc, lineage?.changes, lineage?.oldDoc);
	const maskRanges = detailsMaskRangesInDoc(doc, blocks);
	const prevFragments = lineage ? maskedDetailsFragments.get(lineage.oldDoc) : undefined;
	let reused: readonly TreeFragment[] | undefined;
	if (prevFragments && lineage) {
		const changedRanges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];
		lineage.changes.iterChangedRanges((fromA, toA, fromB, toB) => { changedRanges.push({ fromA, toA, fromB, toB }); });
		reused = TreeFragment.applyChanges(prevFragments, changedRanges);
	}
	const parse = parser.startParse(createDetailsMaskedInput(doc, maskRanges), reused);
	let tree: Tree | null = null;
	while (!(tree = parse.advance())) {
		// Advance synchronously across reused fragments without 95 KB string materialization.
	}
	maskedDetailsFragments.set(doc, reused ? TreeFragment.addTree(tree, reused) : TreeFragment.addTree(tree));
	return tree;
}

export function codeBlocksIn(doc: Text, includeMermaid = false): CodeBlock[] {
	const cache = includeMermaid ? authoring : discovered;
	const cached = cache.get(doc);
	if (cached) return cached;
	const lineage = docLineage.get(doc);
	if (lineage) {
		const previous = cache.get(lineage.oldDoc);
		if (previous) {
			const mapped = tryMapCodeBlocks(lineage.oldDoc, doc, lineage.changes, previous);
			if (mapped) {
				cache.set(doc, mapped);
				return mapped;
			}
		}
	}
	const hasDetails = (docTokenMask(doc) & DOC_TOKEN_DETAILS) !== 0;
	const tree = hasDetails
		? parseDetailsMaskedTree(doc, lineage)
		: sourceMarkdownTreeFromDoc(doc, lineage?.changes, lineage?.oldDoc);
	const blocks: CodeBlock[]=[];
	tree.iterate({enter(node) {
		const fenced=node.name==='FencedCode';
		if(!fenced && node.name!=='CodeBlock')return;
		let contentFrom=node.from;
		if(!fenced && node.node.parent?.name==='ListItem') {
			// Empty list-marker rows can prefix a genuine CodeBlock. Only CodeText owns code;
			// container markers and leading empty rows must not gain code decorations.
			const content=node.node.getChildren('CodeText').find(text=>/\S/u.test(doc.sliceString(text.from,text.to)));
			if(!content)return false;
			contentFrom=content.from+doc.sliceString(content.from,content.to).search(/\S/u);
		}
		const info=node.node.getChild('CodeInfo');
		const language=info ? doc.sliceString(info.from,info.to).trim().split(/\s/u)[0]! : '';
		if(isRenderedCodeLanguage(language) && !(includeMermaid && language.toLowerCase() === 'mermaid'))return false;
		const marks=node.node.getChildren('CodeMark');
		const opening=doc.lineAt(contentFrom);
		const closing=marks.length>1 ? doc.lineAt(marks[marks.length-1]!.from) : null;
		const last=closing ? closing.number-1 : doc.lineAt(node.to).number;
		const first=opening.number+(fenced ? 1 : 0);
		const content = node.node.getChildren('CodeText');
		let listDepth = 0, listTask = false, listOrderedTask = false;
		for (let ancestor = node.node.parent; ancestor; ancestor = ancestor.parent) if (ancestor.name === 'ListItem') {
			if (!listDepth) {
				const slice = doc.sliceString(ancestor.from, Math.min(doc.length, ancestor.from + 32));
				listTask = /^(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\]/u.test(slice);
				listOrderedTask = /^\d+[.)][ \t]+\[[ xX]\]/u.test(slice);
			}
			listDepth++;
		}
		const lines: CodeBlock['lines']=[];
		for(let lineNumber=first;lineNumber<=last;lineNumber++) {
			const line=doc.line(lineNumber);
			const text = content.find(text => text.from <= line.to && text.to > line.from);
			lines.push({from:line.from,to:line.to,number:lineNumber-first+1,
				...(!fenced || listDepth ? {contentFrom: text ? Math.max(line.from, text.from) : line.to} : {})});
		}
		blocks.push({from:opening.from,to:node.to,closed:closing!==null,indented:!fenced,barAt:closing?.from ?? node.to,lines,
			...(!fenced || listDepth ? {listDepth, listTask, ...(listOrderedTask ? {listOrderedTask} : {})} : {})});
		return false;
	}});
	const prevCached = lineage ? cache.get(lineage.oldDoc) : undefined;
	reconcileCodeBlockIds(prevCached, blocks, lineage?.changes);
	cache.set(doc, blocks);
	return blocks;
}
