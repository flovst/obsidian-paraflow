import { createDetachedEl } from '../../dom';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { Facet, Prec, StateField, type EditorState, type Extension, type Range, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import type { Tree } from '@lezer/common';
import { confirmedSyntaxEnd, discoverParagraphAuthority } from './syntax.js';
import {
	recordPartialConfirmedTo,
	shouldDeferViewportBackgroundTick,
	viewportParseBudgetExtension,
} from './viewport-parse-budget.js';
import { getParagraphProjectionState } from './projection.js';
import { createNativeDecorationOwnership, isNativeReplacement, nativeBlockOwnership } from '../runtime/native-decoration-ownership.js';
import { isNumberingIntentEffect } from '../structured-list/numbering-intent.js';
import { compositionEnded, compositionStarted } from '../runtime/input-state.js';
import { pendingMathRanges } from '../math/candidate-ranges.js';
import { acceptedMath } from '../math/syntax.js';
import { codeDraft } from '../code-blocks/draft-state.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';

class ThematicBreakWidget extends WidgetType {
	eq(other: WidgetType): boolean { return other instanceof ThematicBreakWidget; }
	ignoreEvent(): boolean { return false; }
	toDOM(view: EditorView): HTMLElement {
		const rule = createDetachedEl(view.dom.ownerDocument, 'hr');
		rule.className = 'paraflow-thematic-break-rule';
		rule.setAttribute('role', 'separator');
		return rule;
	}
}
const thematicBreakWidget = new ThematicBreakWidget();
const thematicBreakLineDeco = Decoration.line({ class: 'paraflow-thematic-break-line' });
const thematicBreakReplaceDeco = Decoration.replace({ widget: thematicBreakWidget });

interface ThematicBreakProjection {
	readonly tree: Tree | null;
	readonly complete: boolean;
	readonly confirmedTo: number;
	readonly decorations: DecorationSet;
	readonly containerRanges: readonly ThematicBreakRange[];
	readonly ranges: readonly ThematicBreakRange[];
}

export interface ThematicBreakRange { readonly from: number; readonly to: number }
export const containerThematicBreaks = Facet.define<(state: EditorState) => readonly ThematicBreakRange[]>();

function containerRanges(state: EditorState): readonly ThematicBreakRange[] {
	return state.facet(containerThematicBreaks).flatMap(provider => provider(state));
}

function topLevelThematicBreaks(state: EditorState): readonly ThematicBreakRange[] {
	const blocks = getParagraphProjectionState(state)?.authority.blocks ?? discoverParagraphAuthority(state).blocks;
	return blocks.filter(block => block.kind === 'thematic-break');
}

function buildProjection(state: EditorState, nested = containerRanges(state)): ThematicBreakProjection {
	const decorations: Range<Decoration>[] = [];
	const blocks = [...topLevelThematicBreaks(state), ...nested];
	for (const block of blocks) {
		decorations.push(thematicBreakLineDeco.range(state.doc.lineAt(block.from).from));
		decorations.push(thematicBreakReplaceDeco.range(block.from, block.to));
	}
	const tree = syntaxTree(state);
	const complete = syntaxTreeAvailable(state, state.doc.length);
	return {
		tree,
		complete,
		confirmedTo: complete ? state.doc.length : confirmedSyntaxEnd(state),
		decorations: Decoration.set(decorations, true),
		containerRanges: nested,
		ranges: blocks,
	};
}

const hrSensitiveChars = /[\n`~$<>]/u;
const hrLineCandidate = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:[-*_][ \t]*){3,}$/u;

function isSafeHrSpan(
	value: ThematicBreakProjection,
	transaction: Transaction,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
	ins: string,
): boolean {
	const oldSlice = fromA < toA ? transaction.startState.doc.sliceString(fromA, toA) : '';
	if (hrSensitiveChars.test(ins) || hrSensitiveChars.test(oldSlice)) return false;
	const oldLine = transaction.startState.doc.lineAt(fromA);
	const newLine = transaction.newDoc.lineAt(fromB);
	if (toA > oldLine.to || toB > newLine.to) return false;
	if (hrLineCandidate.test(oldLine.text) || hrLineCandidate.test(newLine.text)) return false;
	return !value.ranges.some(r => r.from <= oldLine.to && oldLine.from <= r.to);
}

function spanCoveredByHrPrefix(value: ThematicBreakProjection, fromA: number, toA: number): boolean {
	if (value.complete) return true;
	return toA < value.confirmedTo || fromA > value.confirmedTo + 2;
}

function tryFastMapThematicBreaks(value: ThematicBreakProjection, transaction: Transaction): ThematicBreakProjection | null {
	if ((!value.complete && value.confirmedTo < 4096) || transaction.reconfigured ||
		transaction.effects.some(effect => !isNumberingIntentEffect(effect) && !effect.is(compositionStarted) && !effect.is(compositionEnded))) {
		return null;
	}
	let safe = true;
	let firstChange = Infinity;
	let maxToA = -1;
	let minFromB = Infinity;
	let maxToB = -1;
	let oldLineFrom = -1;
	let spanCount = 0;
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
		if (!spanCoveredByHrPrefix(value, fromA, toA) ||
			!isSafeHrSpan(value, transaction, fromA, toA, fromB, toB, inserted.toString())) {
			safe = false;
		}
	});
	if (!safe || spanCount === 0) return null;
	if (!isSingleLineBlockStructureStable(
		transaction.startState.doc, transaction.newDoc, firstChange, maxToA, minFromB, maxToB)) {
		return null;
	}
	const delta = transaction.newDoc.length - transaction.startState.doc.length;
	const mapList = (list: readonly ThematicBreakRange[]) => list.length === 0
		? list
		: spanCount === 1
			? list.map(r => r.to < maxToA ? r : { from: r.from + delta, to: r.to + delta })
			: list.map(r => r.to < firstChange ? r : {
				from: transaction.changes.mapPos(r.from, 1),
				to: transaction.changes.mapPos(r.to, -1),
			});
	return {
		tree: null,
		complete: value.complete,
		confirmedTo: value.complete ? transaction.newDoc.length : transaction.changes.mapPos(value.confirmedTo, 1),
		decorations: value.decorations.map(transaction.changes),
		containerRanges: mapList(value.containerRanges),
		ranges: mapList(value.ranges),
	};
}

function sameThematicBreakRanges(a: readonly ThematicBreakRange[], b: readonly ThematicBreakRange[]): boolean {
	if (a === b) return true;
	return a.length === b.length && a.every((r, i) => r.from === b[i]!.from && r.to === b[i]!.to);
}

function nonDocFacetsUnchanged(transaction: Transaction): boolean {
	return !transaction.reconfigured &&
		transaction.startState.facet(acceptedMath) === transaction.state.facet(acceptedMath) &&
		pendingMathRanges(transaction.startState) === pendingMathRanges(transaction.state) &&
		transaction.startState.facet(codeDraft) === transaction.state.facet(codeDraft);
}

function shouldDeferHrBgTick(value: ThematicBreakProjection, transaction: Transaction): boolean {
	return shouldDeferViewportBackgroundTick(
		transaction,
		value.confirmedTo,
		confirmedSyntaxEnd(transaction.state),
	);
}

function canReuseNonDocThematicBreaks(value: ThematicBreakProjection, transaction: Transaction): boolean {
	if (!nonDocFacetsUnchanged(transaction)) return false;
	if (transaction.effects.length > 0 &&
		!sameThematicBreakRanges(containerRanges(transaction.state), value.containerRanges)) {
		return false;
	}
	return value.complete || shouldDeferHrBgTick(value, transaction) ||
		(value.tree !== null && value.tree === syntaxTree(transaction.state));
}

function finalizeThematicState(state: EditorState, next: ThematicBreakProjection): ThematicBreakProjection {
	if (!next.complete) {
		recordPartialConfirmedTo(state, next.confirmedTo);
	}
	return next;
}

const thematicBreakField = StateField.define<ThematicBreakProjection>({
	create(state) {
		return finalizeThematicState(state, buildProjection(state));
	},
	update(value, transaction) {
		if (!transaction.docChanged) {
			const next = canReuseNonDocThematicBreaks(value, transaction) ? value : buildProjection(transaction.state);
			return finalizeThematicState(transaction.state, next);
		}
		const mapped = tryFastMapThematicBreaks(value, transaction);
		return finalizeThematicState(transaction.state, mapped ?? buildProjection(transaction.state));
	},
});

export function getThematicBreakRanges(state: EditorState): readonly ThematicBreakRange[] | null {
	return state.field(thematicBreakField, false)?.ranges ?? null;
}

export function createThematicBreakProjection(isActive: (view: EditorView) => boolean): Extension {
	return [
		viewportParseBudgetExtension,
		thematicBreakField,
		createNativeDecorationOwnership(), nativeBlockOwnership.of((state, view) => {
			if (!isActive(view)) return null;
			const ranges = state.field(thematicBreakField).ranges;
			if (ranges.length === 0) return null;
			return (from, to, decoration) => !!(decoration.spec as { block?: boolean }).block && isNativeReplacement(decoration) &&
				ranges.some(range => range.from === from && range.to === to);
		}),
		Prec.highest(EditorView.decorations.of(view => isActive(view)
			? view.state.field(thematicBreakField).decorations : Decoration.none)),
		Prec.highest(EditorView.domEventHandlers({
			mousedown(event, view) {
				const ownerWindow = view.dom.ownerDocument.defaultView!;
				if (!isActive(view) || event.button !== 0 || !(event.target instanceof ownerWindow.Element) ||
					!event.target.closest('.paraflow-thematic-break-line')) return false;
				event.preventDefault();
				return true;
			},
		})),
		EditorView.baseTheme({
			'.cm-line.paraflow-thematic-break-line': {
				minHeight: '0 !important', lineHeight: '0 !important', fontSize: '0 !important',
			},
			'.paraflow-thematic-break-rule': {
				display: 'block', width: '100%',
			},
			'&.cm-editor .cm-scroller .cm-content .cm-line.paraflow-thematic-break-line > .paraflow-thematic-break-rule': {
				// Semantic gap rows own spacing, including imported !important HR margins.
				margin: '0 !important',
			},
		}),
	];
}
