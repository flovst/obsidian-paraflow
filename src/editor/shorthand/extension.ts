import { EditorSelection, EditorState, Prec, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { classifyCurrentSelectionMode, compositionEnded, createInputStateExtension, excludedSelectionModeForTransaction, recognizedNormalSelectionTransaction, requireCompositionState } from '../runtime/input-state.js';
import { createInlineRevealPointerExtension, inlineEndpointOwners, inlineRevealPointerHeld, willInlineRevealPointerBeHeld, type InlineBodyOwner } from '../runtime/inline-reveal.js';
import { shorthandAnalysis, type ShorthandRange, type ShorthandSettings, type TildeRun } from './syntax.js';
import { deferShorthand, mapRange, recordDeferredShorthandChange, resolveShorthandFromTransaction, shorthandSettings, tildeRuns } from './tilde-run.js';
import { bindRenderedSourceClick, createRenderedSourceClickExtension } from '../runtime/rendered-source-click.js';
import { createNativeDecorationOwnership, nativeInlineOwnership, isNativeReplacement } from '../runtime/native-decoration-ownership.js';

const EMPTY_TILDE_RUNS: readonly TildeRun[] = [];

function findStrictlyContaining<T extends { readonly from: number; readonly to: number }>(
	sorted: readonly T[],
	pos: number,
): T | undefined {
	let lo = 0, hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const item = sorted[mid]!;
		if (item.to <= pos) lo = mid + 1;
		else if (item.from >= pos) hi = mid - 1;
		else return item;
	}
	return undefined;
}

function findContainingOrTouching<T extends { readonly from: number; readonly to: number }>(
	sorted: readonly T[],
	pos: number,
): boolean {
	let lo = 0, hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const item = sorted[mid]!;
		if (item.to < pos) lo = mid + 1;
		else if (item.from > pos) hi = mid - 1;
		else return true;
	}
	return false;
}

function collectVisibleSorted<T extends { readonly from: number; readonly to: number }>(
	sorted: readonly T[],
	visibleRanges: readonly { readonly from: number; readonly to: number }[],
	predicate?: (item: T) => boolean,
): T[] {
	if (!sorted.length || !visibleRanges.length) return [];
	const out: T[] = [];
	let lastAddedIndex = -1;
	for (let r = 0; r < visibleRanges.length; r++) {
		const vis = visibleRanges[r]!;
		let lo = Math.max(0, lastAddedIndex + 1), hi = sorted.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (sorted[mid]!.to < vis.from) lo = mid + 1;
			else hi = mid;
		}
		for (let i = lo; i < sorted.length; i++) {
			const item = sorted[i]!;
			if (item.from > vis.to) break;
			if (!predicate || predicate(item)) out.push(item);
			lastAddedIndex = i;
		}
	}
	return out;
}

const shorthandRanges = StateField.define<readonly ShorthandRange[]>({
	create: state => shorthandAnalysis(state.doc).shorthand,
	update(value, tr) {
		if (deferShorthand(tr, value)) {
			recordDeferredShorthandChange(tr);
			return value.length ? value.map(range => mapRange(range, tr)) : value;
		}
		if (tr.docChanged) return resolveShorthandFromTransaction(tr).shorthand;
		return tr.effects.some(effect => effect.is(compositionEnded)) ? resolveShorthandFromTransaction(tr).shorthand : value;
	},
});

