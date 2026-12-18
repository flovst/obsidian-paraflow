import { LIST_LAYOUT_ROW_SELECTOR } from '../structured-list/layout-css.js';
import { createDetachedEl, createDetachedSvg } from '../../dom';
import { codeFolding, foldEffect, foldedRanges, unfoldEffect } from '@codemirror/language';
import { EditorSelection, EditorState, Prec, RangeSet, StateEffect, StateField, type ChangeDesc, type Extension, type Range as CMRange, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { calloutCards, quoteContainers, quoteContainerDelta, decodeCalloutBlock, calloutTitleBlock, calloutTitleFrom as titleFrom, type CalloutCard } from './presentation-model.js';
import { calloutLineageExtension, quotePrefix, recordCalloutLineage } from './projection.js';
import { mathQuotePrefix } from '../math/quote-prefix.js';
import { calloutGapsForCards, createCalloutGapProtection, type Gap } from './gaps.js';
import { containerLayout } from './container-layout.js';
import { ContainerRails as Rails, containerInset, containerPresentation, containerRailTails, containerSurfaceStyles } from './container-surface.js';
import { createCalloutNativeOwnership } from './native-ownership.js';
import { calloutHeadingBodyLines } from './heading-body.js';
import { containerHeadingBodyLines } from '../paragraph/heading-projection.js';
import { containerThematicBreaks } from '../paragraph/thematic-break-projection.js';
import { semanticBlockGapHeight } from '../paragraph/rhythm-css.js';
import { listBlockInset } from '../paragraph/list-block-geometry.js';
import { calloutThematicBreaks } from './thematic-breaks.js';
import { containerListProjections, getStructuredListProjectionState } from '../structured-list/projection.js';
import { calloutListDecorations, calloutListEntries } from './list-presentation.js';
import { containerPrefixClickTargets } from '../structured-list/mouse.js';
import { createRenderedSourceClickExtension, handoffRenderedSourceGesture, renderedSourceClickPosition } from '../runtime/rendered-source-click.js';
import {activateQuoteDraft,createQuoteDraftState} from './quote-draft.js';
import {createEmptyBodies,registerEmptyBody} from '../runtime/empty-body-state.js';
import { containerBodyLineProviders } from '../runtime/container-body-boundaries.js';
import { calloutBodyLine } from './body-boundaries.js';
import { emptyVisualLineAnchor } from '../runtime/navigation-core.js';
import { blockWidgetShell } from '../runtime/block-widget-shell.js';

export interface CalloutPresentationOptions {
	readonly isActive: (view: EditorView) => boolean;
	readonly isActiveState?: (state: EditorState) => boolean;
	readonly isViewSupported?: (view: EditorView) => boolean;
	readonly getStyle?: () => 'default' | 'obsidian';
	readonly renderHeader: (source: string, element: HTMLElement, view: EditorView) => (() => void) & { refresh?: () => void };
}
const editMetadata = StateEffect.define<number | null>();
export function editCalloutMetadata(view: EditorView, card: CalloutCard): void {
	view.dispatch({ effects: editMetadata.of(card.from), selection: { anchor: card.from + quotePrefix(view.state.doc.lineAt(card.from).text, card.depth)!.length } });
	view.focus();
}
const initializeFolds = StateEffect.define<readonly number[]>();
const initializedFolds = StateField.define<ReadonlySet<number>>({
	create: () => new Set(),
	update(value, transaction) {
		recordCalloutLineage(transaction);
		const effects = transaction.effects.filter(effect => effect.is(initializeFolds));
		if (!transaction.docChanged && !effects.length) return value;
		if (!effects.length && quoteContainerDelta(transaction.state).kind === 'outside-shift') {
			return value.size === 0 ? value : new Set([...value].map(from => transaction.changes.mapPos(from, 1)));
		}
		const starts = new Set(calloutCards(transaction.state).map(card => card.from));
		const next = new Set([...value].map(from => transaction.changes.mapPos(from, 1)).filter(from => starts.has(from)));
		for (const effect of effects) if (effect.is(initializeFolds)) for (const from of effect.value) next.add(from);
		return next;
	},
});
const metadataField = StateField.define<number | null>({
	create: () => null,
	update(value, transaction) {
		for (const effect of transaction.effects) if (effect.is(editMetadata)) return effect.value;
		if (value === null) return null;
		const position = transaction.changes.mapPos(value);
		return transaction.state.doc.lineAt(transaction.state.selection.main.head).from === position ? position : null;
	},
});

export function isCalloutMetadataEditing(state: EditorState, from: number): boolean {
	return state.field(metadataField, false) === from;
}

function headerBoundary(state: EditorState, card: CalloutCard): number {
	return card.from + quotePrefix(state.doc.lineAt(card.from).text, card.depth)!.lastIndexOf('>');
}

export function calloutHeaderStart(state: EditorState, titleStartOnly = false): number | null {
	const selection = state.selection.main;
	if (state.selection.ranges.length !== 1 || !selection.empty) return null;
	const card = calloutCards(state).find(candidate => !isCalloutMetadataEditing(state, candidate.from) &&
		(titleStartOnly ? selection.head === titleFrom(candidate) : selection.head === headerBoundary(state,candidate) ||
			titleFrom(candidate) <= selection.head && selection.head <= candidate.headerTo));
	return card ? headerBoundary(state, card) : null;
}

export function calloutTitleEnd(state: EditorState, position: number): number | null {
	if (state.field(metadataField, false) === undefined) return null;
	return calloutCards(state).find(card => !isCalloutMetadataEditing(state, card.from) &&
		titleFrom(card) <= position && position <= card.headerTo)?.headerTo ?? null;
}

export function collapsedCalloutRange(state: EditorState, position: number): { from: number; to: number } | null {
	if (state.field(metadataField, false) === undefined) return null;
	let range: { from: number; to: number } | null = null;
	foldedRanges(state).between(position, position, (from, to) => {
		if (calloutCards(state).some(card => card.headerTo === from && !isCalloutMetadataEditing(state, card.from)) &&
			(range === null || from < range.from)) range = { from, to };
	});
	return range;
}

class HeaderIcon {
	node: HTMLElement | undefined;
	private dispose: ((() => void) & { refresh?: () => void }) | undefined;
	constructor(readonly type: string, readonly metadata: string, readonly options: CalloutPresentationOptions) {}
	attach(view: EditorView): HTMLElement {
		if (!this.node) {
			this.node = createDetachedEl(view.dom.ownerDocument, 'span');
			this.node.className = 'paraflow-callout-icon';
			this.node.setAttribute('aria-hidden', 'true');
		}
		if (!this.dispose) this.dispose = this.options.renderHeader(`> [!${this.type}${this.metadata ? `|${this.metadata}` : ''}]`, this.node, view);
		return this.node;
	}
	release(): void { this.dispose?.(); this.dispose = undefined; }
}

class Header extends WidgetType {
	constructor(readonly card: CalloutCard, readonly icon: HeaderIcon, readonly titleFocused: boolean) { super(); }
	eq(other: Header): boolean {
		return this.icon === other.icon && this.titleFocused === other.titleFocused && this.card.type === other.card.type &&
			this.card.metadata === other.card.metadata && (titleFrom(this.card) === this.card.headerTo) === (titleFrom(other.card) === other.card.headerTo);
	}
	toDOM(view: EditorView): HTMLElement {
		const container = createDetachedEl(view.dom.ownerDocument, 'span');
		container.className = 'paraflow-callout-title';
		container.append(this.icon.attach(view));
		const resolveCardFrom = (): number => {
			if (view.dom.contains(container)) {
				try { return view.state.doc.lineAt(view.posAtDOM(container)).from; } catch { /* detached fallback */ }
			}
			return this.card.from;
		};
		if (titleFrom(this.card) === this.card.headerTo && !this.titleFocused) {
			const placeholder = createDetachedEl(view.dom.ownerDocument, 'span');
			placeholder.className = 'paraflow-callout-default-title';
			placeholder.textContent = this.card.type.charAt(0).toUpperCase() + this.card.type.slice(1);
			placeholder.addEventListener('mousedown', event => {
				event.preventDefault(); event.stopPropagation();
				view.dispatch({ selection: { anchor: view.state.doc.lineAt(resolveCardFrom()).to } }); view.focus();
			});
			container.append(placeholder);
		}
		const edit = createDetachedEl(view.dom.ownerDocument, 'button');
		edit.type = 'button'; edit.className = 'paraflow-callout-edit';
		edit.setAttribute('aria-label', '编辑标注类型和折叠元数据');
		const sourceIcon = createDetachedSvg(view.dom.ownerDocument, 'svg');
		sourceIcon.setAttribute('viewBox', '0 0 16 16'); sourceIcon.setAttribute('aria-hidden', 'true');
		sourceIcon.setAttribute('focusable', 'false');
		const sourcePath = createDetachedSvg(view.dom.ownerDocument, 'path');
		sourcePath.setAttribute('d', 'M5 4.5 1.5 8 5 11.5 M11 4.5 14.5 8 11 11.5 M9.5 3 6.5 13');
		sourcePath.setAttribute('fill', 'none'); sourcePath.setAttribute('stroke', 'currentColor');
		sourcePath.setAttribute('stroke-width', '0.8'); sourcePath.setAttribute('stroke-linecap', 'round');
		sourcePath.setAttribute('stroke-linejoin', 'round');
		sourceIcon.append(sourcePath); edit.append(sourceIcon);
		edit.addEventListener('click', event => {
			event.preventDefault(); event.stopPropagation();
			const cardFrom = resolveCardFrom();
			const card = calloutCards(view.state).find(c => c.from === cardFrom) ?? this.card;
			view.dispatch({ effects: editMetadata.of(card.from), selection: { anchor: card.from + quotePrefix(view.state.doc.lineAt(card.from).text, card.depth)!.length } });
			view.focus();
		});
		container.append(edit);
		return container;
	}
	destroy(dom: HTMLElement): void { if (this.icon.node && dom.contains(this.icon.node)) this.icon.release(); }
	ignoreEvent(): boolean { return true; }
}

class FoldControl extends WidgetType {
	constructor(readonly from: number, readonly collapsed: boolean) { super(); }
	eq(other: FoldControl): boolean { return this.collapsed === other.collapsed; }
	toDOM(view: EditorView): HTMLElement {
		const fold = createDetachedEl(view.dom.ownerDocument, 'button');
		fold.type = 'button'; fold.className = 'callout-fold paraflow-callout-fold';
		fold.setAttribute('contenteditable', 'false');
		fold.setAttribute('aria-label', this.collapsed ? '展开 Callout' : '折叠 Callout');
		fold.setAttribute('aria-expanded', String(!this.collapsed));
		fold.dataset.collapsed = String(this.collapsed);
		const svg = createDetachedSvg(view.dom.ownerDocument, 'svg');
		svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
		const path = createDetachedSvg(view.dom.ownerDocument, 'path');
		path.setAttribute('d', this.collapsed ? 'm9 6 6 6-6 6' : 'm6 9 6 6 6-6');
		path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', '2'); path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round');
		svg.append(path); fold.append(svg);
		const toggle = (event: Event): void => {
			event.preventDefault(); event.stopPropagation();
			const resolvedFrom = view.dom.contains(fold)
				? (() => { try { return view.state.doc.lineAt(view.posAtDOM(fold)).from; } catch { return this.from; } })()
				: this.from;
			const cards = calloutCards(view.state);
			const card = (cards.find(c => c.from === resolvedFrom) ?? cards.find(c => c.from === this.from))!;
			let collapsed = false;
			foldedRanges(view.state).between(card.headerTo, card.to, from => { if (from === card.headerTo) collapsed = true; });
			view.dispatch({ effects: (collapsed ? unfoldEffect : foldEffect).of({ from: card.headerTo, to: card.to }),
				selection: { anchor: card.headerTo } });
		};
		fold.addEventListener('mousedown', event => { if (event.button === 0) toggle(event); });
		fold.addEventListener('click', event => { if (event.detail === 0) toggle(event); });
		return fold;
	}
	ignoreEvent(): boolean { return true; }
}

