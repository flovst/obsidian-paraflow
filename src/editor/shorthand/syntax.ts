import {
	DOC_TOKEN_CARET,
	DOC_TOKEN_TILDE,
	docTokenMask,
	isSingleLineBlockStructureStable,
	markdownText,
	sourceGfmTree,
	sourceGfmTreeFromDoc,
} from '../runtime/source-markdown.js';
import type { ChangeDesc, Text } from '@codemirror/state';
import type { Tree } from '@lezer/common';

export interface ShorthandSettings { readonly subscript: boolean; readonly superscript: boolean }
export interface ShorthandRange { readonly from: number; readonly to: number; readonly kind: 'subscript' | 'superscript' }
export interface TildePart {
	readonly from: number; readonly to: number; readonly bodyFrom: number; readonly bodyTo: number;
	readonly kind: 'subscript' | 'strikethrough';
}
export interface TildeRun { readonly from: number; readonly to: number; readonly parts: readonly TildePart[] }

const opaqueNodes = new Set(['InlineCode', 'FencedCode', 'CodeBlock', 'HTMLBlock', 'Comment',
	'Strikethrough', 'URL', 'Autolink', 'LinkTitle', 'Image']);
const voidHtmlTags = new Set(['br', 'hr', 'img', 'input', 'wbr']);

function escaped(source: string, position: number): boolean {
	let count = 0;
	while (position > 0 && source[--position] === '\\') count++;
	return count % 2 === 1;
}

/** Source-only discovery keeps host syntax trees and rendered text out of the note format. */
function sourceMask(source: string, includeStrike: boolean, tree: Tree): Uint8Array {
	const blocked = new Uint8Array(source.length);
	const html: Array<{ tag: string; from: number }> = [];
	tree.iterate({ enter(node) {
		if (node.name === 'LinkReference' && source.startsWith('[^', node.from)) return false;
		if ((opaqueNodes.has(node.name) && (includeStrike || node.name !== 'Strikethrough')) || (node.name === 'LinkReference' && !source.startsWith('[^', node.from))) {
			blocked.fill(1, node.from, node.to); return false;
		}
		if (node.name !== 'HTMLTag') return true;
		blocked.fill(1, node.from, node.to);
		const text = source.slice(node.from, node.to);
		const tag = /^<\/?([a-z][\w-]*)/iu.exec(text)?.[1]?.toLowerCase();
		if (!tag) return true;
		if (text.startsWith('</')) {
			const index = html.findLastIndex(item => item.tag === tag);
			if (index >= 0) { blocked.fill(1, html[index]!.from, node.to); html.splice(index); }
		} else if (!text.endsWith('/>') && !voidHtmlTags.has(tag)) {
			html.push({ tag, from: node.from });
		}
		return true;
	} });
	for (const item of html) blocked.fill(1, item.from);
	for (let fn = source.indexOf('[^'); fn >= 0; fn = source.indexOf('[^', fn + 2)) {
		let end = fn + 2;
		let valid = true;
		while (end < source.length) {
			const ch = source[end];
			if (ch === ']') break;
			if (ch === '\n' || ch === '\r') { valid = false; break; }
			end++;
		}
		if (valid && end < source.length) {
			blocked.fill(1, fn, end + 1);
			fn = end - 1;
		}
	}
	if (source.startsWith('---')) {
		const metadata = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/u.exec(source);
		if (metadata) blocked.fill(1, 0, metadata[0].length);
	}
	let nextComment = source.indexOf('%%');
	let nextDollar = source.indexOf('$');
	while (nextComment >= 0 || nextDollar >= 0) {
		const useComment = nextComment >= 0 && (nextDollar < 0 || nextComment <= nextDollar);
		const position = useComment ? nextComment : nextDollar;
		if (blocked[position] || escaped(source, position)) {
			if (useComment) nextComment = source.indexOf('%%', position + 1);
			else nextDollar = source.indexOf('$', position + 1);
			continue;
		}
		const marker = useComment ? '%%' : source.startsWith('$$', position) ? '$$' : '$';
		if (marker === '$' && /\s/u.test(source[position + 1] ?? '')) {
			nextDollar = source.indexOf('$', position + 1);
			continue;
		}
		let close = position + marker.length;
		while ((close = source.indexOf(marker, close)) >= 0 && escaped(source, close)) close += marker.length;
		if (close < 0 && marker === '$') {
			nextDollar = source.indexOf('$', position + 1);
			continue;
		}
		if (marker === '$' && (/\s/u.test(source[close - 1] ?? '') || /\d/u.test(source[close + 1] ?? ''))) {
			nextDollar = source.indexOf('$', position + 1);
			continue;
		}
		const end = close < 0 ? source.length : close + marker.length;
		blocked.fill(1, position, end);
		if (nextComment >= 0 && nextComment < end) nextComment = source.indexOf('%%', end);
		if (nextDollar >= 0 && nextDollar < end) nextDollar = source.indexOf('$', end);
	}
	return blocked;
}

