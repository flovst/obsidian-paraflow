import { Prec, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { createDetachedEl } from '../../dom.js';
import { isGeometryOnly } from '../runtime/line-layout.js';

const listPadding = 'padding-inline-start: calc(var(--paraflow-container-inset, 0px) + var(--paraflow-live-list-base-indent) + var(--paraflow-list-layout-depth) * var(--paraflow-live-list-indent) + var(--paraflow-live-list-content-offset) + var(--paraflow-list-layout-hanging))';
const layoutProviders = new WeakSet<(view: EditorView) => DecorationSet>();
const sourceCache = new WeakMap<EditorView, { state: EditorView['state']; viewport: EditorView['viewport']; ranges: EditorView['visibleRanges']; sets: DecorationSet[] }>();

const FLAG_MATH_SOURCE_BLOCK = 1;
const FLAG_LIST_OWNED_1_6 = 2;
const FLAG_LIST_OWNED = 4;
const FLAG_CODE_LINE = 8;
const FLAG_CALLOUT_LINE = 16;
const FLAG_LIST_MARKER_LINE = 32;
const FLAG_HYPERMD_LIST_1_6 = 64;

interface LineSpec { widget?: unknown; block?: boolean; class?: string; attributes?: { class?: string } }
const decorationFlagCache = new WeakMap<Decoration, number>();

const TOKEN_FLAGS = new Map<string, number>([
	['paraflow-math-source-block', FLAG_MATH_SOURCE_BLOCK],
	['paraflow-list-owned-line', FLAG_LIST_OWNED],
	['paraflow-list-owned-line-1', FLAG_LIST_OWNED_1_6],
	['paraflow-list-owned-line-2', FLAG_LIST_OWNED_1_6],
	['paraflow-list-owned-line-3', FLAG_LIST_OWNED_1_6],
	['paraflow-list-owned-line-4', FLAG_LIST_OWNED_1_6],
	['paraflow-list-owned-line-5', FLAG_LIST_OWNED_1_6],
	['paraflow-list-owned-line-6', FLAG_LIST_OWNED_1_6],
	['paraflow-code-line', FLAG_CODE_LINE],
	['paraflow-callout-line', FLAG_CALLOUT_LINE],
	['paraflow-list-marker-line', FLAG_LIST_MARKER_LINE],
	['HyperMD-list-line-1', FLAG_HYPERMD_LIST_1_6],
	['HyperMD-list-line-2', FLAG_HYPERMD_LIST_1_6],
	['HyperMD-list-line-3', FLAG_HYPERMD_LIST_1_6],
	['HyperMD-list-line-4', FLAG_HYPERMD_LIST_1_6],
	['HyperMD-list-line-5', FLAG_HYPERMD_LIST_1_6],
	['HyperMD-list-line-6', FLAG_HYPERMD_LIST_1_6],
]);

function flagsForToken(token: string): number {
	return TOKEN_FLAGS.get(token) ?? 0;
}

function parseClassString(raw: string | undefined): number {
	if (!raw) return 0;
	let mask = 0;
	let start = -1;
	for (let i = 0; i <= raw.length; i++) {
		const code = i < raw.length ? raw.charCodeAt(i) : 32;
		const ws = code <= 32;
		if (!ws && start < 0) start = i;
		else if (ws && start >= 0) {
			mask |= flagsForToken(raw.slice(start, i));
			start = -1;
		}
	}
	return mask;
}

function flagsForDecoration(decoration: Decoration): number {
	const cached = decorationFlagCache.get(decoration);
	if (cached !== undefined) return cached;
	const spec = decoration.spec as LineSpec;
	const mask = spec.widget || spec.block ? 0 : (parseClassString(spec.class) | parseClassString(spec.attributes?.class));
	decorationFlagCache.set(decoration, mask);
	return mask;
}

export function registerLineLayoutProvider(provider: (view: EditorView) => DecorationSet): void { layoutProviders.add(provider); }
export function lineClassSources(view: EditorView): DecorationSet[] {
	const previous = sourceCache.get(view);
	if (previous?.state === view.state && previous.viewport === view.viewport && previous.ranges === view.visibleRanges) return previous.sets;
	const sets = view.state.facet(EditorView.decorations).filter(provider => typeof provider !== 'function' || !layoutProviders.has(provider))
		.map(provider => typeof provider === 'function' ? provider(view) : provider).filter(set => set !== Decoration.none && !isGeometryOnly(set));
	sourceCache.set(view, { state: view.state, viewport: view.viewport, ranges: view.visibleRanges, sets });
	return sets;
}

class ListOriginWidget extends WidgetType {
	eq(): boolean { return true; }
	toDOM(view: EditorView): HTMLElement {
		const span = createDetachedEl(view.dom.ownerDocument, 'span');
		span.className = 'paraflow-list-origin-spacer';
		span.setAttribute('aria-hidden', 'true');
		return span;
	}
}
const originWidget = new ListOriginWidget();
const listPaddingLine = Decoration.line({ attributes: { style: listPadding } });
const nativeOriginDeco = Decoration.widget({ widget: originWidget, side: -10000 });

interface LayoutCache {
	sets: readonly DecorationSet[];
	lists: boolean;
	callouts: boolean;
	from: number;
	to: number;
	decorations: DecorationSet;
	origins: Set<number>;
}
const layoutCache = new WeakMap<EditorView, LayoutCache>();

function layoutWindow(view: EditorView): { from: number; to: number } {
	let from = view.viewport.from;
	let to = view.viewport.to;
	for (const range of view.visibleRanges) {
		if (range.from < from) from = range.from;
		if (range.to > to) to = range.to;
	}
	return { from, to };
}

/** Source origins are owned by the same semantic line decorations as their gutters. */
export function ownedLineOrigins(view: EditorView, lists: boolean, callouts: boolean): Set<number> {
	return lineLayout(view, lists, callouts).origins;
}

function ownsNative(flags: number, lists: boolean, callouts: boolean): boolean {
	if (flags & (FLAG_LIST_OWNED | FLAG_CODE_LINE)) return false;
	if (!lists && !(callouts && (flags & FLAG_CALLOUT_LINE))) return false;
	return (flags & (FLAG_LIST_MARKER_LINE | FLAG_HYPERMD_LIST_1_6)) !== 0;
}

function collectRowFlags(sets: readonly DecorationSet[], from: number, to: number): Map<number, number> {
	const rows = new Map<number, number>();
	for (const set of sets) {
		set.between(from, to, (at, end, value) => {
			if (at !== end) return;
			const mask = flagsForDecoration(value);
			if (mask) rows.set(at, (rows.get(at) ?? 0) | mask);
		});
	}
	return rows;
}

function appendRowLayout(
	at: number,
	flags: number,
	lists: boolean,
	callouts: boolean,
	origins: Set<number>,
	lines: ReturnType<Decoration['range']>[],
): void {
	if (flags & FLAG_MATH_SOURCE_BLOCK) { origins.add(at); return; }
	const owned = (flags & FLAG_LIST_OWNED_1_6) !== 0;
	const native = ownsNative(flags, lists, callouts);
	const padded = owned || native;
	if (padded || (flags & FLAG_CODE_LINE)) origins.add(at);
	if (padded) lines.push(listPaddingLine.range(at));
	if (native) lines.push(nativeOriginDeco.range(at));
}

function buildLayout(sets: readonly DecorationSet[], from: number, to: number, lists: boolean, callouts: boolean): LayoutCache {
	const rows = collectRowFlags(sets, from, to);
	const origins = new Set<number>();
	const lines: ReturnType<Decoration['range']>[] = [];
	const sortedFroms = [...rows.keys()].sort((a, b) => a - b);
	for (const at of sortedFroms) {
		appendRowLayout(at, rows.get(at)!, lists, callouts, origins, lines);
	}
	return { sets, lists, callouts, from, to, origins, decorations: Decoration.set(lines, false) };
}

function lineLayout(view: EditorView, lists: boolean, callouts: boolean): LayoutCache {
	const sets = lineClassSources(view);
	const { from, to } = layoutWindow(view);
	const previous = layoutCache.get(view);
	if (matches(previous, sets, from, to, lists, callouts)) return previous;
	const layout = buildLayout(sets, from, to, lists, callouts);
	layoutCache.set(view, layout);
	return layout;
}

function matches(cache: LayoutCache | undefined, sets: readonly DecorationSet[], from: number, to: number, lists: boolean, callouts: boolean): cache is LayoutCache {
	return !!cache && cache.lists === lists && cache.callouts === callouts &&
		cache.from === from && cache.to === to &&
		cache.sets.length === sets.length &&
		sets.every((set, index) => set === cache.sets[index]);
}

/** Merge the same public line attributes as CodeMirror, including host fallback rows. */
export function createListLineLayout(
	isActive: (view: EditorView) => boolean,
	listEnabled: () => boolean,
	calloutEnabled: () => boolean,
): Extension {
	const provide = (view: EditorView): DecorationSet => {
		const lists = listEnabled(), callouts = calloutEnabled();
		if (!isActive(view) || !lists && !callouts) return Decoration.none;
		return lineLayout(view, lists, callouts).decorations;
	};
	layoutProviders.add(provide);
	return Prec.lowest(EditorView.decorations.of(provide));
}
