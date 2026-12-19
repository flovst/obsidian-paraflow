import type { MathLocation } from '../../display/math-location.js';
import { mathDocument } from './document.js';
import { editorMathLocation } from './table.js';
import { createDetachedEl } from '../../dom';
import { containerBlockFrame, wrapContainerBlock, type ContainerFrame } from '../callout/container-surface.js';
import { EditorSelection, EditorState, Prec, StateEffect, StateField, type ChangeSet, type Extension, type Range, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, keymap, showTooltip, ViewPlugin, WidgetType, type DecorationSet, type Tooltip, type ViewUpdate } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';
import { createNativeDecorationOwnership, nativeBlockOwnership } from '../runtime/native-decoration-ownership.js';
import { projectLineLayout } from '../runtime/line-layout.js';
import { classifyCurrentSelectionMode, selectionModeAnnotation } from '../runtime/input-state.js';
import { createInlineRevealPointerExtension, inlineEndpointOwners, inlineRevealPointerHeld } from '../runtime/inline-reveal.js';
import { paragraphNavigationAnnotation } from '../paragraph/edit-plan.js';
import { normalizeParagraphSelectionEndpoint } from '../paragraph/selection-protection.js';
import { beginSourcePointer, selectionPointerPressed, selectionProjectionCoverage } from '../runtime/selection-session.js';
import { discoverMath, discoverParsedMath, fastShiftForDoc, type MathExpression } from './syntax.js';
import { confirmMath, createMathCandidateExtension, mathConversionChanges, pendingMathRanges } from './candidate-state.js';
import { documentContentStart, isVirtualTailActive, virtualTailState, willVirtualTailBeActive } from '../runtime/virtual-tail.js';
import { handoffRenderedSourceGesture } from '../runtime/rendered-source-click.js';
import { mathTooltipPosition } from './tooltip.js';
import { createMathKeyboardEntry } from './navigation.js';
import { createCreationHistory, creationHistory } from '../runtime/creation-history.js';
import { clampMathBody, projectMathSource, type MathSource } from './source.js';
import { deleteAdjacentMath, deleteEmptyMath, editMathBody, findMathContaining, insertMathTab, mathBlockEdit } from './operations.js';
import { mathDraftRanges, mathNativeOwnership } from './native-ownership.js';
import { createBlockBodySelection } from '../runtime/block-selection.js';
import { blockWidgetShell } from '../runtime/block-widget-shell.js';
import { blockContinuationPrefix } from '../runtime/block-body.js';
import { mathEditingActivation } from './activation.js';
import { setMathPreviewReplacementOwner, type MathPreviewOwnerBox } from './preview-owner.js';

export interface MathEditingOptions {
	readonly isEnabled?: () => boolean;
	/** Display ownership for an enabled Live Preview editor, independent of focus. */
	readonly isStateActive: (state: EditorState) => boolean;
	readonly isFocused?: (state: EditorState) => boolean;
	readonly renderMath: (source: string, display: boolean, document?: Document, location?: MathLocation) => HTMLElement | Promise<HTMLElement>;
	readonly getCachedMath?: (source: string, display: boolean, document?: Document, location?: MathLocation) => HTMLElement | undefined;
	readonly finishRenderMath?: () => Promise<void>;
}

interface InactiveFormulaEntry {
	readonly math: MathExpression;
	readonly replaceFromOffset: number;
	readonly source: string;
	readonly frame: ContainerFrame | null;
	readonly inclusiveStart: boolean | undefined;
	readonly inclusiveEnd: boolean;
	readonly ownerBox: MathPreviewOwnerBox;
	readonly widget: MathWidget;
	readonly decoration: Range<Decoration>;
}

interface SimpleRange { readonly from: number; readonly to: number }

interface MathProjection {
	readonly doc?: Text;
	readonly version?: object;
	readonly expressions?: readonly MathExpression[];
	readonly pending?: readonly SimpleRange[];
	readonly drafts?: readonly SimpleRange[];
	readonly inactiveEntries?: readonly InactiveFormulaEntry[] | null;
	readonly previewRevision: number;
	readonly active: MathExpression | null;
	readonly frozen: MathExpression | null;
	readonly pressed: boolean;
	readonly held: boolean;
	readonly inlineActive: readonly MathExpression[];
	readonly inlineFrozen: readonly MathExpression[];
	readonly decorations: DecorationSet;
	readonly tooltip: Tooltip | null;
	readonly activeIndex: number;
}

function sameSimpleRanges(a: readonly SimpleRange[] | undefined, b: readonly SimpleRange[]): boolean {
	if (a === b) return true;
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < b.length; i++) {
		if (a[i]!.from !== b[i]!.from || a[i]!.to !== b[i]!.to) return false;
	}
	return true;
}

function shiftedSimpleRanges(
	prev: readonly SimpleRange[] | undefined,
	next: readonly SimpleRange[],
	editFrom: number,
	newEditEnd: number,
	delta: number,
): boolean {
	if (!prev || prev.length !== next.length) return false;
	for (let i = 0; i < next.length; i++) {
		const p = prev[i]!, n = next[i]!;
		const strictlyBefore = n.to < editFrom && n.from === p.from && n.to === p.to;
		const strictlyAfter = n.from > newEditEnd && n.from === p.from + delta && n.to === p.to + delta;
		if (!strictlyBefore && !strictlyAfter) return false;
	}
	return true;
}

