import { ensureSyntaxTree, language, syntaxTree, type Language } from '@codemirror/language';
import { EditorState, Facet, StateField, type Text } from '@codemirror/state';
import { NodeType, Tree, type Parser, type SyntaxNode, type TreeBuffer } from '@lezer/common';
// eslint-disable-next-line import/no-extraneous-dependencies -- Uses the same highlight tags as CodeMirror's native language highlighter.
import { styleTags, tags } from '@lezer/highlight';
import { codeDraft } from '../code-blocks/draft-state.js';
import { codeParserSource, maskCodeSource, type CodeParserRange, type CodeParserSource } from '../code-blocks/parser-source.js';
import { quoteDraftMasks, maskQuoteDraftSource } from '../callout/quote-draft.js';
import { pendingMathRanges, type PendingMathRange } from './candidate-ranges.js';
import { acceptedMath, discoverMath, fastShiftForDoc, mathRangeIndex } from './syntax.js';
import type { MathExpression } from './range-scanner.js';
import { createRangeQuery } from './range-query.js';
import { maskMathSource } from './source-mask.js';
import { detailsContainersInDoc, detailsMarkdownSource } from '../rendered-blocks/details-source.js';
import { detailsParsingActive } from '../rendered-blocks/details-state.js';
import {
	changedSpan,
	DOC_TOKEN_DETAILS,
	DOC_TOKEN_DOLLAR,
	docTokenMask,
	forEachDocTokenChunk,
	markdownText,
} from '../runtime/source-markdown.js';

export function isLiteralDollarLine(text: string): boolean { return /^[ \t]*(?:>[ \t]*)*\${3,}$/u.test(text); }
export const baseMathLanguage = Facet.define<Language, Language | null>({ combine: values => values[0] ?? null });
const trees = new WeakMap<Text, { parser: Parser; ranges: readonly PendingMathRange[]; accepted: readonly MathExpression[]; code: CodeParserSource; quotes: readonly PendingMathRange[]; details: boolean; tree: Tree; shadow: EditorState }>();
/** Retain only the last queried shadow, never the source state's transaction history. */
export const mathSemanticParseCache = StateField.define<EditorState | null>({
	create: () => null,
	update: (previous, transaction) => trees.get(transaction.startState.doc)?.shadow ?? previous,
});

function updateShadow(previous: EditorState | null | undefined, native: Language, source: string): EditorState {
	if (!previous || previous.facet(language) !== native) return EditorState.create({ doc: source, extensions: [native] });
	const { from, oldTo, newTo } = changedSpan(markdownText(previous.doc), source);
	return from === oldTo && from === newTo ? previous : previous.update({ changes: { from, to: oldTo, insert: source.slice(from, newTo) } }).state;
}

const detailsPresence = new WeakMap<Text, boolean>();
function containsDetails(doc: Text): boolean {
	if ((docTokenMask(doc) & DOC_TOKEN_DETAILS) === 0) return false;
	const cached = detailsPresence.get(doc);
	if (cached !== undefined) return cached;
	const found = detailsContainersInDoc(doc).length > 0;
	detailsPresence.set(doc, found);
	return found;
}
function containsDollar(doc: Text): boolean {
	return (docTokenMask(doc) & DOC_TOKEN_DOLLAR) !== 0;
}

const codeToken = NodeType.define({ name: 'FencedCode', id: 4 });
const begin = NodeType.define({ name: 'formatting_formatting-math_math', id: 0, props: [styleTags({ 'formatting_formatting-math_math': tags.keyword })] });
const block = NodeType.define({ name: 'formatting_formatting-math_math-block_math', id: 1, props: [styleTags({ 'formatting_formatting-math_math-block_math': tags.keyword })] });
const body = NodeType.define({ name: 'math', id: 2, props: [styleTags({ math: tags.string })] });
const end = NodeType.define({ name: 'formatting_formatting-math-end_math', id: 3, props: [styleTags({ 'formatting_formatting-math-end_math': tags.keyword })] });

export function acceptedParserMath(state: EditorState, ranges: readonly PendingMathRange[]): readonly MathExpression[] {
	if (!ranges.length) return discoverMath(state);
	const pending = createRangeQuery(ranges);
	return discoverMath(state).filter(math => !math.display || !pending.contains(math.from, math.to));
}

interface MaskCacheEntry {
	readonly ranges: readonly PendingMathRange[];
	readonly accepted: readonly MathExpression[];
	readonly draftFrom: number | undefined;
	readonly draftTo: number | undefined;
	readonly masks: readonly PendingMathRange[];
}
const masksByDoc = new WeakMap<Text, MaskCacheEntry>();
const EMPTY_MASKS: readonly PendingMathRange[] = [];

