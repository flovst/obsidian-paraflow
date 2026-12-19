import { MapMode, StateField, type EditorState, type Line, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { codeDraft } from '../code-blocks/draft-state.js';
import { quoteDraftMasks } from '../callout/quote-draft.js';
import { listPrefixAt, sourceListTree } from './syntax.js';
import { hasListGroupBoundary, listGroupBoundary } from './group-boundary.js';

interface ListSpacingData {
	readonly rows: ReadonlySet<number>;
	readonly compact: readonly number[];
	readonly edges: ReadonlySet<number>;
}

const cache = new WeakMap<Text, ListSpacingData>();
const compactEdge = Decoration.line({ class: 'paraflow-list-compact-edge' });
const siblingGapLine = Decoration.line({ attributes: { 'data-paraflow-list-sibling-gap': '' } });
const pendingMarkerLine = Decoration.line({ class: 'paraflow-list-pending-marker' });

function projectedGroupBoundary(state: EditorState, gaps: readonly number[], item: SyntaxNode): boolean {
	if (gaps.length < 2) return false;
	let depth = 0;
	for (let parent = item.parent; parent; parent = parent.parent) if (parent.name === 'Blockquote') depth++;
	// Quote markers are container structure, not indentation in the projected list.
	const projected = '\n' + gaps.map(at => {
		let text = state.doc.lineAt(at).text;
		for (let index = 0; index < depth; index++) text = text.replace(/^[ \t]*>[ \t]?/u, '');
		return text;
	}).join('\n') + '\n';
	return hasListGroupBoundary(projected, 0, projected.length);
}

function trailingGapRows(state: EditorState, from: number, to: number): readonly number[] {
	const gaps: number[] = [];
	for (let number = state.doc.lineAt(to).number - 1; number > state.doc.lineAt(from).number; number--) {
		const line = state.doc.line(number);
		if (!/^(?:\s*>)*\s*$/u.test(line.text)) break;
		gaps.unshift(line.from);
		if (gaps.length > 2) return [];
	}
	return gaps;
}

// The host reports a marker awaiting its separating space as plain text.
// Reserve only its list-facing edge, leaving external paragraph spacing intact.
function adjacentEdges(state: EditorState, items: SyntaxNode[]): Set<number> {
	const edges = new Set<number>();
	const { doc } = state;
	for (const item of items) {
		const first = doc.lineAt(item.from).number;
		for (const side of [-1, 1]) {
			const n = first + side * 2;
			if (n < 1 || n > doc.lines) continue;
			const gap = doc.line(first + side);
			if (!/^(?:\s*>)*\s*$/u.test(gap.text)) continue;
			if (compactMarker(state, n) && sameMarker(doc.line(first), doc.line(n))) edges.add(gap.from);
		}
	}
	return edges;
}

function sameMarker(a: Line, b: Line): boolean {
	const marker = (line: Line) => /^([ \t>]*)\d*([-+*.)])/u.exec(line.text);
	const left = marker(a), right = marker(b);
	return left?.[1] !== right?.[1] || left?.[2] === right?.[2];
}

/** Adjacent marker rows in one list tree share its rhythm across nesting levels. */
function listSpacing(state: EditorState): ListSpacingData {
	const cached = cache.get(state.doc);
	if (cached) return cached;
	const rows = new Set<number>();
	const items: SyntaxNode[] = [];
	sourceListTree(state).iterate({ enter(node) {
		if (node.name === 'ListItem') items.push(node.node);
	} });
	const listRoot = (item: SyntaxNode): number => {
		let root = item.parent!;
		for (let parent = root.parent; parent; parent = parent.parent) {
			if (parent.name === 'BulletList' || parent.name === 'OrderedList') root = parent;
		}
		return root.from;
	};
	const edges = adjacentEdges(state, items);
	for (let index = 1; index < items.length; index++) {
		const previous = items[index - 1]!, next = items[index]!;
		if (listRoot(previous) !== listRoot(next)) continue;
		const gaps = trailingGapRows(state, previous.from, next.from);
		if (!gaps.length) continue;
		const separated = state.doc.lineAt(gaps[0]!).number !== state.doc.lineAt(previous.from).number + 1 ||
			listGroupBoundary(state.doc, previous.from, next.from) !== null || projectedGroupBoundary(state, gaps, previous);
		gaps.forEach(at => (separated ? edges : rows).add(at));
	}
	const compact = items.map(item => state.doc.lineAt(item.from).number + 1)
		.filter(n => n <= state.doc.lines && compactMarker(state, n))
		.map(n => state.doc.line(n).from);
	const spacing = { rows, compact, edges };
	cache.set(state.doc, spacing);
	return spacing;
}

