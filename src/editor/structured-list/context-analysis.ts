import { bodyTabDelimiterOffset } from '../literal-tab.js';
import { createdBodyOwnership, emptyBodies, type CreatedBodyOwnership } from '../runtime/empty-body-state.js';
import { markdownText } from '../runtime/source-markdown.js';
import type { EditorState, Text } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { codeDraft } from '../code-blocks/draft-state.js';
import { discoverCodeBlocks } from '../code-blocks/model.js';
import { pendingMathRanges } from '../math/candidate-ranges.js';
import { discoverMath, type MathExpression } from '../math/syntax.js';
import { blockExitAnchors } from '../block-exit.js';
import { sourceListTree } from './syntax.js';
import type {
	ListBlockRef,
	ListItemSyntax,
	ListExitGaps,
	SourceRange,
	SourceSnapshot,
	WhitespaceLineFact,
} from './model.js';
import { markdownColumns, prefixPolicy } from './prefix.js';
import { sourceListBlankRuns, type ListBlankRun } from './blank-runs.js';

export interface SourceLine {
	readonly from: number;
	readonly to: number;
	readonly newlineTo: number;
	readonly text: string;
	readonly indentText: string;
	readonly codeLeaf: boolean;
	readonly mathLeaf: boolean;
	readonly blockExitAnchor: boolean;
	readonly createdEmptyBody: boolean;
	readonly hasMaintainedDelimiter?: boolean;
	readonly listExitGaps?: ListExitGaps;
	readonly whitespaceKind: WhitespaceLineFact['kind'] | null;
}

export interface AnalyzedItem {
	readonly syntax: ListItemSyntax;
	readonly block: ListBlockRef;
	readonly line: SourceLine;
	readonly parentIndex: number | null;
	readonly depth: number;
}

export interface SourceAnalysis {
	readonly source: SourceSnapshot;
	readonly lines: readonly SourceLine[];
	readonly items: readonly AnalyzedItem[];
	readonly blankRuns: ReturnType<typeof sourceListBlankRuns>;
	readonly blankRunsByOwner: ReadonlyMap<number, readonly ListBlankRun[]>;
	readonly blankRowEditable: ReadonlyMap<number, boolean>;
	readonly precedesListItem: ReadonlySet<number>;
	readonly closesNestedList: ReadonlySet<number>;
}

function closesNestedList(analysis: SourceAnalysis, line: SourceLine): boolean {
	return analysis.closesNestedList.has(line.from);
}

export function isEditableOwnedWhitespace(analysis: SourceAnalysis, owner: AnalyzedItem, line: SourceLine): boolean {
	if (line.whitespaceKind === null) return false;
	if (line.whitespaceKind === 'sentinel-tab' || line.text.includes('\u200b')) return true;
	if (line.createdEmptyBody) return true;
	const editable = analysis.blankRowEditable.get(line.from);
	if (editable !== undefined) return editable;
	if (precedesListItem(analysis, line)) return false;
	return editableWhitespaceBody(analysis, owner, line);
}

function precedesListItem(analysis: SourceAnalysis, line: SourceLine): boolean {
	return analysis.precedesListItem.has(line.from);
}

function editableWhitespaceBody(analysis: SourceAnalysis, owner: AnalyzedItem, line: SourceLine): boolean {
	if (line.blockExitAnchor) return true;
	// A single source separator closing a nested list is not an empty parent paragraph.
	if (closesNestedList(analysis, line)) return false;
	return line.indentText.length > 0 && (line.to === owner.block.item.to || line.text.length > line.indentText.length);
}

export const sourceRange = (from: number, to: number): SourceRange => ({ from, to });

/** The maintained delimiter belongs to formatting, but adds no indentation column. */
export function ownedBodyStart(line: SourceLine): number {
	const offset = line.indentText.length;
	const skipDelimiter = line.text[offset] === '\u200b' &&
		(line.hasMaintainedDelimiter ?? offset + 1 < line.text.length);
	return line.from + offset + (skipDelimiter ? 1 : 0);
}

