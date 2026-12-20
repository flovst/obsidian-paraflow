import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { ChangeSet, type EditorState, type Text } from '@codemirror/state';
import { TreeFragment, type Tree } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';
import {
	DOC_TOKEN_DETAILS,
	changedSpan,
	createTextInput,
	docTokenMask,
	sourceGfmTreeFromDoc,
} from '../runtime/source-markdown.js';
import { nodeNameTokens } from '../runtime/node-name-tokens.js';
import { classifyWhitespaceLine } from './context-analysis.js';
import { listGroupBoundary } from './group-boundary.js';
import { emptyBodies, createdBodyOwnership } from '../runtime/empty-body-state.js';
import type { ListItemSyntax, SourceRange } from './model.js';
import { isSeparatorlessListMarkerLine, markdownColumns, prefixPolicy } from './prefix.js';
import { detailsContainersInDoc } from '../rendered-blocks/details-source.js';
import { discoverMath, mathRangeIndex } from '../math/syntax.js';

interface SyntaxNodeFact extends SourceRange {
	readonly name: string;
}

interface ObsidianSyntaxLine {
	readonly syntax: ListItemSyntax | null;
	readonly indentColumns: number | null;
	readonly isNoBullet: boolean;
	readonly isWhitespace: boolean;
	readonly level: number | null;
	readonly lineNumber: number;
	readonly range: SourceRange;
}

const sourceTrees = new WeakMap<Text, Tree>();
const maskedDetailsDocs = new WeakMap<Text, Text>();
const maskedGfmTrees = new WeakMap<Text, Tree>();
const maskedGfmGrammar = parser.configure(GFM);

interface MaskedDocSlot {
	ref: WeakRef<Text>;
	tempDoc: Text | null;
}
const recentMaskedSlots: MaskedDocSlot[] = [];
let maskedClearScheduled = false;

function scheduleMaskedSlotClear(): void {
	if (maskedClearScheduled) return;
	maskedClearScheduled = true;
	queueMicrotask(() => {
		maskedClearScheduled = false;
		for (let i = 0; i < recentMaskedSlots.length; i++) {
			recentMaskedSlots[i]!.tempDoc = null;
		}
	});
}

function sharesTextChild(a: Text, b: Text): boolean {
	const aKids = a.children, bKids = b.children;
	if (!aKids || !bKids) return false;
	for (let i = 0; i < aKids.length; i++) {
		const child = aKids[i]!;
		for (let j = 0; j < bKids.length; j++) if (child === bKids[j]) return true;
	}
	return false;
}

function skipSharedPrefix(aKids: readonly Text[], bKids: readonly Text[], bounds: { from: number }): number {
	const limit = Math.min(aKids.length, bKids.length);
	let index = 0;
	while (index < limit && aKids[index] === bKids[index]) {
		bounds.from += aKids[index]!.length + 1;
		index++;
	}
	return index;
}

function skipSharedSuffix(
	aKids: readonly Text[],
	bKids: readonly Text[],
	minIndex: number,
	bounds: { oldTo: number; newTo: number },
): { aEnd: number; bEnd: number } {
	let aEnd = aKids.length - 1, bEnd = bKids.length - 1;
	while (aEnd > minIndex && bEnd > minIndex && aKids[aEnd] === bKids[bEnd]) {
		bounds.oldTo -= aKids[aEnd]!.length + 1;
		bounds.newTo -= bKids[bEnd]!.length + 1;
		aEnd--;
		bEnd--;
	}
	return { aEnd, bEnd };
}

function narrowSharedDocBounds(before: Text, after: Text): { from: number; oldTo: number; newTo: number } {
	const bounds = { from: 0, oldTo: before.length, newTo: after.length };
	let curA: Text = before, curB: Text = after;
	while (curA.children && curB.children) {
		const idx = skipSharedPrefix(curA.children, curB.children, bounds);
		const { aEnd, bEnd } = skipSharedSuffix(curA.children, curB.children, idx, bounds);
		if (idx !== aEnd || idx !== bEnd) break;
		curA = curA.children[idx]!;
		curB = curB.children[idx]!;
	}
	return bounds.from > bounds.oldTo || bounds.from > bounds.newTo
		? { from: 0, oldTo: before.length, newTo: after.length }
		: bounds;
}

function diffTextSpan(before: Text, after: Text): { fromA: number; toA: number; fromB: number; toB: number } | null {
	if (before === after) return null;
	const { from, oldTo, newTo } = narrowSharedDocBounds(before, after);
	const inner = changedSpan(before.sliceString(from, oldTo), after.sliceString(from, newTo));
	const fromA = from + inner.from, toA = from + inner.oldTo, toB = from + inner.newTo;
	return fromA === toA && toA === toB ? null : { fromA, toA, fromB: fromA, toB };
}

function findParentMaskedSlot(masked: Text): { parentDoc: Text | undefined; parentIdx: number } {
	for (let i = recentMaskedSlots.length - 1; i >= 0; i--) {
		const candidate = recentMaskedSlots[i]!.tempDoc ?? recentMaskedSlots[i]!.ref.deref();
		if (!candidate) {
			recentMaskedSlots.splice(i, 1);
			continue;
		}
		if (candidate !== masked && maskedGfmTrees.has(candidate) && sharesTextChild(candidate, masked)) {
			return { parentDoc: candidate, parentIdx: i };
		}
	}
	return { parentDoc: undefined, parentIdx: -1 };
}