const escapedBodyCharacter = /[ \t!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/u;

export function createShorthandExtension(options: { isActive(view: EditorView): boolean; getSettings(): ShorthandSettings }): Extension {
	// Rendered edges enter outside hidden syntax; exposed-source editing stays granular.
	const presentation = new WeakMap<EditorState, { active: readonly InlineBodyOwner[]; view: EditorView }>();
	const normalizeRenderedEdges = EditorState.transactionFilter.of(transaction => {
		if (transaction.docChanged || transaction.reconfigured) return transaction;
		const wasHeld = inlineRevealPointerHeld(transaction.startState);
		if (!transaction.selection && !wasHeld) return transaction;
		const nowHeld = willInlineRevealPointerBeHeld(transaction);
		const released = wasHeld && !nowHeld;
		if (nowHeld || (!transaction.selection && !released)) return transaction;
		if (!released && !recognizedNormalSelectionTransaction(transaction)) return transaction;
		const newSel = transaction.newSelection;
		if (newSel.ranges.length !== 1) return transaction;
		const selected = newSel.main;
		if (!selected.empty && selected.from === 0 && selected.to === transaction.newDoc.length) return transaction;
		const settings = options.getSettings();
		if (!settings.subscript && !settings.superscript) return transaction;
		const allShorthand = transaction.startState.field(shorthandRanges);
		const allRuns = settings.subscript ? transaction.startState.field(tildeRuns) : EMPTY_TILDE_RUNS;
		if (!allShorthand.length && !allRuns.length) return transaction;
		const anchorShort = findStrictlyContaining(allShorthand, selected.anchor);
		const headShort = selected.head !== selected.anchor ? findStrictlyContaining(allShorthand, selected.head) : undefined;
		const anchorRun = findStrictlyContaining(allRuns, selected.anchor);
		const headRun = selected.head !== selected.anchor ? findStrictlyContaining(allRuns, selected.head) : undefined;
		if (!anchorShort && !headShort && !anchorRun && !headRun) return transaction;
		const before = presentation.get(transaction.startState);
		if (!before || !options.isActive(before.view) ||
			before.view.compositionStarted || before.view.composing || requireCompositionState(transaction.startState)) return transaction;
		if (excludedSelectionModeForTransaction(transaction) !== null) return transaction;
		const touchesSelected = (item: { from: number; to: number }) =>
			(item.from < selected.anchor && selected.anchor < item.to) ||
			(item.from < selected.head && selected.head < item.to);
		const edges: Array<{ from: number; to: number; bodyFrom: number; bodyTo: number }> = [];
		const rendered = (item: { from: number; to: number }) => !before.active.some(owner => owner.from === item.from && owner.to === item.to);
		for (const item of [anchorShort, headShort !== anchorShort ? headShort : undefined]) {
			if (!item || !settings[item.kind] || !rendered(item)) continue;
			const bodyStart = transaction.startState.sliceDoc(item.from + 1, item.from + 3);
			const visibleFrom = item.from + (bodyStart[0] === '\\' && escapedBodyCharacter.test(bodyStart[1]!) ? 2 : 1);
			edges.push({ ...item, bodyFrom: visibleFrom, bodyTo: item.to - 1 });
		}
		for (const run of [anchorRun, headRun !== anchorRun ? headRun : undefined]) {
			if (!run) continue;
			for (const part of run.parts) {
				if (!touchesSelected(part) || !rendered(part)) continue;
				const first = transaction.startState.sliceDoc(part.bodyFrom, part.bodyFrom + 2);
				edges.push({ ...part, bodyFrom: part.bodyFrom + (first[0] === '\\' && escapedBodyCharacter.test(first[1]!) ? 1 : 0) });
			}
		}
		if (!edges.length) return transaction;
		const outside = (position: number): number => {
			for (const edge of edges) {
				if (edge.from < position && position <= edge.bodyFrom) return edge.from;
				if (edge.bodyTo <= position && position < edge.to) return edge.to;
			}
			return position;
		};
		const anchor = outside(selected.anchor), head = outside(selected.head);
		if (anchor === selected.anchor && head === selected.head) return transaction;
		return [transaction, { selection: EditorSelection.single(anchor, head),
			userEvent: released ? 'select.pointer' : 'select' }];
	});
	function project(view: EditorView, previousActive: readonly InlineBodyOwner[], frozenActive?: readonly InlineBodyOwner[]): {
		decorations: DecorationSet; nativeOwners: DecorationSet; active: readonly InlineBodyOwner[];
	} {
		if (!options.isActive(view)) return { decorations: Decoration.none, nativeOwners: Decoration.none, active: [] };
		const settings = options.getSettings();
		if (!settings.subscript && !settings.superscript) return { decorations: Decoration.none, nativeOwners: Decoration.none, active: [] };
		const shorthands = view.state.field(shorthandRanges);
		const runs = settings.subscript ? view.state.field(tildeRuns) : [];
		if (!shorthands.length && !runs.length) return { decorations: Decoration.none, nativeOwners: Decoration.none, active: [] };
		const ranges: Range<Decoration>[] = [];
		const nativeOwners: Range<Decoration>[] = [];
		const visibleShorthands = collectVisibleSorted(shorthands, view.visibleRanges, item => settings[item.kind]);
		const visibleRuns = collectVisibleSorted(runs, view.visibleRanges);
		if (!visibleShorthands.length && !visibleRuns.length) {
			return { decorations: Decoration.none, nativeOwners: Decoration.none, active: [] };
		}
		const owners: InlineBodyOwner[] = [
			...visibleShorthands.map(item => ({
				from: item.from, to: item.to, bodies: [{ from: item.from, to: item.to }],
			})),
			...visibleRuns.flatMap(run => run.parts.map(part => ({
				from: part.from, to: part.to, bodies: [{ from: part.from, to: part.to }],
			}))),
		];
		const matching = (items: readonly InlineBodyOwner[]) => owners.filter(owner => items.some(item => item.from === owner.from && item.to === owner.to));
		const endpoints = [...inlineEndpointOwners(view.state, owners)];
		const mode = classifyCurrentSelectionMode(view.state);
		const caret = view.state.selection.main;
		if (settings.subscript && (mode === 'caret' || mode === 'continuous')) {
			for (const position of [caret.anchor, caret.head]) {
				for (const run of view.state.field(tildeRuns)) {
					if (!run.parts.some((part, index) => index > 0 && part.from === position && run.parts[index - 1]!.to === position)) continue;
					// The shared boundary touches both owners; exposing both prevents a hidden-marker arrow trap.
					endpoints.push(...owners.filter(owner => owner.from === position || owner.to === position));
				}
			}
		}
		const synchronized = (mode === 'caret' || mode === 'unknown') && view.state.selection.ranges.length === 1 && caret.empty
			? previousActive.filter(item => item.from <= caret.head && caret.head <= item.to) : [];
		const active = frozenActive ? matching(frozenActive) : endpoints.length > 0 ? endpoints : matching(synchronized);
		const revealed = (item: { from: number; to: number }) => active.some(owner => owner.from === item.from && owner.to === item.to);
		for (const run of visibleRuns) {
			// Source-backed bodies let CM paint and hit-test every character independently.
			nativeOwners.push(Decoration.mark({ class: 'paraflow-invalid-native-strike' }).range(run.from, run.to));
			for (const part of run.parts) {
				const isRevealed = revealed(part);
				const marker = isRevealed ? Decoration.mark({ class: 'paraflow-inline-source-active' }) : Decoration.replace({});
				(isRevealed ? nativeOwners : ranges).push(marker.range(part.from, part.bodyFrom), marker.range(part.bodyTo, part.to));
				ranges.push(Decoration.mark({ class: `paraflow-inline-body paraflow-inline-body--${part.kind}` })
					.range(part.kind === 'subscript' ? part.from : part.bodyFrom, part.kind === 'subscript' ? part.to : part.bodyTo));
				if (!isRevealed) {
					const body = view.state.sliceDoc(part.bodyFrom, part.bodyTo);
					if (body.includes('\\')) {
						for (let index = 0; index < body.length - 1; index++) {
							if (body[index] === '\\' && escapedBodyCharacter.test(body[index + 1]!)) {
								ranges.push(Decoration.replace({}).range(part.bodyFrom + index, part.bodyFrom + index + 1)); index++;
							}
						}
					}
				}
			}
		}
		for (const item of visibleShorthands) {
			if (item.kind === 'superscript') {
				const line = view.state.doc.lineAt(item.to);
				// HyperMD can mistake this owned closing marker and its suffix for a block ID.
				if (item.to < line.to && /^[a-zA-Z0-9-]+$/u.test(view.state.sliceDoc(item.to, line.to))) {
					nativeOwners.push(Decoration.mark({ class: 'paraflow-shorthand-blockid-conflict' }).range(item.to - 1, line.to));
				}
			}
			const isRevealed = revealed(item);
			const marker = isRevealed ? Decoration.mark({ class: 'paraflow-inline-source-active' }) : Decoration.replace({});
			(isRevealed ? nativeOwners : ranges).push(marker.range(item.from, item.from + 1), marker.range(item.to - 1, item.to));
			ranges.push(Decoration.mark({ class: `paraflow-inline-body paraflow-inline-body--${item.kind}` }).range(item.from, item.to));
			if (!isRevealed) {
				const body = view.state.sliceDoc(item.from + 1, item.to - 1);
				if (body.includes('\\')) {
					for (let index = 0; index < body.length - 1; index++) {
						if (body[index] === '\\' && escapedBodyCharacter.test(body[index + 1]!)) {
							ranges.push(Decoration.replace({}).range(item.from + 1 + index, item.from + 2 + index)); index++;
						}
					}
				}
			}
		}
		return { decorations: Decoration.set(ranges, true), nativeOwners: Decoration.set(nativeOwners, true), active };
	}
	let cachedInlineFilter: {
		shorthands: readonly ShorthandRange[];
		runs: readonly TildeRun[];
		sub: boolean;
		sup: boolean;
		filter: ((from: number, to: number, decoration: Decoration) => boolean) | null;
	} | null = null;
	return [createInputStateExtension(), createInlineRevealPointerExtension(), createRenderedSourceClickExtension(), createNativeDecorationOwnership(), normalizeRenderedEdges,
		nativeInlineOwnership.of((state, view) => {
			if (!options.isActive(view)) return null;
			const settings = options.getSettings();
			if (!settings.subscript && !settings.superscript) return null;
			const shorthands = state.field(shorthandRanges);
			const runs = settings.subscript ? state.field(tildeRuns) : EMPTY_TILDE_RUNS;
			if (cachedInlineFilter && cachedInlineFilter.shorthands === shorthands && cachedInlineFilter.runs === runs &&
				cachedInlineFilter.sub === settings.subscript && cachedInlineFilter.sup === settings.superscript) {
				return cachedInlineFilter.filter;
			}
			const owned = [...shorthands.filter(item => settings[item.kind]), ...runs];
			if (!owned.length) {
				cachedInlineFilter = { shorthands, runs, sub: settings.subscript, sup: settings.superscript, filter: null };
				return null;
			}
			owned.sort((a, b) => a.from - b.from);
			const filter = (from: number, to: number, decoration: Decoration): boolean => {
				if (!isNativeReplacement(decoration)) return false;
				let lo = 0, hi = owned.length - 1;
				while (lo <= hi) {
					const mid = (lo + hi) >>> 1;
					const m = owned[mid]!;
					if (m.to < to) lo = mid + 1;
					else if (m.from > from) hi = mid - 1;
					else return m.from <= from && to <= m.to;
				}
				return false;
			};
			cachedInlineFilter = { shorthands, runs, sub: settings.subscript, sup: settings.superscript, filter };
			return filter;
		}), shorthandSettings.of(() => options.getSettings()), shorthandRanges, tildeRuns, Prec.highest(ViewPlugin.fromClass(class {
		decorations: DecorationSet;
		nativeOwners: DecorationSet;
		destroyed = false;
		pointerHeld = false;
		activeOwners: readonly InlineBodyOwner[] = [];
		frozenOwners: readonly InlineBodyOwner[] = [];
		lastIsActive = false;
		lastSub = false;
		lastSup = false;
		lastShorthands: readonly ShorthandRange[] = [];
		lastRuns: readonly TildeRun[] = [];
		lastVisibleRanges: readonly { from: number; to: number }[] = [];
		readonly clickCleanups: readonly (() => void)[];
		constructor(readonly view: EditorView) {
			this.pointerHeld = inlineRevealPointerHeld(view.state);
			const projection = project(view, [], this.pointerHeld ? [] : undefined);
			this.decorations = projection.decorations;
			this.nativeOwners = projection.nativeOwners;
			this.activeOwners = projection.active;
			this.recordCacheSnapshot();
			presentation.set(view.state, { active: this.activeOwners, view });
			this.clickCleanups = (['subscript', 'superscript', 'strikethrough'] as const).map(kind => bindRenderedSourceClick(view, view.contentDOM, (node, offset) => {
				const element = node.nodeType === 1 ? node as Element : node.parentElement;
				const body = element?.closest('.paraflow-inline-body');
				if (!body?.classList.contains(`paraflow-inline-body--${kind}`) || body.closest('.cm-editor') !== view.dom) return null;
				const position = view.posAtDOM(node, offset);
				return [...view.state.field(shorthandRanges), ...view.state.field(tildeRuns).flatMap(run => run.parts)]
					.some(item => item.kind === kind && item.from <= position && position <= item.to)
					? position : null;
			}, () => !this.destroyed && !view.compositionStarted && !requireCompositionState(view.state) && options.isActive(view) && options.getSettings()[kind === 'strikethrough' ? 'subscript' : kind]));
			const active = options.isActive(view);
			queueMicrotask(() => { if (!this.destroyed && active !== options.isActive(view)) view.dispatch({}); });
		}
		private recordCacheSnapshot(): void {
			const settings = options.getSettings();
			this.lastIsActive = options.isActive(this.view);
			this.lastSub = settings.subscript;
			this.lastSup = settings.superscript;
			this.lastShorthands = this.view.state.field(shorthandRanges);
			this.lastRuns = settings.subscript ? this.view.state.field(tildeRuns) : EMPTY_TILDE_RUNS;
			this.lastVisibleRanges = this.view.visibleRanges.map(r => ({ from: r.from, to: r.to }));
		}
		update(update: ViewUpdate): void {
			const wasPointerHeld = this.pointerHeld;
			const pointerHeld = inlineRevealPointerHeld(update.state);
			if (update.docChanged) {
				const map = (item: InlineBodyOwner): InlineBodyOwner => ({ ...item,
					from: update.changes.mapPos(item.from, 1), to: update.changes.mapPos(item.to, -1),
				});
				if (this.activeOwners.length) this.activeOwners = this.activeOwners.map(map);
				if (this.frozenOwners.length) this.frozenOwners = this.frozenOwners.map(map);
			} else if (pointerHeld && !wasPointerHeld) this.frozenOwners = this.activeOwners;
			this.pointerHeld = pointerHeld;
			// Keep the established DOM boundaries while the native IME owns its text range.
			if (options.isActive(this.view) && (this.view.compositionStarted || this.view.composing || requireCompositionState(update.state))) {
				if (update.docChanged) {
					this.decorations = this.decorations.map(update.changes);
					this.nativeOwners = this.nativeOwners.map(update.changes);
				}
				presentation.set(update.state, { active: this.activeOwners, view: this.view });
				return;
			}
			if (!update.docChanged && !update.viewportChanged && !pointerHeld && !wasPointerHeld && !this.activeOwners.length) {
				const isActive = options.isActive(this.view);
				const settings = options.getSettings();
				const shorthands = this.view.state.field(shorthandRanges);
				const runs = settings.subscript ? this.view.state.field(tildeRuns) : EMPTY_TILDE_RUNS;
				const vis = this.view.visibleRanges;
				if (isActive === this.lastIsActive && settings.subscript === this.lastSub && settings.superscript === this.lastSup &&
					shorthands === this.lastShorthands && runs === this.lastRuns &&
					vis.length === this.lastVisibleRanges.length &&
					vis.every((r, i) => r.from === this.lastVisibleRanges[i]!.from && r.to === this.lastVisibleRanges[i]!.to)) {
					if (!update.selectionSet) {
						presentation.set(update.state, { active: this.activeOwners, view: this.view });
						return;
					}
					const sel = this.view.state.selection;
					if (sel.ranges.length === 1) {
						const { anchor, head } = sel.main;
						if (!findContainingOrTouching(shorthands, anchor) && !findContainingOrTouching(runs, anchor) &&
							(head === anchor || (!findContainingOrTouching(shorthands, head) && !findContainingOrTouching(runs, head)))) {
							presentation.set(update.state, { active: this.activeOwners, view: this.view });
							return;
						}
					}
				}
			}
			const projection = project(this.view, this.activeOwners, pointerHeld ? this.frozenOwners : undefined);
			this.decorations = projection.decorations; this.activeOwners = projection.active;
			this.nativeOwners = projection.nativeOwners;
			this.recordCacheSnapshot();
			presentation.set(update.state, { active: this.activeOwners, view: this.view });
			if (pointerHeld) this.frozenOwners = projection.active;
		}
		destroy(): void { this.destroyed = true; for (const cleanup of this.clickCleanups) cleanup(); }
	}, { decorations: value => value.decorations,
		provide: plugin => EditorView.outerDecorations.of(view => view.plugin(plugin)!.nativeOwners) }))];
}

export { SHORTHAND_CSS } from './styles.js';
