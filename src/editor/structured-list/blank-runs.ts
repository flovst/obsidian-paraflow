import type { ParagraphPhysicalRow } from '../paragraph/model.js';
import type { ProjectionOwnedLine, SourceRange } from './model.js';
import type { AnalyzedItem, SourceAnalysis, SourceLine } from './context-analysis.js';

interface BlankRunOwner {
	readonly item: SourceRange;
	readonly prefix: SourceRange;
	readonly ownedLines: readonly ProjectionOwnedLine[];
	readonly blankRuns?: readonly ListBlankRun[];
}

export interface ListBlankRun {
	readonly range: SourceRange;
	readonly rows: readonly ParagraphPhysicalRow[];
	readonly editableBodies: readonly SourceRange[];
	readonly transparentRanges: readonly SourceRange[];
}

function staticRowKind(count: number, index: number): ParagraphPhysicalRow['kind'] {
	return count % 2 === 0 && index === count - 1 ? 'folded' : index % 2 === 0 ? 'gap-head' : 'editable';
}

function exitSideRows(lines: readonly ProjectionOwnedLine[], rows: ParagraphPhysicalRow[], from: number, to: number, separators: ReadonlySet<number>, count: number): void {
	let authored = 0;
	for (let at = from; at < to; at++) {
		const position = lines[at]!.range.from;
		rows[at] = {at:position,kind:separators.has(position) ? 'folded' : staticRowKind(count,authored++)};
	}
}

function projectExitRows(
	lines: readonly ProjectionOwnedLine[], rows: ParagraphPhysicalRow[],
	created: ReadonlySet<number>, separators: ReadonlySet<number>,
): void {
	for (let index = 0; index < lines.length; index++) {
		const gaps = lines[index]!.listExitGaps;
		if (!gaps) continue;
		// Each authored side keeps its own gap/body alternation. Inserted separators fold.
		let from = index;
		while (from > 0 && !created.has(lines[from - 1]!.range.from)) from--;
		exitSideRows(lines,rows,from,index,separators,gaps.before);
		let to = index + 1;
		while (to < lines.length && !created.has(lines[to]!.range.from)) to++;
		exitSideRows(lines,rows,index+1,to,separators,gaps.after);
	}
}

function runFor(
	lines: readonly ProjectionOwnedLine[],
	created: ReadonlySet<number> = new Set(),
	separators: ReadonlySet<number> = new Set(),
	end = lines.at(-1)!.range.to + 1,
): ListBlankRun {
	const first = lines[0]!;
	const staticCount = lines.filter(({range}) => !created.has(range.from) && !separators.has(range.from)).length;
	let staticIndex = 0;
	const rows = lines.map(({range: {from: at}}): ParagraphPhysicalRow => {
		if (created.has(at)) return {at, kind: 'editable'};
		if (separators.has(at)) return {at, kind: 'folded'};
		return {at, kind: staticRowKind(staticCount, staticIndex++)};
	});
	projectExitRows(lines, rows, created, separators);
	const editableBodies = lines.filter((_,index)=>rows[index]!.kind==='editable')
		.map(line=>({from:line.prefix.to,to:line.range.to}));
	const transparentRanges: SourceRange[] = [];
	let from = first.range.from - 1;
	for (const body of editableBodies) {
		transparentRanges.push({ from, to: body.from });
		from = body.to;
	}
	transparentRanges.push({ from, to: end });
	return {
		range: { from: first.range.from - 1, to: end },
		rows,
		editableBodies, transparentRanges,
	};
}

/** Source-backed list whitespace uses the same gap/body rhythm as ordinary paragraphs. */
export function listBlankRuns(entries: readonly BlankRunOwner[]): readonly ListBlankRun[] {
	return entries.flatMap(entry => {
		if (entry.blankRuns) return entry.blankRuns;
		const groups: ProjectionOwnedLine[][] = [];
		for (const line of entry.ownedLines.filter(line => line.kind === 'blank')) {
			const group = groups.at(-1);
			if (group?.at(-1)!.range.to === line.range.from - 1) group.push(line);
			else groups.push([line]);
		}
		return groups.filter(group => {
			const first = group[0]!, last = group.at(-1)!;
			return first.range.from > 0 && (entry.item.to > last.range.to ||
				entries.some(next => next.prefix.from === last.range.to + 1));
		}).map(lines => runFor(lines));
	});
}

