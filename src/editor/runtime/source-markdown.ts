import type { ChangeDesc, Text } from '@codemirror/state';
import { TreeFragment, type Input, type Tree } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';

export const DOC_TOKEN_DOLLAR = 1 << 0;
export const DOC_TOKEN_PERCENT_PAIR = 1 << 1;
export const DOC_TOKEN_FOOTNOTE_REF = 1 << 2;
export const DOC_TOKEN_INLINE_NOTE = 1 << 3;
export const DOC_TOKEN_TAB = 1 << 4;
export const DOC_TOKEN_ZWSP = 1 << 5;
export const DOC_TOKEN_TILDE = 1 << 6;
export const DOC_TOKEN_CARET = 1 << 7;
export const DOC_TOKEN_DOLLAR_DRAFT = 1 << 8;
export const DOC_TOKEN_DETAILS = 1 << 9;

const tokenMasks = new WeakMap<Text, number>();
const DOLLAR_DRAFT_RE = /(?:^|\n)[ \t>]*\$+(?=\n|$)/u;
const DETAILS_OPEN_RE = /<details(?:[\s>]|$)/iu;

/** Cached O(log N) B-tree presence bitmask across immutable CodeMirror Text subtrees. */
export function docTokenMask(doc: Text): number {
	const cached = tokenMasks.get(doc);
	if (cached !== undefined) return cached;
	const children = doc.children;
	let mask = 0;
	if (children) {
		for (let i = 0; i < children.length; i++) mask |= docTokenMask(children[i]!);
	} else if (doc.length > 0) {
		const chunk = doc.sliceString(0);
		if (chunk.includes('$')) {
			mask |= DOC_TOKEN_DOLLAR;
			if (DOLLAR_DRAFT_RE.test(chunk)) mask |= DOC_TOKEN_DOLLAR_DRAFT;
		}
		if (chunk.includes('%%')) mask |= DOC_TOKEN_PERCENT_PAIR;
		if (chunk.includes('[')) {
			if (chunk.includes('[^')) mask |= DOC_TOKEN_FOOTNOTE_REF;
			if (chunk.includes('^[')) mask |= DOC_TOKEN_INLINE_NOTE;
		}
		if (chunk.includes('\t')) mask |= DOC_TOKEN_TAB;
		if (chunk.includes('\u200b')) mask |= DOC_TOKEN_ZWSP;
		if (chunk.includes('~')) mask |= DOC_TOKEN_TILDE;
		if (chunk.includes('^')) mask |= DOC_TOKEN_CARET;
		if (chunk.includes('<') && DETAILS_OPEN_RE.test(chunk)) mask |= DOC_TOKEN_DETAILS;
	}
	tokenMasks.set(doc, mask);
	return mask;
}

/** Visit only leaf chunks of `doc` that contain at least one token in `requiredMask`. */
export function forEachDocTokenChunk(doc: Text, requiredMask: number, visit: (chunk: string, from: number) => void, offset = 0): void {
	if ((docTokenMask(doc) & requiredMask) === 0) return;
	const children = doc.children;
	if (!children) {
		visit(doc.sliceString(0), offset);
		return;
	}
	let pos = offset;
	for (let i = 0; i < children.length; i++) {
		const child = children[i]!;
		if ((docTokenMask(child) & requiredMask) !== 0) forEachDocTokenChunk(child, requiredMask, visit, pos);
		pos += child.length + 1;
	}
}

class TextInput implements Input {
	private cursorPos = 0;
	private chunkText = '';
	private readonly cursor;

	constructor(private readonly doc: Text) {
		this.cursor = doc.iter();
	}

	get length(): number {
		return this.doc.length;
	}

	get lineChunks(): boolean {
		return true;
	}

	private syncTo(pos: number): void {
		this.chunkText = this.cursor.next(pos - this.cursorPos).value;
		this.cursorPos = pos + this.chunkText.length;
	}

	chunk(pos: number): string {
		this.syncTo(pos);
		return this.chunkText;
	}

	read(from: number, to: number): string {
		const chunkStart = this.cursorPos - this.chunkText.length;
		if (from < chunkStart || to >= this.cursorPos) return this.doc.sliceString(from, to);
		return this.chunkText.slice(from - chunkStart, to - chunkStart);
	}
}

/** Zero-copy Lezer Input over a CodeMirror Text B-tree. */
export function createTextInput(doc: Text): Input {
	return new TextInput(doc);
}

class StringLineInput implements Input {
	constructor(private readonly source: string) {}

	get length(): number {
		return this.source.length;
	}

	get lineChunks(): boolean {
		return true;
	}