function moveNeedsTitleOrFoldSnap(transaction: Transaction): boolean {
	const head = transaction.newSelection.main.head;
	let hasFold = false;
	foldedRanges(transaction.startState).between(head, head, () => { hasFold = true; });
	if (hasFold) return true;
	return head > transaction.startState.selection.main.head &&
		transaction.newDoc.lineAt(head).text.includes('[!');
}

function createTitleEditing(options: CalloutPresentationOptions): Extension {
	const views = new Set<EditorView>();
	function titleAt(view: EditorView, position: number): CalloutCard | undefined {
		if (!options.isActive(view) || view.composing) return undefined;
		if (!view.state.doc.lineAt(Math.max(0, Math.min(position, view.state.doc.length))).text.includes('[!')) return undefined;
		return calloutCards(view.state).find(card => view.state.field(metadataField) !== card.from &&
			titleFrom(card) <= position && position <= card.headerTo);
	}
	function enter(view: EditorView): boolean {
		const selection = view.state.selection.main;
		const card = titleAt(view, selection.from);
		if (view.state.selection.ranges.length !== 1 || !card || selection.to > card.headerTo) return false;
		const insert = `\n${quotePrefix(view.state.doc.lineAt(card.from).text, card.depth)!}`;
		view.dispatch({ changes: { from: selection.from, to: selection.to, insert },
			selection: { anchor: selection.from + insert.length }, effects:registerEmptyBody.of(selection.from + insert.length), userEvent: 'input' });
		return true;
	}
	function titleEnd(view: EditorView, extend: boolean): boolean {
		const selection = view.state.selection.main, card = titleAt(view, selection.head);
		if (!card || view.state.selection.ranges.length !== 1) return false;
		view.dispatch({ selection: extend ? EditorSelection.range(selection.anchor, card.headerTo) : EditorSelection.cursor(card.headerTo, -1),
			userEvent: 'select', scrollIntoView: true });
		return true;
	}
	return [ViewPlugin.fromClass(class {
		constructor(readonly view: EditorView) { views.add(view); }
		destroy(): void { views.delete(this.view); }
	}), EditorState.transactionFilter.of(transaction => {
		const selection = transaction.startState.selection;
		if (!transaction.docChanged && transaction.isUserEvent('move.character') && transaction.newSelection.ranges.length === 1 && transaction.newSelection.main.empty) {
			if (!moveNeedsTitleOrFoldSnap(transaction)) return transaction;
			const head = transaction.newSelection.main.head;
			const view = [...views].find(candidate => candidate.state === transaction.startState);
			if (!view || !options.isActive(view) || view.composing) return transaction;
			const folded = collapsedCalloutRange(transaction.startState, head);
			const nextCard = head > selection.main.head && calloutCards(transaction.startState).find(card => !isCalloutMetadataEditing(transaction.startState, card.from) &&
				card.from <= head && head < titleFrom(card));
			const position = folded ? folded.from : nextCard ? titleFrom(nextCard) : head;
			if (position !== head) return [transaction, { selection: EditorSelection.cursor(position, folded ? -1 : 1) }];
			return transaction;
		}
		if (!transaction.docChanged || !transaction.isUserEvent('delete') || selection.ranges.length !== 1 || !selection.main.empty) return transaction;
		if (!transaction.startState.doc.lineAt(selection.main.head).text.includes('[!')) return transaction;
		const view = [...views].find(candidate => candidate.state === transaction.startState);
		if (!view || !options.isActive(view) || view.composing) return transaction;
		const card = calloutCards(transaction.startState).find(candidate => transaction.startState.field(metadataField) !== candidate.from &&
			candidate.from <= selection.main.head && selection.main.head <= candidate.headerTo);
		if (!card) return transaction;
		const boundary = titleFrom(card);
		let crossesPrefix = false;
		transaction.changes.iterChangedRanges((from, to) => {
			if (from < boundary && to > card.from) crossesPrefix = true;
		});
		return crossesPrefix ? [] : transaction;
	}), Prec.highest(keymap.of([
		{ key: 'End', mac: 'Ctrl-e', run: view => titleEnd(view, false), shift: view => titleEnd(view, true) },
		{ key: 'End', run: view => titleEnd(view, false), shift: view => titleEnd(view, true) },
		{ key: 'Backspace', run: view => {
			const selection = view.state.selection.main;
			const card = titleAt(view, selection.head);
			return view.state.selection.ranges.length === 1 && selection.empty && card !== undefined && selection.head === titleFrom(card);
		} },
		{ key: 'Enter', run: enter }, { key: 'Shift-Enter', run: enter },
	])), EditorView.inputHandler.of((view, from, to, text) => {
		const card = titleAt(view, from);
		if (!card || from !== to || from !== card.headerTo || titleFrom(card) !== card.headerTo || /[ \t]$/u.test(card.header) || !text) return false;
		const prefix = quotePrefix(view.state.doc.lineAt(card.from).text, card.depth)!;
		const insert = ` ${text.replace(/\n/gu, `\n${prefix}`)}`;
		view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.type' });
		return true;
	})];
}

