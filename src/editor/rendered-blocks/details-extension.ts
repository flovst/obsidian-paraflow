import { createDetachedEl, createDetachedSvg } from '../../dom';
import { Language } from '@codemirror/language';
import { EditorSelection, EditorState, Prec, StateEffect, StateField, type Extension, type Range, type StateEffectType } from '@codemirror/state';
import { Decoration, Direction, EditorView, RectangleMarker, ViewPlugin, WidgetType, type DecorationSet } from '@codemirror/view';
import { compositionEnded, compositionStarted } from '../runtime/input-state.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';
import { isLineAttributesEffect } from '../runtime/rendered-dom-ownership.js';
import { setEdgePointer, setVirtualTail } from '../runtime/virtual-tail.js';
import { isNumberingIntentEffect } from '../structured-list/numbering-intent.js';
import { createSharedMathParser } from '../math/shared-parser.js';
import { createNativeDecorationOwnership, isNativeReplacement, nativeBlockOwnership } from '../runtime/native-decoration-ownership.js';
import { detailsContainersInDoc, recordDetailsDocChange, type DetailsContainer } from './details-source.js';
import { detailsParsingActive } from './details-state.js';
import { containerBlockFrame, containerInset, wrapContainerBlock, type ContainerFrame } from '../callout/container-surface.js';
import { recordCalloutLineage } from '../callout/projection.js';
import { listBlockInset } from '../paragraph/list-block-geometry.js';
import { normalizeParagraphSelectionEndpoint } from '../paragraph/selection-protection.js';
import type { DetailsOpenState } from '../../display/details-open-state.js';
import { blockWidgetShell } from '../runtime/block-widget-shell.js';

const toggle = StateEffect.define<{ from: number; open: boolean }>();
const edit = StateEffect.define<number | null>();
const hover = StateEffect.define<number | null>();
const sharedOpen = StateEffect.define<ReadonlyMap<number, boolean>>();
const languageSetState = Reflect.get(Language, 'setState') as StateEffectType<unknown>;
function isBenignTypingOrParseEffect(effect: StateEffect<unknown>): boolean {
	return effect.is(compositionStarted) || effect.is(compositionEnded) || effect.is(setVirtualTail) || effect.is(setEdgePointer) || isNumberingIntentEffect(effect) || isLineAttributesEffect(effect) || effect.is(languageSetState);
}

export interface DetailsEditingState {
	cache: DetailsOpenState;
	sourcePath: (state: EditorState) => string;
}