	chunk(from: number): string {
		if (from >= this.source.length) return '';
		if (this.source.charCodeAt(from) === 10) return '\n';
		const eol = this.source.indexOf('\n', from);
		return eol < 0 ? this.source.slice(from) : this.source.slice(from, eol);
	}

	read(from: number, to: number): string {
		return this.source.slice(from, to);
	}
}

/** Line-chunked Lezer Input over a flat string, avoiding O(N) tail-slice allocations per line. */
export function createStringLineInput(source: string): Input {
	return new StringLineInput(source);
}

// The independent parsers use LF offsets. Share one flattened string per immutable document.
const documents = new WeakMap<Text, string>();
const docRefs = new WeakMap<Text, WeakRef<Text>>();
const MAX_RECENT_TAB_SLOTS = 5;
interface TabDocSlot {
	tempDoc: Text | null;
	ref: WeakRef<Text>;
	source?: string;
}
const recentTabSlots: TabDocSlot[] = [];
let lastActiveSlot: TabDocSlot | undefined;
let tempClearScheduled = false;

function scheduleTempSlotClear(): void {
	if (tempClearScheduled) return;
	tempClearScheduled = true;
	queueMicrotask(() => {
		tempClearScheduled = false;
		for (let i = 0; i < recentTabSlots.length; i++) {
			recentTabSlots[i]!.tempDoc = null;
			recentTabSlots[i]!.source = undefined;
		}
	});
}

function getDocRef(doc: Text): WeakRef<Text> {
	let ref = docRefs.get(doc);
	if (!ref) {
		ref = new WeakRef(doc);
		docRefs.set(doc, ref);
	}
	return ref;
}

/**
 * Update multi-tab lineage without calling `.deref()` on historical snapshots
 * (which would pin old documents in V8's synchronous `[[KeptObjects]]` list),
 * and release temporary references on microtask turn end so destroyed views collect cleanly.
 */
function trackDoc(doc: Text, before?: Text, source?: string): void {
	scheduleTempSlotClear();
	const ref = getDocRef(doc);
	for (let i = recentTabSlots.length - 1; i >= 0; i--) {
		const slot = recentTabSlots[i]!;
		if (slot.ref === ref) {
			slot.tempDoc = doc;
			if (source !== undefined) slot.source = source;
			lastActiveSlot = slot;
			if (i !== recentTabSlots.length - 1) {
				recentTabSlots.splice(i, 1);
				recentTabSlots.push(slot);
			}
			return;
		}
	}
	if (before) {
		const beforeRef = docRefs.get(before);
		if (beforeRef) {
			for (let i = recentTabSlots.length - 1; i >= 0; i--) {
				if (recentTabSlots[i]!.ref === beforeRef) {
					const nextSlot: TabDocSlot = { tempDoc: doc, ref, source };
					recentTabSlots.splice(i, 1);
					recentTabSlots.push(nextSlot);
					lastActiveSlot = nextSlot;
					return;
				}
			}
		}
	}
	// Replace in-place if an existing tab slot shares B-tree children with `doc` (via tempDoc, zero `.deref()`!).
	for (let i = recentTabSlots.length - 1; i >= 0; i--) {
		const candidate = recentTabSlots[i]!.tempDoc;
		if (candidate && candidate !== doc && sharesChildNode(candidate, doc)) {
			const nextSlot: TabDocSlot = { tempDoc: doc, ref, source };
			recentTabSlots.splice(i, 1);
			recentTabSlots.push(nextSlot);
			lastActiveSlot = nextSlot;
			return;
		}
	}
	const nextSlot: TabDocSlot = { tempDoc: doc, ref, source };
	recentTabSlots.push(nextSlot);
	lastActiveSlot = nextSlot;
	if (recentTabSlots.length > MAX_RECENT_TAB_SLOTS) recentTabSlots.shift();
}

export function markdownText(doc: Text): string {
	const cached = documents.get(doc);
	if (cached !== undefined) {
		trackDoc(doc, undefined, cached);
		return cached;
	}
	const source = doc.toString();
	documents.set(doc, source);
	trackDoc(doc, undefined, source);
	return source;
}

export interface ChangedSpan {
	readonly from: number;
	readonly oldTo: number;
	readonly newTo: number;
}

/** Find one changed span in-place with zero substring allocations. */
export function changedSpan(before: string, source: string): ChangedSpan {
	if (before === source) return { from: before.length, oldTo: before.length, newTo: source.length };
	let from = 0, oldTo = before.length, newTo = source.length;
	const minLen = oldTo < newTo ? oldTo : newTo;
	while (from < minLen && before.charCodeAt(from) === source.charCodeAt(from)) from++;
	while (oldTo > from && newTo > from && before.charCodeAt(oldTo - 1) === source.charCodeAt(newTo - 1)) {
		oldTo--;
		newTo--;
	}
	return { from, oldTo, newTo };
}