class ContainerBoundaryGap extends Rails {
	constructor(cards: readonly CalloutCard[], tails: readonly number[], readonly before: string, readonly after: string) { super(cards, tails); }
	eq(other: ContainerBoundaryGap): boolean { return super.eq(other) && this.before === other.before && this.after === other.after; }
	toDOM(view: EditorView): HTMLElement {
		const gap = createDetachedEl(view.dom.ownerDocument, 'div');
		gap.className = 'paraflow-container-boundary-gap';
		gap.dataset.paraflowBefore = this.before;
		gap.dataset.paraflowAfter = this.after;
		gap.setAttribute('aria-hidden', 'true');
		gap.append(super.toDOM(view));
		return blockWidgetShell(gap);
	}
	ignoreEvent(): boolean { return false; }
}

function containerBoundaryDecorations(state: EditorState): DecorationSet {
	const cards = quoteContainers(state);
	return Decoration.set([...containerLayout(state).boundaries].map(([from, boundary]) => {
		const parents = cards.filter(card => card.from < from && card.to >= from);
		return Decoration.widget({ block: true, side: -1, widget: new ContainerBoundaryGap(parents, parents.map(() => 0), boundary.before, boundary.after) }).range(from);
	}), true);
}

interface CalloutClipSpan {
	readonly from: number;
	readonly to: number;
}

const CALLOUT_REQUIRED_MARGIN = 128;
const CALLOUT_REQUIRED_SEL_MARGIN = 64;
const CALLOUT_BUILD_MARGIN = 384;
const CALLOUT_BUILD_SEL_MARGIN = 160;

function mergeLineAlignedSpans(raw: { from: number; to: number }[]): readonly CalloutClipSpan[] {
	if (raw.length === 0) return [];
	raw.sort((a, b) => a.from - b.from || a.to - b.to);
	const merged: { from: number; to: number }[] = [raw[0]!];
	for (let i = 1; i < raw.length; i++) {
		const prev = merged[merged.length - 1]!;
		const cur = raw[i]!;
		if (cur.from <= prev.to + 1) {
			if (cur.to > prev.to) prev.to = cur.to;
		} else {
			merged.push({ from: cur.from, to: cur.to });
		}
	}
	return merged;
}

function computeCalloutClipWindows(view: EditorView, viewMargin: number, selMargin: number): readonly CalloutClipSpan[] {
	const doc = view.state.doc;
	const docLen = doc.length;
	const raw: { from: number; to: number }[] = [];
	for (const vr of view.visibleRanges) {
		const from = doc.lineAt(Math.max(0, vr.from - viewMargin)).from;
		const to = doc.lineAt(Math.min(docLen, vr.to + viewMargin)).to;
		raw.push({ from, to });
	}
	for (const r of view.state.selection.ranges) {
		const from = doc.lineAt(Math.max(0, r.from - selMargin)).from;
		const to = doc.lineAt(Math.min(docLen, r.to + selMargin)).to;
		raw.push({ from, to });
	}
	if (raw.length === 0) {
		raw.push({ from: 0, to: doc.lineAt(Math.min(docLen, viewMargin)).to });
	}
	return mergeLineAlignedSpans(raw);
}

function mapCalloutClipWindows(doc: Text, windows: readonly CalloutClipSpan[], changes: ChangeDesc): readonly CalloutClipSpan[] {
	if (windows.length === 0) return windows;
	const docLen = doc.length;
	const raw = windows.map(w => ({
		from: doc.lineAt(Math.max(0, Math.min(docLen, changes.mapPos(w.from, -1)))).from,
		to: doc.lineAt(Math.max(0, Math.min(docLen, changes.mapPos(w.to, 1)))).to,
	}));
	return mergeLineAlignedSpans(raw);
}