function fragmentsFromParentMasked(parentDoc: Text | undefined, masked: Text): readonly TreeFragment[] {
	if (!parentDoc) return [];
	const prevTree = maskedGfmTrees.get(parentDoc)!;
	const diff = diffTextSpan(parentDoc, masked);
	return diff
		? TreeFragment.applyChanges(TreeFragment.addTree(prevTree), [diff])
		: TreeFragment.addTree(prevTree);
}

function parseMaskedGfmDoc(masked: Text): Tree {
	const cached = maskedGfmTrees.get(masked);
	if (cached) return cached;
	scheduleMaskedSlotClear();
	const { parentDoc, parentIdx } = findParentMaskedSlot(masked);
	const tree = maskedGfmGrammar.parse(createTextInput(masked), fragmentsFromParentMasked(parentDoc, masked));
	maskedGfmTrees.set(masked, tree);
	const nextSlot: MaskedDocSlot = { ref: new WeakRef(masked), tempDoc: masked };
	if (parentIdx >= 0) recentMaskedSlots.splice(parentIdx, 1);
	recentMaskedSlots.push(nextSlot);
	if (recentMaskedSlots.length > 2) recentMaskedSlots.shift();
	return tree;
}

function maskDetailsTagSlice(slice: string): string {
	return slice.split('\n').map(line => {
		const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(line)?.[0] ?? '';
		return prefix + line.slice(prefix.length).replace(/[^\r]/g, ' ');
	}).join('\n');
}

function maskedDetailsDoc(doc: Text): Text {
	const cached = maskedDetailsDocs.get(doc);
	if (cached) return cached;
	const blocks = detailsContainersInDoc(doc);
	if (blocks.length === 0) {
		maskedDetailsDocs.set(doc, doc);
		return doc;
	}
	const ranges = blocks.flatMap(block => [
		{ from: block.from, to: block.headerTo },
		{ from: block.closingFrom, to: block.to },
	]).sort((a, b) => a.from - b.from);
	const specs = ranges.map(r => ({
		from: r.from,
		to: r.to,
		insert: maskDetailsTagSlice(doc.sliceString(r.from, r.to)),
	}));
	const masked = ChangeSet.of(specs, doc.length).apply(doc);
	maskedDetailsDocs.set(doc, masked);
	return masked;
}

export function sourceListTree(state: EditorState): Tree {
	let tree = sourceTrees.get(state.doc);
	if (!tree) {
		if ((docTokenMask(state.doc) & DOC_TOKEN_DETAILS) === 0) {
			tree = sourceGfmTreeFromDoc(state.doc);
		} else {
			const masked = maskedDetailsDoc(state.doc);
			tree = masked === state.doc ? sourceGfmTreeFromDoc(state.doc) : parseMaskedGfmDoc(masked);
		}
		sourceTrees.set(state.doc, tree);
	}
	return tree;
}
export interface ListParagraphContinuation {
	readonly lineNumber: number;
	readonly ownerLineNumber: number;
}
const lazyContinuations = new WeakMap<Text, { tree: Tree | null; facts: readonly ListParagraphContinuation[] }>();

export function listParagraphContinuations(state: EditorState): readonly ListParagraphContinuation[] {
	const cached = lazyContinuations.get(state.doc);
	const hostTree = syntaxTree(state);
	if (cached && (cached.tree === null || cached.tree === hostTree)) return cached.facts;
	const facts: ListParagraphContinuation[] = [];
	const tree = collectSyntaxFacts(hostTree).some(fact => fact.name === 'ListItem')
		? hostTree : sourceListTree(state);
	tree.iterate({ enter(node) {
		if (node.name !== 'Paragraph' || node.node.parent?.name !== 'ListItem') return;
		const first = state.doc.lineAt(node.from).number;
		const last = state.doc.lineAt(node.to).number;
		const ownerLineNumber = state.doc.lineAt(node.node.parent.from).number;
		for (let lineNumber = first + 1; lineNumber <= last; lineNumber++) facts.push({ lineNumber, ownerLineNumber });
	} });
	lazyContinuations.set(state.doc, { tree: tree === hostTree ? hostTree : null, facts });
	return facts;
}

type ParseAvailable = (to: number) => boolean;

function missingBodyLines(state: EditorState, lines: readonly ObsidianSyntaxLine[], available: ParseAvailable): ReadonlySet<number> {
	const known = new Map(lines.map(line => [line.lineNumber, line]));
	const missing = new Set<number>();
	let active = lines[0]!.syntax !== null;
	for (let number = lines[0]!.lineNumber + 1; number <= state.doc.lines; number++) {
		const knownLine = known.get(number);
		if (knownLine) {
			active = knownLine.syntax !== null || knownLine.isNoBullet;
			continue;
		}
		const line = state.doc.line(number);
		if (!line.text.trim()) { active = false; continue; }
		if (active && available(line.to)) missing.add(number);
	}
	return missing;
}

function shallowerBody(line: ObsidianSyntaxLine, ownerLevel: number | null): boolean {
	return line.isNoBullet && !line.isWhitespace && line.level !== null && ownerLevel !== null && line.level < ownerLevel;
}

function shallowBodyLines(lines: readonly ObsidianSyntaxLine[], available: ParseAvailable): readonly number[] {
	let ownerLevel: number | null = null;
	const candidates: number[] = [];
	for (const line of lines) {
		if (line.syntax) ownerLevel = line.level;
		if (shallowerBody(line, ownerLevel) && available(line.range.to)) candidates.push(line.lineNumber);
	}
	return candidates;
}

