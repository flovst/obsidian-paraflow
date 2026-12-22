import { EditorSelection, EditorState, RangeSet, RangeValue, type Extension, type Text } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { getParagraphProjectionState } from '../paragraph/projection.js';
import { classifyCurrentSelectionMode, compositionStarted, compositionStateField, excludedSelectionModeForTransaction, recognizedNormalSelectionTransaction } from '../runtime/input-state.js';
import { createVisualNavigationAdapter, requireGoalXStore } from '../runtime/navigation-core.js';
import { quoteContainerDelta, quoteContainers, type CalloutCard } from './presentation-model.js';
import { getCalloutLineage, hasQuoteMarker, projectQuoteContent, quotePrefix } from './projection.js';
import { containerBodyContext, sameContainerBody } from './source-context.js';
import { calloutListEntries } from './list-presentation.js';
import { createParagraphEndpointIndex, paragraphGapTags } from '../paragraph/model.js';
import {emptyBodies} from '../runtime/empty-body-state.js';
import { discoverMath } from '../math/syntax.js';

export interface Gap { readonly from: number; readonly to: number; readonly before?: string; readonly after?: string; readonly edge?: 'leading' | 'trailing' }
interface VirtualGap { readonly from: number; readonly to: number; readonly before?: string; readonly after?: string; readonly leading?: boolean; readonly trailing?: boolean }
const cache = new WeakMap<EditorState, readonly Gap[]>();
const sourceGapCache = new WeakMap<Text, { context: ReturnType<typeof containerBodyContext>; gaps: readonly Gap[] }>();
const atomicCache = new WeakMap<EditorState, RangeSet<GapRange>>();
const virtualGapCache = new WeakMap<EditorState, readonly VirtualGap[]>();
class GapRange extends RangeValue {}
const atomic = new GapRange();
const noGaps: readonly Gap[] = [];

function virtualGapsForContent(virtualState: EditorState): readonly VirtualGap[] {
	const cached = virtualGapCache.get(virtualState);
	if (cached) return cached;
	const paragraph = getParagraphProjectionState(virtualState)!;
	const drafts = emptyBodies(virtualState);
	const endpoints = createParagraphEndpointIndex(paragraph.authority.blocks);
	const editableStart = paragraph.authority.runs.some(run => run.editableAnchors.includes(0));
	const list: VirtualGap[] = [];
	for (const run of paragraph.authority.runs) {
		if (!run.gaps.length) continue;
		const tags = paragraphGapTags(paragraph.authority.blocks, run, endpoints);
		for (const gap of run.gaps) {
			const leading = gap.from === 0 && !editableStart;
			const { before, after } = tags(gap.from);
			list.push({ from: gap.from, to: gap.to, before, after, ...(leading ? { leading: true } : {}) });
		}
	}
	// A single terminal separator folds; longer runs retain ordinary empty bodies.
	const tail = paragraph.authority.runs.find(run => run.kind === 'trailing' && !run.gaps.length);
	if (tail && !drafts.includes(tail.to)) {
		list.push({ from: tail.from, to: tail.to, trailing: true });
	}
	virtualGapCache.set(virtualState, list);
	return list;
}

export function calloutGapsForCards(state: EditorState, cards: readonly CalloutCard[]): readonly Gap[] {
	if (!cards.length) return noGaps;
	const gaps = new Map<number, Gap>();
	for (const card of cards) {
		const first = state.doc.lineAt(card.from).number + (card.kind === 'callout' ? 1 : 0);
		const last = state.doc.lineAt(card.to).number;
		if (first > last) continue;
		const line = state.doc.line(first);
		const prefix = quotePrefix(line.text, card.depth);
		if (prefix === null) continue;
		const projection = projectQuoteContent(state, line.from, state.doc.line(last).to, card.depth);
		if (!projection || projection.depth !== card.depth || projection.outline) continue;
		const vGaps = virtualGapsForContent(projection.state);
		if (!vGaps.length) continue;
		let listEntries: ReturnType<typeof calloutListEntries> | undefined;
		const contentBoundary = (position: number): number => {
			listEntries ??= calloutListEntries(state, [card]);
			return listEntries.find(entry => entry.prefix.from <= position && position < entry.prefix.to)?.prefix.to ?? position;
		};
		for (const vg of vGaps) {
			if (vg.trailing) {
				const from = projection.toSource(vg.from);
				gaps.set(from, { from, to: projection.toSource(vg.to), edge: 'trailing' });
			} else {
				const from = vg.leading ? (card.kind === 'callout' ? card.headerTo : line.from) : projection.toSource(vg.from);
				const end = projection.toSource(vg.to);
				gaps.set(from, {
					from,
					to: contentBoundary(end),
					...(vg.before !== undefined ? { before: vg.before } : {}),
					...(vg.after !== undefined ? { after: vg.after } : {}),
					...(vg.leading ? { edge: 'leading' as const } : {}),
				});
			}
		}
	}
	if (!gaps.size) return noGaps;
	const mathBodies = discoverMath(state).filter(math => math.display);
	// Retained formula source remains editable when an interior delimiter changes paragraph parsing.
	return [...gaps.values()].filter(gap => !mathBodies.some(math =>
		math.contentFrom <= gap.from && gap.to <= math.contentTo)).sort((a, b) => a.from - b.from);
}

