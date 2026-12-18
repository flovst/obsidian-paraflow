import { createDetachedEl } from '../../dom';
import { footnoteTooltipView } from './tooltip.js';
import { foldedRanges, syntaxTree, unfoldEffect } from '@codemirror/language';
import { EditorSelection, Prec, StateEffect, StateField, Transaction, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, hoverTooltip, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import {
	buildFootnoteIndexFromDoc,
	footnoteDefinitionContentFromDoc,
	type FootnoteDefinition,
	type FootnoteIndex,
	type FootnoteRange,
	type FootnoteReference,
} from './index.js';
import { classifyCurrentSelectionMode, createInputStateExtension, requireCompositionState } from '../runtime/input-state.js';
import { createSelectionPresentationSessionExtension, selectionPointerPressed, selectionProjectionCoverage } from '../runtime/selection-session.js';
import { bindRenderedSourceClick, createRenderedSourceClickExtension, handoffRenderedSourceGesture, isRenderedSourceGesture, renderedSourceClickPosition, renderedSourcePointerPosition } from '../runtime/rendered-source-click.js';
import { createNativeDecorationOwnership, nativeInlineOwnership, isNativeReplacement } from '../runtime/native-decoration-ownership.js';

export interface FootnoteOptions {
	readonly isActive: (view: EditorView) => boolean;
	readonly notify: (message: string) => void;
	readonly hideDefinitionMarkers?: () => boolean;
}

interface NavigationTarget {
	readonly from: number;
	readonly id: string;
	readonly status: FootnoteReference['status'];
	readonly destination: FootnoteRange | null;
}

function referenceTarget(index: FootnoteIndex, reference: FootnoteReference): NavigationTarget {
	return { from: reference.from, id: reference.id, status: reference.status,
		destination: reference.status === 'resolved' ? index.definitions.find(def => def.id === reference.id)! : null,
	};
}

export const footnoteIndexField = StateField.define<FootnoteIndex>({
	create: state => buildFootnoteIndexFromDoc(state.doc),
	update: (index, transaction) => transaction.docChanged
		? buildFootnoteIndexFromDoc(transaction.state.doc, { doc: transaction.startState.doc, index, changes: transaction.changes })
		: index,
});

const highlightEffect = StateEffect.define<FootnoteRange | null>();
const highlightField = StateField.define<FootnoteRange | null>({
	create: () => null,
	update(value, transaction) {
		for (const effect of transaction.effects) if (effect.is(highlightEffect)) return effect.value;
		return value && transaction.docChanged
			? { from: transaction.changes.mapPos(value.from), to: transaction.changes.mapPos(value.to) } : value;
	},
});

export function isFootnoteNavigationEvent(event: MouseEvent | KeyboardEvent): boolean {
	return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey &&
		'button' in event && event.button === 0;
}

function editing(active: FootnoteRange | null, range: FootnoteRange): boolean {
	return active?.from === range.from && active.to === range.to;
}

class LabelWidget extends WidgetType {
	private static readonly cleanups = new WeakMap<HTMLElement, () => void>();
	private static readonly notes = new WeakMap<HTMLElement, FootnoteReference | FootnoteDefinition>();
	static noteFor(element: HTMLElement): FootnoteReference | FootnoteDefinition | undefined {
		return LabelWidget.notes.get(element);
	}
	constructor(readonly note: FootnoteReference | FootnoteDefinition, readonly reference: boolean,
		readonly onKeydown: (event: KeyboardEvent) => void, readonly isOwnerActive: () => boolean, readonly showSyntax = false) { super(); }
	eq(other: LabelWidget): boolean {
		return this.note === other.note && this.reference === other.reference && this.onKeydown === other.onKeydown &&
			this.isOwnerActive === other.isOwnerActive && this.showSyntax === other.showSyntax;
	}
	toDOM(view: EditorView): HTMLElement {
		const element = createDetachedEl(view.dom.ownerDocument, 'span');
		element.className = this.reference ? 'paraflow-footnote-reference' : 'paraflow-footnote-definition';
		element.textContent = this.note.id;
		if (!this.reference) {
			const open = createDetachedEl(view.dom.ownerDocument, 'span');
			const close = createDetachedEl(view.dom.ownerDocument, 'span');
			open.className = close.className = this.showSyntax
				? 'paraflow-footnote-marker' : 'paraflow-footnote-marker paraflow-footnote-marker-hidden';
			if (!this.showSyntax) { open.setAttribute('aria-hidden', 'true'); close.setAttribute('aria-hidden', 'true'); }
			open.textContent = '[^'; close.textContent = ']:';
			element.prepend(open); element.append(close);
		}
		LabelWidget.cleanups.set(element, bindRenderedSourceClick(view, element, (node, offset) => {
			const current = LabelWidget.notes.get(element) ?? this.note;
			const range = element.ownerDocument.createRange();
			range.selectNodeContents(element);
			range.setEnd(node, offset);
			return current.from + (this.reference ? 2 : 0) + range.toString().length;
		}, this.isOwnerActive));
		LabelWidget.notes.set(element, this.note);
		element.dataset.footnoteNumber = String(this.note.number);
		element.dataset.footnoteStatus = this.note.status;
		const description = this.note.status === 'duplicate' ? `脚注定义重复：${this.note.id}`
			: this.note.status === 'missing' ? `找不到脚注定义：${this.note.id}`
			: this.reference ? '按住 Ctrl/Cmd + 单击 跳转到脚注定义' : `脚注定义：${this.note.id}`;
		if (!this.reference) element.title = description;
		if (this.reference) {
			element.dataset.footnoteFrom = String(this.note.from);
			element.dataset.footnoteId = this.note.id;
			element.setAttribute('role', 'link');
			element.tabIndex = 0;
			// Obsidian turns aria-label into another visual tooltip. The link already
			// has its visible ID as accessible name; description adds keyboard help.
			element.setAttribute('aria-description', `脚注 ${this.note.id}。${description}；聚焦后可按回车或空格`);
			element.addEventListener('keydown', this.onKeydown);
		}
		return element;
	}
	updateDOM(dom: HTMLElement): boolean {
		const prev = LabelWidget.notes.get(dom);
		if (!prev || prev.id !== this.note.id || prev.number !== this.note.number || prev.status !== this.note.status) return false;
		const marker = !this.reference ? dom.firstElementChild : null;
		const prevShowSyntax = marker ? !marker.classList.contains('paraflow-footnote-marker-hidden') : false;
		if (!this.reference && prevShowSyntax !== this.showSyntax) return false;
		LabelWidget.notes.set(dom, this.note);
		return true;
	}
	destroy(dom: HTMLElement): void {
		LabelWidget.cleanups.get(dom)?.();
		LabelWidget.cleanups.delete(dom);
		LabelWidget.notes.delete(dom);
		dom.removeEventListener('keydown', this.onKeydown);
	}
	ignoreEvent(): boolean { return false; }
}

class BacklinksWidget extends WidgetType {
	private static readonly definitions = new WeakMap<HTMLElement, FootnoteDefinition>();
	private static readonly buttons = new WeakMap<HTMLElement, { readonly definition: FootnoteDefinition; readonly reference: FootnoteReference }>();
	static targetFor(element: HTMLElement): { readonly definition: FootnoteDefinition; readonly reference: FootnoteReference } | undefined {
		return BacklinksWidget.buttons.get(element);
	}
	constructor(readonly definition: FootnoteDefinition, readonly onKeydown: (event: KeyboardEvent) => void) { super(); }
	eq(other: BacklinksWidget): boolean { return this.definition === other.definition && this.onKeydown === other.onKeydown; }
	toDOM(view: EditorView): HTMLElement {
		const container = createDetachedEl(view.dom.ownerDocument, 'span');
		container.className = 'paraflow-footnote-backlinks';
		container.addEventListener('keydown', this.onKeydown);
		BacklinksWidget.definitions.set(container, this.definition);
		for (const reference of this.definition.references) {
			const button = createDetachedEl(container.ownerDocument, 'button');
			button.type = 'button';
			button.className = 'paraflow-footnote-backlink';
			button.textContent = `↩${reference.occurrence}`;
			button.dataset.footnoteFrom = String(this.definition.from);
			button.dataset.footnoteTarget = String(reference.from);
			button.dataset.footnoteTargetEnd = String(reference.to);
			button.dataset.footnoteStatus = this.definition.status;
			button.dataset.footnoteId = this.definition.id;
			button.setAttribute('aria-label', `按住 Ctrl/Cmd 单击返回第${reference.occurrence}次引用`);
			button.setAttribute('aria-description', `脚注 ${reference.id}；聚焦后按回车或空格`);
			BacklinksWidget.buttons.set(button, { definition: this.definition, reference });
			container.append(button);
		}
		return container;
	}
	updateDOM(dom: HTMLElement): boolean {
		const prev = BacklinksWidget.definitions.get(dom);
		if (!prev || prev.id !== this.definition.id || prev.status !== this.definition.status ||
			prev.references.length !== this.definition.references.length || dom.children.length !== this.definition.references.length) {
			return false;
		}
		for (let i = 0; i < this.definition.references.length; i++) {
			const ref = this.definition.references[i]!;
			if (prev.references[i]!.occurrence !== ref.occurrence) return false;
			const button = dom.children[i] as HTMLElement;
			BacklinksWidget.buttons.set(button, { definition: this.definition, reference: ref });
		}
		BacklinksWidget.definitions.set(dom, this.definition);
		return true;
	}
	destroy(dom: HTMLElement): void { BacklinksWidget.definitions.delete(dom); dom.removeEventListener('keydown', this.onKeydown); }
	ignoreEvent(): boolean { return false; }
}

const FOOTNOTE_CLIP_MARGIN = 256;
interface ClipWindow { readonly from: number; readonly to: number }

function buildClipWindows(view: EditorView): readonly ClipWindow[] {
	const docLen = view.state.doc.length;
	const raw = view.visibleRanges.length ? view.visibleRanges : [view.viewport];
	const windows: { from: number; to: number }[] = [];
	for (let i = 0; i < raw.length; i++) {
		const r = raw[i]!;
		const from = Math.max(0, r.from - FOOTNOTE_CLIP_MARGIN);
		const to = Math.min(docLen, r.to + FOOTNOTE_CLIP_MARGIN);
		const last = windows[windows.length - 1];
		if (last && from <= last.to) {
			if (to > last.to) last.to = to;
		} else {
			windows.push({ from, to });
		}
	}
	return windows.length ? windows : [{ from: 0, to: docLen }];
}

function visibleRangesCovered(
	visibleRanges: readonly { readonly from: number; readonly to: number }[],
	clipWindows: readonly ClipWindow[],
): boolean {
	for (let i = 0; i < visibleRanges.length; i++) {
		const r = visibleRanges[i]!;
		let covered = false;
		for (let j = 0; j < clipWindows.length; j++) {
			const w = clipWindows[j]!;
			if (w.from <= r.from && r.to <= w.to) { covered = true; break; }
		}
		if (!covered) return false;
	}
	return true;
}

function findFootnoteAt<T extends FootnoteRange>(sorted: readonly T[], pos: number): T | null {
	let lo = 0, hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const item = sorted[mid]!;
		if (item.to < pos) lo = mid + 1;
		else if (item.from > pos) hi = mid - 1;
		else return item;
	}
	return null;
}