export function listSiblingGapRows(state: EditorState): ReadonlySet<number> {
	return listSpacing(state).rows;
}

// A compact item has no separator row. A prefix touching its text is still
// a literal continuation, so only reserve the adjoining item padding.
function compactMarker(state: EditorState, number: number): boolean {
	const line = state.doc.line(number);
	const match = /^((?:[ \t]*>[ \t]?)*[ \t]*)(?:[-+*]|\d{1,9}[.)])(?=\S)/u.exec(line.text);
	if (!match || /^(?:[+-]\d+(?:\.\d+)?$|\d+\.\d)/u.test(line.text.slice(match[1]!.length))) return false;
	return sourceListTree(state).resolveInner(line.from + match[1]!.length, 1).name === 'Paragraph';
}

const gapSensitiveChars = /[\n`~$<>]/u;
const quoteBlankPattern = /^(?:\s*>)*\s*$/u;
const markerCandidatePattern = /^((?:[ \t]*>[ \t]?)*[ \t]*)(?:[-+*]|\d{1,9}[.)])/u;
const blockOpenerLinePattern = /^[ \t]*(?:`{3,}|~{3,}|\$\$|<|---|\*\*\*|___|=+|-+)/u;

function lineListPrefixEnd(line: Line): number | null {
	const match = /^((?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)/u.exec(line.text);
	return match ? line.from + match[1]!.length : null;
}

function preservesListPrefixEdit(
	oldLine: Line,
	newLine: Line,
	fromA: number,
	oldPrefixEnd: number | null,
	newPrefixEnd: number | null,
): boolean {
	if (oldPrefixEnd === null || newPrefixEnd === null || fromA < oldPrefixEnd) return false;
	return oldLine.text.slice(0, oldPrefixEnd - oldLine.from) === newLine.text.slice(0, newPrefixEnd - newLine.from);
}

function preservesNonListLineEdit(oldLine: Line, newLine: Line, fromA: number): boolean {
	if (markerCandidatePattern.test(oldLine.text) || markerCandidatePattern.test(newLine.text)) return false;
	const oldIndent = /^[ \t>]*/u.exec(oldLine.text)![0];
	const newIndent = /^[ \t>]*/u.exec(newLine.text)![0];
	if (fromA <= oldLine.from + oldIndent.length || oldIndent !== newIndent) return false;
	return !blockOpenerLinePattern.test(oldLine.text) && !blockOpenerLinePattern.test(newLine.text);
}

function hasGapSensitiveText(tr: Transaction, fromA: number, toA: number, insertedText: string): boolean {
	if (gapSensitiveChars.test(insertedText)) return true;
	return fromA < toA && gapSensitiveChars.test(tr.startState.doc.sliceString(fromA, toA));
}

function isSafeSingleLineBounds(oldLine: Line, newLine: Line, toA: number, toB: number): boolean {
	if (toA > oldLine.to || toB > newLine.to) return false;
	return !quoteBlankPattern.test(oldLine.text) && !quoteBlankPattern.test(newLine.text);
}

function isSafeSingleLineGapChange(
	tr: Transaction,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
	insertedText: string,
): boolean {
	if (hasGapSensitiveText(tr, fromA, toA, insertedText)) return false;
	const oldLine = tr.startState.doc.lineAt(fromA), newLine = tr.newDoc.lineAt(fromB);
	if (!isSafeSingleLineBounds(oldLine, newLine, toA, toB)) return false;
	const oldPrefixEnd = lineListPrefixEnd(oldLine), newPrefixEnd = lineListPrefixEnd(newLine);
	if (oldPrefixEnd !== null || newPrefixEnd !== null) {
		return preservesListPrefixEdit(oldLine, newLine, fromA, oldPrefixEnd, newPrefixEnd);
	}
	return preservesNonListLineEdit(oldLine, newLine, fromA);
}

function canMapSiblingGapDecorations(tr: Transaction): boolean {
	if (tr.reconfigured) return false;
	if (tr.startState.facet(codeDraft) !== tr.state.facet(codeDraft)) return false;
	if (tr.startState.facet(quoteDraftMasks) !== tr.state.facet(quoteDraftMasks)) return false;
	let safe = true;
	tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (safe && !isSafeSingleLineGapChange(tr, fromA, toA, fromB, toB, inserted.toString())) {
			safe = false;
		}
	});
	return safe;
}