function icon(document: Document, pathData: string, size: number): SVGSVGElement {
	const svg = createDetachedSvg(document, 'svg');
	svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
	svg.setAttribute('aria-hidden', 'true');
	const path = svg.appendChild(createDetachedSvg(document, 'path'));
	path.setAttribute('d', pathData); return svg;
}
class Summary extends WidgetType {
	private static mounted = new WeakMap<HTMLElement, { root: HTMLElement; widget: Summary }>();
	constructor(readonly block: DetailsContainer, readonly title: string, readonly open: boolean, readonly frame: ContainerFrame | null) { super(); }
	private sameContent(other: Summary): boolean {
		return this.title === other.title && this.open === other.open && this.frame?.key === other.frame?.key;
	}
	eq(other: Summary): boolean {
		return this.block.from === other.block.from && this.block.to === other.block.to && this.block.bodyFrom === other.block.bodyFrom
			&& this.block.titleFrom === other.block.titleFrom && this.sameContent(other);
	}
	updateDOM(dom: HTMLElement): boolean {
		const mounted = Summary.mounted.get(dom);
		if (!mounted || !this.sameContent(mounted.widget)) return false;
		const from = String(this.block.from);
		if (mounted.root.dataset.paraflowDetailsFrom !== from) mounted.root.dataset.paraflowDetailsFrom = from;
		mounted.widget = this;
		return true;
	}
	toDOM(view: EditorView): HTMLElement {
		const root = createDetachedEl(view.dom.ownerDocument, 'div'); root.className = 'paraflow-details-summary';
		root.dataset.paraflowDetailsFrom = String(this.block.from);
		root.contentEditable = 'false';
		let shell!: HTMLElement;
		const current = () => Summary.mounted.get(shell)?.widget ?? this;
		const editSummary = () => {
			const active = current();
			view.dispatch({ effects: edit.of(active.block.from), selection: { anchor: active.block.titleFrom } });
			view.focus();
		};
		const button = root.appendChild(createDetachedEl(view.dom.ownerDocument, 'button'));
		button.type = 'button'; button.className = 'paraflow-details-toggle'; button.setAttribute('aria-expanded', String(this.open));
		const disclosure = icon(root.ownerDocument, this.open ? 'M3 5 L13 5 L8 12 Z' : 'M5 3 L12 8 L5 13 Z', 18);
		disclosure.setAttribute('fill', 'currentColor'); button.append(disclosure, this.title || '详细信息');
		button.addEventListener('click', event => {
			if (event.ctrlKey || event.metaKey) { editSummary(); return; }
			const active = current();
			const selection = view.state.selection.main;
			view.dispatch({ effects: toggle.of({ from: active.block.from, open: !active.open }),
				...(active.open && active.block.bodyFrom <= selection.head && selection.head < active.block.to ? { selection: { anchor: active.block.from } } : {}) });
		});
		const source = root.appendChild(createDetachedEl(view.dom.ownerDocument, 'button'));
		source.type = 'button'; source.className = 'paraflow-details-source'; source.setAttribute('aria-label', '编辑折叠区域源码');
		const sourceIcon = icon(root.ownerDocument, 'M5 4.5 1.5 8 5 11.5 M11 4.5 14.5 8 11 11.5 M9.5 3 6.5 13', 16);
		sourceIcon.setAttribute('fill', 'none'); sourceIcon.setAttribute('stroke', 'currentColor'); sourceIcon.setAttribute('stroke-width', '.8');
		sourceIcon.setAttribute('stroke-linecap', 'round'); sourceIcon.setAttribute('stroke-linejoin', 'round');
		source.append('HTML ', sourceIcon); source.addEventListener('click', editSummary);
		shell = blockWidgetShell(wrapContainerBlock(view, root, this.frame));
		Summary.mounted.set(shell, { root, widget: this });
		return shell;
	}
	destroy(dom: HTMLElement): void { Summary.mounted.delete(dom); }
	ignoreEvent(): boolean { return true; }
}
const quoteLinePrefixPattern = /^(?:[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)*[ \t]*>/u;
interface CachedDetailsFrame { readonly block: DetailsContainer; readonly frame: ContainerFrame | null }
interface Projection { opened: ReadonlyMap<number, boolean>; expanded: ReadonlySet<number>; editing: number | null; active: boolean; hovered: number | null; decorations: DecorationSet; frames: readonly CachedDetailsFrame[] }

class Background extends RectangleMarker {
	constructor(left: number, top: number, width: number, height: number, readonly frame: ContainerFrame | null) {
		super('paraflow-details-hover-rectangle', left, top, width, height);
	}
	eq(other: Background): boolean { return super.eq(other) && this.frame?.key === other.frame?.key; }
	draw(): HTMLDivElement {
		const element = super.draw();
		const fill = element.appendChild(createDetachedEl(element.ownerDocument, 'div')); fill.className = 'paraflow-details-hover-background';
		this.inset(element); return element;
	}
	update(element: HTMLElement, previous: Background): boolean { super.update(element, previous); this.inset(element); return true; }
	private inset(element: HTMLElement): void {
		const cards = this.frame?.rails.cards ?? [], last = cards.at(-1);
		element.style.setProperty('--paraflow-callout-depth', String(last ? last.depth - 1 : -1));
		element.style.setProperty('--paraflow-container-callouts', String(cards.filter(card => card.kind === 'callout').length));
		element.style.setProperty('--paraflow-callout-list-inset', last ? listBlockInset(last.listDepth ?? 0, last.listTask, last.listOrderedTask) : '0px');
	}
}

/** The last separator inside a container belongs to its closing syntax. */
function closingStart(state: EditorState, block: DetailsContainer): number {
	const closingLine = state.doc.lineAt(block.closingFrom).number;
	let blanks = 0;
	for (let number = closingLine - 1; number > 0; number--) {
		const line = state.doc.line(number);
		if (line.from < block.bodyFrom || !/^(?:[ \t]*>[ \t]?)*[ \t]*$/u.test(line.text)) break;
		blanks++;
	}
	return blanks ? state.doc.line(closingLine - (blanks % 2 === 0 ? 2 : 1)).from : block.closingFrom;
}

export function createDetailsEditing(isActive: (state: EditorState) => boolean, isHoverEnabled: () => boolean = () => true,
	shared?: DetailsEditingState): Extension {
	const EMPTY_MAP: ReadonlyMap<number, boolean> = new Map();
	const EMPTY_SET: ReadonlySet<number> = new Set();
	function readSharedOpened(state: EditorState): ReadonlyMap<number, boolean> {
		if (!shared) return EMPTY_MAP;
		const path = shared.sourcePath(state);
		return shared.cache.source(path) !== undefined ? shared.cache.opened(path, state.sliceDoc()) : EMPTY_MAP;
	}
	function project(
		state: EditorState,
		opened: ReadonlyMap<number, boolean>,
		editing: number | null,
		hovered: number | null,
		previousExpanded: ReadonlySet<number>,
		prevFrames: readonly CachedDetailsFrame[] = [],
		reuse: { oldEditFrom: number; oldEditTo: number; delta: number } | null = null,
	): Projection {
		if (!isActive(state)) return { opened, expanded: EMPTY_SET, editing: null, hovered: null, active: false, decorations: Decoration.none, frames: [] };
		const blocks = detailsContainersInDoc(state.doc);
		if (!blocks.length) return { opened, expanded: EMPTY_SET, editing: null, hovered: null, active: true, decorations: Decoration.none, frames: [] };
		const ranges: Range<Decoration>[] = [];
		const expanded = new Set<number>();
		const frames: CachedDetailsFrame[] = [];
		const sameCount = prevFrames.length === blocks.length;
		let hiddenTo = -1;
		for (const [index, block] of blocks.entries()) {
			if (block.from < hiddenTo) {
				frames.push({ block, frame: null });
				continue;
			}
			if (block.from === editing) {
				hiddenTo = block.to;
				frames.push({ block, frame: null });
				continue;
			}
			const selectedBody = state.selection.ranges.some(range => range.to >= block.bodyFrom && range.from < block.bodyTo &&
				(range.empty || previousExpanded.has(block.from)));
			const open = (opened.get(block.from) ?? block.open) || selectedBody;
			if (open) expanded.add(block.from);
			const lineText = state.doc.lineAt(block.from).text;
			let frame: ContainerFrame | null = null;
			if (quoteLinePrefixPattern.test(lineText)) {
				const prev = sameCount ? prevFrames[index] : prevFrames.find(item => item.block === block);
				const outer = prev?.frame?.rails.cards[0];
				if (
					prev?.frame && outer && reuse && (
						(reuse.oldEditTo < 0 && prev.block.from === block.from && prev.block.headerTo === block.headerTo) ||
						(prev.block.from === block.from && prev.block.headerTo === block.headerTo && reuse.oldEditFrom > outer.to + 2) ||
						(prev.block.from + reuse.delta === block.from && prev.block.headerTo + reuse.delta === block.headerTo &&
							reuse.oldEditTo + 2 < outer.from && (outer.listDepth ?? 0) === 0 && lineText.startsWith('>'))
					)
				) {
					frame = prev.frame;
				} else {
					frame = containerBlockFrame(state, block.from, block.headerTo);
				}
			}
			frames.push({ block, frame });
			const widget = new Summary(block, state.sliceDoc(block.titleFrom, block.titleTo), open, frame);
			ranges.push(Decoration.replace({ block: true, widget, inclusive: true }).range(block.from, open ? block.headerTo : block.to));
			if (open) {
				const closeAt = closingStart(state, block);
				const closeLine = state.doc.lineAt(closeAt).number;
				for (let line = state.doc.lineAt(block.bodyFrom).number; line < closeLine; line++) {
					ranges.push(Decoration.line({ attributes: { class: 'paraflow-details-body-line',
						'data-paraflow-details-from': String(block.from) } }).range(state.doc.line(line).from));
				}
				ranges.push(Decoration.replace({ block: true, inclusive: true }).range(closeAt, block.to));
			} else hiddenTo = block.to;
		}
		return { opened, expanded, editing, hovered, active: true, decorations: Decoration.set(ranges, true), frames };
	}
	const field = StateField.define<Projection>({
		create: state => project(state, readSharedOpened(state), null, null, EMPTY_SET),
		update(value, transaction) {
			if (transaction.docChanged) {
				recordDetailsDocChange(transaction.startState.doc, transaction.newDoc, transaction.changes);
				recordCalloutLineage(transaction);
			}
			if (!transaction.docChanged && !transaction.selection && transaction.effects.length === 1 && transaction.effects[0]!.is(hover)) {
				return value.hovered === transaction.effects[0].value ? value : { ...value, hovered: transaction.effects[0].value };
			}
			const hasDetailsEffect = transaction.effects.some(e => !isBenignTypingOrParseEffect(e));
			let opened = value.opened, expanded = value.expanded, editing = value.editing, hovered = value.hovered;
			if (shared && shared.sourcePath(transaction.startState) !== shared.sourcePath(transaction.state)) {
				return project(transaction.state, readSharedOpened(transaction.state), null, null, EMPTY_SET);
			}
			const nextActive = isActive(transaction.state);
			const nextBlocks = nextActive ? detailsContainersInDoc(transaction.newDoc) : [];
			if (!hasDetailsEffect && nextActive === value.active) {
				if (!nextBlocks.length && !value.decorations.size && !opened.size && editing === null && hovered === null) {
					return value;
				}
				if (!transaction.docChanged && !transaction.reconfigured && nextActive) {
					const overlapsAnyBody = (sel: EditorSelection) => sel.ranges.some(r => nextBlocks.some(b => r.to >= b.bodyFrom && r.from < b.bodyTo));
					if (editing === null && !overlapsAnyBody(transaction.startState.selection) && !overlapsAnyBody(transaction.newSelection)) {
						return value;
					}
				}
			}
			const prevBlocks = transaction.docChanged && value.active ? detailsContainersInDoc(transaction.startState.doc) : null;
			if (transaction.docChanged) {
				if (opened.size) opened = new Map([...opened].map(([from, open]) => [transaction.changes.mapPos(from), open]));
				if (expanded.size) expanded = new Set([...expanded].map(from => transaction.changes.mapPos(from)));
				if (editing !== null) editing = transaction.changes.mapPos(editing);
			}
			for (const effect of transaction.effects) {
				if (effect.is(toggle)) {
					opened = new Map([...opened, [effect.value.from, effect.value.open]]);
					expanded = new Set([...expanded].filter(from => from !== effect.value.from));
				}
				if (effect.is(edit)) editing = effect.value;
				if (effect.is(hover)) hovered = effect.value;
				if (effect.is(sharedOpen)) opened = effect.value;
			}
			if (editing !== null) {
				const block = nextBlocks.find(block => block.from === editing);
				if (!block || transaction.newSelection.main.head < block.from || transaction.newSelection.main.head > block.to) editing = null;
			}
			if (
				transaction.docChanged && !transaction.reconfigured && !hasDetailsEffect &&
				nextActive && value.active && editing === null && value.editing === null &&
				prevBlocks && nextBlocks.length === prevBlocks.length && nextBlocks.every((b, i) => b === prevBlocks[i]) &&
				!transaction.startState.selection.ranges.some(r => nextBlocks.some(b => r.to >= b.bodyFrom && r.from < b.bodyTo)) &&
				!transaction.newSelection.ranges.some(r => nextBlocks.some(b => r.to >= b.bodyFrom && r.from < b.bodyTo))
			) {
				return value;
			}
			let reuse: { oldEditFrom: number; oldEditTo: number; delta: number } | null = null;
			if (!transaction.reconfigured && !hasDetailsEffect) {
				if (!transaction.docChanged) {
					reuse = { oldEditFrom: Infinity, oldEditTo: -1, delta: 0 };
				} else {
					let oldEditFrom = Infinity, oldEditTo = -1, delta = 0, safe = true;
					transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
						if (!safe) return;
						if (!isSingleLineBlockStructureStable(transaction.startState.doc, transaction.newDoc, fromA, toA, fromB, toB)) { safe = false; return; }
						if (fromA < oldEditFrom) oldEditFrom = fromA;
						if (toA > oldEditTo) oldEditTo = toA;
						delta += (toB - fromB) - (toA - fromA);
					});
					if (safe) reuse = { oldEditFrom, oldEditTo, delta };
				}
			}
			return project(transaction.state, opened, editing, hovered, expanded, value.frames, reuse);
		},
		provide: field => [EditorView.decorations.from(field, value => value.decorations),
			EditorView.atomicRanges.of(view => view.state.field(field).decorations)],
	});
	const synchronization = shared ? ViewPlugin.define(view => {
		let path = shared.sourcePath(view.state), stopped = false, pending = false, active = isActive(view.state);
		const schedule = () => {
			if (pending) return;
			pending = true;
			queueMicrotask(() => {
				pending = false;
				if (stopped) return;
				const cachedSource = shared.cache.source(path);
				if (cachedSource === undefined) return;
				const currentSource = view.state.sliceDoc();
				if (cachedSource !== currentSource) return;
				const opened = shared.cache.opened(path, currentSource), previous = view.state.field(field);
				const close = isActive(view.state) && previous.editing === null && opened.size > 0
					? detailsContainersInDoc(view.state.doc).find(block =>
						opened.get(block.from) === false
						&& block.bodyFrom <= view.state.selection.main.head && view.state.selection.main.head < block.to)
					: undefined;
				if (opened === previous.opened && !close) return;
				view.dispatch({ effects: sharedOpen.of(opened), ...(close ? { selection: { anchor: close.from } } : {}) });
			});
		};
		let release = shared.cache.subscribe(path, schedule);
		if (shared.cache.source(path) !== undefined) schedule();
		return {
			update(update) {
				const nextActive = isActive(update.state);
				// Host mode changes and later selection restoration can reuse the same editor.
				if (nextActive && (!active || update.selectionSet) && shared.cache.source(path) !== undefined) schedule();
				active = nextActive;
				const nextPath = shared.sourcePath(update.state);
				if (nextPath !== path) {
					release(); path = nextPath;
					release = shared.cache.subscribe(path, schedule);
					if (shared.cache.source(path) !== undefined) schedule();
				} else if (update.docChanged && shared.cache.source(path) !== undefined) {
					const cachedSource = shared.cache.source(path)!;
					if (shared.cache.opened(path, cachedSource).size === 0 && !update.transactions.some(tr => tr.effects.some(e => e.is(toggle)))) {
						shared.cache.remove(path);
					} else {
						for (const transaction of update.transactions) {
							if (transaction.docChanged) shared.cache.update(path, transaction.startState.sliceDoc(), transaction.state.sliceDoc(), transaction.changes);
						}
					}
				}
				for (const transaction of update.transactions) for (const effect of transaction.effects) {
					if (effect.is(toggle)) {
						const src = transaction.state.sliceDoc();
						shared.cache.initialize(path, src);
						shared.cache.set(path, src, effect.value.from, effect.value.open);
					}
				}
			},
			destroy() { stopped = true; release(); },
		};
	}) : [];
	const pointer = ViewPlugin.define(view => {
		let paintedHover = false;
		const paintControls = () => {
			const hovered = view.state.field(field).hovered;
			if (hovered === null && !paintedHover) return;
			const blocks = detailsContainersInDoc(view.state.doc);
			const block = hovered !== null ? blocks.find(item => item.from === hovered) : undefined;
			paintedHover = Boolean(block);
			for (const summary of view.contentDOM.querySelectorAll<HTMLElement>('.paraflow-details-summary')) {
				const from = Number(summary.dataset.paraflowDetailsFrom);
				const visible = !!block && block.from <= from && from < block.to;
				if (summary.classList.contains('paraflow-details-source-visible') !== visible) {
					summary.classList.toggle('paraflow-details-source-visible', visible);
				}
			}
		};
		const setHovered = (target: EventTarget | null) => {
			let from: number | null = null;
			const blocks = isActive(view.state) ? detailsContainersInDoc(view.state.doc) : [];
			if (blocks.length && target instanceof view.dom.ownerDocument.defaultView!.Element) {
				const tagged = target.closest<HTMLElement>('[data-paraflow-details-from]');
				const position = tagged ? Number(tagged.dataset.paraflowDetailsFrom) : view.posAtDOM(target);
				from = blocks.find(block => block.from <= position && position < block.to)?.from ?? null;
			}
			if (view.state.field(field).hovered !== from) view.dispatch({ effects: hover.of(from) });
			paintControls();
		};
		// Rendered widgets own their input events; disclosure hover spans them too.
		const enter = (event: Event) => setHovered(event.target), leave = () => setHovered(null);
		view.contentDOM.addEventListener('pointerover', enter); view.contentDOM.addEventListener('pointerleave', leave);
		return {
			update() { paintControls(); },
			destroy() { view.contentDOM.removeEventListener('pointerover', enter); view.contentDOM.removeEventListener('pointerleave', leave); },
		};
	});
	const background = ViewPlugin.define(view => {
		const element = createDetachedEl(view.dom.ownerDocument, 'div');
		element.className = 'cm-layer cm-layer-above paraflow-details-hover-layer';
		element.setAttribute('aria-hidden', 'true');
		const initialHovered = isHoverEnabled() && isActive(view.state) ? view.state.field(field).hovered : null;
		const initialOpacity = initialHovered !== null ? '1' : '0';
		element.style.opacity = initialOpacity;
		view.scrollDOM.appendChild(element);
		let currentMarker: Background | null = null;
		let markerDom: HTMLElement | null = null;
		let scaleX = 1, scaleY = 1;
		const syncScale = () => {
			if (view.scaleX !== scaleX || view.scaleY !== scaleY) {
				scaleX = view.scaleX; scaleY = view.scaleY;
				element.style.transform = scaleX !== 1 || scaleY !== 1 ? `scale(${1 / scaleX}, ${1 / scaleY})` : '';
			}
		};
		syncScale();
		const measureReq = {
			read: (): Background | 'clear' | null => {
				const hovered = isHoverEnabled() && isActive(view.state) ? view.state.field(field).hovered : null;
				if (hovered === null) return null;
				const block = detailsContainersInDoc(view.state.doc).find(block => block.from === hovered);
				if (!block) return null;
				if (view.state.field(field).editing === block.from) return 'clear';
				const content = view.contentDOM.getBoundingClientRect();
				const first = view.lineBlockAt(block.from), last = view.lineBlockAt(block.to);
				const scroll = view.scrollDOM.getBoundingClientRect();
				const left = (view.textDirection === Direction.LTR ? scroll.left : scroll.right - view.scrollDOM.clientWidth * view.scaleX) - view.scrollDOM.scrollLeft * view.scaleX;
				const top = scroll.top - view.scrollDOM.scrollTop * view.scaleY;
				const frame = quoteLinePrefixPattern.test(view.state.doc.lineAt(block.from).text) ? containerBlockFrame(view.state, block.from, block.headerTo) : null;
				return new Background(content.left - left, view.documentTop + first.top - top, content.width, last.bottom - first.top, frame);
			},
			write: (next: Background | 'clear' | null) => {
				syncScale();
				if (next === null) return;
				if (next === 'clear') {
					markerDom?.remove(); markerDom = null; currentMarker = null;
					return;
				}
				if (markerDom && currentMarker) {
					if (!next.eq(currentMarker)) next.update(markerDom, currentMarker);
				} else {
					markerDom = next.draw();
					element.replaceChildren(markerDom);
				}
				currentMarker = next;
			},
		};
		if (initialHovered !== null) {
			view.requestMeasure(measureReq);
		}
		return {
			update(update) {
				const nextHovered = isHoverEnabled() && isActive(update.state) ? update.state.field(field).hovered : null;
				const opacity = nextHovered !== null ? '1' : '0';
				if (element.style.opacity !== opacity) element.style.opacity = opacity;
				if (nextHovered !== null) view.requestMeasure(measureReq);
			},
			destroy() { element.remove(); },
		};
	});
	const pointerSelection = EditorState.transactionFilter.of(transaction => {
		if (!transaction.isUserEvent('select.pointer') || transaction.docChanged || !isActive(transaction.state)) return transaction;
		const projection = transaction.state.field(field);
		const blocks = detailsContainersInDoc(transaction.state.doc);
		if (!blocks.length) return transaction;
		const map = (position: number) => {
			let result = position;
			const editing = blocks.find(block => block.from === projection.editing);
			for (const block of [...blocks].reverse()) {
				if (editing && editing.from <= block.from && block.to <= editing.to) continue;
				const open = projection.expanded.has(block.from);
				const closing = closingStart(transaction.state, block);
				if ((!open && block.headerTo <= result || open && closing <= result) && result <= block.to) {
					result = block.to < transaction.state.doc.length
						? normalizeParagraphSelectionEndpoint(transaction.state, block.to + 1, 1)
						: block.from;
				}
			}
			return result;
		};
		const selection = transaction.newSelection;
		const ranges = selection.ranges.map(range => EditorSelection.range(map(range.anchor), map(range.head)));
		if (ranges.every((range, index) => range.eq(selection.ranges[index]!))) return transaction;
		return [transaction, { selection: EditorSelection.create(ranges, selection.mainIndex), sequential: true }];
	});
	return [detailsParsingActive.of(true), createSharedMathParser(), Prec.highest(field), synchronization, pointer, background, pointerSelection,
		nativeBlockOwnership.of(state => {
			if (!isActive(state)) return null;
			const blocks = detailsContainersInDoc(state.doc);
			if (!blocks.length) return null;
			const minFrom = blocks[0]!.from;
			let maxHeaderTo = -1, maxTo = -1;
			for (let i = 0; i < blocks.length; i++) {
				const b = blocks[i]!;
				if (b.headerTo > maxHeaderTo) maxHeaderTo = b.headerTo;
				if (b.to > maxTo) maxTo = b.to;
			}
			return (from, to, decoration) => {
				if (from < minFrom || from > maxHeaderTo || to > maxTo || !isNativeReplacement(decoration)) return false;
				let low = 0, high = blocks.length;
				while (low < high) {
					const mid = (low + high) >>> 1;
					if (blocks[mid]!.from <= from) low = mid + 1;
					else high = mid;
				}
				for (let i = low - 1; i >= 0; i--) {
					const block = blocks[i]!;
					if (from <= block.headerTo && to > block.headerTo && to <= block.to) return true;
				}
				return false;
			};
		}), createNativeDecorationOwnership(), EditorView.baseTheme({
			'.paraflow-details-summary': { display: 'flex', position: 'relative', alignItems: 'center', lineHeight: 'inherit', minHeight: '1.5em' },
			'.markdown-source-view.mod-cm6 & .cm-content .paraflow-details-summary': { display: 'flex' },
			'.paraflow-details-hover-layer': { zIndex: '150', opacity: '0', transition: 'opacity 160ms ease', pointerEvents: 'none' },
			'.paraflow-details-hover-rectangle': { boxSizing: 'border-box', paddingInlineStart: containerInset,
				paddingInlineEnd: 'calc(var(--paraflow-container-callouts) * var(--paraflow-callout-padding, 12px))' },
			'.paraflow-details-hover-background': { backgroundColor: 'rgba(0,0,0,.035)', height: '100%' },
			'.paraflow-details-summary button': { color: 'inherit', font: 'inherit', background: 'transparent', boxShadow: 'none', border: 'none', padding: '0', cursor: 'pointer' },
			'.paraflow-details-toggle': { display: 'inline-flex', alignItems: 'center', gap: '.25em' },
			'.paraflow-details-summary .paraflow-details-source': { display: 'inline-flex', alignItems: 'center', gap: '.25em', marginInlineStart: 'auto', fontSize: '.75em', color: 'var(--text-muted)', opacity: '0', transition: 'opacity 160ms ease' },
			'.paraflow-details-summary.paraflow-details-source-visible .paraflow-details-source,.paraflow-details-summary:focus-within .paraflow-details-source': { opacity: '1' },
		})];
}