/** A nonempty two-marker pair wins over a one-marker pair; consumed markers are never reused. */
export function discoverTildeRuns(source: string): readonly TildeRun[] {
	if (!source.includes('~')) return [];
	return scanTildeRuns(source, sourceMask(source, false, sourceGfmTree(source)));
}

function scanTildeRuns(source: string, blocked: Uint8Array): readonly TildeRun[] {
	const runs: TildeRun[] = [];
	for (let from = source.indexOf('~'); from >= 0; from = source.indexOf('~', from + 1)) {
		if (source[from - 1] === '~' || escaped(source, from) || blocked[from]) continue;
		const parts: TildePart[] = [];
		let cursor = from;
		while (source[cursor] === '~' && !blocked[cursor]) {
			let part: TildePart | null = null;
			for (const width of [2, 1]) {
				if (!source.startsWith('~'.repeat(width), cursor)) continue;
				if (/\s/u.test(source[cursor + width] ?? '')) continue;
				for (let close = cursor + width + 1; close < source.length; close++) {
					const ch = source[close]!;
					if (blocked[close] || ch === '\n' || ch === '\r' || /\s/u.test(ch)) break;
					if (ch === '\\') {
						const nextCh = source[close + 1];
						if (nextCh === '\n' || nextCh === '\r') break;
						close++; continue;
					}
					if (!source.startsWith('~'.repeat(width), close) || blocked[close + width - 1]) continue;
					part = { from: cursor, to: close + width, bodyFrom: cursor + width, bodyTo: close,
						kind: width === 2 ? 'strikethrough' : 'subscript' };
					break;
				}
				if (part) break;
			}
			if (!part) break;
			parts.push(part); cursor = part.to;
		}
		while (source[cursor] === '~' && !blocked[cursor]) cursor++;
		if (parts.length > 1 || (parts.length && source.startsWith('~~~', from))) runs.push({ from, to: cursor, parts });
		from = cursor - 1;
	}
	return runs;
}

export function discoverShorthand(source: string): readonly ShorthandRange[] {
	return analyzeSource(source).shorthand;
}

export interface ShorthandAnalysis {
	readonly shorthand: readonly ShorthandRange[];
	readonly tildeRuns: readonly TildeRun[];
}