/** Sweep physical rows in order; the heap retains the stable depth/end owner ranking. */
function blankOwnerIndex(items: readonly AnalyzedItem[]) {
	const candidates = items.map((item, index) => ({
		item, index, from: item.line.from, to: item.block.item.to, depth: item.depth,
	})).sort((left, right) => left.from - right.from || left.index - right.index);
	const markerStarts = new Set(candidates.map(candidate => candidate.from));
	type Candidate = typeof candidates[number];
	const preferred = (left: Candidate, right: Candidate): boolean =>
		left.depth > right.depth || left.depth === right.depth &&
		(left.to < right.to || left.to === right.to && left.index < right.index);
	const active: Candidate[] = [];
	const admit = (candidate: Candidate): void => {
		let at = active.length;
		active.push(candidate);
		while (at > 0) {
			const parent = (at - 1) >>> 1;
			if (!preferred(candidate, active[parent]!)) break;
			active[at] = active[parent]!;
			at = parent;
		}
		active[at] = candidate;
	};
	const remove = (): void => {
		const last = active.pop()!;
		if (!active.length) return;
		let at = 0;
		while (at * 2 + 1 < active.length) {
			let child = at * 2 + 1;
			if (child + 1 < active.length && preferred(active[child + 1]!, active[child]!)) child++;
			if (!preferred(active[child]!, last)) break;
			active[at] = active[child]!;
			at = child;
		}
		active[at] = last;
	};
	let cursor = 0;
	const ownerAt = (from: number): Candidate | undefined => {
		while (cursor < candidates.length && candidates[cursor]!.from < from) admit(candidates[cursor++]!);
		while (active.length && active[0]!.to <= from) remove();
		return active[0];
	};
	const ownerFor = (lines: readonly SourceLine[]): { selected: Candidate; enclosingTo: number } | undefined => {
		let selected: Candidate | undefined;
		let enclosingTo = -1;
		for (const line of lines) {
			const candidate = ownerAt(line.from);
			if (!candidate) continue;
			if (candidate.to > enclosingTo) enclosingTo = candidate.to;
			if (!selected || preferred(candidate, selected)) selected = candidate;
		}
		return selected ? { selected, enclosingTo } : undefined;
	};
	return { markerStarts, ownerFor };
}

function isBlankRow(line: SourceLine): boolean {
	return line.whitespaceKind !== null && !line.codeLeaf && !line.mathLeaf && !line.text.includes('\u200b');
}

type BlankOwner = NonNullable<ReturnType<ReturnType<typeof blankOwnerIndex>['ownerFor']>>;

function recordExitSeparators(
	lines: readonly SourceLine[],
	items: readonly AnalyzedItem[],
	separators: Set<number>,
	separatorOwners: Map<number, BlankOwner>,
): void {
	let exitOwnerFor: ReturnType<typeof blankOwnerIndex>['ownerFor'] | undefined;
	for (const line of lines) {
		// Typing can take the owning body out of the blank run while its separators remain.
		if (!line.listExitGaps) continue;
		exitOwnerFor ??= blankOwnerIndex(items).ownerFor;
		const owner = exitOwnerFor([line]);
		for (const at of line.listExitGaps.separators) {
			separators.add(at);
			if (owner) separatorOwners.set(at, owner);
		}
	}
}

function resolveGroupOwner(
	lines: readonly SourceLine[],
	ownerFor: ReturnType<typeof blankOwnerIndex>['ownerFor'],
	separatorOwners: ReadonlyMap<number, BlankOwner>,
): BlankOwner | undefined {
	const direct = ownerFor(lines);
	if (direct || separatorOwners.size === 0) return direct;
	for (const line of lines) {
		const fallback = separatorOwners.get(line.from);
		if (fallback) return fallback;
	}
	return undefined;
}

function isRetainedSeparator(line: SourceLine, separators: ReadonlySet<number>): boolean {
	return separators.has(line.from) && line.indentText.length > 0;
}

function trimOwnedGroup(
	lines: readonly SourceLine[],
	enclosingTo: number,
	markerStarts: ReadonlySet<number>,
	separators: ReadonlySet<number>,
): readonly SourceLine[] {
	const last = lines.at(-1)!;
	if (last.to <= enclosingTo || markerStarts.has(last.to + 1)) return lines;
	let end = lines.length;
	while (end > 0 && lines[end - 1]!.to > enclosingTo && !isRetainedSeparator(lines[end - 1]!, separators)) end--;
	return end === lines.length ? lines : lines.slice(0, end);
}

function hasExitCompanion(lines: readonly SourceLine[], separators: ReadonlySet<number>): boolean {
	return lines.some(line => line.listExitGaps !== undefined || separators.has(line.from));
}

function admitsTerminalGroup(
	lines: readonly SourceLine[],
	boundaryTo: number,
	sourceLength: number,
	markerStarts: ReadonlySet<number>,
	separators: ReadonlySet<number>,
	hasExit: boolean,
): boolean {
	const last = lines.at(-1)!;
	if (boundaryTo > last.to || markerStarts.has(last.to + 1)) return true;
	if (hasExit && isRetainedSeparator(last, separators)) return true;
	return boundaryTo === last.to && (last.newlineTo < sourceLength || hasExit);
}

function trimTrailingEofSuffix(
	lines: readonly SourceLine[],
	sourceLength: number,
	separators: ReadonlySet<number>,
): readonly SourceLine[] {
	if (!lines.length || lines.at(-1)!.newlineTo < sourceLength) return lines;
	let end = lines.length;
	while (end > 0 && !lines[end - 1]!.createdEmptyBody && !separators.has(lines[end - 1]!.from)) end--;
	return end === lines.length ? lines : lines.slice(0, end);
}