function containsFootnoteRange(sorted: readonly FootnoteRange[], from: number, to: number): boolean {
	let lo = 0, hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const m = sorted[mid]!;
		if (m.to < to) lo = mid + 1;
		else if (m.from > from) hi = mid - 1;
		else return m.from <= from && to <= m.to;
	}
	return false;
}

function lowerBoundEnd(sorted: readonly FootnoteRange[], pos: number): number {
	let lo = 0, hi = sorted.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (sorted[mid]!.to < pos) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function project(view: EditorView, options: FootnoteOptions,
	onKeydown: (event: KeyboardEvent) => void, activeSource: FootnoteRange | null, isOwnerActive: () => boolean,
	clipWindows: readonly ClipWindow[]): { decorations: DecorationSet; nativeOwners: DecorationSet; hasContinuations: boolean } {
	if (!options.isActive(view)) return { decorations: Decoration.none, nativeOwners: Decoration.none, hasContinuations: false };
	const index = view.state.field(footnoteIndexField);
	const target = view.state.field(highlightField);
	if (!index.references.length && !index.definitions.length && !(target && target.from < target.to)) {
		return { decorations: Decoration.none, nativeOwners: Decoration.none, hasContinuations: false };
	}
	const ranges: Range<Decoration>[] = [];
	const nativeOwners: Range<Decoration>[] = [];
	const hiddenSource = Decoration.mark({ class: 'paraflow-footnote-source', attributes: { 'aria-hidden': 'true' } });
	const showSyntax = !(options.hideDefinitionMarkers?.() ?? true);
	const refs = index.references;
	let lastRefIdx = -1;
	for (let w = 0; w < clipWindows.length; w++) {
		const win = clipWindows[w]!;
		const start = Math.max(lastRefIdx + 1, lowerBoundEnd(refs, win.from));
		for (let i = start; i < refs.length; i++) {
			const reference = refs[i]!;
			if (reference.from > win.to) break;
			lastRefIdx = i;
			nativeOwners.push(Decoration.mark({ class: 'paraflow-footnote-reference-owner', inclusive: true }).range(reference.from, reference.to));
			if (editing(activeSource, reference)) {
				ranges.push(Decoration.mark({ class: 'paraflow-footnote-reference-source' }).range(reference.from, reference.to));
				continue;
			}
			ranges.push(hiddenSource.range(reference.from, reference.to),
				Decoration.widget({ widget: new LabelWidget(reference, true, onKeydown, isOwnerActive), side: 1 }).range(reference.from));
		}
	}
	// Native footnote rows include continuation paragraphs; empty trailing rows are not styled.
	const continuationRows = new Set<number>();
	let minContFrom = Infinity, maxContTo = -1;
	const defs = index.definitions;
	const doc = view.state.doc;
	let lastEmittedDefIdx = -1;
	for (let w = 0; w < clipWindows.length; w++) {
		const win = clipWindows[w]!;
		// Step back 1 definition so a definition starting above win.from whose line end
		// backlinks or indented continuation rows extend into [win.from, win.to] is included.
		const start = Math.max(0, lowerBoundEnd(defs, win.from) - 1);
		for (let i = start; i < defs.length; i++) {
			const definition = defs[i]!;
			if (definition.from > win.to) break;
			const defLine = doc.lineAt(definition.from);
			if (i > lastEmittedDefIdx && defLine.to >= win.from && defLine.from <= win.to) {
				lastEmittedDefIdx = i;
				nativeOwners.push(Decoration.mark({ class: 'paraflow-footnote-definition-owner', inclusive: true }).range(definition.from, definition.to));
				ranges.push(Decoration.line({ class: 'paraflow-footnote-row' }).range(defLine.from));
				if (!editing(activeSource, definition)) {
					ranges.push(hiddenSource.range(definition.from, definition.to),
						Decoration.widget({ widget: new LabelWidget(definition, false, onKeydown, isOwnerActive, showSyntax), side: 1 }).range(definition.from));
				} else {
					const marker = Decoration.mark({ class: 'paraflow-footnote-marker' });
					ranges.push(Decoration.mark({ class: 'paraflow-footnote-definition-source' }).range(definition.from, definition.to),
						marker.range(definition.from, definition.from + 2), marker.range(definition.to - 2, definition.to));
				}
				if (definition.references.length) ranges.push(Decoration.widget({ widget: new BacklinksWidget(definition, onKeydown), side: 1 })
					.range(defLine.to));
			}
			const prefix = view.state.sliceDoc(defLine.from, definition.from);
			for (let number = defLine.number + 1; number <= doc.lines; number++) {
				const line = doc.line(number);
				if (!line.text.startsWith(prefix)) break;
				const text = line.text.slice(prefix.length);
				if (!text.trim()) continue;
				if (!/^(?: {4}|\t)/u.test(text)) break;
				if (line.from > win.to) break;
				if (line.to >= win.from) {
					continuationRows.add(line.from);
					if (line.from < minContFrom) minContFrom = line.from;
					if (line.to > maxContTo) maxContTo = line.to;
				}
			}
		}
	}
	if (continuationRows.size > 0) {
		syntaxTree(view.state).iterate({ from: minContFrom, to: maxContTo, enter(node) {
			if (node.name === 'HyperMD-footnote' && node.to > node.from) {
				const lineFrom = doc.lineAt(node.from).from;
				if (continuationRows.has(lineFrom)) {
					ranges.push(Decoration.line({ class: 'paraflow-footnote-row' }).range(lineFrom));
				}
			}
		} });
	}
	if (target && target.from < target.to) ranges.push(Decoration.mark({ class: 'paraflow-footnote-target' }).range(target.from, target.to));
	return { decorations: Decoration.set(ranges, true), nativeOwners: Decoration.set(nativeOwners, true), hasContinuations: continuationRows.size > 0 };
}

/** Display original IDs and navigation while leaving native definition rows in place. */
export function createFootnoteExtension(options: FootnoteOptions): Extension {
	const projection = ViewPlugin.fromClass(class {
		decorations: DecorationSet;
		nativeOwners: DecorationSet = Decoration.none;
		destroyed = false;
		timer: number | undefined;
		activeSource: FootnoteRange | null = null;
		frozenSource: FootnoteRange | null = null;
		pointerPressed: boolean;
		lastCacheKey: {
			active: boolean;
			index: FootnoteIndex;
			activeFrom: number;
			activeTo: number;
			showSyntax: boolean;
			highlight: FootnoteRange | null;
			clipWindows: readonly ClipWindow[];
			tree: ReturnType<typeof syntaxTree> | null;
		} | null = null;
		pendingClick: { target: NavigationTarget; x: number; y: number } | null = null;
		cancelClick = (): void => {
			this.pendingClick = null;
			this.view.dom.ownerDocument.removeEventListener('mouseup', this.release);
		};
		move = (event: MouseEvent): void => {
			const pending = this.pendingClick;
			if (pending && Math.max(Math.abs(event.clientX - pending.x), Math.abs(event.clientY - pending.y)) > 4) this.cancelClick();
		};
		release = (event: MouseEvent): void => {
			this.move(event);
			const pending = this.pendingClick;
			this.cancelClick();
			if (!pending || event.detail > 1 || !this.view.contentDOM.contains(event.target as Node)) return;
			const target = this.navigationTarget(event);
			if (target?.from !== pending.target.from || target.id !== pending.target.id ||
				target.destination?.from !== pending.target.destination?.from || target.status !== pending.target.status) return;
			this.navigate(event, target);
		};
		isOwnerActive = (): boolean => !this.destroyed && options.isActive(this.view);
		handleKeydown = (event: KeyboardEvent): void => {
			if (this.navigate(event)) event.stopPropagation();
		};
		constructor(readonly view: EditorView) {
			const initiallyActive = options.isActive(view);
			this.pointerPressed = selectionPointerPressed(view.state);
			this.decorations = this.build();
			const doc = view.dom.ownerDocument;
			doc.addEventListener('mousemove', this.move, true);
			doc.addEventListener('pointercancel', this.cancelClick, true);
			doc.defaultView!.addEventListener('blur', this.cancelClick);
			// CM attaches its editor classes after the first decoration pass.
			queueMicrotask(() => {
				if (!this.destroyed && initiallyActive !== options.isActive(view)) view.dispatch({});
			});
		}
		update(update: ViewUpdate): void {
			if (update.docChanged || update.transactions.some(transaction => transaction.reconfigured) || !options.isActive(this.view)) this.cancelClick();
			if (options.isActive(this.view) && (this.view.compositionStarted || this.view.composing || requireCompositionState(update.state))) {
				if (update.docChanged) {
					this.decorations = this.decorations.map(update.changes);
					this.nativeOwners = this.nativeOwners.map(update.changes);
					const map = (range: FootnoteRange | null): FootnoteRange | null => range && ({ ...range,
						from: update.changes.mapPos(range.from, 1), to: update.changes.mapPos(range.to, -1) });
					this.activeSource = map(this.activeSource); this.frozenSource = map(this.frozenSource);
				}
				return;
			}
			const pointerPressed = selectionPointerPressed(update.state);
			if (update.docChanged || update.transactions.some(transaction => transaction.reconfigured)) {
				this.activeSource = null;
				this.frozenSource = null;
			} else if (pointerPressed && !this.pointerPressed) this.frozenSource = this.activeSource;
			this.pointerPressed = pointerPressed;
			this.decorations = this.build();
		}
		build(): DecorationSet {
			const state = this.view.state;
			const isActive = options.isActive(this.view);
			const index = state.field(footnoteIndexField);
			const coverage = selectionProjectionCoverage(state) ?? state.selection;
			if (!isActive || (!index.references.length && !index.definitions.length) ||
				coverage.ranges.some(range => !range.empty)) this.activeSource = null;
			else {
				const caret = state.selection.main;
				const mode = classifyCurrentSelectionMode(state);
				const findAt = (head: number): FootnoteRange | null =>
					findFootnoteAt(index.references, head) ?? findFootnoteAt(index.definitions, head);
				if (this.pointerPressed && renderedSourcePointerPosition(this.view) === caret.head) {
					this.activeSource = findAt(caret.head);
					this.frozenSource = this.activeSource;
				} else if (this.pointerPressed) {
					this.activeSource = this.frozenSource
						? ((findFootnoteAt(index.references, this.frozenSource.from) && editing(this.frozenSource, findFootnoteAt(index.references, this.frozenSource.from)!)
							? findFootnoteAt(index.references, this.frozenSource.from) : null) ??
							(findFootnoteAt(index.definitions, this.frozenSource.from) && editing(this.frozenSource, findFootnoteAt(index.definitions, this.frozenSource.from)!)
								? findFootnoteAt(index.definitions, this.frozenSource.from) : null))
						: null;
				} else if (mode === 'caret') this.activeSource = findAt(caret.head);
				else if (mode !== 'unknown' || state.selection.ranges.length !== 1 || !caret.empty ||
					!this.activeSource || caret.head < this.activeSource.from || caret.head > this.activeSource.to) this.activeSource = null;
			}
			const showSyntax = !(options.hideDefinitionMarkers?.() ?? true);
			const highlight = state.field(highlightField);
			const activeFrom = this.activeSource?.from ?? -1;
			const activeTo = this.activeSource?.to ?? -1;
			const prev = this.lastCacheKey;
			const currentTree = prev?.tree ? syntaxTree(state) : null;
			const vis = this.view.visibleRanges.length ? this.view.visibleRanges : [this.view.viewport];
			if (prev && prev.active === isActive && prev.index === index &&
				prev.activeFrom === activeFrom && prev.activeTo === activeTo &&
				prev.showSyntax === showSyntax && prev.highlight === highlight &&
				visibleRangesCovered(vis, prev.clipWindows) &&
				(prev.tree === null || prev.tree === currentTree)) {
				return this.decorations;
			}
			const clipWindows = buildClipWindows(this.view);
			const result = project(this.view, options, this.handleKeydown, this.activeSource, this.isOwnerActive, clipWindows);
			this.lastCacheKey = {
				active: isActive,
				index,
				activeFrom,
				activeTo,
				showSyntax,
				highlight,
				clipWindows,
				tree: result.hasContinuations ? syntaxTree(state) : null,
			};
			this.nativeOwners = result.nativeOwners;
			return result.decorations;
		}
		destroy(): void {
			this.destroyed = true;
			this.cancelClick();
			const doc = this.view.dom.ownerDocument;
			doc.defaultView!.clearTimeout(this.timer);
			doc.removeEventListener('mousemove', this.move, true);
			doc.removeEventListener('pointercancel', this.cancelClick, true);
			doc.defaultView!.removeEventListener('blur', this.cancelClick);
		}
		press(event: MouseEvent): boolean {
			if (isRenderedSourceGesture(event)) return false;
			this.cancelClick();
			const target = this.navigationTarget(event);
			if (!target || event.detail > 1) return false;
			this.pendingClick = { target, x: event.clientX, y: event.clientY };
			const element = (event.target as Element).closest<HTMLElement>('.paraflow-footnote-reference');
			const position = element ? renderedSourceClickPosition(event, element, (node, offset) => {
				const range = element.ownerDocument.createRange();
				range.selectNodeContents(element); range.setEnd(node, offset);
				return target.from + 2 + range.toString().length;
			}) ?? target.from + 2 : this.view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? target.from;
			handoffRenderedSourceGesture(this.view, event, position, this.isOwnerActive, [], this.cancelClick);
			// Revealing source removes the pressed widget, so browsers may omit click.
			// Register after handoff so CM completes its mouse selection before the jump.
			this.view.dom.ownerDocument.addEventListener('mouseup', this.release);
			return true;
		}
		navigationTarget(event: MouseEvent | KeyboardEvent): NavigationTarget | null {
			const focusedActivation = 'key' in event && (event.key === 'Enter' || event.key === ' ') &&
				!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
				event.target === this.view.dom.ownerDocument.activeElement;
			if ((!isFootnoteNavigationEvent(event) && !focusedActivation) || this.destroyed || this.view.compositionStarted || requireCompositionState(this.view.state) ||
				this.view.composing || !options.isActive(this.view)) return null;
			const ownerWindow = this.view.dom.ownerDocument.defaultView!;
			if (!(event.target instanceof ownerWindow.Element) || !this.view.contentDOM.contains(event.target)) return null;
			const element = event.target.closest<HTMLElement>('[data-footnote-from]');
			const index = this.view.state.field(footnoteIndexField);
			if (element) {
				const liveNote = LabelWidget.noteFor(element);
				if (liveNote && 'occurrence' in liveNote) {
					const reference = findFootnoteAt(index.references, liveNote.from) ?? liveNote;
					return referenceTarget(index, reference);
				}
				const liveBacklink = BacklinksWidget.targetFor(element);
				if (liveBacklink) {
					const destination = findFootnoteAt(index.references, liveBacklink.reference.from) ?? liveBacklink.reference;
					return { from: liveBacklink.definition.from, id: destination.id, status: destination.status, destination };
				}
				const from = Number(element.dataset.footnoteFrom);
				const reference = index.references.find(ref => ref.from === from);
				if (reference) return referenceTarget(index, reference);
				const definition = index.definitions.find(def => def.from === from);
				const destination = definition?.references.find(ref => ref.from === Number(element.dataset.footnoteTarget));
				return destination ? { from, id: destination.id, status: destination.status, destination } : null;
			}
			if (!('clientX' in event)) return null;
			// Editing removes the number mark; the source index still owns modified clicks on a reference.
			const position = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
			const reference = position === null ? undefined : index.references.find(ref => ref.from <= position && position < ref.to);
			return reference ? referenceTarget(index, reference) : null;
		}
		navigate(event: MouseEvent | KeyboardEvent, target = this.navigationTarget(event)): boolean {
			if (!target) return false;
			const { status } = target;
			if (status === 'missing' || status === 'duplicate') {
				event.preventDefault();
				options.notify(status === 'missing' ? `找不到脚注定义：${target.id}`
					: `脚注定义重复，无法确定跳转目标：${target.id}`);
				return true;
			}
			const destination = target.destination!;
			const effects: StateEffect<unknown>[] = [highlightEffect.of(destination), EditorView.scrollIntoView(destination.from, { y: 'center' })];
			foldedRanges(this.view.state).between(destination.from, destination.from, (from, to) => {
				if (from <= destination.from && to >= destination.from) effects.push(unfoldEffect.of({ from, to }));
			});
			event.preventDefault();
			this.view.dispatch({ selection: EditorSelection.cursor(destination.from), effects,
				annotations: Transaction.userEvent.of('select') });
			this.view.focus();
			const ownerWindow = this.view.dom.ownerDocument.defaultView!;
			ownerWindow.clearTimeout(this.timer);
			this.timer = ownerWindow.setTimeout(() => { this.view.dispatch({ effects: highlightEffect.of(null) }); }, 900);
			return true;
		}
	}, { decorations: plugin => plugin.decorations,
		provide: plugin => EditorView.outerDecorations.of(view => view.plugin(plugin)!.nativeOwners) });
	let cachedInlineIndex: FootnoteIndex | null = null;
	let cachedInlineFilter: ((from: number, to: number, decoration: Decoration) => boolean) | null = null;
	return [createInputStateExtension(), createSelectionPresentationSessionExtension(), createRenderedSourceClickExtension(),
		createNativeDecorationOwnership(), nativeInlineOwnership.of((state, view) => {
			if (!options.isActive(view)) return null;
			const index = state.field(footnoteIndexField);
			if (!index.references.length && !index.definitions.length) return null;
			if (index === cachedInlineIndex) return cachedInlineFilter;
			const refs = index.references, defs = index.definitions;
			cachedInlineIndex = index;
			cachedInlineFilter = (from, to, decoration) => {
				if (!isNativeReplacement(decoration)) return false;
				return containsFootnoteRange(refs, from, to) || containsFootnoteRange(defs, from, to);
			};
			return cachedInlineFilter;
		}),
		hoverTooltip((view, position) => {
			if (!options.isActive(view)) return null;
			const index = view.state.field(footnoteIndexField);
			if (!index.references.length) return null;
			const reference = index.references.find(note => note.from <= position && position <= note.to);
			if (!reference) return null;
			const definition = reference.status === 'resolved' ? index.definitions.find(note => note.id === reference.id) : null;
			return { pos: reference.from, end: reference.to, above: true, arrow: true, create: () => {
				const dom = createDetachedEl(view.dom.ownerDocument, 'div');
				dom.className = 'paraflow-footnote-tooltip';
				const body = dom.appendChild(createDetachedEl(dom.ownerDocument, 'p'));
				body.textContent = definition ? footnoteDefinitionContentFromDoc(view.state.doc, definition)
					: reference.status === 'duplicate' ? `脚注定义重复：${reference.id}` : `找不到脚注定义：${reference.id}`;
				if (definition) {
					const hint = dom.appendChild(createDetachedEl(dom.ownerDocument, 'p'));
					hint.className = 'paraflow-footnote-tooltip-hint';
					hint.textContent = '按住控制键或命令键并单击，跳转到脚注定义';
				}
				return footnoteTooltipView(dom);
			} };
		}),
		footnoteIndexField, highlightField, projection, Prec.highest(EditorView.domEventHandlers({
		mousedown: (event, view) => view.plugin(projection)!.press(event),
		click: (event, view) => {
			if (!view.plugin(projection)!.navigationTarget(event)) return false;
			// Unpaired and cancelled modified clicks must not reach native footnote navigation.
			event.preventDefault();
			return true;
		},
	}))];
}

export { FOOTNOTE_CSS } from './styles.js';