/** Neutralize Markdown dollars and accepted bodies, preserving opaque code/HTML input. */
export function mathParserMasks(state: EditorState, ranges: readonly PendingMathRange[], accepted = acceptedParserMath(state, ranges)): readonly PendingMathRange[] {
	if (!accepted.length && !containsDollar(state.doc)) return EMPTY_MASKS;
	const draft = state.facet(codeDraft);
	const cached = masksByDoc.get(state.doc);
	if (cached && cached.ranges === ranges && cached.accepted === accepted &&
		cached.draftFrom === draft?.from && cached.draftTo === draft?.to) {
		return cached.masks;
	}
	const shift = !draft && !ranges.length ? fastShiftForDoc(state.doc) : undefined;
	if (shift) {
		const prev = masksByDoc.get(shift.before);
		if (prev && !prev.ranges.length && prev.draftFrom === undefined &&
			prev.accepted.length === accepted.length &&
			prev.accepted.every((item, i) => {
				const s = item.from >= shift.from ? shift.delta : 0;
				const next = accepted[i]!;
				return item.from + s === next.from && item.to + s === next.to && item.display === next.display;
			}) &&
			prev.masks.every(m => m.to <= shift.from || m.from >= shift.to)) {
			const masks = !shift.delta ? prev.masks : prev.masks.map(m =>
				m.to <= shift.from ? m : { from: m.from + shift.delta, to: m.to + shift.delta });
			masksByDoc.set(state.doc, { ranges, accepted, draftFrom: undefined, draftTo: undefined, masks });
			return masks;
		}
	}
	const masks: PendingMathRange[] = [...accepted];
	const opaque = createRangeQuery(mathRangeIndex(state).opaque);
	forEachDocTokenChunk(state.doc, DOC_TOKEN_DOLLAR, (chunk, chunkFrom) => {
		for (let idx = chunk.indexOf('$'); idx >= 0;) {
			let runTo = idx + 1;
			while (runTo < chunk.length && chunk.charCodeAt(runTo) === 36) runTo++;
			const absFrom = chunkFrom + idx;
			if (!opaque.containsPoint(absFrom)) masks.push({ from: absFrom, to: chunkFrom + runTo });
			idx = chunk.indexOf('$', runTo);
		}
	});
	masks.sort((a, b) => a.from - b.from || b.to - a.to);
	const merged: PendingMathRange[] = [];
	for (const mask of masks) {
		const previous = merged.at(-1);
		if (previous && mask.from <= previous.to) merged[merged.length - 1] = { from: previous.from, to: Math.max(previous.to, mask.to) };
		else merged.push(mask);
	}
	masksByDoc.set(state.doc, { ranges, accepted, draftFrom: draft?.from, draftTo: draft?.to, masks: merged });
	return merged;
}

export function maskedMathSource(state: EditorState, masks: readonly PendingMathRange[]): string {
	return maskMathSource(markdownText(state.doc), masks);
}

interface ProjectedToken {
	readonly from: number;
	readonly to: number;
	readonly type: NodeType;
}
const EMPTY_PROJECTED_TOKENS: readonly ProjectedToken[] = [];

function isStructuralPrefixName(name: string): boolean {
	return /^(?:QuoteMark|ListMark)$/u.test(name) ||
		name.split('_').some(part => /^(?:formatting-quote|formatting-list)(?:-|$)/u.test(part));
}

function isContainerNodeName(name: string): boolean {
	return /^(?:Document|Paragraph|TableCell|ATXHeading[1-6]|SetextHeading[12]|HyperMD-)/u.test(name);
}

const projectedSubtreeCache = new WeakMap<Tree, { readonly sig: string; readonly projected: Tree }>();

function relativeTokensSignature(baseFrom: number, overlaps: readonly ProjectedToken[]): string {
	let sig = '';
	for (let i = 0; i < overlaps.length; i++) {
		const t = overlaps[i]!;
		sig += `${t.from - baseFrom}:${t.to - baseFrom}:${t.type.id};`;
	}
	return sig;
}