function windowsCoverRequired(built: readonly CalloutClipSpan[], required: readonly CalloutClipSpan[]): boolean {
	if (required.length === 0) return true;
	if (built.length === 0) return false;
	return required.every(req => built.some(b => b.from <= req.from && req.to <= b.to));
}

function projectedContainersFromCards(
	view: EditorView,
	cards: readonly CalloutCard[],
	facetDecos: readonly (DecorationSet | ((view: EditorView) => DecorationSet))[],
): readonly CalloutCard[] {
	if (cards.length === 0) return cards;
	const minFrom = cards[0]!.from;
	let maxTo = 0;
	for (const c of cards) if (c.to > maxTo) maxTo = c.to;
	const nativeBlocks: { from: number; to: number }[] = [];
	for (const decorations of facetDecos) {
		if (typeof decorations === 'function') continue;
		decorations.between(minFrom, maxTo, (from, to, decoration) => {
			if ((decoration.spec as { readonly block?: boolean }).block && from < to) nativeBlocks.push({ from, to });
		});
	}
	return nativeBlocks.length === 0
		? cards
		: cards.filter(card => !nativeBlocks.some(block => block.from <= card.from && block.to >= card.to));
}

function projectedContainers(view: EditorView): readonly CalloutCard[] {
	return projectedContainersFromCards(view, quoteContainers(view.state), view.state.facet(EditorView.decorations));
}

function focusedCalloutTitleFrom(view: EditorView, cards: readonly CalloutCard[], metaFrom: number | null): number | null {
	if (!view.hasFocus || cards.length === 0) return null;
	const head = view.state.selection.main.head;
	for (const card of cards) {
		if (card.kind !== 'callout' || metaFrom === card.from) continue;
		const from = titleFrom(card);
		if (head >= from && head <= card.headerTo) return card.from;
	}
	return null;
}

function sameCardRefs(left: readonly CalloutCard[], right: readonly CalloutCard[]): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
	return true;
}

function buildRangesForCards(
	view: EditorView,
	options: CalloutPresentationOptions,
	icons: Map<number, HeaderIcon>,
	cards: readonly CalloutCard[],
	windows: readonly CalloutClipSpan[],
	precomputedGaps?: readonly Gap[],
): { allRanges: CMRange<Decoration>[]; prefixRanges: CMRange<Decoration>[] } {
	if (cards.length === 0 || windows.length === 0) return { allRanges: [], prefixRanges: [] };
	const visibleCards = cards.filter(card => windows.some(w => card.to >= w.from && card.from <= w.to));
	if (visibleCards.length === 0) return { allRanges: [], prefixRanges: [] };
	const metaFrom = view.state.field(metadataField);
	const editingHeader = (card: CalloutCard): boolean => metaFrom === card.from;
	const allRanges: CMRange<Decoration>[] = [];
	const prefixRanges: CMRange<Decoration>[] = [];
	const listEntries = calloutListEntries(view.state, visibleCards);
	const listLines = new Map(listEntries.flatMap(entry => [[entry.prefix.from, { entry, depth: entry.marker.depth + 1 }] as const,
		...entry.ownedLines.map(line => [line.range.from, { entry, depth: line.depth + 1 }] as const)]));
	const listDecos = calloutListDecorations(view.state, listEntries);
	for (const w of windows) {
		listDecos.between(w.from, w.to, (from, to, decoration) => {
			if (from >= w.from && to <= w.to) allRanges.push(decoration.range(from, to));
		});
	}
	const gaps = precomputedGaps ?? calloutGapsForCards(view.state, visibleCards);
	const rows = new Map<number, CalloutCard[]>();
	const collapsedCards = new Set<number>();
	const folded = foldedRanges(view.state);
	const head = view.state.selection.main.head;
	const hasFocus = view.hasFocus;
	for (const card of visibleCards) {
		const cardStartLine = view.state.doc.lineAt(card.from).number;
		const cardEndLine = view.state.doc.lineAt(card.to).number;
		for (const w of windows) {
			if (card.to < w.from || card.from > w.to) continue;
			const startLine = Math.max(cardStartLine, view.state.doc.lineAt(w.from).number);
			const endLine = Math.min(cardEndLine, view.state.doc.lineAt(w.to).number);
			for (let number = startLine; number <= endLine; number += 1) {
				const ancestors = rows.get(number) ?? [];
				ancestors.push(card);
				rows.set(number, ancestors);
			}
		}
		if (card.kind === 'quote') continue;
		const headerVisible = windows.some(w => card.from >= w.from && card.headerTo <= w.to);
		if (!headerVisible) continue;
		let collapsed = false;
		folded.between(card.headerTo, card.to, from => { if (from === card.headerTo) collapsed = true; });
		if (collapsed) collapsedCards.add(card.from);
		if (!editingHeader(card)) {
			const from = titleFrom(card);
			let icon = icons.get(card.from);
			if (!icon || icon.type !== card.type || icon.metadata !== card.metadata) {
				icon?.release();
				icon = new HeaderIcon(card.type, card.metadata, options);
				icons.set(card.from, icon);
			}
			const titleFocused = hasFocus && head >= from && head <= card.headerTo;
			const headerReplace = Decoration.replace({ widget: new Header(card, icon, titleFocused), paraflowCalloutPrefix: true }).range(card.from, from);
			allRanges.push(headerReplace);
			prefixRanges.push(headerReplace);
			if (from < card.headerTo) allRanges.push(Decoration.mark({ class: 'paraflow-callout-title-text' }).range(from, card.headerTo));
			if (card.fold) allRanges.push(Decoration.widget({ widget: new FoldControl(card.from, collapsed), side: 1 }).range(card.headerTo));
		}
	}
	for (const [number, ancestors] of rows) {
		const card = ancestors[ancestors.length - 1]!;
		const line = view.state.doc.line(number);
		allRanges.push(Decoration.widget({ widget: new Rails(ancestors,
			containerRailTails(ancestors, line.to), line), side: -1 }).range(line.from));
		const owner = listLines.get(line.from);
		const header = card.kind === 'callout' && line.from === card.from;
		const prefix = mathQuotePrefix(view.state, line.from, card.depth);
		const blank = !header && prefix !== null && !line.text.slice(prefix.length).trim();
		const ownedGap = blank ? gaps.find(candidate => candidate.from <= line.from && (line.to < candidate.to || candidate.edge === 'trailing' && line.to === candidate.to)) : undefined;
		const gap = ownedGap !== undefined;
		const gapTail = ownedGap && (ownedGap.edge !== undefined || ownedGap.from === card.headerTo || view.state.doc.lineAt(ownedGap.from).number + 1 < number);
		allRanges.push(Decoration.line({ class: `${card.kind === 'callout' ? 'callout' : 'paraflow-quote-line'} paraflow-callout-line${owner && !blank ? ' paraflow-callout-list-row' : ''}${header ? ' paraflow-callout-first' : ''}${header && collapsedCards.has(card.from) ? ' paraflow-callout-collapsed' : ''}${header && !editingHeader(card) ? ' paraflow-callout-header-projected' : ''}${line.to === card.to ? ' paraflow-callout-last' : ''}${gap ? ' paraflow-callout-gap' : ''}${gapTail ? ' paraflow-callout-gap-tail' : ''}`,
			attributes: { 'data-callout': card.type, 'data-callout-metadata': card.metadata,
				...(ownedGap && !gapTail && ownedGap.before && ownedGap.after ? { 'data-paraflow-before': ownedGap.before, 'data-paraflow-after': ownedGap.after } : {}),
				style: `--paraflow-callout-depth:${card.depth - 1};--paraflow-callout-list-inset:${listBlockInset(card.listDepth ?? 0, card.listTask, card.listOrderedTask)};--paraflow-callout-list-depth:${owner?.depth ?? 0};--paraflow-container-callouts:${ancestors.filter(ancestor => ancestor.kind === 'callout').length};--paraflow-callout-ends:${ancestors.filter(ancestor => ancestor.kind === 'callout' && ancestor.to === line.to).length}` } }).range(line.from));
		if (header && !editingHeader(card)) continue;
		if (prefix) {
			const prefixReplace = Decoration.replace({ paraflowCalloutPrefix: true }).range(line.from, line.from + prefix.length);
			allRanges.push(prefixReplace);
			prefixRanges.push(prefixReplace);
		}
	}
	return { allRanges, prefixRanges };
}