export function snapshotFor(state: EditorState): SourceSnapshot {
	let docRef: Text | undefined = state.doc;
	let cached: string | undefined;
	const length = state.doc.length;
	const ensureText = (): string => {
		if (cached === undefined) {
			cached = markdownText(docRef!);
			docRef = undefined;
		}
		return cached;
	};
	return {
		length,
		slice: (range: SourceRange) => cached !== undefined ? cached.slice(range.from, range.to) : docRef!.sliceString(range.from, range.to),
		get text() {
			return ensureText();
		},
	};
}

export function classifyWhitespaceLine(text: string): WhitespaceLineFact['kind'] | null {
	if (text.length === 0) return 'empty';
	if (/^ +$/u.test(text)) return 'ascii-spaces';
	if (/^\t+$/u.test(text)) return 'tabs';
	if (/^\u200b\t+$/u.test(text)) return 'sentinel-tab';
	return /^[ \t\u200b]+$/u.test(text) ? 'mixed-whitespace' : null;
}

function bodyLineFacts(body: CreatedBodyOwnership | undefined, empty: boolean) {
	return {createdEmptyBody: body !== undefined || empty, listExitGaps: body?.listExitGaps};
}

interface LineWindow {
	readonly startLine: number;
	readonly endLine: number;
}

function isNonCodeStandardLeaf(name: string): boolean {
	return name === 'Paragraph' || name === 'Table' || name === 'HTMLBlock' || name.startsWith('ATXHeading');
}

// Match Lezer's inclusive iterate({ from, to }) bounds, even for empty lines.
// Projection windows are sorted and disjoint after mergeLineWindows.
function overlapsWindow(windows: readonly LineWindow[], startLine: number, endLine: number): boolean {
	let low = 0, high = windows.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (windows[mid]!.endLine < startLine) low = mid + 1;
		else high = mid;
	}
	return low < windows.length && windows[low]!.startLine <= endLine;
}

function isHostCodeCandidate(name: string): boolean {
	return name === 'FencedCode' || name === 'CodeBlock' ||
		(name.includes('-') && (name.includes('code') || name.includes('footnote')));
}

function sourceWindowHasCode(state: EditorState, from: number, to: number): boolean {
	// Seek directly into this window. childAfter is exclusive, so include
	// blocks that end exactly at its start as Tree.iterate({ from, to }) does.
	const cursor = sourceListTree(state).cursor();
	while (cursor.from <= to) {
		if (cursor.name === 'FencedCode' || cursor.name === 'CodeBlock') return true;
		if (!isNonCodeStandardLeaf(cursor.name) && cursor.childAfter(from - 1)) continue;
		if (!cursor.next(false)) break;
	}
	return false;
}