function includeMissingLazyLines(state: EditorState, lines: readonly ObsidianSyntaxLine[], available: ParseAvailable): readonly ObsidianSyntaxLine[] {
	if (lines.length === 0) return lines;
	const missing = new Set([...missingBodyLines(state, lines, available), ...shallowBodyLines(lines, available)]);
	if (missing.size === 0) return lines;
	const normalized = new Map(lines.map(line => [line.lineNumber, line]));
	for (const fact of listParagraphContinuations(state)) {
		if (!missing.has(fact.lineNumber)) continue;
		const owner = lines.find(line => line.lineNumber === fact.ownerLineNumber && line.syntax !== null);
		if (!owner) continue;
		const line = state.doc.line(fact.lineNumber);
		normalized.set(fact.lineNumber, { syntax: null, indentColumns: markdownColumns(/^[ \t]*/u.exec(line.text)![0]),
			isNoBullet: true, isWhitespace: false, level: owner.level, lineNumber: fact.lineNumber, range: range(line.from, line.to) });
	}
	return [...normalized.values()].sort((left, right) => left.lineNumber - right.lineNumber);
}

function range(from: number, to: number): SourceRange {
	return { from, to };
}

function syntaxForItem(
	state: EditorState,
	itemNode: SourceRange,
	replacementStartsAfterIndent = false,
): ListItemSyntax | null {
	const line = state.doc.lineAt(itemNode.from);
	const normalizedItemNode = replacementStartsAfterIndent
		? range(line.from, itemNode.to)
		: itemNode;
	const markerLine = range(normalizedItemNode.from, line.to);
	const parsed = prefixPolicy.parse(state.sliceDoc(markerLine.from, markerLine.to), markerLine.from);
	if (!parsed) return null;
	const prefix = replacementStartsAfterIndent && parsed.indentText.length > 0
		? {
			...parsed,
			outerMarker: range(
				parsed.outerMarker.from + parsed.indentText.length,
				parsed.outerMarker.to,
			),
		}
		: parsed;
	return { itemNode: normalizedItemNode, markerLine, prefix };
}

/** Match only a parser-owned marker, including the task checkbox when present. */
export function listPrefixAt(state: EditorState, at: number) {
	const marker = sourceListTree(state).resolveInner(at, 1);
	if (marker.name !== 'ListMark' || marker.from !== at) return null;
	return syntaxForItem(state, marker)?.prefix ?? null;
}

const obsidianListLineMemo = new Map<string, boolean>();
export function isObsidianListLineName(name: string): boolean {
	let res = obsidianListLineMemo.get(name);
	if (res === undefined) {
		res = name.includes('HyperMD-list-line') && nodeNameTokens(name).includes('HyperMD-list-line');
		if (obsidianListLineMemo.size < 512) obsidianListLineMemo.set(name, res);
	}
	return res;
}

const obsidianListLevelMemo = new Map<string, number | null>();
function obsidianListLevel(name: string): number | null {
	const cached = obsidianListLevelMemo.get(name);
	if (cached !== undefined) return cached;
	let found: number | null = null;
	for (const token of nodeNameTokens(name)) {
		const match = /^HyperMD-list-line-(\d+)$/u.exec(token);
		if (!match) continue;
		const level = Number(match[1]);
		if (Number.isSafeInteger(level) && level > 0) {
			found = level;
			break;
		}
	}
	if (obsidianListLevelMemo.size < 512) obsidianListLevelMemo.set(name, found);
	return found;
}

const obsidianNoBulletMemo = new Map<string, boolean>();
function isObsidianNoBulletLineName(name: string): boolean {
	let res = obsidianNoBulletMemo.get(name);
	if (res === undefined) {
		res = name.includes('nobullet') && nodeNameTokens(name).includes('HyperMD-list-line-nobullet');
		if (obsidianNoBulletMemo.size < 512) obsidianNoBulletMemo.set(name, res);
	}
	return res;
}

const syntaxFacts = new WeakMap<Tree, readonly SyntaxNodeFact[]>();
const opaqueBoundaryMemo = new Map<string, boolean>();
function opaqueHostListBoundary(name: string): boolean {
	let res = opaqueBoundaryMemo.get(name);
	if (res === undefined) {
		res = nodeNameTokens(name).some(token => token.startsWith('HyperMD-codeblock') ||
			token.startsWith('HyperMD-quote') || token.startsWith('HyperMD-table') ||
			['HyperMD-frontmatter', 'HyperMD-footnote', 'hmd-codeblock', 'hmd-indented-code',
				'hmd-html-begin', 'hmd-html-end', 'math-block'].includes(token));
		if (opaqueBoundaryMemo.size < 512) opaqueBoundaryMemo.set(name, res);
	}
	return res;
}

const syntaxFactNameMemo = new Map<string, boolean>();
function isSyntaxFactNodeName(name: string): boolean {
	let res = syntaxFactNameMemo.get(name);
	if (res === undefined) {
		res = name === 'ListItem' || (name.includes('-') && (isObsidianListLineName(name) ||
			(name.includes('hmd-list-indent') && nodeNameTokens(name).includes('hmd-list-indent')) ||
			opaqueHostListBoundary(name)));
		if (syntaxFactNameMemo.size < 512) syntaxFactNameMemo.set(name, res);
	}
	return res;
}

const nonListStandardBlocks = new Set([
	'Paragraph', 'FencedCode', 'CodeBlock', 'HTMLBlock', 'Table', 'HorizontalRule', 'LinkReference',
	'ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6',
	'SetextHeading1', 'SetextHeading2',
]);