/** Reuse paragraph ownership in the stripped body, then map both endpoints through quote prefixes. */
export function calloutGaps(state: EditorState): readonly Gap[] {
	const previous = cache.get(state);
	if (previous) return previous;
	if (!hasQuoteMarker(state.doc)) {
		cache.set(state, noGaps);
		return noGaps;
	}
	const context = containerBodyContext(state);
	const shared = sourceGapCache.get(state.doc);
	if (shared && sameContainerBody(shared.context, context)) {
		cache.set(state, shared.gaps);
		return shared.gaps;
	}
	const delta = quoteContainerDelta(state);
	if (delta.kind === 'outside-shift') {
		const lineage = getCalloutLineage(state.doc);
		const prevGaps = lineage
			? (cache.get(lineage.prevState) ?? sourceGapCache.get(lineage.prevDoc)?.gaps)
			: undefined;
		if (lineage && prevGaps) {
			if (prevGaps.length === 0) {
				cache.set(state, noGaps);
				sourceGapCache.set(state.doc, { context, gaps: noGaps });
				return noGaps;
			}
			let firstChange = Infinity;
			lineage.changes.iterChangedRanges(fromA => { if (fromA < firstChange) firstChange = fromA; });
			const mapped = prevGaps.map(g => g.to < firstChange ? g : {
				...g,
				from: lineage.changes.mapPos(g.from, 1),
				to: lineage.changes.mapPos(g.to, -1),
			});
			cache.set(state, mapped);
			sourceGapCache.set(state.doc, { context, gaps: mapped });
			return mapped;
		}
	}
	const result = calloutGapsForCards(state, quoteContainers(state));
	cache.set(state, result);
	sourceGapCache.set(state.doc, { context, gaps: result });
	return result;
}

export function moveAcrossCalloutGap(view: EditorView, forward: boolean): boolean {
	if (view.composing || view.state.field(compositionStateField, false) ||
		classifyCurrentSelectionMode(view.state) !== 'caret') return false;
	const current = view.state.selection.main;
	if (!quoteContainers(view.state).some(card => card.from <= current.head && current.head <= card.to)) return false;
	const gaps = calloutGaps(view.state);
	if (!gaps.length) return false;
	const visual = createVisualNavigationAdapter(view);
	const store = requireGoalXStore(view);
	const start = { position: current.head, assoc: current.assoc };
	const goalX = store.read() ?? current.goalColumn ?? visual.coordsAtPos(start)?.left;
	if (goalX === undefined) return false;
	const candidate = visual.moveVertically(start, forward, goalX);
	const from = Math.min(current.head, candidate.position), to = Math.max(current.head, candidate.position);
	const gap = gaps.find(gap => !gap.edge && from <= gap.from && gap.to <= to);
	const destination = forward ? gap?.after : gap?.before;
	const origin = forward ? gap?.before : gap?.after;
	// Code, math and other rich blocks retain their own entry and editing sessions.
	if ((destination !== 'p' && destination !== 'list-item') ||
		(origin !== 'p' && origin !== 'list-item')) return false;
	// Atomic gaps snap to a body edge; recover the original visual column on that row.
	const aligned = visual.alignGoalOnVisualLine!({ position: candidate.position, assoc: forward ? 1 : -1 }, goalX);
	view.dispatch({ selection: EditorSelection.cursor(aligned.position, aligned.assoc, undefined, goalX),
		userEvent: 'move.line', scrollIntoView: true });
	store.write(goalX);
	return true;
}