/** Insert owned semantic tokens while retaining native container and language metadata. */
export function projectMathTree(tree: Tree, expressions: readonly MathExpression[], code: readonly CodeParserRange[] = []): Tree {
	if (!expressions.length && !code.length) return tree;
	const tokens: ProjectedToken[] = expressions.flatMap(math => [
		{ from: math.from, to: math.contentFrom, type: math.display ? block : begin },
		{ from: math.contentFrom, to: math.contentTo, type: body },
		{ from: math.contentTo, to: math.to, type: end },
	]).concat(code.map(range => ({ from: range.from, to: range.to, type: codeToken }))).sort((a, b) => a.from - b.from);

	if (!tokens.length) return tree;

	// Prefix max-end array enables stateless O(log T) interval queries without outer->inner state pollution!
	const prefixMaxTo = new Int32Array(tokens.length);
	let runningMax = 0;
	for (let i = 0; i < tokens.length; i++) {
		const endPos = tokens[i]!.to;
		if (endPos > runningMax) runningMax = endPos;
		prefixMaxTo[i] = runningMax;
	}

	function tokensOverlapping(from: number, to: number): readonly ProjectedToken[] {
		if (from >= to) return EMPTY_PROJECTED_TOKENS;
		// First index with token.from >= to
		let lo = 0, hi = tokens.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (tokens[mid]!.from < to) lo = mid + 1;
			else hi = mid;
		}
		const upper = lo;
		if (upper === 0) return EMPTY_PROJECTED_TOKENS;
		// First index in [0, upper) with prefixMaxTo[idx] > from
		lo = 0;
		hi = upper;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (prefixMaxTo[mid]! <= from) lo = mid + 1;
			else hi = mid;
		}
		const lower = lo;
		if (lower >= upper) return EMPTY_PROJECTED_TOKENS;
		const out: ProjectedToken[] = [];
		for (let i = lower; i < upper; i++) {
			const tok = tokens[i]!;
			if (tok.to > from) out.push(tok);
		}
		return out.length ? out : EMPTY_PROJECTED_TOKENS;
	}

	function insertTokens(from: number, to: number, children: { from: number; tree: Tree | TreeBuffer }[]): void {
		if (from >= to) return;
		const overlaps = tokensOverlapping(from, to);
		for (let i = 0; i < overlaps.length; i++) {
			const token = overlaps[i]!;
			const start = Math.max(from, token.from), stop = Math.min(to, token.to);
			if (start < stop) children.push({ from: start, tree: new Tree(token.type, [], [], stop - start) });
		}
	}

	function splitLeafNode(
		type: NodeType,
		leafFrom: number,
		leafTo: number,
		overlaps: readonly ProjectedToken[],
		children: { from: number; tree: Tree | TreeBuffer }[],
	): void {
		let from = leafFrom;
		for (let i = 0; i < overlaps.length; i++) {
			const token = overlaps[i]!;
			if (from < token.from) children.push({ from, tree: new Tree(type, [], [], token.from - from) });
			from = Math.max(from, token.to);
		}
		if (from < leafTo) children.push({ from, tree: new Tree(type, [], [], leafTo - from) });
		insertTokens(leafFrom, leafTo, children);
	}

	function resolveMatchingSyntax(parent: SyntaxNode, targetFrom: number, targetTo: number, targetType: NodeType): SyntaxNode {
		let cur: SyntaxNode | null = parent.childAfter(targetFrom);
		while (cur) {
			if (cur.type === targetType && cur.from === targetFrom && cur.to === targetTo) return cur;
			if (cur.from <= targetFrom && cur.to >= targetTo && cur.firstChild) {
				cur = cur.childAfter(targetFrom);
			} else {
				cur = cur.nextSibling;
			}
		}
		return parent;
	}

	function projectSyntaxNode(
		child: SyntaxNode,
		overlaps: readonly ProjectedToken[],
		children: { from: number; tree: Tree | TreeBuffer }[],
	): void {
		if (!overlaps.length || isStructuralPrefixName(child.name)) {
			children.push({ from: child.from, tree: child.toTree() });
		} else if (child.firstChild || isContainerNodeName(child.name)) {
			children.push({ from: child.from, tree: projectSyntaxContainer(child) });
		} else {
			splitLeafNode(child.type, child.from, child.to, overlaps, children);
		}
	}

	function projectSyntaxContainer(node: SyntaxNode): Tree {
		const children: { from: number; tree: Tree | TreeBuffer }[] = [];
		let position = node.from;
		for (let child = node.firstChild; child; child = child.nextSibling) {
			insertTokens(position, child.from, children);
			projectSyntaxNode(child, tokensOverlapping(child.from, child.to), children);
			position = child.to;
		}
		insertTokens(position, node.to, children);
		children.sort((a, b) => a.from - b.from);
		return new Tree(
			node.type,
			children.map(c => c.tree),
			children.map(c => c.from - node.from),
			node.to - node.from,
			node.toTree().propValues,
		);
	}

	function projectTreeContainer(
		container: Tree,
		containerFrom: number,
		overlapsForContainer: readonly ProjectedToken[],
		getSyntax: () => SyntaxNode,
	): Tree {
		const sig = relativeTokensSignature(containerFrom, overlapsForContainer);
		const memo = projectedSubtreeCache.get(container);
		if (memo && memo.sig === sig) return memo.projected;

		const containerTo = containerFrom + container.length;
		const children: { from: number; tree: Tree | TreeBuffer }[] = [];
		let cachedSyn: SyntaxNode | null = null;
		const syntaxNode = (): SyntaxNode => (cachedSyn ??= getSyntax());

		let position = containerFrom;
		for (let i = 0; i < container.children.length; i++) {
			const sub = container.children[i]!;
			const subFrom = containerFrom + container.positions[i]!;
			const subTo = subFrom + sub.length;
			insertTokens(position, subFrom, children);
			const overlaps = tokensOverlapping(subFrom, subTo);
			if (!overlaps.length) {
				// Untouched TreeBuffer or Tree subtree: keep 100% intact by reference!
				children.push({ from: subFrom, tree: sub });
			} else if (sub instanceof Tree) {
				if (sub.type === NodeType.none) {
					children.push({
						from: subFrom,
						tree: projectTreeContainer(sub, subFrom, overlaps, syntaxNode),
					});
				} else if (isStructuralPrefixName(sub.type.name)) {
					children.push({ from: subFrom, tree: sub });
				} else if (sub.children.length > 0 || isContainerNodeName(sub.type.name)) {
					children.push({
						from: subFrom,
						tree: projectTreeContainer(sub, subFrom, overlaps, () => resolveMatchingSyntax(syntaxNode(), subFrom, subTo, sub.type)),
					});
				} else {
					splitLeafNode(sub.type, subFrom, subTo, overlaps, children);
				}
			} else {
				// Only unpack SyntaxNodes from the specific ~2KB TreeBuffer that directly overlaps a math/code token!
				const parentSyn = syntaxNode();
				let localPos = subFrom;
				let syn = parentSyn.childAfter(subFrom);
				while (syn && syn.from < subTo) {
					insertTokens(localPos, syn.from, children);
					projectSyntaxNode(syn, tokensOverlapping(syn.from, syn.to), children);
					localPos = syn.to;
					syn = syn.nextSibling;
				}
				insertTokens(localPos, subTo, children);
			}
			position = subTo;
		}
		insertTokens(position, containerTo, children);
		children.sort((a, b) => a.from - b.from);
		const projected = new Tree(
			container.type,
			children.map(c => c.tree),
			children.map(c => c.from - containerFrom),
			container.length,
			container.propValues,
		);
		projectedSubtreeCache.set(container, { sig, projected });
		return projected;
	}

	const rootOverlaps = tokensOverlapping(0, tree.length);
	if (!rootOverlaps.length) return tree;
	return projectTreeContainer(tree, 0, rootOverlaps, () => tree.topNode);
}