function collectLeavesInRange(doc: Text, rangeFrom: number, rangeTo: number, offset: number, out: { leaf: Text; from: number; to: number }[]): void {
	if (offset >= rangeTo || offset + doc.length <= rangeFrom) return;
	const children = doc.children;
	if (!children) {
		out.push({ leaf: doc, from: offset, to: offset + doc.length });
		return;
	}
	let pos = offset;
	for (let i = 0; i < children.length; i++) {
		const child = children[i]!;
		const end = pos + child.length;
		if (end > rangeFrom && pos < rangeTo) collectLeavesInRange(child, rangeFrom, rangeTo, pos, out);
		pos = end + 1;
	}
}

/** O(log N) changed-span discovery leveraging shared immutable CodeMirror Text subtrees. */
export function changedSpanFromDocs(before: Text, after: Text): ChangedSpan {
	if (before === after) return { from: before.length, oldTo: before.length, newTo: after.length };
	let from = 0, oldTo = before.length, newTo = after.length;
	const aKids = before.children, bKids = after.children;
	if (aKids && bKids) {
		let i = 0;
		while (i < aKids.length && i < bKids.length && aKids[i] === bKids[i]) {
			from += aKids[i]!.length;
			if (i < aKids.length - 1 && i < bKids.length - 1) {
				from++;
				i++;
			} else {
				break;
			}
		}
		let endA = aKids.length - 1, endB = bKids.length - 1;
		while (endA >= i && endB >= i && aKids[endA] === bKids[endB]) {
			const len = aKids[endA]!.length;
			if (oldTo - len < from || newTo - len < from) break;
			oldTo -= len;
			newTo -= len;
			if (endA > 0 && endB > 0 && oldTo > from && newTo > from) {
				oldTo--;
				newTo--;
				endA--;
				endB--;
			} else {
				break;
			}
		}
		// Narrow further across individual leaves in case B-tree branch boundaries shifted.
		if (oldTo - from > 2048 && newTo - from > 2048) {
			const leavesA: { leaf: Text; from: number; to: number }[] = [];
			const leavesB: { leaf: Text; from: number; to: number }[] = [];
			collectLeavesInRange(before, from, oldTo, 0, leavesA);
			collectLeavesInRange(after, from, newTo, 0, leavesB);
			let li = 0;
			while (li < leavesA.length && li < leavesB.length && leavesA[li]!.leaf === leavesB[li]!.leaf &&
				leavesA[li]!.from === from && leavesB[li]!.from === from) {
				from += leavesA[li]!.leaf.length;
				if (from < oldTo && from < newTo && before.sliceString(from, from + 1) === after.sliceString(from, from + 1)) {
					from++;
					li++;
				} else {
					break;
				}
			}
			let lEndA = leavesA.length - 1, lEndB = leavesB.length - 1;
			while (lEndA >= li && lEndB >= li && leavesA[lEndA]!.leaf === leavesB[lEndB]!.leaf &&
				leavesA[lEndA]!.to === oldTo && leavesB[lEndB]!.to === newTo) {
				const len = leavesA[lEndA]!.leaf.length;
				if (oldTo - len < from || newTo - len < from) break;
				oldTo -= len;
				newTo -= len;
				if (oldTo > from && newTo > from && before.sliceString(oldTo - 1, oldTo) === after.sliceString(newTo - 1, newTo)) {
					oldTo--;
					newTo--;
					lEndA--;
					lEndB--;
				} else {
					break;
				}
			}
		}
	}
	if (oldTo > from || newTo > from) {
		const subA = before.sliceString(from, oldTo);
		const subB = after.sliceString(from, newTo);
		const inner = changedSpan(subA, subB);
		oldTo = from + inner.oldTo;
		newTo = from + inner.newTo;
		from += inner.from;
	}
	if (from === oldTo && oldTo === newTo) return { from: before.length, oldTo: before.length, newTo: after.length };
	return { from, oldTo, newTo };
}

function sharesChildNode(a: Text, b: Text): boolean {
	const aKids = a.children, bKids = b.children;
	if (!aKids || !bKids) return false;
	for (let i = 0; i < aKids.length; i++) {
		const child = aKids[i]!;
		for (let j = 0; j < bKids.length; j++) if (child === bKids[j]) return true;
	}
	return false;
}

interface Snapshot { readonly source: string; readonly tree: Tree }