function calloutGapAtomicRanges(state: EditorState): RangeSet<GapRange> {
	let cached = atomicCache.get(state);
	if (!cached) {
		const gaps = calloutGaps(state);
		cached = gaps.length ? RangeSet.of(gaps.map(gap => atomic.range(gap.from, gap.to)), true) : RangeSet.empty;
		atomicCache.set(state, cached);
	}
	return cached;
}

function endpointMayTouchQuote(doc: Text, position: number): boolean {
	const line = doc.lineAt(Math.max(0, Math.min(position, doc.length)));
	if (line.text.includes('>')) return true;
	const minLine = Math.max(1, line.number - 16);
	for (let n = line.number - 1; n >= minLine; n--) {
		const prev = doc.line(n).text;
		if (prev.trim().length === 0) return false;
		if (prev.includes('>')) return true;
	}
	return line.number > 17 && doc.line(minLine).text.trim().length > 0;
}

export function createCalloutGapProtection(isActive: (view: EditorView) => boolean): Extension {
	const views = new Set<EditorView>();
	return [ViewPlugin.fromClass(class {
		constructor(readonly view: EditorView) { views.add(view); }
		destroy(): void { views.delete(this.view); }
	}), EditorView.atomicRanges.of(view => isActive(view)
		? calloutGapAtomicRanges(view.state) : RangeSet.empty),
	EditorState.transactionFilter.of(transaction => {
		if (!(recognizedNormalSelectionTransaction(transaction) || transaction.isUserEvent('move.character') || transaction.isUserEvent('move.line'))) return transaction;
		const owners = [...views].filter(view => view.state === transaction.startState);
		if (!owners.length || owners.some(view => !isActive(view) || view.composing) ||
			transaction.startState.field(compositionStateField, false) ||
			transaction.effects.some(effect => effect.is(compositionStarted)) ||
			transaction.newSelection.ranges.length !== 1) return transaction;
		const selection = transaction.newSelection.main;
		if (selection.from === 0 && selection.to === transaction.newDoc.length) return transaction;
		if (!hasQuoteMarker(transaction.newDoc)) return transaction;
		if (!endpointMayTouchQuote(transaction.newDoc, selection.head) &&
			(selection.empty || !endpointMayTouchQuote(transaction.newDoc, selection.anchor))) {
			return transaction;
		}
		if (excludedSelectionModeForTransaction(transaction) !== null) return transaction;
		const stateForLookup = !transaction.docChanged && transaction.effects.length === 0
			? transaction.startState
			: transaction.state;
		const cards = quoteContainers(stateForLookup);
		if (!cards.some(c => (c.from <= selection.anchor && selection.anchor <= c.to) || (c.from <= selection.head && selection.head <= c.to))) {
			return transaction;
		}
		const gaps = calloutGaps(stateForLookup);
		const normalize = (position: number, bias: -1 | 1): number => {
			const edge = gaps.find(gap => gap.edge === 'leading' ? gap.from <= position && position < gap.to :
				gap.edge === 'trailing' && gap.from < position && position <= gap.to);
			if (edge) return edge.edge === 'leading' ? edge.to : edge.from;
			const gap = gaps.find(gap => gap.from < position && position < gap.to);
			if (!gap) return position;
			if (selection.empty && transaction.isUserEvent('select.pointer')) return position - gap.from < gap.to - position ? gap.from : gap.to;
			return bias < 0 ? gap.from : gap.to;
		};
		const direction = selection.empty ? (selection.head < transaction.startState.selection.main.head ? -1 : 1) : selection.anchor < selection.head ? 1 : -1;
		const anchor = normalize(selection.anchor, direction);
		const head = selection.empty ? anchor : normalize(selection.head, direction === 1 ? -1 : 1);
		if (anchor === selection.anchor && head === selection.head) return transaction;
		return [transaction, { selection: EditorSelection.create([selection.empty
			? EditorSelection.cursor(head, direction, selection.bidiLevel ?? undefined, selection.goalColumn)
			: EditorSelection.range(anchor, head, selection.goalColumn, selection.bidiLevel ?? undefined)]), sequential: true }];
	})];
}
