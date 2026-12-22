import type { EditorState, Text } from '@codemirror/state';
import { decorationsFor, projectionEntries, taskDecorationsFor, type ProjectionEntry } from '../structured-list/projection.js';
import { Decoration, type DecorationSet } from '@codemirror/view';
import type { SourceRange } from '../structured-list/model.js';
import { quoteContainerDelta, quoteContainers, type CalloutCard } from './presentation-model.js';
import { getCalloutLineage, projectQuoteContent, quotePrefix } from './projection.js';
import { containerBodyContext, sameContainerBody } from './source-context.js';
import { discoverMath } from '../math/syntax.js';
import { mapListBlankRuns, type ListBlankRun } from '../structured-list/blank-runs.js';

interface ListContext {
	readonly byCard: Map<CalloutCard, readonly ProjectionEntry[]>;
	displayMath?: readonly SourceRange[];
	allEntries?: readonly ProjectionEntry[];
}
const cache = new WeakMap<EditorState, ListContext>();
const sourceEntriesCache = new WeakMap<Text, { bodyCtx: ReturnType<typeof containerBodyContext>; allEntries: readonly ProjectionEntry[] }>();
const virtualEntriesCache = new WeakMap<EditorState, { nestedKey: string; entries: readonly ProjectionEntry[] }>();

export function bodyListEntries(state: EditorState, excluded?: ReadonlySet<number>): readonly ProjectionEntry[] {
	const nestedKey = excluded ? [...excluded].join(',') : '';
	const cached = virtualEntriesCache.get(state);
	if (cached?.nestedKey === nestedKey) return cached.entries;
	const entries = projectionEntries(state, undefined, excluded ? lineFrom => !excluded.has(lineFrom) : undefined);
	virtualEntriesCache.set(state, { nestedKey, entries });
	return entries;
}

function shiftRange(range: SourceRange, delta: number): SourceRange {
	return delta === 0 ? range : { from: range.from + delta, to: range.to + delta };
}

function shiftProjectionEntry(entry: ProjectionEntry, delta: number): ProjectionEntry {
	if (delta === 0) return entry;
	return {
		...entry,
		blankRuns: entry.blankRuns && mapListBlankRuns(entry.blankRuns, at => at + delta),
		item: shiftRange(entry.item, delta),
		prefix: shiftRange(entry.prefix, delta),
		replacement: shiftRange(entry.replacement, delta),
		collapsedSeparator: entry.collapsedSeparator ? shiftRange(entry.collapsedSeparator, delta) : null,
		taskToken: entry.taskToken ? shiftRange(entry.taskToken, delta) : null,
		ownedLines: entry.ownedLines.map(line => ({
			...line,
			range: shiftRange(line.range, delta),
			prefix: shiftRange(line.prefix, delta),
			...(line.listExitGaps ? { listExitGaps: { ...line.listExitGaps, separators: line.listExitGaps.separators.map(at => at + delta) } } : {}),
		})),
	};
}

function extendTerminalBlankRun(run: ListBlankRun, cardTo: number, docLength: number): ListBlankRun {
	if (cardTo >= docLength || run.range.to !== cardTo || run.rows.at(-1)?.kind === 'editable') return run;
	const nextTo = cardTo + 1;
	return {
		...run,
		range: { from: run.range.from, to: nextTo },
		transparentRanges: run.transparentRanges.map(gap =>
			gap.from < gap.to && gap.to === cardTo ? { from: gap.from, to: nextTo } : gap),
	};
}

function entriesForCard(state: EditorState, card: CalloutCard, context: ListContext): readonly ProjectionEntry[] {
	const first = card.kind === 'callout' ? card.headerTo + 1 : card.from;
	const content = projectQuoteContent(state, first, card.to, card.depth);
	if (!content) return [];
	let entries = content.outline?.entries;
	if (!entries) {
		let nestedLines: Set<number> | undefined;
		for (const line of content.lines) {
			if (quotePrefix(state.doc.lineAt(line.from).text, card.depth + 1) !== null) {
				(nestedLines ??= new Set()).add(line.virtualFrom);
			}
		}
		entries = bodyListEntries(content.state, nestedLines);
	}
	if (!entries.length) return [];
	const mapRange = (range: SourceRange): SourceRange => ({ from: content.toSource(range.from), to: content.toSource(range.to) });
	const physicalRange = (range: SourceRange): SourceRange => ({ ...mapRange(range), from: state.doc.lineAt(content.toSource(range.from)).from });
	const ownedLineStarts = new Set([
		...entries.map(entry => state.doc.lineAt(content.toSource(entry.prefix.from)).from),
		...entries.flatMap(entry => entry.ownedLines.map(line => state.doc.lineAt(content.toSource(line.range.from)).from)),
	]);
	const mapBlankEndpoint = (at: number): number => {
		const sourceAt = content.toSource(at);
		if (at < content.state.doc.length && content.state.doc.lineAt(at).from === at) {
			const lineFrom = state.doc.lineAt(sourceAt).from;
			if (ownedLineStarts.has(lineFrom)) return lineFrom;
		}
		return sourceAt;
	};
	// All cards in this state share one outer discovery and one line-boundary conversion.
	const math = context.displayMath ??= discoverMath(state).filter(expression => expression.display)
		.map(expression => ({ from: state.doc.lineAt(expression.from).from, to: expression.to }));
	const mathLine = (from: number) => math.some(expression => expression.from <= from && from < expression.to);
	return entries.map(entry => ({
		...entry,
		blankRuns: entry.blankRuns && mapListBlankRuns(entry.blankRuns,mapBlankEndpoint,at=>state.doc.lineAt(content.toSource(at)).from)
			.map(run => extendTerminalBlankRun(run, card.to, state.doc.length))
			.filter(run => !run.rows.some(row => mathLine(row.at))),
		item: physicalRange(entry.item),
		prefix: physicalRange(entry.prefix),
		replacement: mapRange(entry.replacement),
		collapsedSeparator: entry.collapsedSeparator ? mapRange(entry.collapsedSeparator) : null,
		taskToken: entry.taskToken ? mapRange(entry.taskToken) : null,
		ownedLines: entry.ownedLines.map(line => ({ ...line, range: physicalRange(line.range), prefix: physicalRange(line.prefix),
			...(line.listExitGaps ? {listExitGaps:{...line.listExitGaps,separators:line.listExitGaps.separators.map(at=>state.doc.lineAt(content.toSource(at)).from)}} : {}) }))
			.filter(line => !mathLine(line.range.from)),
	}));
}