function collectSyntaxFacts(tree: Tree): readonly SyntaxNodeFact[] {
	const cached = syntaxFacts.get(tree);
	if (cached) return cached;
	const facts: SyntaxNodeFact[] = [];
	tree.iterate({
		enter: (node) => {
			const name = node.name;
			if (nonListStandardBlocks.has(name)) return false;
			if (isSyntaxFactNodeName(name)) {
				facts.push({ from: node.from, name, to: node.to });
			}
			return undefined;
		},
	});
	syntaxFacts.set(tree, facts);
	return facts;
}

interface SourceListFact extends SourceRange { readonly parent: number | null; readonly quoted: boolean }
const sourceFacts = new WeakMap<Tree, readonly SourceListFact[]>();
function sourceListFacts(state: EditorState): readonly SourceListFact[] {
	const tree = sourceListTree(state), cached = sourceFacts.get(tree);
	if (cached) return cached;
	const facts: SourceListFact[] = [];
	tree.iterate({ enter(node) {
		if (nonListStandardBlocks.has(node.name)) return false;
		if (node.name !== 'ListItem') return undefined;
		let parent: number | null = null, quoted = false;
		for (let ancestor = node.node.parent; ancestor; ancestor = ancestor.parent) {
			if (parent === null && ancestor.name === 'ListItem') parent = ancestor.from;
			if (ancestor.name === 'Blockquote') quoted = true;
		}
		facts.push({ from: node.from, to: node.to, parent, quoted });
		return undefined;
	} });
	sourceFacts.set(tree, facts);
	return facts;
}

function sourceIndentItem(state: EditorState, fact: SourceListFact, candidates: ReadonlySet<number>, opaque: readonly SourceRange[], available: ParseAvailable): ListItemSyntax | null {
	const line = state.doc.lineAt(fact.from);
	if (!candidates.has(line.from) || fact.quoted || !available(fact.to)) return null;
	const item = syntaxForItem(state, fact, true);
	if (!item || opaque.some(block => block.from < item.prefix.full.to && line.from < block.to)) return null;
	return item;
}

function* admittedSourceAncestors(state: EditorState, fact: SourceListFact, byStart: ReadonlyMap<number, SourceListFact>, owned: ReadonlyMap<number, ListItemSyntax>): Iterable<number> {
	for (let parent = fact.parent; parent !== null; parent = byStart.get(parent)!.parent) {
		const from = state.doc.lineAt(parent).from;
		if (!owned.has(from)) break;
		yield from;
	}
}

function rejoinSourceAncestors(state: EditorState, source: readonly SourceListFact[], added: readonly SourceListFact[], owned: Map<number, ListItemSyntax>): void {
	const byStart = new Map(source.map(fact => [fact.from, fact]));
	const repair = new Set(added.flatMap(fact => [...admittedSourceAncestors(state, fact, byStart, owned)]));
	// A missing row can also disconnect later, already recognized source siblings.
	// Rejoin only admitted descendants of the affected source ancestors.
	for (const fact of source) {
		const child = owned.get(state.doc.lineAt(fact.from).from);
		if (!child) continue;
		for (const from of admittedSourceAncestors(state, fact, byStart, owned)) {
			const owner = owned.get(from)!;
			if (repair.has(from) && child.itemNode.to > owner.itemNode.to) {
				owned.set(from, { ...owner, itemNode: range(owner.itemNode.from, child.itemNode.to) });
			}
		}
	}
}

/** HyperMD's indent token can survive when its marker fact is missing. */
function supplementIndentedItems(state: EditorState, items: readonly ListItemSyntax[], facts: readonly SyntaxNodeFact[], available: ParseAvailable): readonly ListItemSyntax[] {
	const owned = new Map(items.map(item => [item.markerLine.from, item]));
	const candidates = new Set(facts.filter(fact => nodeNameTokens(fact.name).includes('hmd-list-indent'))
		.map(fact => state.doc.lineAt(fact.from).from).filter(from => !owned.has(from)));
	if (!candidates.size) return items;
	const opaque = [...facts.filter(fact => opaqueHostListBoundary(fact.name)),
		...mathRangeIndex(state).opaque, ...discoverMath(state).filter(math => math.display)];
	const source = sourceListFacts(state), added: SourceListFact[] = [];
	for (const fact of source) {
		const item = sourceIndentItem(state, fact, candidates, opaque, available);
		if (!item) continue;
		owned.set(item.markerLine.from, item);
		added.push(fact);
	}
	if (!added.length) return items;
	rejoinSourceAncestors(state, source, added, owned);
	return [...owned.values()].sort((left, right) => left.markerLine.from - right.markerLine.from);
}

function standardItems(
	state: EditorState,
	facts: readonly SyntaxNodeFact[],
): readonly ListItemSyntax[] {
	return facts
		.filter((fact) => fact.name === 'ListItem')
		.map((fact) => syntaxForItem(state, range(fact.from, fact.to)))
		.filter((item): item is ListItemSyntax => item !== null);
}

function fencedListLevels(state: EditorState, facts: readonly SyntaxNodeFact[]): ReadonlyMap<number, number> {
	// Indent and opaque child tokens share a line; only list-line facts advance this sequence.
	const listFacts = facts.filter(fact => isObsidianListLineName(fact.name));
	const levels = new Map(listFacts.map(fact => [fact.from, obsidianListLevel(fact.name)] as const)
		.filter((entry): entry is readonly [number, number] => entry[1] !== null));
	let level: number | null = null, previousLine = -1;
	for (const fact of listFacts) {
		const tokens = nodeNameTokens(fact.name);
		const number = state.doc.lineAt(fact.from).number;
		if (tokens.includes('HyperMD-codeblock-begin')) level = obsidianListLevel(fact.name);
		else if (tokens.includes('HyperMD-codeblock') && number === previousLine + 1 && level !== null) levels.set(fact.from, levels.get(fact.from) ?? level);
		else level = null;
		previousLine = number;
		if (tokens.includes('HyperMD-codeblock-end')) level = null;
	}
	return levels;
}