function findPrevInactiveEntry(
	entries: readonly InactiveFormulaEntry[] | null | undefined,
	oldFrom: number,
	oldTo: number,
	display: boolean,
): InactiveFormulaEntry | undefined {
	if (!entries || !entries.length) return undefined;
	let lo = 0, hi = entries.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const e = entries[mid]!;
		if (e.math.from < oldFrom) lo = mid + 1;
		else if (e.math.from > oldFrom) hi = mid - 1;
		else return e.math.to === oldTo && e.math.display === display ? e : undefined;
	}
	return undefined;
}

function hasInlineOverlapping(expressions: readonly MathExpression[], loPos: number, hiPos: number): boolean {
	let lo = 0, hi = expressions.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (expressions[mid]!.to < loPos) lo = mid + 1;
		else hi = mid;
	}
	for (let i = lo; i < expressions.length; i++) {
		const m = expressions[i]!;
		if (m.from > hiPos) break;
		if (!m.display) return true;
	}
	return false;
}

const refreshMathPreview = StateEffect.define<null>();

const previewUpdates = ViewPlugin.define(view => {
	const pending = new Map<() => boolean, boolean>();
	const owner = view.dom.ownerDocument.defaultView!;
	let frame: number | null = null;
	return {
		schedule(isAlive: () => boolean, contentWidget: boolean) {
			pending.set(isAlive, contentWidget);
			frame ??= owner.requestAnimationFrame(() => {
				frame = null;
				const live = [...pending].filter(([isAlive]) => isAlive());
				pending.clear();
				// Publish a widget revision to invalidate CodeMirror's cached block heights.
				if (live.some(([, content]) => content)) view.dispatch({ effects: refreshMathPreview.of(null) });
				else if (live.length) view.requestMeasure();
			});
		},
		destroy() {
			if (frame !== null) owner.cancelAnimationFrame(frame);
			pending.clear();
		},
	};
});

function renderPreview(view: EditorView, source: string, display: boolean, index: number,
	className: string, options: MathEditingOptions, contentWidget = false): { dom: HTMLElement; render: (source: string, index: number) => void; destroy: () => void } {
	const dom = createDetachedEl(view.dom.ownerDocument, display ? 'div' : 'span');
	dom.className = className;
	dom.contentEditable = 'false';
	dom.setAttribute('role', 'math');
	if (className === 'paraflow-math-tooltip') {
		dom.addEventListener('mousedown', event => {
			if ((event as MouseEvent).button === 0) event.preventDefault();
		});
	}
	let alive = true;
	let revision = 0;
	let rendering = false;
	let queued: (() => void) | null = null;
	const rendered = (): void => {
		queueMicrotask(() => { if (alive) view.plugin(previewUpdates)!.schedule(() => alive, contentWidget); });
	};
	const render = (source: string, index: number): void => {
		const location = editorMathLocation(view, source, display, index);
		if (!location) return;
		const request = ++revision;
		const current = (): boolean => alive && request === revision;
		dom.setAttribute('aria-description', source);
		dom.dataset.renderState = 'loading';
		dom.setAttribute('aria-busy', 'true');
		dom.classList.remove('paraflow-math-error');
		dom.removeAttribute('title');
		const showError = (error: unknown): void => {
			if (!current()) return;
			dom.dataset.renderState = 'error';
			dom.removeAttribute('aria-busy');
			dom.classList.add('paraflow-math-error');
			const message = error instanceof Error ? error.message : 'Unable to preview formula';
			if (className === 'paraflow-math-tooltip' && dom.querySelector('.paraflow-math-output')) {
				dom.setAttribute('aria-description', message);
				dom.title = message;
			} else dom.textContent = message;
			rendered();
		};
		const ready = (): void => {
			if (!current()) return;
			dom.dataset.renderState = 'ready';
			dom.removeAttribute('aria-busy');
			rendered();
		};
		const attach = (result: HTMLElement, cached = false): void => {
			if (!current()) return;
			result.classList.add('paraflow-math-output');
			dom.replaceChildren(result);
			if (!cached && options.finishRenderMath) void options.finishRenderMath().then(ready, showError);
			else ready();
		};
		const convert = (): void => { try {
			const cached = options.getCachedMath?.(source, display, view.dom.ownerDocument, location);
			if (cached) { attach(cached, true); return; }
			const result = options.renderMath(source, display, view.dom.ownerDocument, location);
			if ('then' in result) {
				rendering = true;
				void result.then(result => attach(result), showError).finally(() => {
					rendering = false;
					const next = queued; queued = null;
					if (alive) next?.();
				});
			}
			else attach(result);
		} catch (error) { showError(error); } };
		// A tooltip has one active conversion and only the newest waiting input.
		if (className === 'paraflow-math-tooltip' && rendering) queued = convert;
		else convert();
	};
	render(source, index);
	return { dom, render, destroy: () => { alive = false; } };
}

const previews = new WeakMap<HTMLElement, ReturnType<typeof renderPreview>>();
const previewWidgets = new WeakMap<HTMLElement, MathWidget>();

