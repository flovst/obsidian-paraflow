import { isSingleLineBlockStructureStable, markdownText } from '../runtime/source-markdown.js';
import { createDetachedEl } from '../../dom';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { Prec, StateField, type EditorState, type Extension, type Range, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from '@codemirror/view';
import type { Tree } from '@lezer/common';
import { parser } from '@lezer/markdown';
import { metadataGrammar, nativeInlineGrammarFor, standaloneBreakGrammar } from '../markdown-grammar.js';
import { mathRangeIndex, acceptedMath } from '../math/syntax.js';
import { bindRenderedSourceClick, createRenderedSourceClickExtension } from '../runtime/rendered-source-click.js';
import { createRenderedSourceNavigation, renderedSourceHit, type VisualPosition } from '../runtime/navigation-core.js';
import { createNativeDecorationOwnership, nativeBlockOwnership, nativeInlineOwnership, isNativeReplacement } from '../runtime/native-decoration-ownership.js';
import { nativeCellSourceEditing } from '../table/native-cell-source.js';
import { isNumberingIntentEffect } from '../structured-list/numbering-intent.js';
import { compositionEnded, compositionStarted } from '../runtime/input-state.js';
import { pendingMathRanges } from '../math/candidate-ranges.js';
import { confirmedSyntaxEnd } from './syntax.js';
import {
	recordPartialConfirmedTo,
	shouldDeferViewportBackgroundTick,
	viewportParseBudgetExtension,
} from './viewport-parse-budget.js';

const lineBreakOwners = new WeakMap<EditorView, () => boolean>();

const htmlBreak = /^<br[ \t]*\/?[ \t]*>$/iu;
const breakGrammar = parser.configure([metadataGrammar, standaloneBreakGrammar]);

export type LineBreakKind = 'hard' | 'html';

export interface LineBreakProjectionEntry {
	readonly from: number;
	readonly kind: LineBreakKind;
	readonly to: number;
}

export interface LineBreakProjectionState {
	readonly complete: boolean;
	readonly entries: readonly LineBreakProjectionEntry[];
}

interface LineBreakFieldState extends LineBreakProjectionState {
	readonly confirmedTo: number;
	readonly tree: Tree | null;
	readonly activeHtmlIndices: readonly number[];
	readonly decorationsByOptions: readonly DecorationSet[];
}

class LineBreakWidget extends WidgetType {
	private static readonly cleanups = new WeakMap<HTMLElement, () => void>();
	constructor(private readonly kind: LineBreakKind, private readonly text: string, private readonly from = 0) { super(); }

	eq(other: WidgetType): boolean {
		return other instanceof LineBreakWidget && other.kind === this.kind && other.text === this.text;
	}

	ignoreEvent(): boolean { return this.kind === 'hard'; }

	toDOM(view: EditorView): HTMLElement {
		const document = view.dom.ownerDocument;
		const root = createDetachedEl(document, 'span');
		root.className = 'paraflow-line-break-marker' + (this.kind === 'html' ? ' paraflow-html-break-hint' : '');
		root.dataset.breakKind = this.kind;
		root.setAttribute('aria-hidden', 'true');
		root.textContent = this.text;
		if (this.kind === 'html') {
			root.dataset.breakFrom = String(this.from);
			const fallbackFrom = this.from;
			const textLen = this.text.length;
			LineBreakWidget.cleanups.set(root, bindRenderedSourceClick(
				view,
				root,
				(node, offset) => resolveHtmlBreakClickPos(view, root, fallbackFrom, textLen, node, offset),
				() => lineBreakOwners.get(view)?.() ?? false,
			));
		}
		return root;
	}
	coordsAt(dom: HTMLElement, position: number): DOMRect | null {
		return this.kind === 'html' ? sourceCharacterRect(dom, position) : null;
	}
	destroy(dom: HTMLElement): void {
		if (this.kind === 'html') { LineBreakWidget.cleanups.get(dom)!(); LineBreakWidget.cleanups.delete(dom); }
	}
}

function resolveHtmlBreakEntry(view: EditorView, dom: HTMLElement): LineBreakProjectionEntry | null {
	const entries = requireLineBreakProjectionState(view.state).entries;
	const domPos = view.posAtDOM(dom, 0);
	const byPos = entries.find(entry => entry.kind === 'html' && (entry.from === domPos || entry.to === domPos));
	if (byPos) return byPos;
	const initialFrom = Number(dom.dataset.breakFrom);
	return Number.isInteger(initialFrom)
		? entries.find(entry => entry.kind === 'html' && entry.from === initialFrom) ?? null
		: null;
}

function resolveHtmlBreakClickPos(
	view: EditorView,
	root: HTMLElement,
	fallbackFrom: number,
	textLen: number,
	node: Node,
	offset: number,
): number | null {
	const baseFrom = resolveHtmlBreakEntry(view, root)?.from ?? fallbackFrom;
	if (node === root.firstChild) return baseFrom + offset;
	if (node === root) return baseFrom + (offset ? textLen : 0);
	return null;
}

function sourceCharacterRect(element: HTMLElement, offset: number): DOMRect {
	const range = element.ownerDocument.createRange();
	range.setStart(element.firstChild!, offset);
	range.collapse(true);
	return range.getBoundingClientRect();
}

function terminalBreakPosition(view: EditorView, node: Node, offset: number): number | null {
	const terminal = [...view.contentDOM.querySelectorAll<HTMLElement>('.paraflow-html-break-empty-line')]
		.find(element => element.closest('.cm-editor') === view.dom);
	if (!terminal) return null;
	if (node === terminal || terminal.contains(node)) return view.state.doc.length;
	const widget = terminal.parentElement!, line = widget.parentElement!;
	// Chromium resolves the empty visual row after the widget; the host CM may map it to the tag above.
	return node === line && offset > [...line.childNodes].indexOf(widget) ? view.state.doc.length : null;
}

function closestBreakCharacterOffset(hint: HTMLElement, length: number, x: number): number {
	let closest = 0;
	let distance = Infinity;
	for (let offset = 0; offset <= length; offset += 1) {
		const current = Math.abs(sourceCharacterRect(hint, offset).left - x);
		if (current < distance) { closest = offset; distance = current; }
	}
	return closest;
}

function isPointOutsideRect(rect: DOMRect, x: number, y: number): boolean {
	return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

function breakCharacterAt(view: EditorView, { x, y }: { x: number; y: number }): VisualPosition | null {
	const hints = view.contentDOM.querySelectorAll<HTMLElement>('.paraflow-line-break-marker[data-break-kind="html"]');
	for (const hint of hints) {
		if (hint.closest('.cm-editor') !== view.dom) continue;
		if (isPointOutsideRect(hint.getBoundingClientRect(), x, y)) continue;
		const entry = resolveHtmlBreakEntry(view, hint);
		if (!entry) continue;
		return { position: entry.from + closestBreakCharacterOffset(hint, entry.to - entry.from, x), assoc: 1 };
	}
	return null;
}

class HtmlBreakWidget extends WidgetType {
	constructor(private readonly terminal = false) { super(); }
	eq(other: WidgetType): boolean { return other instanceof HtmlBreakWidget && other.terminal === this.terminal; }
	get lineBreaks(): number { return 1; }
	ignoreEvent(): boolean { return false; }
	toDOM(view: EditorView): HTMLElement {
		const root = createDetachedEl(view.dom.ownerDocument, 'span');
		root.className = 'paraflow-html-break';
		root.append(createDetachedEl(view.dom.ownerDocument, 'br'));
		if (this.terminal) {
			const line = createDetachedEl(view.dom.ownerDocument, 'span'); line.className = 'paraflow-html-break-empty-line';
			root.append(line);
		}
		return root;
	}
}

export function discoverLineBreakEntries(state: EditorState, maxTo = state.doc.length): readonly LineBreakProjectionEntry[] {
	if (maxTo <= 0) return [];
	const fullSource = markdownText(state.doc);
	const source = maxTo >= fullSource.length ? fullSource : fullSource.slice(0, maxTo);
	if (!/(?:\\| {2})\n|<br/iu.test(source)) return [];
	const excluded: Array<{ from: number; to: number }> = [];
	syntaxTree(state).iterate({ from: 0, to: maxTo, enter(node) {
		if (/(?:^|[ _])(?:math|comment)(?:$|[ _-])/u.test(node.name)) excluded.push({ from: node.from, to: node.to });
	} });
	const entries: LineBreakProjectionEntry[] = [];
	const add = (from: number, to: number, kind: LineBreakKind): void => {
		if (to <= maxTo && !excluded.some(range => range.from < to && from < range.to)) entries.push({ from, to, kind });
	};
	// A document parse retains source coordinates through list/quote prefixes and
	// excludes literal code, math and comments before their contents are visited.
	breakGrammar.configure(nativeInlineGrammarFor(mathRangeIndex(state).expressions)).parse(source).iterate({ enter(node) {
		if (node.name === 'HardBreak') add(node.from, node.to - 1, 'hard');
		else if (node.name === 'HTMLTag' && htmlBreak.test(source.slice(node.from, node.to))) add(node.from, node.to, 'html');
		else if (node.name === 'StandaloneBreaks') {
			for (const match of source.slice(node.from, node.to).matchAll(/<br[ \t]*\/?[ \t]*>/giu))
				add(node.from + match.index, node.from + match.index + match[0].length, 'html');
		}
	} });
	return Object.freeze(entries);
}

const hardBreakWidget = new LineBreakWidget('hard', '↓');
const nonTerminalHtmlBreakWidget = new HtmlBreakWidget(false);
const terminalHtmlBreakWidget = new HtmlBreakWidget(true);

function computeActiveHtmlIndices(state: EditorState, entries: readonly LineBreakProjectionEntry[]): readonly number[] {
	if (entries.length === 0) return [];
	const active: number[] = [];
	for (const range of state.selection.ranges) {
		if (!range.empty) continue;
		const head = range.head;
		let low = 0, high = entries.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (entries[mid]!.to < head) low = mid + 1;
			else high = mid;
		}
		for (let i = low; i < entries.length && entries[i]!.from <= head; i++) {
			if (entries[i]!.kind === 'html' && entries[i]!.from <= head && head <= entries[i]!.to) {
				if (!active.includes(i)) active.push(i);
			}
		}
	}
	active.sort((a, b) => a - b);
	return active;
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

function project(state: EditorState, entries: readonly LineBreakProjectionEntry[], activeSet: ReadonlySet<number>, options: number): DecorationSet {
	if (entries.length === 0) return Decoration.none;
	const decorations: Range<Decoration>[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.kind === 'hard') {
			if (options & 1) decorations.push(Decoration.widget({ side: 1, widget: hardBreakWidget }).range(entry.to));
			continue;
		}
		const active = (options & 4) !== 0 && activeSet.has(index);
		if (active) {
			decorations.push(Decoration.mark({ class: 'paraflow-html-break-source paraflow-html-break-hint' }).range(entry.from, entry.to));
		} else {
			decorations.push(Decoration.replace({ widget: options & 2 ?
				new LineBreakWidget('html', state.doc.sliceString(entry.from, entry.to), entry.from) : undefined }).range(entry.from, entry.to));
		}
		// Source editing and hint visibility must not change the owner of the break.
		// A physical newline directly after the tag already supplies that break.
		if (entry.to === state.doc.length || state.doc.lineAt(entry.to).to !== entry.to) {
			decorations.push(Decoration.widget({
				side: -1,
				widget: entry.to === state.doc.length ? terminalHtmlBreakWidget : nonTerminalHtmlBreakWidget,
			}).range(entry.to));
		}
	}
	return Decoration.set(decorations, true);
}

function createLazyDecorationsByOptions(
	state: EditorState,
	entries: readonly LineBreakProjectionEntry[],
	activeHtmlIndices: readonly number[],
): readonly DecorationSet[] {
	if (entries.length === 0) {
		return Object.freeze([
			Decoration.none, Decoration.none, Decoration.none, Decoration.none,
			Decoration.none, Decoration.none, Decoration.none, Decoration.none,
		]);
	}
	const slots = new Array<DecorationSet | undefined>(8);
	const activeSet = new Set(activeHtmlIndices);
	const proxy: DecorationSet[] = [];
	for (let opt = 0; opt < 8; opt++) {
		const option = opt;
		Object.defineProperty(proxy, option, {
			enumerable: true,
			get() {
				return slots[option] ??= project(state, entries, activeSet, option);
			},
		});
	}
	return Object.freeze(proxy);
}

function buildFromEntries(
	state: EditorState,
	tree: Tree | null,
	complete: boolean,
	confirmedTo: number,
	entries: readonly LineBreakProjectionEntry[],
): LineBreakFieldState {
	const activeHtmlIndices = computeActiveHtmlIndices(state, entries);
	return Object.freeze({
		complete,
		confirmedTo,
		entries,
		tree,
		activeHtmlIndices,
		decorationsByOptions: createLazyDecorationsByOptions(state, entries, activeHtmlIndices),
	});
}

function build(state: EditorState): LineBreakFieldState {
	const tree = syntaxTree(state);
	const complete = syntaxTreeAvailable(state, state.doc.length);
	const confirmedTo = complete ? state.doc.length : confirmedSyntaxEnd(state);
	const entries = confirmedTo > 0 ? discoverLineBreakEntries(state, confirmedTo) : [];
	return buildFromEntries(state, tree, complete, confirmedTo, entries);
}

const breakSensitiveChars = /[\n\\<>`~$]/u;

function isInsideAngleTagOnLine(lineText: string, relFrom: number, relTo: number): boolean {
	const ltBefore = lineText.lastIndexOf('<', relFrom);
	return ltBefore >= 0 && lineText.indexOf('>', ltBefore) >= relTo;
}

function isSafeLineBreakSpan(
	transaction: Transaction,
	entries: readonly LineBreakProjectionEntry[],
	oldDocLen: number,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
	ins: string,
): boolean {
	if (breakSensitiveChars.test(ins)) return false;
	const oldSlice = fromA < toA ? transaction.startState.doc.sliceString(fromA, toA) : '';
	if (breakSensitiveChars.test(oldSlice)) return false;
	const oldLine = transaction.startState.doc.lineAt(fromA);
	const newLine = transaction.newDoc.lineAt(fromB);
	if (toA > oldLine.to || toB > newLine.to) return false;
	// Editing at line end or changing trailing spaces/backslash could create or destroy a HardBreak.
	if (/(?:\\| {2})$/u.test(oldLine.text) || /(?:\\| {2})$/u.test(newLine.text)) return false;
	if (isInsideAngleTagOnLine(oldLine.text, fromA - oldLine.from, toA - oldLine.from)) return false;
	// Touching document end when a terminal <br> sits at oldDocLen alters its terminal break widget.
	if (toA === oldDocLen && entries.at(-1)?.to === oldDocLen) return false;
	return !entries.some(e => fromA <= e.to && e.from <= toA);
}

function spanCoveredByLineBreakPrefix(value: LineBreakFieldState, fromA: number, toA: number): boolean {
	if (value.complete) return true;
	return toA < value.confirmedTo || fromA > value.confirmedTo + 2;
}

function canFastMapLineBreakPrefix(value: LineBreakFieldState, transaction: Transaction): boolean {
	if (transaction.reconfigured) return false;
	if (!value.complete && value.confirmedTo < 4096) return false;
	return !transaction.effects.some(effect =>
		!isNumberingIntentEffect(effect) && !effect.is(compositionStarted) && !effect.is(compositionEnded));
}

function mapLineBreakEntries(
	entries: readonly LineBreakProjectionEntry[],
	transaction: Transaction,
	spanCount: number,
	maxToA: number,
	firstChange: number,
	delta: number,
): readonly LineBreakProjectionEntry[] {
	if (entries.length === 0) return entries;
	return Object.freeze(spanCount === 1
		? entries.map(entry => entry.to < maxToA ? entry : { from: entry.from + delta, to: entry.to + delta, kind: entry.kind })
		: entries.map(entry => entry.to < firstChange ? entry : {
			from: transaction.changes.mapPos(entry.from, 1),
			to: transaction.changes.mapPos(entry.to, -1),
			kind: entry.kind,
		}));
}

function tryFastMapLineBreakState(value: LineBreakFieldState, transaction: Transaction): LineBreakFieldState | null {
	if (!canFastMapLineBreakPrefix(value, transaction)) return null;
	let safe = true;
	let firstChange = Infinity;
	let maxToA = -1;
	let minFromB = Infinity;
	let maxToB = -1;
	let oldLineFrom = -1;
	let spanCount = 0;
	const oldDocLen = transaction.startState.doc.length;
	transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (!safe) return;
		spanCount++;
		const olFrom = transaction.startState.doc.lineAt(fromA).from;
		if (oldLineFrom === -1) oldLineFrom = olFrom;
		else if (olFrom !== oldLineFrom) { safe = false; return; }
		if (fromA < firstChange) firstChange = fromA;
		if (toA > maxToA) maxToA = toA;
		if (fromB < minFromB) minFromB = fromB;
		if (toB > maxToB) maxToB = toB;
		if (!spanCoveredByLineBreakPrefix(value, fromA, toA) ||
			!isSafeLineBreakSpan(transaction, value.entries, oldDocLen, fromA, toA, fromB, toB, inserted.toString())) {
			safe = false;
		}
	});
	if (!safe || spanCount === 0) return null;
	if (!isSingleLineBlockStructureStable(
		transaction.startState.doc, transaction.newDoc, firstChange, maxToA, minFromB, maxToB)) {
		return null;
	}
	const delta = transaction.newDoc.length - oldDocLen;
	const entries = mapLineBreakEntries(value.entries, transaction, spanCount, maxToA, firstChange, delta);
	const confirmedTo = value.complete ? transaction.newDoc.length : transaction.changes.mapPos(value.confirmedTo, 1);
	return buildFromEntries(transaction.state, null, value.complete, confirmedTo, entries);
}

function updateSelectionOnlyLineBreakState(value: LineBreakFieldState, transaction: Transaction): LineBreakFieldState {
	if (!transaction.selection || value.entries.length === 0) return value;
	const nextActive = computeActiveHtmlIndices(transaction.state, value.entries);
	if (sameNumberArray(value.activeHtmlIndices, nextActive)) return value;
	return Object.freeze({
		...value,
		activeHtmlIndices: nextActive,
		decorationsByOptions: createLazyDecorationsByOptions(transaction.state, value.entries, nextActive),
	});
}

function finalizeLineBreakState(state: EditorState, next: LineBreakFieldState): LineBreakFieldState {
	if (!next.complete) {
		recordPartialConfirmedTo(state, next.confirmedTo);
	}
	return next;
}

function shouldDeferLineBreakBgTick(value: LineBreakFieldState, transaction: Transaction): boolean {
	return shouldDeferViewportBackgroundTick(
		transaction,
		value.confirmedTo,
		confirmedSyntaxEnd(transaction.state),
	);
}

function computeNextLineBreakState(value: LineBreakFieldState, transaction: Transaction): LineBreakFieldState {
	if (transaction.docChanged) {
		const mapped = tryFastMapLineBreakState(value, transaction);
		return mapped ?? build(transaction.state);
	}
	if (!transaction.reconfigured &&
		transaction.startState.facet(acceptedMath) === transaction.state.facet(acceptedMath) &&
		pendingMathRanges(transaction.startState) === pendingMathRanges(transaction.state)) {
		if (value.complete || shouldDeferLineBreakBgTick(value, transaction)) {
			return updateSelectionOnlyLineBreakState(value, transaction);
		}
		const tree = syntaxTree(transaction.state);
		const confirmedTo = confirmedSyntaxEnd(transaction.state);
		if (value.tree !== null && value.tree === tree && value.confirmedTo === confirmedTo) {
			return updateSelectionOnlyLineBreakState(value, transaction);
		}
	}
	return build(transaction.state);
}

export const lineBreakProjectionField = StateField.define<LineBreakFieldState>({
	create(state) {
		return finalizeLineBreakState(state, build(state));
	},
	update(value, transaction) {
		return finalizeLineBreakState(transaction.state, computeNextLineBreakState(value, transaction));
	},
});

export function getLineBreakProjectionState(state: EditorState): LineBreakProjectionState | null {
	return state.field(lineBreakProjectionField, false) ?? null;
}

export function requireLineBreakProjectionState(state: EditorState): LineBreakFieldState {
	const value = state.field(lineBreakProjectionField, false);
	if (!value) throw new Error('Line-break projection state is required');
	return value;
}

export function createLineBreakProjection(
	isPrimaryActive: (view: EditorView) => boolean,
	markersEnabled: (kind: LineBreakKind) => boolean = () => true,
): Extension {
	const isActive = (view: EditorView) => isPrimaryActive(view) || view.state.facet(nativeCellSourceEditing);
	const owner = (state: EditorState, view: EditorView) => {
		if (!isActive(view)) return null;
		const entries = requireLineBreakProjectionState(state).entries.filter(entry => entry.kind === 'html');
		if (entries.length === 0) return null;
		return (from: number, to: number, decoration: Decoration) => isNativeReplacement(decoration) &&
			entries.some(entry => entry.from <= from && to <= entry.to);
	};
	return [
		viewportParseBudgetExtension,
		lineBreakProjectionField,
		EditorView.baseTheme({ '.paraflow-html-break-empty-line': { display: 'inline-block', width: '0', height: '1lh', verticalAlign: 'top' } }),
		createNativeDecorationOwnership(), nativeBlockOwnership.of(owner), nativeInlineOwnership.of(owner),
		createRenderedSourceNavigation(),
		createRenderedSourceClickExtension(),
		ViewPlugin.define(view => {
			lineBreakOwners.set(view, () => isActive(view));
			const unbindTerminal = bindRenderedSourceClick(view, view.contentDOM,
				(node, offset) => terminalBreakPosition(view, node, offset), () => isActive(view));
			const initiallyActive = isActive(view);
			let destroyed = false;
			// CodeMirror adds editor DOM attributes after its first decoration pass.
			queueMicrotask(() => {
				if (!destroyed && initiallyActive !== isActive(view)) view.dispatch({});
			});
			return { destroy() { destroyed = true; unbindTerminal(); lineBreakOwners.delete(view); } };
		}),
		renderedSourceHit.of((view, coordinates) => isActive(view) && markersEnabled('html')
			? breakCharacterAt(view, coordinates) : null),
		// Blurred editors retain native HTML replacements, so keep our hint there.
		Prec.highest(EditorView.decorations.of(view => isActive(view)
			? requireLineBreakProjectionState(view.state).decorationsByOptions[(markersEnabled('hard') ? 1 : 0) |
				(markersEnabled('html') ? 2 : 0) | (view.hasFocus ? 4 : 0)]!
			: Decoration.none)),
	];
}