function obsidianListLines(
	state: EditorState,
	facts: readonly SyntaxNodeFact[],
	available: ParseAvailable,
): readonly ObsidianSyntaxLine[] {
	const lines = new Map<number, ObsidianSyntaxLine>();
	const codeLevels = fencedListLevels(state, facts);
	for (const fact of facts) {
		if (!isObsidianListLineName(fact.name)) continue;
		const syntax = syntaxForItem(state, fact, true);
		const physicalLine = state.doc.lineAt(fact.from);
		const lineNumber = physicalLine.number;
		const candidate: ObsidianSyntaxLine = {
			indentColumns: markdownColumns(/^[ \t]*/u.exec(physicalLine.text)![0]),
			isNoBullet: isObsidianNoBulletLineName(fact.name),
			isWhitespace: classifyWhitespaceLine(physicalLine.text) !== null,
			level: codeLevels.get(fact.from) ?? null,
			lineNumber,
			range: range(physicalLine.from, physicalLine.to),
			syntax,
		};
		const existing = lines.get(lineNumber);
		if (!existing || (!existing.syntax && syntax)) lines.set(lineNumber, candidate);
	}
	return includeMissingLazyLines(state, [...lines.values()].sort((left, right) => left.lineNumber - right.lineNumber), available);
}

function continuesObsidianItem(
	owner: ObsidianSyntaxLine,
	next: ObsidianSyntaxLine,
): boolean {
	if (next.syntax || next.isWhitespace) {
		const prefix = owner.syntax!.prefix;
		const contentColumn = markdownColumns(prefix.indentText + prefix.markerText + prefix.separatorText);
		return next.indentColumns !== null && next.indentColumns >= contentColumn;
	}
	return next.isNoBullet && owner.level !== null && next.level !== null &&
		next.level >= owner.level;
}

function hasOnlyWhitespaceLinesBetween(
	state: EditorState,
	previousLineNumber: number,
	nextLineNumber: number,
): boolean {
	for (let lineNumber = previousLineNumber + 1; lineNumber < nextLineNumber; lineNumber += 1) {
		if (classifyWhitespaceLine(state.doc.line(lineNumber).text) === null) return false;
	}
	return true;
}

function independentSeparatorlessLine(owner: ListItemSyntax, text: string): boolean {
	if (!isSeparatorlessListMarkerLine(text)) return false;
	const prefix = owner.prefix;
	const contentColumn = markdownColumns(prefix.indentText + prefix.markerText + prefix.separatorText);
	return markdownColumns(text.match(/^[ \t]*/u)![0]) < contentColumn;
}

function normalizedObsidianItems(
	state: EditorState,
	lines: readonly ObsidianSyntaxLine[],
): readonly ListItemSyntax[] {
	return lines.flatMap((line, index): readonly ListItemSyntax[] => {
		if (!line.syntax) return [];
		let subtreeTo = line.syntax.markerLine.to;
		let previousLineNumber = line.lineNumber;
		for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex += 1) {
			const next = lines[nextIndex]!;
			if (independentSeparatorlessLine(line.syntax, state.doc.line(next.lineNumber).text)) break;
			if (!hasOnlyWhitespaceLinesBetween(state, previousLineNumber, next.lineNumber)) break;
			// HyperMD can report a shallower level for whitespace-only rows. Their
			// Markdown indentation, not that visual level, determines continuation ownership.
			if (next.isWhitespace) {
				if (continuesObsidianItem(line, next)) subtreeTo = next.range.to;
				previousLineNumber = next.lineNumber;
				continue;
			}
			if (!continuesObsidianItem(line, next)) break;
			subtreeTo = next.range.to;
			previousLineNumber = next.lineNumber;
		}
		return [{
			...line.syntax,
			itemNode: range(line.syntax.itemNode.from, subtreeTo),
		}];
	});
}

function persistedBodyWidth(text: string): number | null {
	const match = /^([ \t]*)\u200b[ \t]*$/u.exec(text);
	return match ? markdownColumns(match[1]!) : null;
}

function whitespaceBodyEligible(parentBody: boolean, created: readonly number[], to: number): boolean {
	return parentBody || created.includes(to);
}

function persistedOwnedEnd(persisted: number, contentColumn: number, lineTo: number): number | null {
	return persisted >= contentColumn ? lineTo : null;
}

function trailingOwnedWhitespaceEnd(state: EditorState, item: ListItemSyntax, parentBody: boolean): number {
	let to = item.itemNode.to;
	const created = emptyBodies(state);
	const contentColumn = markdownColumns(state.sliceDoc(state.doc.lineAt(item.markerLine.from).from, item.prefix.outerMarker.to));
	let bare = 0;
	for (let number = state.doc.lineAt(to).number + 1; number <= state.doc.lines; number++) {
		const line = state.doc.line(number);
        const persisted = persistedBodyWidth(line.text);
        if (persisted !== null) {
            const end = persistedOwnedEnd(persisted, contentColumn, line.to);
            if (end === null) break;
            to = end;
            continue;
        }
        if (line.text.trim() !== '') break;
		bare += Number(line.text.length === 0);
		if (bare >= 2) break;
		if (markdownColumns(line.text) >= contentColumn) {
			if (whitespaceBodyEligible(parentBody, created, line.to)) to = line.to;
			bare = 0;
		}
	}
	return to;
}