function snapshotSimilarity(a: string, b: string): number {
	const lenA = a.length, lenB = b.length;
	const minLen = lenA < lenB ? lenA : lenB;
	const sample = minLen < 64 ? minLen : 64;
	let prefix = 0;
	while (prefix < sample && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	while (suffix < sample && a.charCodeAt(lenA - 1 - suffix) === b.charCodeAt(lenB - 1 - suffix)) suffix++;
	const diff = lenA > lenB ? lenA - lenB : lenB - lenA;
	return (prefix + suffix) * 1024 - Math.min(diff, 65536);
}

interface SourceGrammarCache {
	parseString(source: string): Tree;
	parseDoc(doc: Text, changes?: ChangeDesc | readonly { readonly fromA: number; readonly toA: number; readonly fromB: number; readonly toB: number }[], before?: Text): Tree;
}

const MAX_DERIVED_PER_DOC = 1;
const MAX_STANDALONE_LRU = 2;
const LARGE_STANDALONE_THRESHOLD = 16384;

/** Complete source grammars stay independent of the host's partial syntax tree. */
function createSourceParser(grammar: typeof parser): SourceGrammarCache {
	const docTrees = new WeakMap<Text, Tree>();
	const derivedSnapshots = new WeakMap<Text, Snapshot[]>();
	const standaloneLru: Snapshot[] = [];
	let cleanupScheduled = false;

	function scheduleLargeStandaloneCleanup(): void {
		if (cleanupScheduled) return;
		cleanupScheduled = true;
		queueMicrotask(() => {
			cleanupScheduled = false;
			for (let i = standaloneLru.length - 1; i >= 0; i--) {
				if (standaloneLru[i]!.source.length > LARGE_STANDALONE_THRESHOLD) standaloneLru.splice(i, 1);
			}
		});
	}

	function findLiveDocForSource(source: string): Text | undefined {
		for (let i = recentTabSlots.length - 1; i >= 0; i--) {
			const slot = recentTabSlots[i]!;
			if (slot.source === source) {
				const doc = slot.tempDoc ?? slot.ref.deref();
				if (!doc) { recentTabSlots.splice(i, 1); continue; }
				return doc;
			}
		}
		// Fallback after microtask cleared `slot.source`: check live tab slots via `documents` WeakMap.
		for (let i = recentTabSlots.length - 1; i >= 0; i--) {
			const slot = recentTabSlots[i]!;
			if (slot.source !== undefined) continue;
			const doc = slot.tempDoc ?? slot.ref.deref();
			if (!doc) { recentTabSlots.splice(i, 1); continue; }
			if (documents.get(doc) === source) {
				slot.source = source;
				scheduleTempSlotClear();
				return doc;
			}
		}
		return undefined;
	}

	function findBestParentDoc(target: Text): Text | undefined {
		const targetRef = docRefs.get(target);
		let fallback: Text | undefined;
		let bestLenDiff = Infinity;
		for (let i = recentTabSlots.length - 1; i >= 0; i--) {
			const slot = recentTabSlots[i]!;
			if (slot.ref === targetRef) continue;
			// Prefer `tempDoc` during synchronous bursts so `.deref()` is never called on historical snapshots!
			const candidate = slot.tempDoc ?? slot.ref.deref();
			if (!candidate) { recentTabSlots.splice(i, 1); continue; }
			if (candidate === target || !docTrees.has(candidate)) continue;
			if (sharesChildNode(candidate, target)) return candidate;
			const diff = Math.abs(candidate.length - target.length);
			if (diff < bestLenDiff) {
				bestLenDiff = diff;
				fallback = candidate;
			}
		}
		return fallback;
	}

	function parseDoc(
		doc: Text,
		changes?: ChangeDesc | readonly { readonly fromA: number; readonly toA: number; readonly fromB: number; readonly toB: number }[],
		before?: Text,
	): Tree {
		const cached = docTrees.get(doc);
		if (cached) {
			trackDoc(doc, before, documents.get(doc));
			return cached;
		}
		const hasDirectBefore = !!(before && docTrees.has(before));
		const parent = hasDirectBefore ? before : findBestParentDoc(doc);
		trackDoc(doc, parent ?? before, documents.get(doc));
		let fragments: readonly TreeFragment[] = [];
		if (parent) {
			const prevTree = docTrees.get(parent)!;
			if (changes && parent === before) {
				if ('iterChangedRanges' in changes) {
					const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
					changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
					fragments = ranges.length ? TreeFragment.applyChanges(TreeFragment.addTree(prevTree), ranges) : TreeFragment.addTree(prevTree);
				} else {
					fragments = changes.length ? TreeFragment.applyChanges(TreeFragment.addTree(prevTree), changes) : TreeFragment.addTree(prevTree);
				}
			} else {
				const { from, oldTo, newTo } = changedSpanFromDocs(parent, doc);
				fragments = from === oldTo && oldTo === newTo
					? TreeFragment.addTree(prevTree)
					: TreeFragment.applyChanges(TreeFragment.addTree(prevTree), [{ fromA: from, toA: oldTo, fromB: from, toB: newTo }]);
			}
		}
		const tree = grammar.parse(new TextInput(doc), fragments);
		docTrees.set(doc, tree);
		return tree;
	}

	function parseString(source: string): Tree {
		const matchedDoc = findLiveDocForSource(source);
		if (matchedDoc) return parseDoc(matchedDoc);

		// Check standalone LRU exact match first.
		for (let i = standaloneLru.length - 1; i >= 0; i--) {
			const snap = standaloneLru[i]!;
			if (snap.source === source) {
				if (i !== standaloneLru.length - 1) {
					standaloneLru.splice(i, 1);
					standaloneLru.push(snap);
				}
				return snap.tree;
			}
		}

		// Check derived snapshots attached to the active tab slot first, avoiding `.deref()` across unrelated slots.
		let best: Snapshot | undefined;
		let bestScore = -Infinity;
		const activeDoc = lastActiveSlot ? (lastActiveSlot.tempDoc ?? lastActiveSlot.ref.deref()) : undefined;
		if (activeDoc) {
			const derived = derivedSnapshots.get(activeDoc);
			if (derived) {
				for (let j = derived.length - 1; j >= 0; j--) {
					const snap = derived[j]!;
					if (snap.source === source) return snap.tree;
					const score = snapshotSimilarity(snap.source, source);
					if (score > bestScore) { bestScore = score; best = snap; }
				}
			}
			const rawSource = documents.get(activeDoc);
			const rawTree = docTrees.get(activeDoc);
			if (rawSource !== undefined && rawTree !== undefined) {
				const score = snapshotSimilarity(rawSource, source);
				if (score > bestScore) { bestScore = score; best = { source: rawSource, tree: rawTree }; }
			}
		}
		if (!best) {
			for (let i = recentTabSlots.length - 1; i >= 0; i--) {
				const slot = recentTabSlots[i]!;
				if (slot === lastActiveSlot) continue;
				const doc = slot.tempDoc ?? slot.ref.deref();
				if (!doc) { recentTabSlots.splice(i, 1); continue; }
				const derived = derivedSnapshots.get(doc);
				if (derived) {
					for (let j = derived.length - 1; j >= 0; j--) {
						const snap = derived[j]!;
						if (snap.source === source) return snap.tree;
						const score = snapshotSimilarity(snap.source, source);
						if (score > bestScore) { bestScore = score; best = snap; }
					}
				}
				const rawSource = documents.get(doc);
				const rawTree = docTrees.get(doc);
				if (rawSource !== undefined && rawTree !== undefined) {
					const score = snapshotSimilarity(rawSource, source);
					if (score > bestScore) { bestScore = score; best = { source: rawSource, tree: rawTree }; }
				}
			}
		}

		for (let i = standaloneLru.length - 1; i >= 0; i--) {
			const snap = standaloneLru[i]!;
			const score = snapshotSimilarity(snap.source, source);
			if (score > bestScore) { bestScore = score; best = snap; }
		}

		let fragments: readonly TreeFragment[] = [];
		if (best) {
			const { from, oldTo, newTo } = changedSpan(best.source, source);
			fragments = from === oldTo && oldTo === newTo
				? TreeFragment.addTree(best.tree)
				: TreeFragment.applyChanges(TreeFragment.addTree(best.tree), [{ fromA: from, toA: oldTo, fromB: from, toB: newTo }]);
		}
		const tree = grammar.parse(new StringLineInput(source), fragments);
		const snap: Snapshot = { source, tree };

		if (activeDoc && Math.abs(activeDoc.length - source.length) <= 128) {
			let list = derivedSnapshots.get(activeDoc);
			if (!list) {
				list = [];
				derivedSnapshots.set(activeDoc, list);
			}
			list.push(snap);
			if (list.length > MAX_DERIVED_PER_DOC) list.shift();
		} else {
			standaloneLru.push(snap);
			if (standaloneLru.length > MAX_STANDALONE_LRU) standaloneLru.shift();
			if (source.length > LARGE_STANDALONE_THRESHOLD) scheduleLargeStandaloneCleanup();
		}
		return tree;
	}

	return { parseString, parseDoc };
}

const gfmParser = parser.configure(GFM);
const commonmarkCache = createSourceParser(parser);
const gfmCache = createSourceParser(gfmParser);

export const sourceMarkdownTree = (source: string): Tree => commonmarkCache.parseString(source);
export const sourceGfmTree = (source: string): Tree => gfmCache.parseString(source);
export const sourceMarkdownTreeFromDoc = (
	doc: Text,
	changes?: ChangeDesc | readonly { readonly fromA: number; readonly toA: number; readonly fromB: number; readonly toB: number }[],
	before?: Text,
): Tree => commonmarkCache.parseDoc(doc, changes, before);
export const sourceGfmTreeFromDoc = (
	doc: Text,
	changes?: ChangeDesc | readonly { readonly fromA: number; readonly toA: number; readonly fromB: number; readonly toB: number }[],
	before?: Text,
): Tree => gfmCache.parseDoc(doc, changes, before);

interface BlockStabilityCacheEntry {
	readonly oldRef: WeakRef<Text>;
	readonly fromA: number;
	readonly toA: number;
	readonly fromB: number;
	readonly toB: number;
	readonly result: boolean;
}

const blockStabilityCache = new WeakMap<Text, BlockStabilityCacheEntry[]>();
const MAX_STABILITY_WINDOW_LINES = 128;
const NON_BLANK_RE = /\S/u;
const SPLICE_CROSS_BLANK_HAZARD_RE = /\$\$|`{3,}|~{3,}|<!--|--!?>|<\?|\?>|<![A-Z]|\]\]>|<\/?(?:script|pre|style|textarea)\b|%%/iu;
const LINE_START_FENCE_OR_MATH_RE = /^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(?:`{3,}|~{3,}|\$\$)/u;
const LINE_CROSS_BLANK_HTML_RE = /<![A-Z]|\]\]>|<\/?(?:script|pre|style|textarea)\b/iu;
const LINE_START_HTML_OR_FOOTNOTE_DEF_RE = /^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(?:<[A-Za-z/?!]|\[\^)/u;
const INLINE_WRAP_DELIM_RE = /[`$%<>\\]/u;
const YAML_MARKER_RE = /^(?:---|\.\.\.)[ \t]*$/u;
const INDENTED_OR_CONTAINER_RE = /^(?: {2,}|\t|[ \t]*(?:>|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)))/u;

function hasEvenTokenCount(text: string, token: string): boolean {
	let idx = text.indexOf(token);
	if (idx < 0) return true;
	let count = 0;
	while (idx >= 0) {
		count++;
		idx = text.indexOf(token, idx + token.length);
	}
	return (count & 1) === 0;
}

function hasBalancedHtmlComments(text: string): boolean {
	if (!text.includes('<!--') && !text.includes('-->') && !text.includes('--!>')) return true;
	let pos = 0;
	while (pos < text.length) {
		const openIdx = text.indexOf('<!--', pos);
		const c1 = text.indexOf('-->', pos);
		const c2 = text.indexOf('--!>', pos);
		const closeIdx = c1 < 0 ? c2 : (c2 < 0 ? c1 : Math.min(c1, c2));
		if (openIdx < 0 && closeIdx < 0) return true;
		if (openIdx < 0 || (closeIdx >= 0 && closeIdx < openIdx)) return false;
		const nextC1 = text.indexOf('-->', openIdx + 2);
		const nextC2 = text.indexOf('--!>', openIdx + 2);
		const matchedClose = nextC1 < 0 ? nextC2 : (nextC2 < 0 ? nextC1 : Math.min(nextC1, nextC2));
		if (matchedClose < 0) return false;
		const closeLen = matchedClose === nextC2 ? 4 : 3;
		pos = Math.max(openIdx + 4, matchedClose + closeLen);
	}
	return true;
}

function hasBalancedProcessingInstructions(text: string): boolean {
	if (!text.includes('<?') && !text.includes('?>')) return true;
	let pos = 0;
	while (pos < text.length) {
		const openIdx = text.indexOf('<?', pos);
		const closeIdx = text.indexOf('?>', pos);
		if (openIdx < 0 && closeIdx < 0) return true;
		if (openIdx < 0 || (closeIdx >= 0 && closeIdx < openIdx)) return false;
		const matchedClose = text.indexOf('?>', openIdx + 2);
		if (matchedClose < 0) return false;
		pos = matchedClose + 2;
	}
	return true;
}

function hasLineCrossBlankHazard(text: string): boolean {
	if (LINE_START_FENCE_OR_MATH_RE.test(text) || LINE_CROSS_BLANK_HTML_RE.test(text)) return true;
	if (!hasEvenTokenCount(text, '%%') || !hasEvenTokenCount(text, '$$')) return true;
	if (!hasBalancedHtmlComments(text) || !hasBalancedProcessingInstructions(text)) return true;
	return false;
}

const SPINE_CONTAINERS = new Set([
	'Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem',
	'Task', 'Table', 'TableHeader', 'TableRow',
]);
const SPINE_HEADINGS = new Set([
	'ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6',
	'SetextHeading1', 'SetextHeading2',
]);
const SPINE_LEAF_BLOCKS = new Set([
	'Paragraph', 'FencedCode', 'IndentedCode', 'CodeBlock',
	'HTMLBlock', 'CommentBlock', 'LinkReference', 'HorizontalRule', 'TableCell',
]);
const SPINE_MARKERS = new Set([
	'QuoteMark', 'ListMark', 'TaskMarker', 'HeaderMark', 'TableDelimiter',
]);

interface SpineNode {
	readonly typeId: number;
	readonly from: number;
	readonly to: number;
	readonly isMarker: boolean;
}

function collectBlockSpine(tree: Tree): readonly SpineNode[] {
	const out: SpineNode[] = [];
	let headingEnd = -1;
	tree.iterate({
		enter(node) {
			const name = node.name;
			if (headingEnd >= 0 && node.from < headingEnd) {
				if (name === 'HeaderMark') out.push({ typeId: node.type.id, from: node.from, to: node.to, isMarker: true });
				return false;
			}
			headingEnd = -1;
			if (SPINE_CONTAINERS.has(name)) {
				out.push({ typeId: node.type.id, from: node.from, to: node.to, isMarker: false });
				return true;
			}
			if (SPINE_HEADINGS.has(name)) {
				out.push({ typeId: node.type.id, from: node.from, to: node.to, isMarker: false });
				headingEnd = node.to;
				return true;
			}
			if (SPINE_LEAF_BLOCKS.has(name)) {
				out.push({ typeId: node.type.id, from: node.from, to: node.to, isMarker: false });
				return false;
			}
			if (SPINE_MARKERS.has(name)) {
				out.push({ typeId: node.type.id, from: node.from, to: node.to, isMarker: true });
				return false;
			}
			return false;
		},
	});
	return out;
}

function computeSingleLineBlockStructureStable(
	oldDoc: Text,
	newDoc: Text,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
): boolean {
	if (fromA < 0 || toA < fromA || fromB < 0 || toB < fromB || toA > oldDoc.length || toB > newDoc.length) return false;
	if (fromA !== fromB) return false;
	const delta = (toB - fromB) - (toA - fromA);
	if (newDoc.length - oldDoc.length !== delta || oldDoc.lines !== newDoc.lines) return false;
	const oldLine = oldDoc.lineAt(fromA);
	if (toA > oldLine.to) return false;
	const newLine = newDoc.lineAt(fromB);
	if (toB > newLine.to || oldLine.number !== newLine.number || oldLine.from !== newLine.from) return false;

	const oldText = oldLine.text, newText = newLine.text;
	if (NON_BLANK_RE.test(oldText) !== NON_BLANK_RE.test(newText)) return false;
	const colFrom = fromA - oldLine.from;
	const colOldTo = toA - oldLine.from;
	const colNewTo = toB - newLine.from;
	const oldSpliceWin = oldText.slice(Math.max(0, colFrom - 16), Math.min(oldText.length, colOldTo + 16));
	const newSpliceWin = newText.slice(Math.max(0, colFrom - 16), Math.min(newText.length, colNewTo + 16));
	if (SPLICE_CROSS_BLANK_HAZARD_RE.test(oldSpliceWin) || SPLICE_CROSS_BLANK_HAZARD_RE.test(newSpliceWin)) return false;
	if (hasLineCrossBlankHazard(oldText) || hasLineCrossBlankHazard(newText)) return false;
	if ((oldText.includes('%%') || oldText.includes('$$') || oldText.includes('<!--') || oldText.includes('<?') ||
		newText.includes('%%') || newText.includes('$$') || newText.includes('<!--') || newText.includes('<?'))) {
		const oldNear = oldText.slice(Math.max(0, colFrom - 4), Math.min(oldText.length, colOldTo + 4));
		const newNear = newText.slice(Math.max(0, colFrom - 4), Math.min(newText.length, colNewTo + 4));
		if (INLINE_WRAP_DELIM_RE.test(oldNear) || INLINE_WRAP_DELIM_RE.test(newNear)) return false;
	}
	if (LINE_START_HTML_OR_FOOTNOTE_DEF_RE.test(oldText) || LINE_START_HTML_OR_FOOTNOTE_DEF_RE.test(newText)) return false;
	if (oldLine.number === 1 && (oldText.startsWith('---') || newText.startsWith('---'))) return false;
	if ((YAML_MARKER_RE.test(oldText) || YAML_MARKER_RE.test(newText)) && oldDoc.line(1).text.startsWith('---')) return false;

	const editLineNo = oldLine.number;
	const totalLines = oldDoc.lines;

	let startLineNo = editLineNo;
	let upSteps = 0;
	while (startLineNo > 1) {
		if (++upSteps > MAX_STABILITY_WINDOW_LINES) return false;
		const prevText = oldDoc.line(startLineNo - 1).text;
		if (NON_BLANK_RE.test(prevText)) {
			startLineNo--;
			continue;
		}
		let blankTop = startLineNo - 1;
		while (blankTop > 1 && !NON_BLANK_RE.test(oldDoc.line(blankTop - 1).text)) {
			if (++upSteps > MAX_STABILITY_WINDOW_LINES) return false;
			blankTop--;
		}
		if (blankTop === 1) break;
		const aboveText = oldDoc.line(blankTop - 1).text;
		const oldBelowText = oldDoc.line(startLineNo).text;
		const newBelowText = startLineNo === editLineNo ? newText : oldBelowText;
		if (INDENTED_OR_CONTAINER_RE.test(aboveText) ||
			INDENTED_OR_CONTAINER_RE.test(oldBelowText) ||
			INDENTED_OR_CONTAINER_RE.test(newBelowText)) {
			startLineNo = blankTop - 1;
			continue;
		}
		break;
	}

	let endLineNo = editLineNo;
	let downSteps = 0;
	while (endLineNo < totalLines) {
		if (++downSteps > MAX_STABILITY_WINDOW_LINES) return false;
		const nextText = oldDoc.line(endLineNo + 1).text;
		if (NON_BLANK_RE.test(nextText)) {
			endLineNo++;
			continue;
		}
		let blankBottom = endLineNo + 1;
		while (blankBottom < totalLines && !NON_BLANK_RE.test(oldDoc.line(blankBottom + 1).text)) {
			if (++downSteps > MAX_STABILITY_WINDOW_LINES) return false;
			blankBottom++;
		}
		if (blankBottom === totalLines) break;
		const belowText = oldDoc.line(blankBottom + 1).text;
		const oldAboveText = oldDoc.line(endLineNo).text;
		const newAboveText = endLineNo === editLineNo ? newText : oldAboveText;
		if (INDENTED_OR_CONTAINER_RE.test(belowText) ||
			INDENTED_OR_CONTAINER_RE.test(oldAboveText) ||
			INDENTED_OR_CONTAINER_RE.test(newAboveText)) {
			endLineNo = blankBottom + 1;
			continue;
		}
		break;
	}

	const winFrom = oldDoc.line(startLineNo).from;
	if (newDoc.line(startLineNo).from !== winFrom) return false;
	const oldWinTo = oldDoc.line(endLineNo).to;
	const newWinTo = newDoc.line(endLineNo).to;
	if (newWinTo - oldWinTo !== delta) return false;

	const oldTree = gfmParser.parse(createStringLineInput(oldDoc.sliceString(winFrom, oldWinTo)));
	const newTree = gfmParser.parse(createStringLineInput(newDoc.sliceString(winFrom, newWinTo)));
	const oldSpine = collectBlockSpine(oldTree);
	const newSpine = collectBlockSpine(newTree);
	if (oldSpine.length !== newSpine.length) return false;

	const relFromA = fromA - winFrom;
	const relToA = toA - winFrom;
	for (let i = 0; i < oldSpine.length; i++) {
		const a = oldSpine[i]!, b = newSpine[i]!;
		if (a.typeId !== b.typeId || a.isMarker !== b.isMarker) return false;
		let expectedFrom: number;
		let expectedTo: number;
		if (a.isMarker) {
			if (a.to <= relFromA) {
				expectedFrom = a.from;
				expectedTo = a.to;
			} else if (a.from >= relToA && a.from > relFromA) {
				expectedFrom = a.from + delta;
				expectedTo = a.to + delta;
			} else {
				return false;
			}
		} else if (a.to < relFromA) {
			expectedFrom = a.from;
			expectedTo = a.to;
		} else if (a.from > relToA) {
			expectedFrom = a.from + delta;
			expectedTo = a.to + delta;
		} else if (a.from <= relFromA && a.to >= relToA) {
			expectedFrom = a.from;
			expectedTo = a.to + delta;
		} else {
			return false;
		}
		if (b.from !== expectedFrom || b.to !== expectedTo) return false;
	}
	return true;
}

/**
 * Memoized local Lezer GFM AST block-spine stability oracle for single-line edits.
 * Evaluates at most once per `(oldDoc, newDoc, range)` across all editor subsystems.
 */
export function isSingleLineBlockStructureStable(
	oldDoc: Text,
	newDoc: Text,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
): boolean {
	const oldRef = getDocRef(oldDoc);
	let entries = blockStabilityCache.get(newDoc);
	if (entries) {
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i]!;
			if (e.oldRef === oldRef && e.fromA === fromA && e.toA === toA && e.fromB === fromB && e.toB === toB) {
				return e.result;
			}
		}
	}
	const result = computeSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB);
	if (!entries) {
		entries = [];
		blockStabilityCache.set(newDoc, entries);
	}
	entries.push({ oldRef, fromA, toA, fromB, toB, result });
	if (entries.length > 2) entries.shift();
	return result;
}