/** Consumers share the same ownership even before the editor's parser compartment mounts. */
export function mathSyntaxTree(state: EditorState): Tree {
	if (state.facet(baseMathLanguage)) return syntaxTree(state);
	const code = state.facet(codeParserSource), quotes = state.facet(quoteDraftMasks);
	const details = state.facet(detailsParsingActive) && containsDetails(state.doc);
	if (!containsDollar(state.doc) && !code.masks.length && !quotes.length && !details) return syntaxTree(state);
	const native = state.facet(language);
	if (!native) return syntaxTree(state);
	const ranges = pendingMathRanges(state), accepted = state.facet(acceptedMath), cached = trees.get(state.doc);
	if (cached?.parser === native.parser && cached.ranges === ranges && cached.accepted === accepted && cached.code === code && cached.quotes === quotes && cached.details === details) return cached.tree;
	const expressions = acceptedParserMath(state, ranges), masks = mathParserMasks(state, ranges, expressions);
	if (!masks.length && !code.masks.length && !quotes.length && !details) return syntaxTree(state);
	let normalized = maskedMathSource(state, masks);
	if (code.masks.length) normalized = maskCodeSource(normalized, code.masks);
	if (quotes.length) normalized = maskQuoteDraftSource(normalized, quotes);
	const source = details ? detailsMarkdownSource(normalized) : normalized;
	const shadow = updateShadow(cached?.shadow ?? state.field(mathSemanticParseCache, false), native, source);
	const parsed = ensureSyntaxTree(shadow, shadow.doc.length, Infinity);
	if (!parsed) throw new Error('Math semantic source did not complete parsing');
	const tree = projectMathTree(parsed, expressions, code.opaque);
	trees.set(state.doc, { parser: native.parser, ranges, accepted, code, quotes, details, tree, shadow });
	return tree;
}