function runtimeOwnedEnd(state: EditorState, item: ListItemSyntax, originalTo: number): number {
	const itemLineFrom = state.doc.lineAt(item.markerLine.from).from;
	let to = originalTo;
	for (const body of createdBodyOwnership(state)) {
		if (body.ownerFrom === null) continue;
		if (body.ownerFrom === itemLineFrom) to = Math.max(to, state.doc.lineAt(body.lineFrom).to);
		else if (itemLineFrom > body.ownerFrom && itemLineFrom < body.lineFrom && to >= body.lineFrom) to = state.doc.lineAt(body.lineFrom - 1).to;
	}
	return to;
}

interface NormalizedItems {
	readonly tree: Tree;
	readonly items: readonly ListItemSyntax[];
	readonly maxEndPrefix: readonly number[];
	readonly availableThrough: number | null;
	readonly unavailableFrom: number | null;
}
const normalizedItems = new WeakMap<EditorState, NormalizedItems>();

function buildMaxEndPrefix(items: readonly ListItemSyntax[]): readonly number[] {
	const prefix = new Array<number>(items.length);
	let maxTo = -1;
	for (let i = 0; i < items.length; i++) {
		const to = items[i]!.itemNode.to;
		if (to > maxTo) maxTo = to;
		prefix[i] = maxTo;
	}
	return prefix;
}

function allListItemsEntry(state: EditorState): NormalizedItems {
	const tree = syntaxTree(state);
	const cached = normalizedItems.get(state);
	// Availability covers a document prefix and can change without replacing state/tree.
	// Its two observed extremes validate every availability query used by normalization.
	if (cached?.tree === tree &&
		(cached.availableThrough === null || syntaxTreeAvailable(state, cached.availableThrough)) &&
		(cached.unavailableFrom === null || !syntaxTreeAvailable(state, cached.unavailableFrom))) return cached;
	let availableThrough: number | null = null, unavailableFrom: number | null = null;
	const available: ParseAvailable = to => {
		const value = syntaxTreeAvailable(state, to);
		if (value) availableThrough = Math.max(availableThrough ?? to, to);
		else unavailableFrom = Math.min(unavailableFrom ?? to, to);
		return value;
	};
	const items = normalizeListItems(state, collectSyntaxFacts(tree), available);
	const entry: NormalizedItems = { tree, items, maxEndPrefix: buildMaxEndPrefix(items), availableThrough, unavailableFrom };
	normalizedItems.set(state, entry);
	return entry;
}

function allListItems(state: EditorState): readonly ListItemSyntax[] {
	return allListItemsEntry(state).items;
}

function normalizeListItems(state: EditorState, facts: readonly SyntaxNodeFact[], available: ParseAvailable): readonly ListItemSyntax[] {
	const standard = standardItems(state, facts);
	const items = standard.length > 0
		? standard
		: supplementIndentedItems(state, normalizedObsidianItems(state, obsidianListLines(state, facts, available)), facts, available);
	const latestStartByEnd = new Map<number, number>();
	const boundaries: { markerFrom: number; to: number }[] = [];
	for (const item of items) {
		latestStartByEnd.set(item.itemNode.to, Math.max(latestStartByEnd.get(item.itemNode.to) ?? -1, item.itemNode.from));
		const boundary = listGroupBoundary(state.doc, 0, item.markerLine.from);
		if (boundary !== null) boundaries.push({ markerFrom: item.markerLine.from, to: boundary });
	}
	return items.map(item => {
		// Preserve the parent body left after its final nested marker is removed.
		const endsWithDescendant = latestStartByEnd.get(item.itemNode.to)! > item.itemNode.from;
		let to = trailingOwnedWhitespaceEnd(state, item, endsWithDescendant);
		to = runtimeOwnedEnd(state, item, to);
		let first = 0, last = boundaries.length;
		while (first < last) {
			const middle = (first + last) >>> 1;
			if (boundaries[middle]!.markerFrom <= item.markerLine.from) first = middle + 1;
			else last = middle;
		}
		// Marker rows are nonempty, so the first later blank-run boundary is also
		// the earliest boundary the original owner-relative scan can encounter.
		const boundary = boundaries[first];
		if (boundary && boundary.markerFrom <= to) to = Math.min(to, boundary.to);
		return to === item.itemNode.to ? item : {...item, itemNode: range(item.itemNode.from, to)};
	});
}

function intersects(item: SourceRange, ranges: readonly SourceRange[]): boolean {
	return ranges.some((within) => item.from < within.to && within.from < item.to);
}

export function singleLinePrefixCandidate(state: EditorState, position: number): SourceRange | null {
	const line = state.doc.lineAt(position);
	return prefixPolicy.parse(line.text, line.from)?.full ?? null;
}

function upperBoundItemStart(items: readonly ListItemSyntax[], position: number): number {
	let low = 0, high = items.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (items[mid]!.itemNode.from <= position) low = mid + 1;
		else high = mid;
	}
	return low;
}

function narrowestContainingItem(
	items: readonly ListItemSyntax[],
	maxEndPrefix: readonly number[],
	position: number,
): ListItemSyntax | null {
	let best: ListItemSyntax | null = null;
	let bestSpan = Infinity;
	for (let i = upperBoundItemStart(items, position) - 1; i >= 0; i--) {
		if (maxEndPrefix[i]! < position) break;
		const candidate = items[i]!;
		const span = candidate.itemNode.to - candidate.itemNode.from;
		if (candidate.itemNode.to >= position && span <= bestSpan) {
			// Walking backwards prefers earlier equal-span items on ties, matching Array.sort stability.
			best = candidate;
			bestSpan = span;
		}
	}
	return best;
}