function leadingExitBudget(
	lines: readonly SourceLine[],
	separators: ReadonlySet<number>,
): { readonly limit: number; readonly budget: number } {
	const exitIndex = lines.findIndex(line => line.listExitGaps !== undefined);
	if (exitIndex >= 0) return { limit: exitIndex, budget: lines[exitIndex]!.listExitGaps!.before };
	return { limit: lines.findIndex(line => separators.has(line.from)), budget: 0 };
}

function trimLeadingNonExitRows(
	lines: readonly SourceLine[],
	separators: ReadonlySet<number>,
): readonly SourceLine[] {
	let { limit: start, budget } = leadingExitBudget(lines, separators);
	if (start <= 0) return lines;
	for (let index = start - 1; index >= 0; index--) {
		const line = lines[index]!;
		if (line.createdEmptyBody) return lines;
		if (!separators.has(line.from) && budget-- <= 0) break;
		start = index;
	}
	return start === 0 ? lines : lines.slice(start);
}

function trimExitGroupLines(
	rawLines: readonly SourceLine[],
	boundaryTo: number,
	sourceLength: number,
	markerStarts: ReadonlySet<number>,
	separators: ReadonlySet<number>,
): readonly SourceLine[] {
	const owned = trimOwnedGroup(rawLines, boundaryTo, markerStarts, separators);
	const withoutEof = trimTrailingEofSuffix(owned, sourceLength, separators);
	return trimLeadingNonExitRows(withoutEof, separators);
}

function selectGroupLines(
	rawLines: readonly SourceLine[],
	sourceLength: number,
	markerStarts: ReadonlySet<number>,
	resolved: BlankOwner,
	separators: ReadonlySet<number>,
): readonly SourceLine[] | null {
	const trimmed = hasExitCompanion(rawLines, separators)
		? trimExitGroupLines(rawLines, resolved.enclosingTo, sourceLength, markerStarts, separators)
		: null;
	const hasExit = trimmed !== null && hasExitCompanion(trimmed, separators);
	const lines = hasExit ? trimmed : rawLines;
	const boundaryTo = hasExit ? resolved.enclosingTo : resolved.selected.to;
	if (!lines.length || lines.every(line => line.createdEmptyBody)) return null;
	return admitsTerminalGroup(lines, boundaryTo, sourceLength, markerStarts, separators, hasExit) ? lines : null;
}

function projectBlankGroup(
	rawLines: readonly SourceLine[],
	sourceLength: number,
	markerStarts: ReadonlySet<number>,
	ownerFor: ReturnType<typeof blankOwnerIndex>['ownerFor'],
	separators: ReadonlySet<number>,
	separatorOwners: ReadonlyMap<number, BlankOwner>,
): readonly { ownerFrom: number; run: ListBlankRun }[] {
	const resolved = resolveGroupOwner(rawLines, ownerFor, separatorOwners);
	if (!resolved || rawLines[0]!.from === 0) return [];
	const lines = selectGroupLines(rawLines, sourceLength, markerStarts, resolved, separators);
	if (!lines) return [];
	const owner = resolved.selected.item;
	const created = new Set(lines.filter(line => line.createdEmptyBody).map(line => line.from));
	return [{ ownerFrom: owner.line.from, run: runFor(lines.map(line => ({
		listExitGaps: line.listExitGaps,
		depth: owner.depth, kind: 'blank', ownerKind: owner.block.prefix.kind,
		prefix: { from: line.from, to: line.from + line.indentText.length },
		range: { from: line.from, to: line.to }, rendering: owner.depth < 6 ? 'projected' : 'native-depth',
	})), created, separators, lines.at(-1)!.newlineTo) }];
}

/** Complete physical runs may end one bare row beyond the syntax item's last token. */
export function sourceListBlankRuns(analysis: Pick<SourceAnalysis, 'items' | 'lines' | 'source'>): readonly { ownerFrom: number; run: ListBlankRun }[] {
	const { markerStarts, ownerFor } = blankOwnerIndex(analysis.items);
	const groups: SourceLine[][] = [];
	const separators = new Set<number>();
	const separatorOwners = new Map<number, BlankOwner>();
	recordExitSeparators(analysis.lines, analysis.items, separators, separatorOwners);
	for (const line of analysis.lines) {
		if (!isBlankRow(line)) continue;
		const group = groups.at(-1);
		if (group?.at(-1)!.to === line.from - 1) group.push(line);
		else groups.push([line]);
	}
	return groups.flatMap(lines => projectBlankGroup(
		lines, analysis.source.length, markerStarts, ownerFor, separators, separatorOwners,
	));
}

export function mapListBlankRuns(runs: readonly ListBlankRun[], position: (at:number)=>number, rowPosition=position): readonly ListBlankRun[] {
	const range=(value:SourceRange)=>({from:position(value.from),to:position(value.to)});
	return runs.map(run=>({range:range(run.range),rows:run.rows.map(row=>({...row,at:rowPosition(row.at)})),
		editableBodies:run.editableBodies.map(range),transparentRanges:run.transparentRanges.map(range)}));
}