function projectFull(
	view: EditorView,
	options: CalloutPresentationOptions,
	icons: Map<number, HeaderIcon>,
	activeCards?: readonly CalloutCard[],
): { decorations: DecorationSet; prefixAtomicRanges: DecorationSet; cards: readonly CalloutCard[]; windows: readonly CalloutClipSpan[] } {
	if (!options.isActive(view)) {
		for (const icon of icons.values()) icon.release();
		icons.clear();
		return { decorations: Decoration.none, prefixAtomicRanges: Decoration.none, cards: [], windows: [] };
	}
	const active = activeCards ?? projectedContainers(view);
	const validStarts = new Set(active.filter(card => card.kind === 'callout').map(card => card.from));
	for (const [from, icon] of icons) if (!validStarts.has(from)) { icon.release(); icons.delete(from); }
	const windows = computeCalloutClipWindows(view, CALLOUT_BUILD_MARGIN, CALLOUT_BUILD_SEL_MARGIN);
	if (active.length === 0) {
		return { decorations: Decoration.none, prefixAtomicRanges: Decoration.none, cards: active, windows };
	}
	const { allRanges, prefixRanges } = buildRangesForCards(view, options, icons, active, windows);
	return {
		decorations: Decoration.set(allRanges, true),
		prefixAtomicRanges: Decoration.set(prefixRanges, true),
		cards: active,
		windows,
	};
}

function blockText(element: Element): string {
	const clone = element.cloneNode(true) as Element;
	clone.querySelectorAll('ul, ol, .callout, input, .list-bullet').forEach(child => child.remove());
	return (clone.textContent ?? '').replace(/\s+/gu, ' ').trim();
}