export function discoverListItem(state: EditorState, position: number): ListItemSyntax | null {
	if (!Number.isInteger(position) || position < 0 || position > state.doc.length) {
		throw new RangeError('List discovery position is outside the document');
	}
	if (isSeparatorlessListMarkerLine(state.doc.lineAt(position).text)) return null;
	const { items, maxEndPrefix } = allListItemsEntry(state);
	return items.length === 0 ? null : narrowestContainingItem(items, maxEndPrefix, position);
}

function isBlankOrIndentedLine(text: string): boolean {
	return text.trim() === '' || persistedBodyWidth(text) !== null;
}

function expandSingleQueryRange(state: EditorState, r: SourceRange): SourceRange {
	let startLine = state.doc.lineAt(Math.max(0, Math.min(r.from, state.doc.length))).number;
	while (startLine > 1 && isBlankOrIndentedLine(state.doc.line(startLine - 1).text)) startLine--;
	startLine = Math.max(1, startLine - 1);
	let endLine = state.doc.lineAt(Math.max(0, Math.min(r.to, state.doc.length))).number;
	while (endLine < state.doc.lines && isBlankOrIndentedLine(state.doc.line(endLine + 1).text)) endLine++;
	endLine = Math.min(state.doc.lines, endLine + 1);
	return range(state.doc.line(startLine).from, state.doc.line(endLine).to);
}

function expandStandardListQueryWindow(state: EditorState, within: readonly SourceRange[]): readonly SourceRange[] {
	const expanded: SourceRange[] = [];
	for (const r of within) {
		const next = expandSingleQueryRange(state, r);
		const last = expanded.at(-1);
		if (last && next.from <= last.to + 1) expanded[expanded.length - 1] = range(last.from, Math.max(last.to, next.to));
		else expanded.push(next);
	}
	return expanded;
}

function isValidCachedItems(state: EditorState, cached: NormalizedItems | undefined, tree: Tree): cached is NormalizedItems {
	if (cached?.tree !== tree) return false;
	const throughOk = cached.availableThrough === null || syntaxTreeAvailable(state, cached.availableThrough);
	const fromOk = cached.unavailableFrom === null || !syntaxTreeAvailable(state, cached.unavailableFrom);
	return throughOk && fromOk;
}

function isHostListFactName(name: string): boolean {
	if (!name.includes('-')) return false;
	return isObsidianListLineName(name) ||
		nodeNameTokens(name).includes('hmd-list-indent') ||
		opaqueHostListBoundary(name);
}

function collectWindowStandardListFacts(tree: Tree, windows: readonly SourceRange[]): SyntaxNodeFact[] | null {
	const localFacts: SyntaxNodeFact[] = [];
	let sawObsidianFact = false;
	for (const win of windows) {
		tree.iterate({
			from: win.from,
			to: win.to,
			enter: (node) => {
				const name = node.name;
				if (nonListStandardBlocks.has(name)) return false;
				if (name === 'ListItem') {
					localFacts.push({ from: node.from, name, to: node.to });
				} else if (isHostListFactName(name)) {
					sawObsidianFact = true;
					return false;
				}
				return undefined;
			},
		});
		if (sawObsidianFact) return null;
	}
	return localFacts.length > 0 ? localFacts : null;
}

function deduplicateAndSortFacts(localFacts: readonly SyntaxNodeFact[]): SyntaxNodeFact[] {
	const deduplicated: SyntaxNodeFact[] = [];
	const seen = new Set<string>();
	for (const fact of localFacts) {
		const key = `${fact.from}:${fact.to}`;
		if (!seen.has(key)) {
			seen.add(key);
			deduplicated.push(fact);
		}
	}
	return deduplicated.sort((a, b) => a.from - b.from || b.to - a.to);
}