class MathWidget extends WidgetType {
	constructor(readonly source: string, readonly display: boolean, readonly options: MathEditingOptions, readonly frame: ContainerFrame | null,
		readonly revision: number, readonly version: object, readonly index: number, readonly ownerBox?: MathPreviewOwnerBox) { super(); }
	eq(other: MathWidget): boolean {
		return this.revision === other.revision && this.sameContent(other);
	}
	private sameContent(other: MathWidget): boolean {
		return this.index === other.index && this.version === other.version &&
			this.source === other.source && this.display === other.display && this.options === other.options && this.frame?.key === other.frame?.key &&
			this.ownerBox === other.ownerBox;
	}
	toDOM(view: EditorView): HTMLElement {
		const result = renderPreview(view, this.source, this.display, this.index,
			'paraflow-math-rendered' + (this.display ? ' paraflow-math-block-preview' : ' math-inline'), this.options, true);
		const content = wrapContainerBlock(view, result.dom, this.frame);
		const dom = this.display ? blockWidgetShell(content) : content;
		setMathPreviewReplacementOwner(result.dom, this.ownerBox);
		previews.set(dom, result);
		previewWidgets.set(dom, this);
		return dom;
	}
	updateDOM(dom: HTMLElement): boolean {
		const previous = previewWidgets.get(dom)!;
		if (this.display !== previous.display || this.options !== previous.options || this.frame?.key !== previous.frame?.key) return false;
		const preview = previews.get(dom)!;
		setMathPreviewReplacementOwner(preview.dom, this.ownerBox);
		if (this.source !== previous.source || this.version !== previous.version || this.index !== previous.index)
			preview.render(this.source, this.index);
		previewWidgets.set(dom, this);
		return true;
	}
	destroy(dom: HTMLElement): void { previews.get(dom)!.destroy(); }
	ignoreEvent(): boolean { return false; }
}

function matching(expressions: readonly MathExpression[], previous: MathExpression | null): MathExpression | null {
	return previous ? expressions.find(math => math.from === previous.from && math.to === previous.to &&
		math.display === previous.display) ?? null : null;
}

function bodyRange(state: EditorState, math: MathExpression): { from: number; to: number } {
	return projectMathSource(state, math);
}

function navigationHead(transaction: Transaction, body: MathSource, head: number): number {
	let next = clampMathBody(body, head);
	const before = transaction.startState.selection.main;
	const keyboard = transaction.isUserEvent('move') ||
		transaction.isUserEvent('select') && !transaction.isUserEvent('select.pointer');
	if (!keyboard || before.head < body.from || before.head > body.to) return next;
	// Native Shift+Up/Down uses the select event and carries its vertical goal column.
	const nativeVertical = transaction.isUserEvent('select') && transaction.newSelection.main.goalColumn !== undefined;
	const operation = transaction.annotation(paragraphNavigationAnnotation) ??
		(nativeVertical ? head < before.head ? 'up' : 'down' : undefined);
	const row = body.bodyLines.findIndex(line => line.from <= before.head && before.head <= line.to);
	if (row > 0 && before.head === body.bodyLines[row]!.from && head >= body.bodyLines[row]!.prefixFrom && head < before.head) next = body.bodyLines[row - 1]!.to;
	const exitsBefore = before.head === body.from || operation === 'up' && row === 0;
	const exitsAfter = before.head === body.to || operation === 'down' && row === body.bodyLines.length - 1;
	if (head < body.from && exitsBefore && body.before !== null) next = normalizeParagraphSelectionEndpoint(transaction.state, body.before, -1);
	if (head > body.to && exitsAfter && body.after !== null) next = normalizeParagraphSelectionEndpoint(transaction.state, body.after, 1);
	return next;
}

class MathBoundary extends WidgetType {
	constructor(readonly side: 'open' | 'close') { super(); }
	eq(other: MathBoundary): boolean { return this.side === other.side; }
	toDOM(view: EditorView): HTMLElement {
		const dom = createDetachedEl(view.dom.ownerDocument, 'span');
		dom.className = `paraflow-math-boundary paraflow-math-boundary-${this.side}`;
		dom.contentEditable = 'false';
		dom.textContent = '$$';
		dom.setAttribute('aria-hidden', 'true');
		return dom;
	}
	ignoreEvent(): boolean { return false; }
}

class MathBadge extends WidgetType {
	toDOM(view: EditorView): HTMLElement {
		const dom = createDetachedEl(view.dom.ownerDocument, 'span');
		dom.className = 'paraflow-math-badge';
		dom.textContent = '公式';
		dom.contentEditable = 'false';
		dom.setAttribute('aria-hidden', 'true');
		return dom;
	}
}

function createInlineTooltip(view: EditorView, projection: StateField<MathProjection>, options: MathEditingOptions) {
	// CodeMirror can remount a retained tooltip factory after a source edit.
	// Resolve its owner at mount/update time, including multi-selection and drag.
	const initial = view.state.field(mathDocument);
	let index = view.state.field(projection).activeIndex;
	let expression = initial.expressions[index]!;
	let version = initial.version;
	const preview = renderPreview(view, initial.formulas[index]!.source, false, index, 'paraflow-math-tooltip', options);
	return { ...preview, ...mathTooltipPosition(view, () => expression, preview.dom),
		update({ state }: ViewUpdate) {
			const next = state.field(projection).activeIndex;
			if (next < 0) return;
			const snapshot = state.field(mathDocument);
			expression = snapshot.expressions[next]!;
			if (index !== next || version !== snapshot.version) {
				version = snapshot.version;
				index = next;
				preview.render(snapshot.formulas[index]!.source, index);
			}
		},
	};
}