function buildSiblingGapDecorations(state: EditorState): DecorationSet {
	const { rows, compact, edges } = listSpacing(state);
	return Decoration.set([
		...[...edges].map(at => compactEdge.range(at)),
		...[...rows].map(at => siblingGapLine.range(at)),
		...compact.map(at => pendingMarkerLine.range(at)),
	], true);
}

function propagateListSpacing(tr: Transaction): void {
	if (cache.has(tr.newDoc)) return;
	const prev = cache.get(tr.startState.doc);
	if (!prev) return;
	if (prev.rows.size === 0 && prev.compact.length === 0 && prev.edges.size === 0) {
		cache.set(tr.newDoc, prev);
		return;
	}
	let firstChange = Infinity;
	tr.changes.iterChangedRanges(fromA => { if (fromA < firstChange) firstChange = fromA; });
	const mapPos = (at: number) => at < firstChange ? at : tr.changes.mapPos(at, 1);
	cache.set(tr.newDoc, {
		rows: new Set([...prev.rows].map(mapPos)),
		compact: prev.compact.map(mapPos),
		edges: new Set([...prev.edges].map(mapPos)),
	});
}

const siblingGaps = StateField.define<DecorationSet>({
	create: buildSiblingGapDecorations,
	update(decorations, tr) {
		if (!tr.docChanged) return decorations;
		if (canMapSiblingGapDecorations(tr)) {
			propagateListSpacing(tr);
			return decorations.map(tr.changes);
		}
		return buildSiblingGapDecorations(tr.state);
	},
	provide: field => EditorView.decorations.from(field),
});

// Obsidian's prefix-only Backspace can turn a marker row into a lazy continuation.
// Keep the compact edges of that row without changing ordinary soft breaks.
const noRemovedMarkers: readonly number[] = [];
const removedMarkers = StateField.define<readonly number[]>({
	create: () => noRemovedMarkers,
	update(rows, tr) {
		if (!tr.docChanged) return rows;
		const doc = tr.newDoc;
		const next = new Set<number>();
		for (const previous of rows) {
			const at = tr.changes.mapPos(previous, -1, MapMode.TrackDel);
			if (at === null) continue;
			const line = doc.lineAt(at);
			const offset = line.text.search(/[^ \t>]/u);
			if (line.from === at && offset >= 0 && !listPrefixAt(tr.state, at + offset)) next.add(at);
		}
		tr.changes.iterChangedRanges((from, to, start, end) => {
			if (start !== end || from === to) return;
			const before = tr.startState.doc.lineAt(from);
			if (to >= before.to || !/^(?:[ \t]*>)*[ \t]*$/u.test(before.text.slice(0, from - before.from))) return;
			if (listPrefixAt(tr.startState, from)?.full.to !== to) return;
			next.add(doc.lineAt(start).from);
		});
		return next.size ? [...next] : noRemovedMarkers;
	},
});

function startsList(state: EditorState, line: Line): boolean {
	const offset = line.text.search(/[^ \t>]/u);
	return offset >= 0 && sourceListTree(state).resolveInner(line.from + offset, 1).name === 'ListMark';
}
function neighborEdge(state: EditorState, line: Line, side: number) {
	const { doc } = state;
	const n = line.number + side;
	if (n < 1 || n > doc.lines) return null;
	const gap = doc.line(n);
	const separated = quoteBlankPattern.test(gap.text);
	const index = separated ? n + side : n;
	if (index < 1 || index > doc.lines) return null;
	const neighbor = doc.line(index);
	if (!startsList(state, neighbor)) return null;
	return { separated, from: separated ? gap.from : Math.min(neighbor.from, line.from) };
}
function appendLineMarkerEdges(
	state: EditorState,
	line: Line,
	ranges: ReturnType<Decoration['range']>[],
): void {
	const before = neighborEdge(state, line, -1), after = neighborEdge(state, line, 1);
	if (before && (!before.separated || after)) ranges.push(compactEdge.range(before.from));
	if (after && (!after.separated || before)) ranges.push(compactEdge.range(after.from));
}

const markerEdges = EditorView.decorations.compute([removedMarkers], state => {
	const removed = state.field(removedMarkers);
	if (removed.length === 0) return Decoration.none;
	const { doc } = state;
	const ranges: ReturnType<Decoration['range']>[] = [];
	for (const at of removed) appendLineMarkerEdges(state, doc.lineAt(at), ranges);
	return Decoration.set(ranges, true);
});

export const listSiblingGapProjection = [siblingGaps, removedMarkers, markerEdges];