const EMPTY_ANALYSIS: ShorthandAnalysis = { shorthand: [], tildeRuns: [] };
const analyses = new WeakMap<Text, ShorthandAnalysis>();
const SHORTHAND_LINE_MARKERS_RE = /[~^]/u;
const SHORTHAND_WINDOW_SENSITIVE_RE = /[~^`$%<>[\]\\()|]/u;
const SHORTHAND_HTML_ATTR_RE = /['"=/]/u;

function shiftShorthandAnalysis(prev: ShorthandAnalysis, boundary: number, delta: number): ShorthandAnalysis {
	if (delta === 0 || (!prev.shorthand.length && !prev.tildeRuns.length)) return prev;
	let shortChanged = false;
	const shorthand = prev.shorthand.map(item => {
		if (item.from < boundary) return item;
		shortChanged = true;
		return { from: item.from + delta, to: item.to + delta, kind: item.kind };
	});
	let runsChanged = false;
	const tildeRuns = prev.tildeRuns.map(run => {
		if (run.from < boundary) return run;
		runsChanged = true;
		return {
			from: run.from + delta,
			to: run.to + delta,
			parts: run.parts.map(part => ({
				from: part.from + delta,
				to: part.to + delta,
				bodyFrom: part.bodyFrom + delta,
				bodyTo: part.bodyTo + delta,
				kind: part.kind,
			})),
		};
	});
	return !shortChanged && !runsChanged ? prev : {
		shorthand: shortChanged ? shorthand : prev.shorthand,
		tildeRuns: runsChanged ? tildeRuns : prev.tildeRuns,
	};
}

function overlapsSortedRange(
	sorted: readonly { readonly from: number; readonly to: number }[],
	fromA: number,
	toA: number,
): boolean {
	let lo = 0, hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const r = sorted[mid]!;
		if (r.to < fromA) lo = mid + 1;
		else if (r.from > toA) hi = mid - 1;
		else return true;
	}
	return false;
}

function tryIncrementalShorthandShift(before: Text, after: Text, changes: ChangeDesc): ShorthandAnalysis | null {
	const prev = analyses.get(before);
	if (!prev) return null;
	let count = 0, fromA = 0, toA = 0, fromB = 0, toB = 0;
	changes.iterChangedRanges((fA, tA, fB, tB) => { count++; fromA = fA; toA = tA; fromB = fB; toB = tB; });
	if (count !== 1) return null;
	const oldLine = before.lineAt(fromA);
	if (toA > oldLine.to) return null;
	const newLine = after.lineAt(fromB);
	if (toB > newLine.to) return null;
	const nearbyOld = before.sliceString(Math.max(oldLine.from, fromA - 8), Math.min(oldLine.to, toA + 8));
	if (SHORTHAND_LINE_MARKERS_RE.test(nearbyOld)) return null;
	if (overlapsSortedRange(prev.shorthand, fromA, toA)) return null;
	if (overlapsSortedRange(prev.tildeRuns, fromA, toA)) return null;

	const oldWindow = before.sliceString(Math.max(oldLine.from, fromA - 2), Math.min(oldLine.to, toA + 2));
	const newWindow = after.sliceString(Math.max(newLine.from, fromB - 2), Math.min(newLine.to, toB + 2));
	if (SHORTHAND_WINDOW_SENSITIVE_RE.test(oldWindow) || SHORTHAND_WINDOW_SENSITIVE_RE.test(newWindow)) return null;
	if ((SHORTHAND_HTML_ATTR_RE.test(oldWindow) || SHORTHAND_HTML_ATTR_RE.test(newWindow)) &&
		before.sliceString(Math.max(0, oldLine.from - 512), oldLine.to).includes('<')) return null;

	const deleted = toA > fromA ? before.sliceString(fromA, toA) : '';
	if (deleted && /[\s*_]/u.test(deleted) && SHORTHAND_LINE_MARKERS_RE.test(oldLine.text)) return null;

	const firstLinkDest = oldLine.text.indexOf('](');
	if (firstLinkDest >= 0 && fromA > oldLine.from + firstLinkDest) {
		const inserted = toB > fromB ? after.sliceString(fromB, toB) : '';
		if (/\s/u.test(deleted) || /\s/u.test(inserted)) return null;
	}
	if (!isSingleLineBlockStructureStable(before, after, fromA, toA, fromB, toB)) return null;

	return shiftShorthandAnalysis(prev, toA, toB - toA);
}

/** Both editor fields own the same source-only facts, independent of selection and settings. */
export function shorthandAnalysis(doc: Text, before?: Text, changes?: ChangeDesc): ShorthandAnalysis {
	let analysis = analyses.get(doc);
	if (analysis) return analysis;
	const mask = docTokenMask(doc);
	if ((mask & (DOC_TOKEN_TILDE | DOC_TOKEN_CARET)) === 0) {
		analyses.set(doc, EMPTY_ANALYSIS);
		return EMPTY_ANALYSIS;
	}
	if (before && changes) {
		const shifted = tryIncrementalShorthandShift(before, doc, changes);
		if (shifted) {
			analyses.set(doc, shifted);
			return shifted;
		}
	}
	const source = markdownText(doc);
	const tree = sourceGfmTreeFromDoc(doc, changes, before);
	analysis = analyzeSourceWithTree(source, tree, (mask & DOC_TOKEN_TILDE) !== 0, (mask & DOC_TOKEN_CARET) !== 0);
	analyses.set(doc, analysis);
	return analysis;
}

// Fence delimiters alone are common in long notes. Skip the whole fenced span,
// including its closing marker, only when the Markdown parser owns it.
function hasCandidate(source: string, tree: Tree): boolean {
	const markers = /[~^]/gu;
	for (let match = markers.exec(source); match; match = markers.exec(source)) {
		let node = tree.resolveInner(match.index, 1);
		while (node.parent && node.name !== 'FencedCode') node = node.parent;
		if (node.name !== 'FencedCode') return true;
		markers.lastIndex = node.to;
	}
	return false;
}

function analyzeSource(source: string): ShorthandAnalysis {
	const hasTilde = source.includes('~');
	const hasCaret = source.includes('^');
	if (!hasTilde && !hasCaret) return EMPTY_ANALYSIS;
	return analyzeSourceWithTree(source, sourceGfmTree(source), hasTilde, hasCaret);
}

function analyzeSourceWithTree(source: string, tree: Tree, hasTilde: boolean, hasCaret: boolean): ShorthandAnalysis {
	if (!hasCandidate(source, tree)) return EMPTY_ANALYSIS;
	const tildeRuns = hasTilde ? scanTildeRuns(source, sourceMask(source, false, tree)) : [];
	// Strike ownership stops traversal in one mask; the other must still visit its children.
	const blocked = sourceMask(source, true, tree);
	return { shorthand: scanShorthand(source, blocked, tildeRuns, hasTilde, hasCaret), tildeRuns };
}

function scanShorthand(
	source: string,
	blocked: Uint8Array,
	tildeRuns: readonly TildeRun[],
	hasTilde: boolean,
	hasCaret: boolean,
): readonly ShorthandRange[] {
	for (const run of tildeRuns) blocked.fill(1, run.from, run.to);
	const ranges: ShorthandRange[] = [];
	let nextTilde = hasTilde ? source.indexOf('~') : -1;
	let nextCaret = hasCaret ? source.indexOf('^') : -1;
	while (nextTilde >= 0 || nextCaret >= 0) {
		const useTilde = nextTilde >= 0 && (nextCaret < 0 || nextTilde <= nextCaret);
		const from = useTilde ? nextTilde : nextCaret;
		const delimiter = useTilde ? '~' : '^';
		let advanceTo = from + 1;
		if (!blocked[from] && !escaped(source, from) &&
			source[from - 1] !== delimiter && source[from + 1] !== delimiter) {
			let valid = true;
			for (let to = from + 1; to < source.length; to++) {
				const character = source[to]!;
				if (character === '\n' || character === '\r' || blocked[to]) break;
				if (character === '\\' && to + 1 < source.length) {
					if (source[to + 1] === '\n' || source[to + 1] === '\r') break;
					to++; continue;
				}
				if (character === delimiter) {
					if (valid && to > from + 1 && source[to + 1] !== delimiter) {
						ranges.push({ from, to: to + 1, kind: useTilde ? 'subscript' : 'superscript' });
					}
					advanceTo = to + 1;
					break;
				}
				if (/\s/u.test(character)) break;
				if (character === '~' || character === '^' || character === '*' || character === '_' || character === '[' || character === ']') valid = false;
			}
		}
		if (nextTilde >= 0 && nextTilde < advanceTo) nextTilde = source.indexOf('~', advanceTo);
		if (nextCaret >= 0 && nextCaret < advanceTo) nextCaret = source.indexOf('^', advanceTo);
	}
	return ranges;
}