function windowHasCodeCandidate(state: EditorState, win: LineWindow): boolean {
	if (sourceWindowHasCode(state, state.doc.line(win.startLine).from, state.doc.line(win.endLine).to)) return true;
	for (let n = win.startLine; n <= win.endLine; n++) {
		const text = state.doc.line(n).text;
		if (/(?:^|[ \t>])(?:`{3,}|~{3,})/u.test(text) || /^(?: {8}|\t\t| {4}\t|\t {4})/u.test(text)) return true;
	}
	return false;
}

function windowsMayOverlapCodeBlock(
	state: EditorState,
	windows: readonly LineWindow[] | undefined,
	allMath: readonly MathExpression[],
	maxTo: number,
): boolean {
	if (!windows) return true;
	if (state.facet(codeDraft) || pendingMathRanges(state).length > 0) return true;
	if (windows.some(win => windowHasCodeCandidate(state, win))) return true;
	return allMath.some(m => m.to - m.from >= 5 && m.from <= maxTo && /`{3,}|~{3,}/u.test(state.doc.sliceString(m.from, m.to)));
}

function collectWindowCodeAndMath(
	state: EditorState,
	minFrom: number,
	maxTo: number,
	windows?: readonly LineWindow[],
) {
	const allMath = discoverMath(state);
	const math = allMath.filter(expression => expression.display && expression.to >= minFrom && expression.from <= maxTo);
	const fences: SourceRange[] = [];
	let hostCandidate = false;
	// Collect every host fence in the envelope, but only request full code
	// discovery for host candidates that intersect an actual list window.
	syntaxTree(state).iterate({
		from: minFrom,
		to: maxTo,
		enter(node) {
			const name = node.name;
			if (!hostCandidate && windows && isHostCodeCandidate(name)) {
				hostCandidate = overlapsWindow(windows, state.doc.lineAt(node.from).number, state.doc.lineAt(node.to).number);
			}
			if (name === 'FencedCode') {
				fences.push({ from: state.doc.lineAt(node.from).from, to: node.to });
				return false;
			}
			return isNonCodeStandardLeaf(name) ? false : undefined;
		},
	});
	const code: SourceRange[] = hostCandidate || windowsMayOverlapCodeBlock(state, windows, allMath, maxTo)
		? discoverCodeBlocks(state).filter(block => block.to >= minFrom && block.from <= maxTo)
		: [];
	for (const fence of fences) code.push(fence);
	code.sort((left, right) => left.from - right.from);
	math.sort((left, right) => left.from - right.from);
	return { code, math };
}

function windowByteBounds(state: EditorState, windows: readonly LineWindow[] | undefined): { minFrom: number; maxTo: number } {
	if (!windows) return { minFrom: 0, maxTo: state.doc.length };
	const minFrom = state.doc.line(windows[0]!.startLine).from;
	const maxTo = state.doc.line(windows[windows.length - 1]!.endLine).to;
	return { minFrom, maxTo };
}

function buildSourceLine(
	state: EditorState,
	number: number,
	bodies: ReadonlyMap<number, ReturnType<typeof createdBodyOwnership>[number]>,
	exits: ReadonlySet<number>,
	empty: ReadonlySet<number>,
	codeLeaf: boolean,
	mathLeaf: boolean,
): SourceLine {
	const documentLine = state.doc.line(number);
	const text = documentLine.text;
	const body = bodies.get(documentLine.from);
	const indentText = body ? body.prefix : /^[ \t]*/u.exec(text)![0];
	const offset = indentText.length;
	const hasMaintainedDelimiter = body !== undefined
		? body.maintenanceFrom === documentLine.from + offset || bodyTabDelimiterOffset(text.slice(offset)) === 0
		: text[offset] === '\u200b' && offset + 1 < text.length;
	const nextFrom = number < state.doc.lines ? documentLine.to + 1 : documentLine.to;
	return {
		blockExitAnchor: exits.has(documentLine.to),
		...bodyLineFacts(body, empty.has(documentLine.to)),
		codeLeaf,
		mathLeaf,
		from: documentLine.from,
		hasMaintainedDelimiter,
		indentText,
		newlineTo: nextFrom,
		text,
		to: documentLine.to,
		whitespaceKind: classifyWhitespaceLine(text),
	};
}

function createdBodyMap(state: EditorState): Map<number, ReturnType<typeof createdBodyOwnership>[number]> {
	const bodies = new Map<number, ReturnType<typeof createdBodyOwnership>[number]>();
	for (const body of createdBodyOwnership(state)) {
		if (!bodies.has(body.lineFrom)) bodies.set(body.lineFrom, body);
	}
	return bodies;
}

function advanceRangeEnd(ranges: readonly SourceRange[], state: { index: number; end: number }, limit: number, inclusive: boolean): number {
	while (state.index < ranges.length && (inclusive ? ranges[state.index]!.from <= limit : ranges[state.index]!.from < limit)) {
		state.end = Math.max(state.end, ranges[state.index++]!.to);
	}
	return state.end;
}

const EMPTY_EXIT_ANCHORS: ReadonlySet<number> = new Set<number>();
const blankOrQuoteOnlyLine = /^[ \t>]*$/u;
const codeOrTableEndLine = /`{3,}|~{3,}|\||<\/table/iu;

function blankRunMayContainExitAnchor(doc: Text, number: number): boolean {
	const totalLines = doc.lines;
	let top = number;
	while (top > 1 && blankOrQuoteOnlyLine.test(doc.line(top - 1).text)) top--;
	if (top === 1 || !codeOrTableEndLine.test(doc.line(top - 1).text)) return false;
	let bottom = number;
	while (bottom < totalLines && blankOrQuoteOnlyLine.test(doc.line(bottom + 1).text)) bottom++;
	const runLen = bottom - top + 1;
	return bottom === totalLines || runLen >= 3;
}

function spansMayHaveBlockExitAnchor(doc: Text, spans: readonly LineWindow[]): boolean {
	let checkedUntil = 0;
	for (const span of spans) {
		for (let n = Math.max(span.startLine, checkedUntil + 1); n <= span.endLine; n++) {
			if (!blankOrQuoteOnlyLine.test(doc.line(n).text)) continue;
			if (blankRunMayContainExitAnchor(doc, n)) return true;
			while (n < span.endLine && blankOrQuoteOnlyLine.test(doc.line(n + 1).text)) n++;
			checkedUntil = n;
		}
	}
	return false;
}

function analyzeLines(state: EditorState, _source: SourceSnapshot, windows?: readonly LineWindow[]): readonly SourceLine[] {
	if (windows?.length === 0) return [];
	const spans: readonly LineWindow[] = windows ?? [{ startLine: 1, endLine: state.doc.lines }];
	const { minFrom, maxTo } = windowByteBounds(state, windows);
	const exits = spansMayHaveBlockExitAnchor(state.doc, spans) ? blockExitAnchors(state) : EMPTY_EXIT_ANCHORS;
	const { code, math } = collectWindowCodeAndMath(state, minFrom, maxTo, windows);
	const bodies = createdBodyMap(state);
	const empty = new Set(emptyBodies(state));
	const codeCursor = { index: 0, end: -1 }, mathCursor = { index: 0, end: -1 };
	const lines: SourceLine[] = [];
	for (const span of spans) {
		for (let number = span.startLine; number <= span.endLine; number += 1) {
			const docLine = state.doc.line(number);
			const codeTo = advanceRangeEnd(code, codeCursor, docLine.from, true);
			const mathTo = advanceRangeEnd(math, mathCursor, docLine.to, false);
			lines.push(buildSourceLine(state, number, bodies, exits, empty, docLine.from < codeTo, docLine.from < mathTo));
		}
	}
	return lines;
}

function containerIndent(line: SourceLine, owner: AnalyzedItem): string {
	// Task checkboxes belong to marker content; only the outer list marker sets container width.
	const width = markdownColumns(owner.line.text.slice(0, owner.block.prefix.outerMarker.to - owner.line.from));
	let column = 0;
	let length = 0;
	while (column < width && length < line.indentText.length) {
		column += line.indentText[length] === '\t' ? 4 - column % 4 : 1;
		length += 1;
	}
	return line.indentText.slice(0, length);
}

export function containingLine(lines: readonly SourceLine[], position: number): SourceLine {
	let first = 0, last = lines.length;
	while (first < last) {
		const middle = (first + last) >>> 1;
		if (lines[middle]!.to < position) first = middle + 1;
		else last = middle;
	}
	const found = lines[first];
	if (!found || !(found.from <= position && position <= found.to)) throw new RangeError('Position is not in an analyzed source line');
	return found;
}

function containmentIndexes(items: readonly ListItemSyntax[], lines: readonly SourceLine[]) {
	const ranges = items.map((item, index) => ({ from: item.itemNode.from, to: item.itemNode.to, index }));
	const ordered = [...ranges].sort((left, right) => left.from - right.from);
	const ends = [...new Set(ranges.map(item => item.to))].sort((left, right) => left - right);
	const parents = ranges.map<number | null>(() => null);
	const owners = lines.map<number | null>(() => null);
	const depths = ranges.map(() => 0);
	const queries = [
		...ranges.map(item => ({ ...item, parent: true, result: parents })),
		...lines.map((line, index) => ({ from: line.to, to: line.to, index, parent: false, result: owners })),
	].sort((left, right) => left.from - right.from || Number(right.parent) - Number(left.parent));
	const endIndex = (to: number): number => {
		let first = 0, last = ends.length;
		while (first < last) {
			const middle = (first + last) >>> 1;
			if (ends[middle]! < to) first = middle + 1;
			else last = middle;
		}
		return ends.length - first;
	};
	const better = (left: number | null, right: number | null): number | null => {
		if (left === null) return right;
		if (right === null) return left;
		const a = ranges[left]!, b = ranges[right]!;
		const difference = (a.to - a.from) - (b.to - b.from);
		return difference < 0 || difference === 0 && left < right ? left : right;
	};
	// Reverse end ranks form a suffix-min Fenwick index. It preserves crossing
	// ranges and stable size ties without assuming syntax owners stay nested.
	const best = Array.from({ length: ends.length + 1 }, (): number | null => null);
	const admit = (index: number, to: number): void => {
		for (let at = endIndex(to); at < best.length; at += at & -at) best[at] = better(best[at]!, index);
	};
	const containing = (to: number): number | null => {
		let found: number | null = null;
		for (let at = endIndex(to); at > 0; at -= at & -at) found = better(found, best[at]!);
		return found;
	};
	let cursor = 0;
	for (const query of queries) {
		while (cursor < ordered.length && (ordered[cursor]!.from < query.from ||
			!query.parent && ordered[cursor]!.from === query.from)) {
			const item = ordered[cursor++]!;
			admit(item.index, item.to);
		}
		query.result[query.index] = containing(query.to);
	}
	for (const item of ordered) {
		const parent = parents[item.index]!;
		depths[item.index] = parent === null ? 0 : depths[parent]! + 1;
	}
	return { parents, owners, depths };
}

export function blockFor(syntax: ListItemSyntax, line: Pick<SourceLine, 'from' | 'to' | 'text'>): ListBlockRef {
	const prefixTo = syntax.prefix.taskToken?.to ?? syntax.prefix.outerMarker.to;
	return {
		content: sourceRange(syntax.prefix.full.to, line.to),
		contentIndentText: prefixPolicy.contentIndent(line.text.slice(0, prefixTo - line.from)),
		item: sourceRange(syntax.itemNode.from, syntax.itemNode.to),
		lineFrom: line.from,
		markerLine: sourceRange(syntax.markerLine.from, syntax.markerLine.to),
		prefix: syntax.prefix,
	};
}

function blankRunIndexes(blankRuns: SourceAnalysis['blankRuns']) {
	const blankRunsByOwner = new Map<number, ListBlankRun[]>();
	const blankRowEditable = new Map<number, boolean>();
	for (const { ownerFrom, run } of blankRuns) {
		let runs = blankRunsByOwner.get(ownerFrom);
		if (!runs) blankRunsByOwner.set(ownerFrom, runs = []);
		runs.push(run);
		for (const row of run.rows) blankRowEditable.set(row.at, row.kind === 'editable');
	}
	return { blankRunsByOwner, blankRowEditable };
}

function itemsByMarkerStart(items: readonly AnalyzedItem[]) {
	const markerItems = new Map<number | undefined, AnalyzedItem>();
	for (const item of items) if (!markerItems.has(item.line.from)) markerItems.set(item.line.from, item);
	return markerItems;
}

function nestedListCloses(previous: AnalyzedItem | undefined, next: AnalyzedItem | undefined): boolean {
	return previous !== undefined && next !== undefined && previous.depth > next.depth;
}

function isAdjacentClosingBlank(
	lines: readonly SourceLine[],
	index: number,
	markerItems: ReadonlyMap<number | undefined, AnalyzedItem>,
): boolean {
	const line = lines[index]!;
	const before = lines[index - 1], after = lines[index + 1];
	if (!before || !after) return false;
	if (before.newlineTo !== line.from || line.newlineTo !== after.from) return false;
	return nestedListCloses(markerItems.get(before.from), markerItems.get(after.from));
}

function whitespaceIndexes(lines: readonly SourceLine[], items: readonly AnalyzedItem[]) {
	const markerItems = itemsByMarkerStart(items);
	const precedesListItem = new Set<number>(), closesNestedList = new Set<number>();
	let nextIsItem = false;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index]!;
		const after = lines[index + 1];
		if (after && line.newlineTo !== after.from) nextIsItem = false;
		if (nextIsItem) precedesListItem.add(line.from);
		if (line.whitespaceKind === null) nextIsItem = markerItems.has(line.from);
		if (isAdjacentClosingBlank(lines, index, markerItems)) closesNestedList.add(line.from);
	}
	return { precedesListItem, closesNestedList };
}

function itemLineWindow(state: EditorState, item: ListItemSyntax, totalLines: number): LineWindow {
	let startLine = state.doc.lineAt(Math.min(item.markerLine.from, item.itemNode.from)).number;
	while (startLine > 1 && classifyWhitespaceLine(state.doc.line(startLine - 1).text) !== null) startLine--;
	startLine = Math.max(1, startLine - 1);
	let endLine = state.doc.lineAt(item.itemNode.to).number;
	while (endLine < totalLines && classifyWhitespaceLine(state.doc.line(endLine + 1).text) !== null) endLine++;
	endLine = Math.min(totalLines, endLine + 1);
	return { startLine, endLine };
}

function mergeLineWindows(raw: readonly LineWindow[]): { merged: readonly LineWindow[]; covered: number } {
	const merged: LineWindow[] = [];
	let covered = 0;
	for (const win of raw) {
		const prev = merged.at(-1);
		if (!prev || win.startLine > prev.endLine + 1) {
			merged.push(win);
			covered += win.endLine - win.startLine + 1;
		} else if (win.endLine > prev.endLine) {
			covered += win.endLine - prev.endLine;
			merged[merged.length - 1] = { startLine: prev.startLine, endLine: win.endLine };
		}
	}
	return { merged, covered };
}

function projectionLineWindows(state: EditorState, syntaxItems: readonly ListItemSyntax[]): readonly LineWindow[] | undefined {
	if (syntaxItems.length === 0) return [];
	const totalLines = state.doc.lines;
	if (totalLines <= 64) return undefined;
	const raw = syntaxItems.map(item => itemLineWindow(state, item, totalLines));
	raw.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
	const { merged, covered } = mergeLineWindows(raw);
	return covered < totalLines * 0.7 ? merged : undefined;
}

function buildSourceAnalysis(
	state: EditorState,
	syntaxItems: readonly ListItemSyntax[],
	windows?: readonly LineWindow[],
): SourceAnalysis {
	const source = snapshotFor(state);
	if (syntaxItems.length === 0 && windows && windows.length === 0) {
		return {
			source,
			lines: [],
			items: [],
			blankRuns: [],
			blankRunsByOwner: new Map(),
			blankRowEditable: new Map(),
			precedesListItem: new Set(),
			closesNestedList: new Set(),
		};
	}
	const lines = analyzeLines(state, source, windows);
	const { parents, owners, depths } = containmentIndexes(syntaxItems, lines);
	const items = syntaxItems.map((syntax, index): AnalyzedItem => {
		const line = containingLine(lines, syntax.markerLine.from);
		return {
			block: blockFor(syntax, line),
			depth: depths[index]!,
			line,
			parentIndex: parents[index]!,
			syntax,
		};
	});
	const normalizedLines = lines.map((line, index) => {
		const ownerIndex = owners[index]!;
		const owner = ownerIndex === null ? null : items[ownerIndex]!;
		return owner && owner.line.from !== line.from
			? { ...line, indentText: containerIndent(line, owner) }
			: line;
	});
	const normalized = { items, lines: normalizedLines, source };
	const blankRuns = sourceListBlankRuns(normalized);
	return {...normalized, blankRuns, ...blankRunIndexes(blankRuns), ...whitespaceIndexes(normalizedLines, items)};
}

export function analyzeSource(
	state: EditorState,
	syntaxItems: readonly ListItemSyntax[],
): SourceAnalysis {
	return buildSourceAnalysis(state, syntaxItems);
}

export function analyzeSourceForProjection(
	state: EditorState,
	syntaxItems: readonly ListItemSyntax[],
): SourceAnalysis {
	return buildSourceAnalysis(state, syntaxItems, projectionLineWindows(state, syntaxItems));
}

export function itemAtPosition(
	analysis: Pick<SourceAnalysis, 'items'>,
	position: number,
): AnalyzedItem | null {
	const candidates = analysis.items
		.filter((item) => item.block.item.from <= position && position <= item.block.item.to)
		.sort((left, right) =>
			(left.block.item.to - left.block.item.from) - (right.block.item.to - right.block.item.from));
	return candidates[0] ?? null;
}

export function isOnlyBoundaryWhitespace(text: string): boolean {
	return /^[\n \t\u200b]*$/u.test(text);
}

export function isOnlyIndentation(text: string): boolean {
	return /^[ \t\u200b]*$/u.test(text);
}