function buildProjection(state: EditorState, options: MathEditingOptions, projection: StateField<MathProjection>,
	previous: MathProjection | null, frozen: MathExpression | null,
	inlineFrozen: readonly MathExpression[], previewRevision = 0, changes?: ChangeSet): MathProjection {
	const pressed = selectionPointerPressed(state);
	const held = inlineRevealPointerHeld(state);
	if (!options.isStateActive(state)) return { previewRevision, active: null, frozen: null, pressed, held, inlineActive: [], inlineFrozen: [],
		decorations: Decoration.none, tooltip: null, activeIndex: -1 };
	const { expressions, version, formulas, previewOffsets } = state.field(mathDocument);
	const caret = state.selection.main;
	const mode = classifyCurrentSelectionMode(state);
	const covered = selectionProjectionCoverage(state)?.ranges.some(range => !range.empty) ?? false;
	const nonempty = state.selection.ranges.some(range => !range.empty);
	const explicit = mode === 'caret' ? findMathContaining(expressions, caret.head) : null;
	const synchronized = mode === 'unknown' && state.selection.ranges.length === 1 && caret.empty &&
		previous?.active && previous.active.from <= caret.head && caret.head <= previous.active.to
		? matching(expressions, previous.active) : null;
	const internalRange = nonempty && previous?.active?.display && state.selection.ranges.every(range => {
		const body = bodyRange(state, previous.active!);
		return range.from >= body.from && range.to <= body.to;
	}) ? matching(expressions, previous.active) : null;
	const focused = options.isFocused?.(state) !== false && !isVirtualTailActive(state);
	// Avoid allocating wrapper arrays across all inline formulas when selection is nowhere near any inline formula.
	let hasNearbyInline = false;
	if (focused && expressions.length > 0) {
		for (const sel of state.selection.ranges) {
			if (hasInlineOverlapping(expressions, sel.from, sel.to)) {
				hasNearbyInline = true;
				break;
			}
		}
	}
	// Math's delimiter edges are explicit entry points, like its collapsed caret edges.
	const endpointMath = hasNearbyInline ? inlineEndpointOwners(state, expressions.filter(math => !math.display)
		.map(math => ({ ...math, bodies: [{ from: math.from, to: math.to }], math }))).map(owner => owner.math) : [];
	const inlineActive = !focused ? [] : held
		? inlineFrozen.map(math => matching(expressions, math)).filter((math): math is MathExpression => math !== null)
		: endpointMath.length ? endpointMath : !nonempty && !covered && synchronized && !synchronized.display ? [synchronized] : [];
	const blockActive = pressed ? matching(expressions, frozen)
		: internalRange ?? (covered || nonempty ? null : explicit ?? synchronized);
	const active = !focused ? null : blockActive?.display ? blockActive
		: inlineActive.find(math => math.from <= caret.head && caret.head <= math.to) ?? inlineActive[0] ?? null;
	const pending = pendingMathRanges(state);
	const drafts = mathDraftRanges(state);
	const edge = state.field(virtualTailState, false);
	if (!expressions.length && !pending.length && !drafts.length) {
		return {
			doc: state.doc, version, expressions, pending, drafts, inactiveEntries: [],
			previewRevision, active: null, activeIndex: -1, frozen, pressed, held, inlineActive: [], inlineFrozen: focused ? inlineFrozen : [],
			decorations: Decoration.none, tooltip: null,
		};
	}
	if (!active && !inlineActive.length && previous?.inactiveEntries &&
		previous.version === version && previous.active === null && !previous.inlineActive.length &&
		previous.previewRevision === previewRevision && previous.inactiveEntries.length === expressions.length) {
		const contentStart = edge?.side === 'before' ? documentContentStart(state) : -1;
		const atTailSide = !!(edge && edge.side !== 'before');
		if (previous.doc === state.doc && previous.expressions === expressions &&
			sameSimpleRanges(previous.pending, pending) && sameSimpleRanges(previous.drafts, drafts)) {
			let allSame = true;
			for (let i = 0; i < expressions.length; i++) {
				const math = expressions[i]!, prevEntry = previous.inactiveEntries[i]!;
				const incStart = edge?.side === 'before' && math.from === contentStart ? false : undefined;
				const incEnd = math.display && !(atTailSide && math.to === state.doc.length);
				if (incStart !== prevEntry.inclusiveStart || incEnd !== prevEntry.inclusiveEnd) { allSame = false; break; }
			}
			if (allSame) {
				return {
					doc: state.doc, version, expressions, pending, drafts, inactiveEntries: previous.inactiveEntries,
					previewRevision, active: null, activeIndex: -1, frozen, pressed, held, inlineActive: [], inlineFrozen: focused ? inlineFrozen : [],
					decorations: previous.decorations, tooltip: null,
				};
			}
		}
		const shift = changes ? fastShiftForDoc(state.doc) : undefined;
		if (shift && changes && previous.doc === shift.before) {
			const newEditEnd = shift.from + shift.insert.length;
			if (shiftedSimpleRanges(previous.pending, pending, shift.from, newEditEnd, shift.delta) &&
				shiftedSimpleRanges(previous.drafts, drafts, shift.from, newEditEnd, shift.delta)) {
				const nextEntries: InactiveFormulaEntry[] = [];
				let canMapInPlace = true;
				for (let i = 0; i < expressions.length; i++) {
					const math = expressions[i]!, prevEntry = previous.inactiveEntries[i]!;
					const incStart = edge?.side === 'before' && math.from === contentStart ? false : undefined;
					const incEnd = math.display && !(atTailSide && math.to === state.doc.length);
					const replaceFrom = math.from + prevEntry.replaceFromOffset;
					const strictlyBefore = math.to < shift.from && math.from === prevEntry.math.from && math.to === prevEntry.math.to;
					const strictlyAfter = replaceFrom > newEditEnd &&
						math.from === prevEntry.math.from + shift.delta && math.to === prevEntry.math.to + shift.delta;
					if ((!strictlyBefore && !strictlyAfter) ||
						math.display !== prevEntry.math.display ||
						incStart !== prevEntry.inclusiveStart ||
						incEnd !== prevEntry.inclusiveEnd) {
						canMapInPlace = false;
						break;
					}
					if (prevEntry.frame !== null && strictlyAfter && prevEntry.frame.rails.cards.some(c => c.from <= shift.to)) {
						const nextFrame = containerBlockFrame(state, math.from, math.to);
						if (nextFrame?.key !== prevEntry.frame.key) {
							canMapInPlace = false;
							break;
						}
					}
					nextEntries.push({
						...prevEntry,
						math,
					});
				}
				if (canMapInPlace) {
					for (let i = 0; i < nextEntries.length; i++) {
						nextEntries[i]!.ownerBox.current = nextEntries[i]!.math;
					}
					return {
						doc: state.doc, version, expressions, pending, drafts, inactiveEntries: nextEntries,
						previewRevision, active: null, activeIndex: -1, frozen, pressed, held, inlineActive: [], inlineFrozen: focused ? inlineFrozen : [],
						decorations: previous.decorations.map(changes), tooltip: null,
					};
				}
			}
		}
	}
	const decorations: Range<Decoration>[] = [];
	const nextEntries: InactiveFormulaEntry[] = [];
	const invertedChanges = changes && previous?.doc ? changes.invertedDesc : null;
	const contentStart = edge?.side === 'before' ? documentContentStart(state) : -1;
	const atTailSide = !!(edge && edge.side !== 'before');
	for (const item of pending) {
		for (let number = state.doc.lineAt(item.from).number; number <= state.doc.lineAt(item.to).number; number++)
			decorations.push(Decoration.line({ class: 'paraflow-math-pending' }).range(state.doc.line(number).from));
	}
	for (const draft of drafts) {
		decorations.push(Decoration.mark({ class: 'paraflow-math-draft' }).range(draft.from, draft.to));
	}
	let activeIndex = -1;
	for (let index = 0; index < expressions.length; index++) {
		const math = expressions[index]!;
		if (math === active) activeIndex = index;
		if (math === active || inlineActive.includes(math)) {
			const mapped = projectMathSource(state, math);
			decorations.push(Decoration.mark({ class: math.display ? 'paraflow-math-source' : 'paraflow-math-source paraflow-math-source-inline' }).range(math.from, math.to));
			decorations.push((math.display ? Decoration.replace({ widget: new MathBoundary('open') })
				: Decoration.mark({ class: 'paraflow-math-delimiter paraflow-math-delimiter-open' })).range(math.from, math.contentFrom),
				(math.display ? Decoration.replace({ widget: new MathBoundary('close') })
					: Decoration.mark({ class: 'paraflow-math-delimiter' })).range(math.contentTo, math.to));
			for (const line of mapped.lines) for (const token of line.text.matchAll(/\\(?:[A-Za-z]+|.)|[{}[\]()^_&=+-]|\d+(?:\.\d+)?/gu)) {
				const kind = token[0].startsWith('\\') ? 'command' : /^\d/u.test(token[0]) ? 'number' : 'punctuation';
				decorations.push(Decoration.mark({ class: `paraflow-math-${kind}` }).range(line.from + token.index, line.from + token.index + token[0].length));
			}
			if (math.display) {
				decorations.push(Decoration.widget({ widget: new MathBadge(), side: -1 }).range(math.from));
				decorations.push(Decoration.widget({ widget: new MathWidget(mapped.source, true, options, containerBlockFrame(state, math.from, math.to), previewRevision, version, index), block: true, side: 1 }).range(math.to));
				const opening = state.doc.lineAt(math.from);
				const closing = state.doc.lineAt(math.to);
				const contentStartLine = mapped.bodyLines[0]?.number ?? opening.number + 1;
				const contentEnd = mapped.bodyLines.at(-1)?.number ?? closing.number - 1;
				for (let number = opening.number; number <= closing.number; number += 1) {
					const first = number === opening.number;
					const last = number === closing.number;
					const attributes: Record<string, string> = number >= contentStartLine && number <= contentEnd
						? { 'data-paraflow-math-line': String(number - contentStartLine + 1) } : {};
					decorations.push(Decoration.line({ class: 'paraflow-math-source-block' +
						(first ? ' paraflow-math-source-start' : '') +
						(first && contentStartLine === opening.number ? ' paraflow-math-source-start-inline' : '') +
						(last && contentEnd === closing.number ? ' paraflow-math-source-end-inline' : '') +
						(last ? ' paraflow-math-source-end' : ''), attributes }).range(state.doc.line(number).from));
				}
			}
		} else {
			const source = formulas[index]!.source;
			const frame = math.display ? containerBlockFrame(state, math.from, math.to) : null;
			const inclusiveStart = edge?.side === 'before' && math.from === contentStart ? false : undefined;
			const inclusiveEnd = math.display && !(atTailSide && math.to === state.doc.length);
			const replaceFrom = math.from + previewOffsets[index]!;
			const oldFrom = invertedChanges ? invertedChanges.mapPos(math.from, 1) : (previous?.doc === state.doc ? math.from : -1);
			const oldTo = invertedChanges ? invertedChanges.mapPos(math.to, -1) : (previous?.doc === state.doc ? math.to : -1);
			const prevEntry = oldFrom >= 0 ? findPrevInactiveEntry(previous?.inactiveEntries, oldFrom, oldTo, math.display) : undefined;
			let ownerBox: MathPreviewOwnerBox;
			let widget: MathWidget;
			if (prevEntry && prevEntry.widget.version === version && prevEntry.widget.index === index && prevEntry.source === source && prevEntry.frame?.key === frame?.key &&
				prevEntry.widget.revision === previewRevision && prevEntry.widget.options === options) {
				ownerBox = prevEntry.ownerBox;
				ownerBox.current = math;
				widget = prevEntry.widget;
			} else {
				ownerBox = { current: math };
				widget = new MathWidget(source, math.display, options, frame, previewRevision, version, index, ownerBox);
			}
			const decoration = (prevEntry && prevEntry.widget === widget &&
				replaceFrom === prevEntry.math.from + prevEntry.replaceFromOffset && math.to === prevEntry.math.to &&
				inclusiveStart === prevEntry.inclusiveStart && inclusiveEnd === prevEntry.inclusiveEnd)
				? prevEntry.decoration
				: Decoration.replace({ widget,
					block: math.display,
					inclusiveStart,
					inclusiveEnd,
				}).range(replaceFrom, math.to);
			decorations.push(decoration);
			nextEntries.push({
				math,
				replaceFromOffset: replaceFrom - math.from,
				source,
				frame,
				inclusiveStart,
				inclusiveEnd,
				ownerBox,
				widget,
				decoration,
			});
		}
	}
	const tooltip: Tooltip | null = active && !active.display ? {
		pos: active.from, end: active.to, above: false, strictSide: false, arrow: true,
		// Tooltip factories are closures; retaining their identity reuses CodeMirror's view.
		// eslint-disable-next-line @typescript-eslint/unbound-method -- Tooltip factory closes over its owner and never reads this.
		create: previous?.tooltip && matching([active], previous.active) ? previous.tooltip.create
			: view => createInlineTooltip(view, projection, options),
	} : null;
	return {
		doc: state.doc, version, expressions, pending, drafts, inactiveEntries: nextEntries,
		previewRevision, active, activeIndex, frozen, pressed, held, inlineActive, inlineFrozen: focused ? inlineFrozen : [],
		decorations: Decoration.set(decorations, true), tooltip,
	};
}