export function calloutListEntries(state: EditorState, cards?: readonly CalloutCard[]): readonly ProjectionEntry[] {
	const allCards = quoteContainers(state);
	const isFullQuery = cards === undefined || cards === allCards;
	const targetCards = cards ?? allCards;
	if (targetCards.length === 0) return [];
	let context = cache.get(state);
	if (!context) {
		context = { byCard: new Map() };
		cache.set(state, context);
	}
	if (isFullQuery && context.allEntries) return context.allEntries;
	const bodyCtx = isFullQuery ? containerBodyContext(state) : undefined;
	if (isFullQuery && bodyCtx) {
		const shared = sourceEntriesCache.get(state.doc);
		if (shared && sameContainerBody(shared.bodyCtx, bodyCtx)) {
			context.allEntries = shared.allEntries;
			return shared.allEntries;
		}
		const lineage = getCalloutLineage(state.doc);
		const prevEntries = lineage
			? (cache.get(lineage.prevState)?.allEntries ?? sourceEntriesCache.get(lineage.prevDoc)?.allEntries)
			: undefined;
		if (lineage && prevEntries) {
			const deltaInfo = quoteContainerDelta(state);
			const shift = state.doc.length - lineage.prevDoc.length;
			let firstChange = Infinity;
			lineage.changes.iterChangedRanges(fromA => { if (fromA < firstChange) firstChange = fromA; });
			if (deltaInfo.kind === 'outside-shift') {
				const mapped = prevEntries.length === 0
					? prevEntries
					: prevEntries.map(e => e.item.to < firstChange ? e : shiftProjectionEntry(e, shift));
				context.allEntries = mapped;
				sourceEntriesCache.set(state.doc, { bodyCtx, allEntries: mapped });
				return mapped;
			}
			if (deltaInfo.kind === 'interior-body') {
				const oldDirtyFrom = deltaInfo.dirtyFrom;
				const oldDirtyTo = deltaInfo.dirtyTo - shift;
				const before: ProjectionEntry[] = [];
				const after: ProjectionEntry[] = [];
				for (const e of prevEntries) {
					if (e.item.to < oldDirtyFrom) before.push(e);
					else if (e.prefix.from > oldDirtyTo) after.push(shiftProjectionEntry(e, shift));
				}
				const ctx = context;
				const dirtyCards = allCards.filter(c => c.from >= deltaInfo.dirtyFrom && c.to <= deltaInfo.dirtyTo);
				const middle = dirtyCards.flatMap(card => {
					let entries = ctx.byCard.get(card);
					if (!entries) {
						entries = entriesForCard(state, card, ctx);
						ctx.byCard.set(card, entries);
					}
					return entries;
				});
				const combined = [...before, ...middle, ...after];
				context.allEntries = combined;
				sourceEntriesCache.set(state.doc, { bodyCtx, allEntries: combined });
				return combined;
			}
		}
	}
	const { byCard } = context;
	const computed = targetCards.flatMap(card => {
		let entries = byCard.get(card);
		if (!entries) {
			entries = entriesForCard(state, card, context);
			byCard.set(card, entries);
		}
		return entries;
	});
	if (isFullQuery && bodyCtx) {
		context.allEntries = computed;
		sourceEntriesCache.set(state.doc, { bodyCtx, allEntries: computed });
	}
	return computed;
}

/** Only container indentation is removed here; marker and task rendering are shared. */
export function calloutListDecorations(state: EditorState, entries: readonly ProjectionEntry[]): DecorationSet {
	const ranges = entries.flatMap(entry => {
		const source = state.doc.lineAt(entry.prefix.from);
		let depth = 0;
		while (quotePrefix(source.text, depth + 1) !== null) depth += 1;
		const indentFrom = entry.prefix.from + quotePrefix(source.text, depth)!.length;
		return [
			Decoration.line({ class: `HyperMD-list-line HyperMD-list-line-${entry.marker.depth + 1}${entry.taskToken ? ' HyperMD-task-line' : ''}`,
				attributes: { style: `--paraflow-list-depth:${entry.marker.depth}`,
					...(entry.taskToken ? { 'data-task': state.sliceDoc(entry.taskToken.from + 1, entry.taskToken.from + 2).toLowerCase() } : {}) } }).range(entry.prefix.from),
			...(indentFrom < entry.replacement.from ? [Decoration.replace({}).range(indentFrom, entry.replacement.from)] : []),
		];
	});
	for (const decorations of [decorationsFor(entries), taskDecorationsFor(state, entries)]) {
		decorations.between(0, state.doc.length, (from, to, decoration) => { ranges.push(decoration.range(from, to)); });
	}
	return Decoration.set(ranges, true);
}