const obsidianWindowLineCandidate = /^(?:[ \t\r]*$|[ \t]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/u;
const nonLazyBarrierLinePattern = /^(?:[ \t\r]*$|#{1,6}[ \t]|>|`{3,}|~{3,}|\$\$|\[\^[^\]]+\]:|---|\*\*\*|___)/u;

function expandSingleObsidianRange(state: EditorState, r: SourceRange): SourceRange {
	let startLine = state.doc.lineAt(Math.max(0, Math.min(r.from, state.doc.length))).number;
	while (startLine > 1 && obsidianWindowLineCandidate.test(state.doc.line(startLine - 1).text)) startLine--;
	startLine = Math.max(1, startLine - 2);
	let endLine = state.doc.lineAt(Math.max(0, Math.min(r.to, state.doc.length))).number;
	while (endLine < state.doc.lines && obsidianWindowLineCandidate.test(state.doc.line(endLine + 1).text)) endLine++;
	endLine = Math.min(state.doc.lines, endLine + 2);
	return range(state.doc.line(startLine).from, state.doc.line(endLine).to);
}

function expandObsidianListQueryWindow(state: EditorState, within: readonly SourceRange[]): readonly SourceRange[] {
	const expanded: SourceRange[] = [];
	for (const r of within) {
		const next = expandSingleObsidianRange(state, r);
		const last = expanded.at(-1);
		if (last && next.from <= last.to + 1) expanded[expanded.length - 1] = range(last.from, Math.max(last.to, next.to));
		else expanded.push(next);
	}
	return expanded;
}

function hasAmbiguousObsidianWindowContinuation(
	state: EditorState,
	windows: readonly SourceRange[],
	facts: readonly SyntaxNodeFact[],
): boolean {
	if (facts.some(f => nodeNameTokens(f.name).includes('hmd-list-indent'))) return true;
	const listLineNumbers = new Set(facts
		.filter(f => isObsidianListLineName(f.name))
		.map(f => state.doc.lineAt(f.from).number));
	for (const win of windows) {
		const firstLine = state.doc.lineAt(win.from).number;
		const lastLine = state.doc.lineAt(win.to).number;
		let prevWasList = false;
		for (let n = firstLine; n <= lastLine; n++) {
			if (listLineNumbers.has(n)) { prevWasList = true; continue; }
			const text = state.doc.line(n).text;
			if (prevWasList && !nonLazyBarrierLinePattern.test(text)) return true;
			if (text.trim() === '') prevWasList = false;
		}
	}
	return false;
}

function collectWindowObsidianItems(
	state: EditorState,
	tree: Tree,
	within: readonly SourceRange[],
): readonly ListItemSyntax[] | null {
	const windows = expandObsidianListQueryWindow(state, within);
	let totalSpan = 0;
	for (const w of windows) totalSpan += w.to - w.from;
	if (totalSpan >= state.doc.length / 2) return null;
	const localFacts: SyntaxNodeFact[] = [];
	for (const win of windows) {
		tree.iterate({
			from: win.from,
			to: win.to,
			enter: (node) => {
				if (isSyntaxFactNodeName(node.name)) {
					localFacts.push({ from: node.from, name: node.name, to: node.to });
				}
				return undefined;
			},
		});
	}
	if (localFacts.length === 0) return [];
	const deduplicated = deduplicateAndSortFacts(localFacts);
	if (hasAmbiguousObsidianWindowContinuation(state, windows, deduplicated)) return null;
	const winStart = windows[0]!.from;
	const rawLines = obsidianListLinesNoGlobalLazy(state, deduplicated);
	const rawItems = normalizedObsidianItems(state, rawLines);
	return finalizeWindowObsidianItems(state, rawItems, winStart)
		.filter((item) => intersects(item.itemNode, within));
}

function obsidianListLinesNoGlobalLazy(
	state: EditorState,
	facts: readonly SyntaxNodeFact[],
): readonly ObsidianSyntaxLine[] {
	const lines = new Map<number, ObsidianSyntaxLine>();
	const codeLevels = fencedListLevels(state, facts);
	for (const fact of facts) {
		if (!isObsidianListLineName(fact.name)) continue;
		const syntax = syntaxForItem(state, fact, true);
		const physicalLine = state.doc.lineAt(fact.from);
		const lineNumber = physicalLine.number;
		const candidate: ObsidianSyntaxLine = {
			indentColumns: markdownColumns(/^[ \t]*/u.exec(physicalLine.text)![0]),
			isNoBullet: isObsidianNoBulletLineName(fact.name),
			isWhitespace: classifyWhitespaceLine(physicalLine.text) !== null,
			level: codeLevels.get(fact.from) ?? null,
			lineNumber,
			range: range(physicalLine.from, physicalLine.to),
			syntax,
		};
		const existing = lines.get(lineNumber);
		if (!existing || (!existing.syntax && syntax)) lines.set(lineNumber, candidate);
	}
	return [...lines.values()].sort((left, right) => left.lineNumber - right.lineNumber);
}

function finalizeWindowObsidianItems(
	state: EditorState,
	items: readonly ListItemSyntax[],
	windowStart: number,
): readonly ListItemSyntax[] {
	const latestStartByEnd = new Map<number, number>();
	const boundaries: { markerFrom: number; to: number }[] = [];
	for (const item of items) {
		latestStartByEnd.set(item.itemNode.to, Math.max(latestStartByEnd.get(item.itemNode.to) ?? -1, item.itemNode.from));
		const boundary = listGroupBoundary(state.doc, windowStart, item.markerLine.from);
		if (boundary !== null) boundaries.push({ markerFrom: item.markerLine.from, to: boundary });
	}
	return items.map(item => {
		const endsWithDescendant = latestStartByEnd.get(item.itemNode.to)! > item.itemNode.from;
		let to = trailingOwnedWhitespaceEnd(state, item, endsWithDescendant);
		to = runtimeOwnedEnd(state, item, to);
		let first = 0, last = boundaries.length;
		while (first < last) {
			const middle = (first + last) >>> 1;
			if (boundaries[middle]!.markerFrom <= item.markerLine.from) first = middle + 1;
			else last = middle;
		}
		const boundary = boundaries[first];
		if (boundary && boundary.markerFrom <= to) to = Math.min(to, boundary.to);
		return to === item.itemNode.to ? item : { ...item, itemNode: range(item.itemNode.from, to) };
	});
}

export function enumerateListItems(
	state: EditorState,
	within?: readonly SourceRange[],
): readonly ListItemSyntax[] {
	if (!within) return allListItems(state);
	if (within.length === 0) return [];
	const tree = syntaxTree(state);
	const cached = normalizedItems.get(state);
	if (isValidCachedItems(state, cached, tree)) {
		return cached.items.filter((item) => intersects(item.itemNode, within));
	}
	const localFacts = collectWindowStandardListFacts(tree, expandStandardListQueryWindow(state, within));
	if (localFacts) {
		const deduplicated = deduplicateAndSortFacts(localFacts);
		return normalizeListItems(state, deduplicated, to => syntaxTreeAvailable(state, to))
			.filter((item) => intersects(item.itemNode, within));
	}
	const obsidianWindowItems = collectWindowObsidianItems(state, tree, within);
	if (obsidianWindowItems) return obsidianWindowItems;
	return allListItems(state).filter((item) => intersects(item.itemNode, within));
}
