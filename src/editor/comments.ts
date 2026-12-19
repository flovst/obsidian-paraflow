import { syntaxTree } from '@codemirror/language';
import { StateField, type ChangeDesc, type EditorState, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';
import { createInputStateExtension, requireCompositionState } from './runtime/input-state.js';
import { DOC_TOKEN_PERCENT_PAIR, docTokenMask, forEachDocTokenChunk, isSingleLineBlockStructureStable } from './runtime/source-markdown.js';

export interface CommentOptions {
	readonly isActive: (view: EditorView) => boolean;
	readonly getMode: () => 'always' | 'editing';
}

interface CommentRange { readonly from: number; readonly to: number }
interface CommentFieldState {
	readonly ranges: readonly CommentRange[];
	readonly coveredTo: number;
}

const EMPTY_COMMENT_RANGES: readonly CommentRange[] = [];
const COMMENT_WINDOW_SENSITIVE_RE = /[%`~<>$\\|[\]()]/u;
const COMMENT_HTML_ATTR_RE = /['"=/]/u;

function hasPercentPairInRange(doc: Text, from: number, to: number): boolean {
	if (from >= to || (docTokenMask(doc) & DOC_TOKEN_PERCENT_PAIR) === 0) return false;
	let found = false;
	forEachDocTokenChunk(doc, DOC_TOKEN_PERCENT_PAIR, (chunk, chunkFrom) => {
		if (found) return;
		const chunkTo = chunkFrom + chunk.length;
		if (chunkTo <= from || chunkFrom >= to) return;
		const lo = Math.max(0, from - chunkFrom - 1);
		const hi = Math.min(chunk.length, to - chunkFrom + 1);
		if (chunk.slice(lo, hi).includes('%%')) found = true;
	});
	return found;
}

function firstPercentPairOffset(doc: Text): number {
	let earliest = Infinity;
	forEachDocTokenChunk(doc, DOC_TOKEN_PERCENT_PAIR, (chunk, chunkFrom) => {
		if (chunkFrom >= earliest) return;
		const idx = chunk.indexOf('%%');
		if (idx >= 0 && chunkFrom + idx < earliest) earliest = chunkFrom + idx;
	});
	return earliest;
}

function discoverComments(state: EditorState): CommentFieldState {
	const tree = syntaxTree(state);
	if ((docTokenMask(state.doc) & DOC_TOKEN_PERCENT_PAIR) === 0) {
		return { ranges: EMPTY_COMMENT_RANGES, coveredTo: state.doc.length };
	}
	const startFrom = firstPercentPairOffset(state.doc);
	if (!Number.isFinite(startFrom)) {
		return { ranges: EMPTY_COMMENT_RANGES, coveredTo: state.doc.length };
	}
	const comments: { from: number; to: number }[] = [];
	let current: { from: number; to: number } | null = null;
	tree.iterate({ from: startFrom, enter(node) {
		if (!node.name.includes('comment')) return;
		const tokens = node.name.split('_');
		if (!tokens.includes('comment')) return;
		if (tokens.includes('comment-start')) {
			current = { from: node.from, to: node.to };
			comments.push(current);
		} else if (current) {
			current.to = node.to;
		}
		if (tokens.includes('comment-end')) current = null;
	} });
	return { ranges: comments.length ? comments : EMPTY_COMMENT_RANGES, coveredTo: tree.length };
}

function tryShiftComments(
	prev: CommentFieldState,
	before: Text,
	after: Text,
	changes: ChangeDesc,
	nextTreeLength: number,
): CommentFieldState | null {
	let count = 0, fromA = 0, toA = 0, fromB = 0, toB = 0;
	changes.iterChangedRanges((fA, tA, fB, tB) => { count++; fromA = fA; toA = tA; fromB = fB; toB = tB; });
	if (count !== 1) return null;
	const oldLine = before.lineAt(fromA);
	if (toA > oldLine.to) return null;
	const newLine = after.lineAt(fromB);
	if (toB > newLine.to) return null;
	if (prev.ranges.some(c => c.from <= toA && c.to >= fromA)) return null;

	const oldWindow = before.sliceString(Math.max(oldLine.from, fromA - 2), Math.min(oldLine.to, toA + 2));
	const newWindow = after.sliceString(Math.max(newLine.from, fromB - 2), Math.min(newLine.to, toB + 2));
	if (COMMENT_WINDOW_SENSITIVE_RE.test(oldWindow) || COMMENT_WINDOW_SENSITIVE_RE.test(newWindow)) return null;
	if ((COMMENT_HTML_ATTR_RE.test(oldWindow) || COMMENT_HTML_ATTR_RE.test(newWindow)) &&
		before.sliceString(Math.max(0, oldLine.from - 512), oldLine.to).includes('<')) return null;
	const firstLinkDest = oldLine.text.indexOf('](');
	if (firstLinkDest >= 0 && fromA > oldLine.from + firstLinkDest) {
		const deleted = before.sliceString(fromA, toA);
		const inserted = after.sliceString(fromB, toB);
		if (/\s/u.test(deleted) || /\s/u.test(inserted)) return null;
	}
	if (!isSingleLineBlockStructureStable(before, after, fromA, toA, fromB, toB)) return null;

	const delta = toB - toA;
	const mappedCoveredTo = prev.coveredTo >= before.length
		? after.length
		: (prev.coveredTo < fromA ? prev.coveredTo : Math.min(after.length, prev.coveredTo + delta));
	if (nextTreeLength > mappedCoveredTo && hasPercentPairInRange(after, mappedCoveredTo, nextTreeLength)) {
		return null;
	}
	const nextCoveredTo = Math.max(mappedCoveredTo, nextTreeLength);

	if (delta === 0 || !prev.ranges.length || prev.ranges[prev.ranges.length - 1]!.from < fromA) {
		return prev.coveredTo === nextCoveredTo ? prev : { ranges: prev.ranges, coveredTo: nextCoveredTo };
	}
	const ranges = prev.ranges.map(c => c.from < toA ? c : { from: c.from + delta, to: c.to + delta });
	return { ranges, coveredTo: nextCoveredTo };
}

const commentRanges = StateField.define<CommentFieldState>({
	create: discoverComments,
	update(value, transaction) {
		const nextTree = syntaxTree(transaction.state);
		if (!transaction.docChanged) {
			if (nextTree === syntaxTree(transaction.startState) || value.coveredTo >= transaction.state.doc.length) return value;
			if ((docTokenMask(transaction.state.doc) & DOC_TOKEN_PERCENT_PAIR) === 0) return value;
			if (nextTree.length <= value.coveredTo) return value;
			if (!hasPercentPairInRange(transaction.state.doc, value.coveredTo, nextTree.length)) {
				return { ranges: value.ranges, coveredTo: nextTree.length };
			}
			return discoverComments(transaction.state);
		}
		if ((docTokenMask(transaction.state.doc) & DOC_TOKEN_PERCENT_PAIR) === 0) {
			return value.ranges.length === 0 && value.coveredTo === transaction.state.doc.length
				? value
				: { ranges: EMPTY_COMMENT_RANGES, coveredTo: transaction.state.doc.length };
		}
		return tryShiftComments(value, transaction.startState.doc, transaction.state.doc, transaction.changes, nextTree.length)
			?? discoverComments(transaction.state);
	},
});

const VISIBLE_COMMENT_MARK = Decoration.mark({ class: 'paraflow-comment-visible' });
const HIDDEN_COMMENT_MARK = Decoration.mark({ class: 'paraflow-comment-hidden', attributes: { 'aria-hidden': 'true' } });

export function createCommentExtension(options: CommentOptions): Extension {
	function computeVisibility(view: EditorView, comments: readonly CommentRange[], mode: 'always' | 'editing'): boolean[] {
		if (mode === 'always') return comments.map(() => true);
		const selections = view.state.selection.ranges;
		return comments.map(comment =>
			selections.some(selection => selection.from <= comment.to && selection.to >= comment.from));
	}

	function buildDecorations(comments: readonly CommentRange[], visibility: readonly boolean[]): DecorationSet {
		if (!comments.length) return Decoration.none;
		const ranges: Range<Decoration>[] = [];
		for (let i = 0; i < comments.length; i++) {
			const comment = comments[i]!;
			ranges.push((visibility[i] ? VISIBLE_COMMENT_MARK : HIDDEN_COMMENT_MARK).range(comment.from, comment.to));
		}
		return Decoration.set(ranges, true);
	}

	const projection = ViewPlugin.fromClass(class {
		decorations: DecorationSet;
		destroyed = false;
		lastActive = false;
		lastRanges: readonly CommentRange[] = EMPTY_COMMENT_RANGES;
		lastVisibility: readonly boolean[] = [];

		constructor(readonly view: EditorView) {
			const active = options.isActive(view);
			this.lastActive = active;
			if (!active) {
				this.decorations = Decoration.none;
			} else {
				const comments = view.state.field(commentRanges).ranges;
				const visibility = comments.length ? computeVisibility(view, comments, options.getMode()) : [];
				this.lastRanges = comments;
				this.lastVisibility = visibility;
				this.decorations = buildDecorations(comments, visibility);
			}
			queueMicrotask(() => { if (!this.destroyed && active !== options.isActive(view)) view.dispatch({}); });
		}

		update(update: ViewUpdate): void {
			const active = options.isActive(this.view);
			if (!active) {
				this.lastActive = false;
				this.lastRanges = EMPTY_COMMENT_RANGES;
				this.lastVisibility = [];
				this.decorations = Decoration.none;
				return;
			}
			if (this.view.compositionStarted || this.view.composing || requireCompositionState(update.state)) {
				if (update.docChanged) this.decorations = this.decorations.map(update.changes);
				return;
			}
			const comments = this.view.state.field(commentRanges).ranges;
			if (!comments.length) {
				this.lastActive = true;
				this.lastRanges = EMPTY_COMMENT_RANGES;
				this.lastVisibility = [];
				this.decorations = Decoration.none;
				return;
			}
			const visibility = computeVisibility(this.view, comments, options.getMode());
			const sameVisibility = visibility.length === this.lastVisibility.length &&
				visibility.every((v, i) => v === this.lastVisibility[i]);
			if (this.lastActive && comments === this.lastRanges && sameVisibility) {
				return;
			}
			this.lastActive = true;
			this.lastRanges = comments;
			this.lastVisibility = visibility;
			this.decorations = buildDecorations(comments, visibility);
		}

		destroy(): void { this.destroyed = true; }
	}, { decorations: value => value.decorations });
	// Non-atomic marks retain native cursor/selection, copying, and Undo semantics.
	return [createInputStateExtension(), commentRanges, projection];
}

export { COMMENT_CSS } from './comments-css.js';