/** Compose before structural Tab owners; the remaining math keys retain their order. */
export function createMathTabExtension(isActive: (view: EditorView) => boolean): Extension {
	return Prec.highest(keymap.of([{ key: 'Tab', run: view => isActive(view) && insertMathTab(view) }]));
}

export function createMathEditingExtension(options: MathEditingOptions): Extension {
	const createMath = (view: EditorView): boolean => {
		const state = view.state, caret = state.selection.main;
		if (!options.isStateActive(state) || state.readOnly || view.composing || state.selection.ranges.length !== 1 || !caret.empty) return false;
		const draft = mathDraftRanges(state).find(range => range.to === caret.head && range.to - range.from === 2);
		if (!draft) return false;
		const paired = discoverParsedMath(state).find(math => math.display && math.contentTo === draft.from && math.to === draft.to &&
			pendingMathRanges(state).some(range => range.from <= math.from && math.to <= range.to));
		if (paired) {
			const changes = state.changes(mathConversionChanges(state, [paired]));
			const opening = state.doc.lineAt(paired.from), prefix = state.sliceDoc(opening.from, paired.from);
			view.dispatch({ changes, selection: { anchor: changes.mapPos(opening.to + 1, -1) + prefix.length },
				effects: confirmMath.of(paired.from), userEvent: 'input.math-convert',
				annotations: [isolateHistory.of('full'), selectionModeAnnotation.of('normal')] });
			return true;
		}
		const line = state.doc.lineAt(caret.head), prefix = state.sliceDoc(line.from, draft.from), insert = `\n${prefix}\n${prefix}$$`;
		view.dispatch({ changes: { from: line.to, insert }, selection: { anchor: line.to + 1 + prefix.length },
			effects: creationHistory.of({ owner: 'math', from: line.from, draftOffset: line.length, bodyOffset: line.length + 1 + prefix.length, created: true }),
			userEvent: 'input.math-create', annotations: [isolateHistory.of('full'), selectionModeAnnotation.of('normal')] });
		return true;
	};
	const refreshFocus = StateEffect.define<null>();
	const projection: StateField<MathProjection> = StateField.define<MathProjection>({
		create: state => buildProjection(state, options, projection, null, null, []),
		update(value, transaction) {
			if (!transaction.docChanged && !transaction.selection && !transaction.reconfigured &&
				transaction.effects.length > 0 && transaction.effects.every(effect => effect.is(refreshMathPreview))) {
				const previewRevision = value.previewRevision + 1;
				const updatedWidgets = new Map<MathWidget, MathWidget>();
				const updatedDecorations = new Map<MathWidget, Range<Decoration>>();
				const decorations: Range<Decoration>[] = [];
				for (let cursor = value.decorations.iter(); cursor.value; cursor.next()) {
					const decoration = cursor.value;
					const spec = decoration.spec as Parameters<typeof Decoration.widget>[0] & Parameters<typeof Decoration.replace>[0];
					const widget = spec.widget;
					if (widget instanceof MathWidget) {
						const nextWidget = new MathWidget(widget.source, widget.display, widget.options,
							widget.frame, previewRevision, widget.version, widget.index, widget.ownerBox);
						const nextSpec = { ...spec, widget: nextWidget };
						const nextRange = (cursor.from === cursor.to ? Decoration.widget(nextSpec) : Decoration.replace(nextSpec)).range(cursor.from, cursor.to);
						updatedWidgets.set(widget, nextWidget);
						updatedDecorations.set(widget, nextRange);
						decorations.push(nextRange);
					} else decorations.push(decoration.range(cursor.from, cursor.to));
				}
				const inactiveEntries = value.inactiveEntries
					? value.inactiveEntries.map(entry => {
						const nextWidget = updatedWidgets.get(entry.widget);
						if (!nextWidget) return entry;
						return {
							...entry,
							widget: nextWidget,
							decoration: updatedDecorations.get(entry.widget) ?? Decoration.replace({
								widget: nextWidget,
								block: entry.math.display,
								inclusiveStart: entry.inclusiveStart,
								inclusiveEnd: entry.inclusiveEnd,
							}).range(entry.math.from + entry.replaceFromOffset, entry.math.to),
						};
					})
					: null;
				return { ...value, inactiveEntries, previewRevision, decorations: Decoration.set(decorations, true) };
			}
			const pressed = selectionPointerPressed(transaction.state);
			const sourceEntry = transaction.effects.some(effect => effect.is(beginSourcePointer));
			const frozen = sourceEntry ? (isVirtualTailActive(transaction.state) ? null : discoverMath(transaction.state).find(math =>
				math.display && math.from <= transaction.newSelection.main.head && transaction.newSelection.main.head <= math.to) ?? null)
				: transaction.docChanged || transaction.reconfigured ? null
				: pressed && !value.pressed ? value.active : value.frozen;
			const held = inlineRevealPointerHeld(transaction.state);
			const captured = held && !value.held ? value.inlineActive : value.inlineFrozen;
			const inlineFrozen = transaction.docChanged ? captured.map(math => ({ ...math,
				from: transaction.changes.mapPos(math.from, 1), to: transaction.changes.mapPos(math.to, -1),
				contentFrom: transaction.changes.mapPos(math.contentFrom, 1), contentTo: transaction.changes.mapPos(math.contentTo, -1),
			})) : captured;
			const revision = value.previewRevision + Number(transaction.effects.some(effect => effect.is(refreshMathPreview)));
			// Host edits may omit input intent. Retain only the mapped, already active owner.
			const active = value.active && transaction.docChanged ? { ...value.active,
				from: transaction.changes.mapPos(value.active.from, 1), to: transaction.changes.mapPos(value.active.to, -1),
				contentFrom: transaction.changes.mapPos(value.active.contentFrom, -1), contentTo: transaction.changes.mapPos(value.active.contentTo, 1),
			} : value.active;
			return buildProjection(
				transaction.state,
				options,
				projection,
				{ ...value, active },
				frozen,
				inlineFrozen,
				revision,
				transaction.docChanged ? transaction.changes : undefined,
			);
		},
		provide: field => {
			const emptyLineLayout = projectLineLayout(Decoration.none, 'paraflow-math-source-block', '');
			return [
				Prec.highest(EditorView.decorations.from(field, value => value.decorations)),
				Prec.lowest(EditorView.decorations.from(field, value => value.active?.display
					? projectLineLayout(value.decorations, 'paraflow-math-source-block', 'padding-inline:var(--paraflow-math-inline-start, 4.5ch) var(--paraflow-math-inline-end, .5em)')
					: emptyLineLayout)),
				showTooltip.from(field, value => value.tooltip),
			];
		},
	});
	const pointerEntry = ViewPlugin.define(view => {
		let gesture: { x: number; y: number; math: MathExpression; dragged: boolean } | null = null;
		const plain = (event: MouseEvent): boolean => event.button === 0 && !event.shiftKey &&
			!event.ctrlKey && !event.metaKey && !event.altKey && event.detail <= 1 && !view.composing;
		const previewAt = (event: MouseEvent): Element | null => {
			const target = event.target as Element;
			if (target.closest('.cm-editor') !== view.dom) return null;
			return target.closest('.paraflow-math-rendered, .math-inline, .math-block.cm-embed-block');
		};
		const down = (event: MouseEvent): void => {
			gesture = null;
			if (!plain(event) || !options.isStateActive(view.state)) return;
			const block = previewAt(event);
			if (!block || !view.contentDOM.contains(block)) return;
			const position = view.posAtDOM(block);
			const { expressions, previewOffsets } = view.state.field(mathDocument);
			const math = expressions.find((item, i) => item.from + previewOffsets[i]! <= position && position <= item.to);
			if (math?.display) {
				const active = view.state.field(projection).active;
				const source = projectMathSource(view.state, math);
				const head = active?.from === math.from ? clampMathBody(source, view.state.selection.main.head) : source.from;
				handoffRenderedSourceGesture(view, event, head, () => options.isStateActive(view.state));
				return;
			}
			if (math) gesture = { x: event.clientX, y: event.clientY, math, dragged: false };
		};
		const move = (event: MouseEvent): void => {
			if (gesture && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 4) gesture.dragged = true;
		};
		const click = (event: MouseEvent): void => {
			move(event);
			const candidate = gesture; gesture = null;
			if (!candidate || candidate.dragged || !plain(event)) return;
			const block = previewAt(event);
			if (!block || !view.contentDOM.contains(block)) return;
			const math = matching(discoverMath(view.state), candidate.math);
			if (!math) return;
			const position = view.posAtDOM(block);
			if (position < math.from || position > math.to) return;
			view.focus();
			if (!options.isStateActive(view.state) || options.isFocused?.(view.state) === false) return;
			event.preventDefault(); event.stopImmediatePropagation();
			const active = view.state.field(projection).active;
			const head = active?.from === math.from ? view.state.selection.main.head
				: projectMathSource(view.state, math).from;
			view.dispatch({ selection: { anchor: head }, userEvent: 'select', scrollIntoView: true });
		};
		view.dom.addEventListener('mousedown', down, true);
		view.dom.ownerDocument.addEventListener('mousemove', move, true);
		view.dom.addEventListener('click', click, true);
		return { destroy() {
			view.dom.removeEventListener('mousedown', down, true);
			view.dom.ownerDocument.removeEventListener('mousemove', move, true);
			view.dom.removeEventListener('click', click, true);
		} };
	});
	const protectBoundaries = Prec.lowest(EditorState.transactionFilter.of(transaction => {
		if (!options.isStateActive(transaction.startState)) return transaction;
		if (transaction.annotation(mathBlockEdit)) return transaction;
		const selection = transaction.newSelection;
		// Decide unrelated edits from the transaction before materializing its next state.
		if (transaction.docChanged && (!transaction.startState.selection.main.empty || !transaction.isUserEvent('delete'))) return transaction;
		if (!transaction.docChanged && !transaction.selection) return transaction;
		if (!transaction.docChanged && transaction.selection && selection.ranges.some(range => !range.empty)) {
			const active = transaction.startState.field(projection).active;
			if (!active?.display) return transaction;
			if (willVirtualTailBeActive(transaction)) return transaction;
			const body = projectMathSource(transaction.startState, active);
			const ranges = selection.ranges.map(range => {
				// A document selection entering/leaving the whole block retains its exact source.
				if (range.from < active.from || range.to > active.to || range.from === active.from && range.to === active.to) return range;
				const clamp = (pos: number): number => clampMathBody(body, pos);
				const head = navigationHead(transaction, body, range.head);
				return EditorSelection.range(clamp(range.anchor), head, range.goalColumn, range.bidiLevel ?? undefined);
			});
			const next = EditorSelection.create(ranges, selection.mainIndex);
			return selection.eq(next) ? transaction : [transaction, { selection: next }];
		}
		if (selection.ranges.length !== 1 || !selection.main.empty) return transaction;
		if (transaction.docChanged) {
			const expressions = discoverMath(transaction.startState);
			if (!expressions.length) return transaction;
			let minChangeFrom = Infinity, maxChangeTo = -1;
			transaction.changes.iterChangedRanges((from, to) => {
				if (from < minChangeFrom) minChangeFrom = from;
				if (to > maxChangeTo) maxChangeTo = to;
			});
			if (minChangeFrom > maxChangeTo) return transaction;
			const maxChangeLineTo = transaction.startState.doc.lineAt(maxChangeTo).to;
			let lo = 0, hi = expressions.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (expressions[mid]!.to < minChangeFrom) lo = mid + 1;
				else hi = mid;
			}
			let boundary = false;
			for (let i = lo; i < expressions.length; i++) {
				const math = expressions[i]!;
				if (math.from > maxChangeLineTo) break;
				if (!math.display) continue;
				const lineStart = transaction.startState.doc.lineAt(math.from).from;
				let overlaps = false;
				transaction.changes.iterChangedRanges((from, to) => {
					if (from <= math.to && to >= lineStart) overlaps = true;
				});
				if (!overlaps) continue;
				const body = projectMathSource(transaction.startState, math);
				transaction.changes.iterChangedRanges((from, to) => {
					if (from < body.from && to > math.from || from < math.to && to > body.to) boundary = true;
					if (body.bodyLines.some(line => line.prefixTo > line.prefixFrom && from < line.prefixTo && to > line.prefixFrom)) boundary = true;
				});
			}
			return boundary && !willVirtualTailBeActive(transaction) ? [] : transaction;
		}
		if (!transaction.selection) return transaction;
		const head = selection.main.head;
		const math = findMathContaining(discoverMath(transaction.startState), head, true);
		if (!math) return transaction;
		if (willVirtualTailBeActive(transaction)) return transaction;
		const body = projectMathSource(transaction.startState, math);
		const next = navigationHead(transaction, body, head);
		return next === head ? transaction : [transaction, { selection: EditorSelection.create([EditorSelection.cursor(next, selection.main.assoc, selection.main.bidiLevel ?? undefined, selection.main.goalColumn)]) }];
	}));
	return [mathEditingActivation.of(options.isEnabled ?? (() => true)), createMathCandidateExtension(options.isStateActive), createInlineRevealPointerExtension(), mathDocument, projection, previewUpdates, pointerEntry, protectBoundaries, createMathKeyboardEntry(options.isStateActive), createCreationHistory('math', options.isStateActive),
		createBlockBodySelection(view => {
			if (!options.isStateActive(view.state) || view.composing || isVirtualTailActive(view.state)) return null;
			const active = view.state.field(projection).active;
			if (!active?.display) return null;
			const body = projectMathSource(view.state, active);
			const prefix = blockContinuationPrefix(view.state, active.from);
			return { ...body, lines: body.bodyLines, prefix,
				materializeAfter: body.bodyLines.length ? undefined : '\n' + prefix };
		}),
		Prec.highest(keymap.of([{ key: 'Enter', run: view => editMathBody(view, 'Enter', options.isStateActive, view.state.field(projection).active) || createMath(view) },
			{ key: 'Shift-Enter', run: view => editMathBody(view, 'Shift-Enter', options.isStateActive, view.state.field(projection).active) },
			{ key: 'Backspace', run: view => editMathBody(view, 'Backspace', options.isStateActive, view.state.field(projection).active) || deleteEmptyMath(view, options.isStateActive, view.state.field(projection).active) || deleteAdjacentMath(view, false, options.isStateActive) },
			{ key: 'Delete', run: view => editMathBody(view, 'Delete', options.isStateActive, view.state.field(projection).active) || deleteAdjacentMath(view, true, options.isStateActive) }])),
		createNativeDecorationOwnership(), nativeBlockOwnership.of(state => {
			if (!options.isStateActive(state)) return null;
			return mathNativeOwnership(state);
		}), EditorView.editorAttributes.of(view =>
		({ class: options.isStateActive(view.state) ? 'paraflow-math-active' : '' })),
		EditorView.focusChangeEffect.of(() => refreshFocus.of(null))];
}