/** Captured before Obsidian's whole-widget selection handler; source CM remains the only editable surface. */
export function createCalloutPresentation(options: CalloutPresentationOptions): Extension {
	const activateBoundaries = StateEffect.define<boolean>();
	const boundaries = StateField.define<{ active: boolean; decorations: DecorationSet }>({
		create: () => ({ active: false, decorations: Decoration.none }),
		update(value, transaction) {
			const active = options.isActiveState?.(transaction.state) !== false && (transaction.effects.find(effect => effect.is(activateBoundaries))?.value ?? value.active);
			if (!active) return value.active ? { active: false, decorations: Decoration.none } : value;
			if (!transaction.docChanged && value.active) return value;
			if (value.active && transaction.docChanged && quoteContainerDelta(transaction.state).kind === 'outside-shift') {
				return value.decorations === Decoration.none
					? value
					: { active: true, decorations: value.decorations.map(transaction.changes) };
			}
			return { active: true, decorations: containerBoundaryDecorations(transaction.state) };
		},
		provide: field => EditorView.decorations.from(field, value => value.decorations),
	});
	const plugin = ViewPlugin.fromClass(class {
		private destroyed = false;
		private pending = false;
		private icons = new Map<number, HeaderIcon>();
		private wasActive: boolean;
		private lastRawCards: readonly CalloutCard[];
		private lastFacetDecos: readonly (DecorationSet | ((view: EditorView) => DecorationSet))[];
		private lastCards: readonly CalloutCard[];
		private clippedWindows: readonly CalloutClipSpan[];
		private lastMetadataFrom: number | null;
		private lastFolded: ReturnType<typeof foldedRanges>;
		private lastFocusedTitleFrom: number | null;
		decorations: DecorationSet;
		prefixAtomicRanges: DecorationSet;
		constructor(readonly view: EditorView) {
			this.wasActive = options.isActive(view);
			this.lastRawCards = quoteContainers(view.state);
			this.lastFacetDecos = view.state.facet(EditorView.decorations);
			const initialCards = projectedContainersFromCards(view, this.lastRawCards, this.lastFacetDecos);
			const initial = projectFull(view, options, this.icons, initialCards);
			this.decorations = initial.decorations;
			this.prefixAtomicRanges = initial.prefixAtomicRanges;
			this.lastCards = initial.cards;
			this.clippedWindows = initial.windows;
			this.lastMetadataFrom = view.state.field(metadataField);
			this.lastFolded = foldedRanges(view.state);
			this.lastFocusedTitleFrom = focusedCalloutTitleFrom(view, initial.cards, this.lastMetadataFrom);
			view.dom.addEventListener('mousedown', this.pointer, true);
			this.syncBoundaries(initial.cards);
		}
		update(update: ViewUpdate): void {
			const isActive = options.isActive(this.view);
			if (!isActive) {
				if (this.wasActive) {
					for (const icon of this.icons.values()) icon.release();
					this.icons.clear();
					this.decorations = Decoration.none;
					this.prefixAtomicRanges = Decoration.none;
					this.wasActive = false;
					this.lastCards = [];
					this.clippedWindows = [];
					this.lastFocusedTitleFrom = null;
				}
				this.syncBoundaries([]);
				return;
			}
			const rawCards = quoteContainers(this.view.state);
			const facetDecos = this.view.state.facet(EditorView.decorations);
			const activeCards = (this.wasActive && rawCards === this.lastRawCards && facetDecos === this.lastFacetDecos)
				? this.lastCards
				: projectedContainersFromCards(this.view, rawCards, facetDecos);
			this.lastRawCards = rawCards;
			this.lastFacetDecos = facetDecos;
			const metaFrom = this.view.state.field(metadataField);
			const folded = foldedRanges(this.view.state);
			const focusedTitleFrom = focusedCalloutTitleFrom(this.view, activeCards, metaFrom);
			const requiredWindows = computeCalloutClipWindows(this.view, CALLOUT_REQUIRED_MARGIN, CALLOUT_REQUIRED_SEL_MARGIN);

			if (this.wasActive && !update.docChanged && windowsCoverRequired(this.clippedWindows, requiredWindows)) {
				if (sameCardRefs(activeCards, this.lastCards) &&
					metaFrom === this.lastMetadataFrom &&
					folded === this.lastFolded &&
					focusedTitleFrom === this.lastFocusedTitleFrom) {
					this.syncBoundaries(activeCards);
					return;
				}
			}

			if (update.docChanged) {
				if (this.icons.size > 0) {
					this.icons = new Map([...this.icons].map(([from, icon]) => [update.changes.mapPos(from, 1), icon]));
				}
				const mappedWindows = mapCalloutClipWindows(this.view.state.doc, this.clippedWindows, update.changes);
				const hasExplicitFoldEffect = update.transactions.some(tr =>
					tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect)));
				if (this.wasActive &&
					windowsCoverRequired(mappedWindows, requiredWindows) &&
					update.transactions.length === 1 &&
					!hasExplicitFoldEffect &&
					metaFrom === null &&
					this.lastMetadataFrom === null &&
					focusedTitleFrom === null &&
					this.lastFocusedTitleFrom === null &&
					activeCards.length === this.lastCards.length) {
					if (activeCards.length === 0) {
						this.decorations = Decoration.none;
						this.prefixAtomicRanges = Decoration.none;
						this.clippedWindows = mappedWindows;
						this.lastFolded = folded;
						this.syncBoundaries(activeCards);
						return;
					}
					if (activeCards.length === rawCards.length &&
						this.lastCards.length === quoteContainers(update.startState).length) {
						const delta = quoteContainerDelta(this.view.state);
						if (delta.kind === 'outside-shift') {
							this.decorations = this.decorations.map(update.changes);
							this.prefixAtomicRanges = this.prefixAtomicRanges.map(update.changes);
							this.clippedWindows = mappedWindows;
							this.lastCards = activeCards;
							this.lastFolded = folded;
							this.syncBoundaries(activeCards);
							return;
						}
						if (delta.kind === 'interior-body') {
							let maxPrevTo = -1;
							let minNextFrom = Infinity;
							const dirtyCards: CalloutCard[] = [];
							for (const c of activeCards) {
								if (c.to < delta.dirtyFrom) {
									if (c.to > maxPrevTo) maxPrevTo = c.to;
								} else if (c.from > delta.dirtyTo) {
									if (c.from < minNextFrom) minNextFrom = c.from;
								} else {
									dirtyCards.push(c);
								}
							}
							const dirtyCalloutStarts = new Set(dirtyCards.filter(c => c.kind === 'callout').map(c => c.from));
							for (const [from, icon] of this.icons) {
								if (from > maxPrevTo && from < minNextFrom && !dirtyCalloutStarts.has(from)) {
									icon.release();
									this.icons.delete(from);
								}
							}
							const { allRanges, prefixRanges } = buildRangesForCards(this.view, options, this.icons, dirtyCards, mappedWindows);
							const filterFrom = Math.max(0, maxPrevTo);
							const filterTo = Math.min(this.view.state.doc.length, minNextFrom);
							const keepOutside = (from: number, to: number): boolean => to <= maxPrevTo || from >= minNextFrom;
							this.decorations = this.decorations.map(update.changes).update({
								filterFrom,
								filterTo,
								filter: keepOutside,
								add: allRanges,
								sort: true,
							});
							this.prefixAtomicRanges = this.prefixAtomicRanges.map(update.changes).update({
								filterFrom,
								filterTo,
								filter: keepOutside,
								add: prefixRanges,
								sort: true,
							});
							this.clippedWindows = mappedWindows;
							this.lastCards = activeCards;
							this.lastFolded = folded;
							this.syncBoundaries(activeCards);
							return;
						}
					}
				}
			}

			const rebuilt = projectFull(this.view, options, this.icons, activeCards);
			this.decorations = rebuilt.decorations;
			this.prefixAtomicRanges = rebuilt.prefixAtomicRanges;
			this.clippedWindows = rebuilt.windows;
			this.wasActive = true;
			this.lastCards = rebuilt.cards;
			this.lastMetadataFrom = metaFrom;
			this.lastFolded = folded;
			this.lastFocusedTitleFrom = focusedTitleFrom;
			this.syncBoundaries(rebuilt.cards);
		}
		destroy(): void {
			this.destroyed = true; this.view.dom.removeEventListener('mousedown', this.pointer, true);
			for (const icon of this.icons.values()) icon.release();
			this.icons.clear();
		}
		syncBoundaries(currentActiveCards?: readonly CalloutCard[]): void {
			const active = options.isActive(this.view) && options.isActiveState?.(this.view.state) !== false;
			const initialized = this.view.state.field(initializedFolds);
			const uninitialized = (cards?: readonly CalloutCard[]): readonly CalloutCard[] =>
				(cards ?? projectedContainers(this.view)).filter(card => card.kind === 'callout' && !initialized.has(card.from));
			if (this.pending || (this.view.state.field(boundaries).active === active && (!active || !uninitialized(currentActiveCards).length))) return;
			this.pending = true;
			queueMicrotask(() => {
				this.pending = false;
				if (this.destroyed) return;
				const active = options.isActive(this.view) && options.isActiveState?.(this.view.state) !== false;
				const nowInit = this.view.state.field(initializedFolds);
				const cards = active ? projectedContainers(this.view).filter(card => card.kind === 'callout' && !nowInit.has(card.from)) : [];
				this.view.dispatch({ effects: [activateBoundaries.of(active), activateQuoteDraft.of(active), initializeFolds.of(cards.map(card => card.from)),
					...cards.filter(card => card.fold === '-' && card.headerTo < card.to).map(card => foldEffect.of({ from: card.headerTo, to: card.to }))] });
			});
		}
		pointer = (event: MouseEvent): void => {
			const target = event.target as Element | null;
			if (!options.isActive(this.view) || this.view.composing || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.detail > 1 || target?.nodeType !== 1) return;
			const native = target.closest('.cm-embed-block.cm-callout');
			if (!native || !this.view.contentDOM.contains(native) || target.closest('input, .callout-fold, .internal-embed, .image-embed') || target.closest('.cm-editor') !== this.view.dom) return;
			const origin = this.view.posAtDOM(native);
			const allCards = calloutCards(this.view.state);
			const outer = allCards.find(card => card.from === origin);
			if (!outer) return;
			const rendered = target.closest('.callout');
			const renderedCards = Array.from(native.querySelectorAll('.callout'));
			const candidates = allCards.filter(card => card.from >= outer.from && card.to <= outer.to);
			const card = candidates[rendered ? renderedCards.indexOf(rendered) : 0];
			if (!card) return;
			this.view.dispatch({ effects: initializeFolds.of(candidates.map(candidate => candidate.from)) });
			const folds = renderedCards.length === candidates.length ? renderedCards.flatMap((element, index) => {
				if (!element.classList.contains('is-collapsible')) return [];
				const source = candidates[index]!;
				return [(element.classList.contains('is-collapsed') ? foldEffect : unfoldEffect).of({ from: source.headerTo, to: source.to })];
			}) : [];
			const metadata = target.closest('.edit-block-button');
			if (metadata) {
				event.preventDefault(); event.stopImmediatePropagation();
				this.view.dispatch({ effects: [...folds, editMetadata.of(card.from)], selection: { anchor: card.from + quotePrefix(this.view.state.doc.lineAt(card.from).text, card.depth)!.length } });
				this.view.focus(); return;
			}
			if (!rendered) return;
			const title = target.closest<HTMLElement>('.callout-title-inner');
			if (title) {
				const source = calloutTitleBlock(this.view.state, card);
				const doc = this.view.dom.ownerDocument;
				const text = source ? decodeCalloutBlock(source, entity => new doc.defaultView!.DOMParser().parseFromString(entity, 'text/html').body.textContent) : null;
				if (text && blockText(title) !== text.text) return;
				const position = text ? renderedSourceClickPosition(event, title, (node, offset) => {
					const before = doc.createRange(); before.selectNodeContents(title); before.setEnd(node, offset);
					return text.positions[before.toString().replace(/\s+/gu, ' ').replace(/^ /u, '').length] ?? null;
				}) : card.headerTo;
				if (position === null) return;
				handoffRenderedSourceGesture(this.view, event, position, () => options.isActive(this.view), folds);
				return;
			}
			if (target.closest('.callout-title')) return;
			const block = target.closest('p, li, h1, h2, h3, h4, h5, h6');
			if (!block) return;
			const elements = Array.from(rendered.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6')).filter(element =>
				element.closest('.callout') === rendered && !element.closest('.callout-title') &&
				!(element.tagName === 'LI' && Array.from(element.children).some(child => child.tagName === 'P')));
			const targetBlock = block;
			const index = elements.indexOf(targetBlock);
			const source = card.blocks[index];
			const tag = targetBlock.tagName === 'P' && targetBlock.parentElement?.tagName === 'LI' ? 'li' : targetBlock.tagName.toLowerCase();
			if (elements.length !== card.blocks.length || !source || source.tag !== tag) return;
			const doc = this.view.dom.ownerDocument;
			const renderedText = decodeCalloutBlock(source, entity => new doc.defaultView!.DOMParser().parseFromString(entity, 'text/html').body.textContent);
			if (blockText(targetBlock) !== renderedText.text) return;
			const position = renderedSourceClickPosition(event, targetBlock as HTMLElement, (node, offset) => {
				const before = doc.createRange(); before.selectNodeContents(targetBlock); before.setEnd(node, offset);
				return renderedText.positions[before.toString().replace(/\s+/gu, ' ').replace(/^ /u, '').length] ?? null;
			});
			if (position === null) return;
			handoffRenderedSourceGesture(this.view, event, position, () => options.isActive(this.view), folds);
		};
	}, { decorations: instance => instance.decorations,
		provide: extension => EditorView.atomicRanges.of(view => view.plugin(extension)?.prefixAtomicRanges ?? Decoration.none) });
	return [calloutLineageExtension, createEmptyBodies(),createQuoteDraftState(state=>options.isActiveState?.(state)!==false),containerPresentation.of(options), createCalloutNativeOwnership(options), codeFolding(), metadataField, initializedFolds, boundaries, createTitleEditing(options), createRenderedSourceClickExtension(),
		containerBodyLineProviders.of((state, position) => options.isActiveState?.(state) === false ? null : calloutBodyLine(state, position)),
		emptyVisualLineAnchor.of((state, position) => {
			if (options.isActiveState?.(state) === false) return null;
			const card = calloutCards(state).find(card => card.from <= position && position <= card.headerTo &&
				titleFrom(card) === card.headerTo && !isCalloutMetadataEditing(state, card.from));
			return card?.headerTo ?? null;
		}),
		containerHeadingBodyLines.of(state => options.isActiveState?.(state) === false ? [] : calloutHeadingBodyLines(state)),
		containerThematicBreaks.of(state => options.isActiveState?.(state) === false ? [] : calloutThematicBreaks(state)),
		containerListProjections.of(state => options.isActiveState?.(state) === false ? [] : calloutListEntries(state)),
		containerPrefixClickTargets.of((state, position) => options.isActiveState?.(state) === false ? null :
			calloutListEntries(state).find(entry => entry.prefix.from <= position && position <= entry.prefix.to)?.prefix.to ?? null),
		EditorView.atomicRanges.of(view => options.isActive(view)
			? getStructuredListProjectionState(view.state)!.atomicRanges : RangeSet.empty),
		plugin, createCalloutGapProtection(options.isActive),
		EditorView.editorAttributes.of(view => options.isActive(view) ? { class: 'paraflow-callout-active', 'data-paraflow-callout-style': options.getStyle?.() ?? 'default' } : null), EditorView.theme({
		'.cm-content > .callout.paraflow-callout-icon-probe': { position: 'absolute !important', visibility: 'hidden !important', pointerEvents: 'none !important', inset: '0' },
		'.cm-content > .cm-line.paraflow-callout-line:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { margin: '0 !important',
			paddingInlineEnd: 'calc(var(--paraflow-container-callouts) * var(--paraflow-callout-padding, 12px)) !important',
			overflow: 'visible', position: 'relative' },
		'.cm-content > .cm-line.paraflow-callout-line:not(.paraflow-heading-line):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': {
			border: '0 !important', borderRadius: '0', backgroundColor: 'transparent !important' },
		'.cm-content > .cm-line.callout.paraflow-callout-line': { fontStyle: 'normal' },
		'.cm-content > .cm-line.paraflow-callout-line': { '--paraflow-container-inset': containerInset },
		'.cm-content > .cm-line.paraflow-callout-line.paraflow-heading-line': { '--paraflow-container-row-padding': 'var(--paraflow-heading-padding-bottom, 0px)' },
		'.cm-content > .cm-line.paraflow-callout-line.paraflow-rendered-source-line, .cm-content > .cm-line.paraflow-callout-line.paraflow-math-source-block': {
			'--paraflow-container-end-inset': 'calc(var(--paraflow-container-callouts) * var(--paraflow-callout-padding, 12px))',
			paddingInlineStart: 'calc(var(--paraflow-container-inset) + 4.5ch) !important',
			paddingInlineEnd: 'calc(var(--paraflow-container-end-inset) + .5em) !important',
			marginBlock: '0 !important', borderInline: '0 !important',
			borderRadius: '0 !important',
			background: 'linear-gradient(to right, transparent var(--paraflow-container-inset), var(--paraflow-surface-color, var(--background-secondary)) var(--paraflow-container-inset), var(--paraflow-surface-color, var(--background-secondary)) calc(100% - var(--paraflow-container-end-inset)), transparent calc(100% - var(--paraflow-container-end-inset))) !important' },
		'.cm-content > .cm-line.paraflow-callout-line.paraflow-rendered-source-line::before, .cm-content > .cm-line.paraflow-callout-line.paraflow-math-source-block::before': { insetInlineStart: 'var(--paraflow-container-inset) !important' },
		'.cm-content > .cm-line.paraflow-callout-line.paraflow-rendered-source-html.is-last': { paddingBlockEnd: 'calc(.3em + var(--paraflow-callout-ends) * var(--paraflow-callout-padding, 12px)) !important' },
		'.cm-content > .cm-line.paraflow-callout-line:not(.paraflow-callout-list-row):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { textIndent: '0 !important' },
		[`.cm-content > .cm-line.paraflow-callout-line:not(.paraflow-callout-list-row):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block):not(${LIST_LAYOUT_ROW_SELECTOR})`]: {
			paddingInlineStart: 'var(--paraflow-container-inset) !important' },
		'.cm-content > .cm-line.paraflow-callout-line:not(.paraflow-heading-line):not(.paraflow-callout-list-row):not(:where(.paraflow-list-exit-body)):not(.paraflow-callout-first):not(.paraflow-callout-last):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { paddingBlock: '0 !important' },
		'.cm-content > .cm-line.paraflow-callout-line:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)::before': { display: 'none !important' },
		...containerSurfaceStyles,
		'.cm-content > .paraflow-block-widget-shell > .paraflow-container-boundary-gap': { position: 'relative', fontSize: 'var(--font-text-size, 1rem)', height: 'var(--paraflow-callout-gap, .8em)' },
		'.cm-content > .cm-line.paraflow-callout-list-row:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { '--paraflow-container-row-padding': 'var(--paraflow-list-row-padding, .25em)' },
		'.cm-content > .cm-line.paraflow-callout-line.paraflow-callout-first:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { paddingTop: 'var(--paraflow-callout-padding, 12px) !important', borderRadius: 'var(--callout-radius, 4px) var(--callout-radius, 4px) 0 0' },
		'.cm-content > .cm-line.paraflow-callout-first:not(.paraflow-callout-last):not(.paraflow-callout-collapsed)': { paddingBottom: 'var(--paraflow-callout-title-body-gap, 1em) !important' },
		'.cm-content > .cm-line.paraflow-callout-first.paraflow-callout-collapsed': { paddingBottom: 'var(--paraflow-callout-padding, 12px) !important' },
		'.cm-content > .cm-line.paraflow-callout-header-projected': { lineHeight: 'var(--paraflow-callout-title-leading, 1.3) !important' },
		'.cm-content > .cm-line.paraflow-callout-header-projected > .cm-widgetBuffer': { height: '0 !important', verticalAlign: 'baseline !important' },
		'.cm-content > .cm-line.paraflow-callout-header-projected > .cm-foldPlaceholder': { display: 'none' },
		'.cm-content > .cm-line.paraflow-callout-last:not(.paraflow-heading-line):not(.paraflow-callout-list-row):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { paddingBottom: 'calc(var(--paraflow-callout-ends) * var(--paraflow-callout-padding, 12px)) !important', borderRadius: '0 0 var(--callout-radius, 4px) var(--callout-radius, 4px)' },
		'.cm-content > .cm-line.paraflow-callout-last:not(.paraflow-callout-first):not(.paraflow-callout-list-row):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { paddingBottom: 'calc(var(--paraflow-container-row-padding, 0px) + var(--paraflow-callout-ends) * var(--paraflow-callout-padding, 12px)) !important' },
		'.cm-content > .cm-line.paraflow-callout-last.paraflow-callout-list-row:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { paddingBottom: 'var(--paraflow-container-row-padding, 0px) !important', borderRadius: '0 0 var(--callout-radius, 4px) var(--callout-radius, 4px)' },
		'.cm-content > .cm-line.paraflow-callout-gap:not(:where(.paraflow-list-exit-body + .paraflow-list-blank-folded)):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { lineHeight: 'var(--paraflow-semantic-gap-height, 0px) !important', fontSize: 'var(--font-text-size, 1rem)', height: 'var(--paraflow-callout-gap, .8em) !important', minHeight: 'var(--paraflow-callout-gap, .8em) !important' },
		':is(.cm-content > .paraflow-block-widget-shell > .paraflow-container-boundary-gap, .cm-content > .cm-line.paraflow-callout-gap):is([data-paraflow-before="code-block"], [data-paraflow-after="code-block"], [data-paraflow-before="table"], [data-paraflow-after="table"]):not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { height: `${semanticBlockGapHeight} !important`, minHeight: `${semanticBlockGapHeight} !important` },
		'.cm-content > .cm-line.paraflow-callout-gap:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block) > .cm-widgetBuffer': { height: '0 !important' },
		'.cm-content > .cm-line.paraflow-callout-gap-tail:not(.paraflow-code-line):not(.paraflow-rendered-source-line):not(.paraflow-math-source-block)': { height: '0 !important', minHeight: '0 !important' },
		'.paraflow-callout-title': { display: 'inline-flex', verticalAlign: 'top', alignItems: 'center', gap: '.25em', paddingInlineEnd: 'var(--paraflow-callout-title-gap, .375em)', height: 'calc(var(--paraflow-callout-title-leading, 1.3) * 1em)', lineHeight: '1', userSelect: 'none' },
		'.paraflow-callout-title-text, .paraflow-callout-default-title': { fontWeight: 'var(--callout-title-weight, 600)', color: 'var(--callout-color)' },
		'.paraflow-callout-icon': { color: 'var(--callout-color)', display: 'inline-block', width: '1em', height: '1em', overflow: 'hidden' },
		'.paraflow-callout-icon .callout': { margin: '0 !important', padding: '0 !important', border: '0 !important', background: 'none !important' },
		'.paraflow-callout-icon .callout-title': { padding: '0', gap: '0', lineHeight: '1' },
		'.paraflow-callout-icon .callout-content, .paraflow-callout-icon .callout-title-inner, .paraflow-callout-icon .callout-fold': { display: 'none' },
		'.paraflow-callout-icon .callout-icon, .paraflow-callout-icon svg': { width: '1em', height: '1em', flex: 'none' },
		'.paraflow-callout-fold': { display: 'inline-flex', position: 'relative', verticalAlign: 'middle', marginInlineStart: '.25em', padding: '0', width: '1em', height: '1em', border: '0', background: 'none', boxShadow: 'none', color: 'var(--callout-color)' },
		'.paraflow-callout-fold[data-collapsed="true"]::after': { content: '"…"', position: 'absolute', insetInlineStart: 'calc(100% + .375em)', color: 'var(--text-muted)', pointerEvents: 'none', userSelect: 'none' },
		'.paraflow-callout-fold > svg': { width: '1em', height: '1em' },
		'.paraflow-callout-edit': { position: 'absolute', right: '0', top: '0', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: 'calc(var(--paraflow-callout-title-leading, 1.3) * 1em)', padding: '0 4px', fontSize: 'inherit', color: 'var(--paraflow-source-control-color, #333333)', border: '0', background: 'transparent', boxShadow: 'none', cursor: 'pointer' },
		'.paraflow-callout-edit > svg': { display: 'block', width: '1em', height: '1em', flex: 'none' },
	})];
}
