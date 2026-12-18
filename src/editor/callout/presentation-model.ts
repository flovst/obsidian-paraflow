import { EditorState, type ChangeDesc, type Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { codeDraft } from '../code-blocks/draft-state.js';
import { documentContentTree, getCalloutLineage, hasQuoteMarker, isPlainSingleLineLineage, quotePrefix, registerProvenContainersResolver } from './projection.js';
import { quoteDraftMasks } from './quote-draft.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';
import { containerSourceContext, sameContainerSource } from './source-context.js';

export interface CalloutTextBlock {
	readonly tag: string;
	readonly text: string;
	readonly positions: readonly number[];
	readonly entities: readonly { readonly from: number; readonly to: number }[];
}
export interface CalloutCard {
	readonly kind: 'quote' | 'callout';
	readonly from: number;
	readonly to: number;
	readonly headerTo: number;
	readonly depth: number;
	readonly listDepth?: number;
	readonly listTask?: boolean;
	readonly listOrderedTask?: boolean;
	readonly type: string;
	readonly metadata: string;
	readonly fold: string;
	readonly header: string;
	readonly blocks: readonly CalloutTextBlock[];
}

export type QuoteContainerDelta =
	| { readonly kind: 'outside-shift' }
	| {
		readonly kind: 'interior-body';
		readonly prevUntouchedEnd: number;
		readonly nextUntouchedStart: number;
		readonly dirtyFrom: number;
		readonly dirtyTo: number;
	}
	| { readonly kind: 'full' };

const cache = new WeakMap<EditorState, readonly CalloutCard[]>();
const deltaCache = new WeakMap<EditorState, QuoteContainerDelta>();
// Only the latest semantic variant is retained per Text; exact-state results remain independent.
const sourceCache = new WeakMap<Text, { context: ReturnType<typeof containerSourceContext>; cards: readonly CalloutCard[] }>();
const noCards: readonly CalloutCard[] = [];

export function quoteContainerDelta(state: EditorState): QuoteContainerDelta {
	quoteContainers(state);
	return deltaCache.get(state) ?? { kind: 'full' };
}

function visibleBlock(state: EditorState, node: SyntaxNode, card: Pick<CalloutCard, 'headerTo' | 'depth'>): CalloutTextBlock | null {
	const from = Math.max(node.from, card.headerTo + 1);
	const to = /^SetextHeading/u.test(node.name) ? state.doc.line(state.doc.lineAt(node.to).number - 1).to : node.to;
	if (from >= to) return null;
	const hidden = new Set<number>();
	const entities: { from: number; to: number }[] = [];
	const cursor = node.cursor();
	do {
		if (cursor.name === 'Entity') entities.push({ from: cursor.from, to: cursor.to });
		if (/^(?:QuoteMark|ListMark|TaskMarker|EmphasisMark|StrikethroughMark|CodeMark|LinkMark|URL|LinkTitle|HeaderMark)$/u.test(cursor.name)) {
			for (let position = cursor.from; position < cursor.to; position += 1) hidden.add(position);
		}
	} while (cursor.next() && cursor.from < node.to);
	for (let number = state.doc.lineAt(from).number; number <= state.doc.lineAt(node.to).number; number += 1) {
		const line = state.doc.line(number);
		const prefix = quotePrefix(line.text, card.depth);
		if (prefix) for (let position = line.from; position < line.from + prefix.length; position += 1) hidden.add(position);
	}
	const slice = state.doc.sliceString(from, Math.min(state.doc.length, to + 1));
	let text = '';
	const positions: number[] = [];
	for (let position = from; position < to; position += 1) {
		if (hidden.has(position)) continue;
		const offset = position - from;
		const char = slice[offset]!;
		const nextChar = slice[offset + 1] ?? '';
		if (char === '\\' && nextChar.length > 0 && /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/u.test(nextChar)) continue;
		if (/\s/u.test(char)) {
			if (!text || text.endsWith(' ')) continue;
			text += ' '; positions.push(position);
		} else { text += char; positions.push(position); }
	}
	if (text.endsWith(' ')) { text = text.slice(0, -1); positions.pop(); }
	positions.push(to);
	return { tag: node.parent?.name === 'ListItem' ? 'li' : /^(?:ATXHeading|SetextHeading)/u.test(node.name) ? `h${node.name.slice(-1)}` : 'p', text, positions, entities };
}

export function calloutTitleFrom(card: CalloutCard): number {
	const metadata = /^\[![^\]]+\][+-]?[ \t]*/u.exec(card.header)!;
	return card.headerTo - card.header.length + metadata[0].length;
}

/** Uses the same inline source mapping as body entry, without title metadata. */
export function calloutTitleBlock(state: EditorState, card: CalloutCard): CalloutTextBlock | null {
	const from = calloutTitleFrom(card);
	if (from === card.headerTo) return null;
	const title = EditorState.create({ doc: state.sliceDoc(from, card.headerTo) });
	const block = visibleBlock(title, documentContentTree(title).topNode, { headerTo: -1, depth: 0 })!;
	return { ...block, positions: block.positions.map(position => position + from),
		entities: block.entities.map(entity => ({ from: entity.from + from, to: entity.to + from })) };
}

export function decodeCalloutBlock(block: CalloutTextBlock, decode: (entity: string) => string): Pick<CalloutTextBlock, 'text' | 'positions'> {
	if (!block.entities.length) return block;
	let text = '';
	const positions: number[] = [];
	for (let index = 0; index < block.text.length; index += 1) {
		const entity = block.entities.find(entity => entity.from === block.positions[index]);
		const end = entity ? block.positions.findIndex((position, next) => next > index && position >= entity.to) : index + 1;
		const value = entity ? decode(block.text.slice(index, end)) : block.text[index]!;
		for (let offset = 0; offset < value.length; offset += 1) {
			const char = /\s/u.test(value[offset]!) ? ' ' : value[offset]!;
			if (char === ' ' && (!text || text.endsWith(' '))) continue;
			text += char; positions.push(block.positions[index]!);
		}
		if (entity) index = end - 1;
	}
	if (text.endsWith(' ')) { text = text.slice(0, -1); positions.pop(); }
	positions.push(block.positions[block.positions.length - 1]!);
	return { text, positions };
}

function collectBlocksForNode(state: EditorState, root: SyntaxNode, card: Omit<CalloutCard, 'blocks'>): readonly CalloutTextBlock[] {
	const blocks: CalloutTextBlock[] = [];
	function collect(parent: SyntaxNode): void {
		for (let child = parent.firstChild; child; child = child.nextSibling) {
			if (child.name === 'Blockquote' && /^>\s*\[!/u.test(state.sliceDoc(child.from, state.doc.lineAt(child.from).to))) continue;
			if (child.name === 'Paragraph' || child.name === 'Task' || /^(?:ATXHeading|SetextHeading)/u.test(child.name)) {
				const block = visibleBlock(state, child, card);
				if (block) blocks.push(block);
			} else collect(child);
		}
	}
	collect(root);
	return blocks;
}

function collectBlocksFromTree(state: EditorState, card: Omit<CalloutCard, 'blocks'>): readonly CalloutTextBlock[] {
	let matched: SyntaxNode | null = null;
	documentContentTree(state).iterate({
		from: card.from,
		to: card.to,
		enter(ref) {
			if (matched) return false;
			if (ref.name !== 'Blockquote' || ref.to !== card.to || state.doc.lineAt(ref.from).from !== card.from) return;
			let depth = 0;
			for (let p: SyntaxNode | null = ref.node; p; p = p.parent) if (p.name === 'Blockquote') depth++;
			if (depth === card.depth) {
				matched = ref.node;
				return false;
			}
			return undefined;
		},
	});
	return matched ? collectBlocksForNode(state, matched, card) : [];
}

function withLazyBlocks(base: Omit<CalloutCard, 'blocks'>, compute: () => readonly CalloutTextBlock[]): CalloutCard {
	let computed: readonly CalloutTextBlock[] | undefined;
	let fn: (() => readonly CalloutTextBlock[]) | undefined = compute;
	const target = { ...base } as CalloutCard;
	Object.defineProperty(target, 'blocks', {
		enumerable: true,
		configurable: true,
		get() {
			if (!computed) {
				computed = fn!();
				fn = undefined;
			}
			return computed;
		},
	});
	return target;
}

function collectBlocksFromIsolatedSlice(cardSource: string, base: Omit<CalloutCard, 'blocks'>): readonly CalloutTextBlock[] {
	const isolated = EditorState.create({ doc: cardSource });
	const localBase: Omit<CalloutCard, 'blocks'> = {
		...base,
		from: 0,
		to: cardSource.length,
		headerTo: base.headerTo - base.from,
	};
	return collectBlocksFromTree(isolated, localBase).map(block => ({
		...block,
		positions: block.positions.map(p => p + base.from),
		entities: block.entities.map(e => ({ from: e.from + base.from, to: e.to + base.from })),
	}));
}

function createWeakCardBlocksLoader(state: EditorState, base: Omit<CalloutCard, 'blocks'>): () => readonly CalloutTextBlock[] {
	const stateRef = new WeakRef(state);
	const cardSource = state.doc.sliceString(base.from, base.to);
	return () => {
		const live = stateRef.deref();
		return live ? collectBlocksFromTree(live, base) : collectBlocksFromIsolatedSlice(cardSource, base);
	};
}

function cloneShiftedCard(state: EditorState, card: CalloutCard, delta: number): CalloutCard {
	if (delta === 0) return card;
	const base: Omit<CalloutCard, 'blocks'> = {
		kind: card.kind,
		from: card.from + delta,
		to: card.to + delta,
		headerTo: card.headerTo + delta,
		depth: card.depth,
		...(card.listDepth !== undefined ? { listDepth: card.listDepth } : {}),
		...(card.listTask !== undefined ? { listTask: card.listTask } : {}),
		...(card.listOrderedTask ? { listOrderedTask: card.listOrderedTask } : {}),
		type: card.type,
		metadata: card.metadata,
		fold: card.fold,
		header: card.header,
	};
	return withLazyBlocks(base, createWeakCardBlocksLoader(state, base));
}

function cloneResizedCard(state: EditorState, card: CalloutCard, newTo: number): CalloutCard {
	const base: Omit<CalloutCard, 'blocks'> = {
		kind: card.kind,
		from: card.from,
		to: newTo,
		headerTo: card.headerTo,
		depth: card.depth,
		...(card.listDepth !== undefined ? { listDepth: card.listDepth } : {}),
		...(card.listTask !== undefined ? { listTask: card.listTask } : {}),
		...(card.listOrderedTask ? { listOrderedTask: card.listOrderedTask } : {}),
		type: card.type,
		metadata: card.metadata,
		fold: card.fold,
		header: card.header,
	};
	return withLazyBlocks(base, createWeakCardBlocksLoader(state, base));
}

const listTaskPrefixPattern = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/u;
const blockOpenerLinePattern = /^(?:[ \t]*(?:`{3,}|~{3,}|<)| {4}|\t)/u;
const quoteStartLinePattern = /^(?:[ \t]*(?:[-+*]|\d+[.)])[ \t]+)*[ \t]*>/u;

interface SingleLineHull {
	readonly oldLineFrom: number;
	readonly oldLineTo: number;
	readonly newLineFrom: number;
	readonly newLineTo: number;
	readonly minFromA: number;
	readonly maxToA: number;
	readonly minFromB: number;
	readonly maxToB: number;
}

function resolveSingleLineHull(prevDoc: Text, newDoc: Text, changes: ChangeDesc): SingleLineHull | null {
	let oldLineFrom = -1, oldLineTo = -1, newLineFrom = -1, newLineTo = -1;
	let minFromA = Infinity, maxToA = -1, minFromB = Infinity, maxToB = -1;
	let singleLine = true;
	changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		if (!singleLine) return;
		const ol = prevDoc.lineAt(fromA);
		const nl = newDoc.lineAt(fromB);
		if (toA > ol.to || toB > nl.to) { singleLine = false; return; }
		if (oldLineFrom === -1) {
			oldLineFrom = ol.from; oldLineTo = ol.to;
			newLineFrom = nl.from; newLineTo = nl.to;
		} else if (ol.from !== oldLineFrom || nl.from !== newLineFrom) {
			singleLine = false; return;
		}
		if (fromA < minFromA) minFromA = fromA;
		if (toA > maxToA) maxToA = toA;
		if (fromB < minFromB) minFromB = fromB;
		if (toB > maxToB) maxToB = toB;
	});
	if (!singleLine || oldLineFrom < 0) return null;
	return { oldLineFrom, oldLineTo, newLineFrom, newLineTo, minFromA, maxToA, minFromB, maxToB };
}

function tryPropagateQuoteContainers(state: EditorState): { cards: readonly CalloutCard[]; delta: QuoteContainerDelta } | null {
	const lineage = getCalloutLineage(state.doc);
	if (!lineage || !isPlainSingleLineLineage(state, lineage)) return null;
	if (state.facet(codeDraft) !== null || state.facet(quoteDraftMasks).length > 0) return null;
	let prevCards = cache.get(lineage.prevState);
	if (!prevCards) {
		const prevShared = sourceCache.get(lineage.prevDoc);
		if (prevShared && sameContainerSource(prevShared.context, containerSourceContext(lineage.prevState))) {
			prevCards = prevShared.cards;
		}
	}
	if (!prevCards) return null;
	const hull = resolveSingleLineHull(lineage.prevDoc, state.doc, lineage.changes);
	if (!hull) return null;
	const { oldLineFrom, oldLineTo, newLineFrom, newLineTo, minFromA, maxToA, minFromB, maxToB } = hull;
	if (!isSingleLineBlockStructureStable(lineage.prevDoc, state.doc, minFromA, maxToA, minFromB, maxToB)) {
		return null;
	}
	const oldText = lineage.prevDoc.sliceString(oldLineFrom, oldLineTo);
	const newText = state.doc.sliceString(newLineFrom, newLineTo);
	const delta = (newLineTo - newLineFrom) - (oldLineTo - oldLineFrom);

	// Case A: Edit strictly outside all quote containers.
	if (!quoteStartLinePattern.test(oldText) && !quoteStartLinePattern.test(newText) &&
		!blockOpenerLinePattern.test(oldText) && !blockOpenerLinePattern.test(newText) &&
		prevCards.every(c => c.to <= oldLineFrom - 2 || c.from >= oldLineTo + 2)) {
		if (prevCards.some(c => c.from > oldLineTo && (c.listDepth ?? 0) > 0)) {
			const oldListMatch = listTaskPrefixPattern.exec(oldText);
			const newListMatch = listTaskPrefixPattern.exec(newText);
			const oldPrefixLen = oldListMatch ? oldListMatch[0].length : 0;
			const newPrefixLen = newListMatch ? newListMatch[0].length : 0;
			if (oldPrefixLen !== newPrefixLen || (oldPrefixLen > 0 && minFromA < oldLineFrom + oldPrefixLen)) {
				return null;
			}
		}
		const cards = prevCards.length === 0
			? noCards
			: prevCards.map(c => c.to < minFromA ? c : cloneShiftedCard(state, c, delta));
		return { cards, delta: { kind: 'outside-shift' } };
	}

	// Case B: Edit strictly inside the body of one quote cluster.
	const containing = prevCards.filter(c => c.from <= oldLineFrom && oldLineTo <= c.to);
	if (containing.length === 0) return null;
	for (const c of prevCards) {
		if (!containing.includes(c) && !(c.to < oldLineFrom - 1 || c.from > oldLineTo + 1)) return null;
	}
	for (const c of containing) {
		if (c.kind === 'callout' && oldLineFrom <= c.headerTo) return null;
		if (c.kind === 'quote' && oldLineFrom === c.from && (oldText.includes('[!') || newText.includes('[!'))) return null;
	}
	const root = containing[0]!;
	if (prevCards.some(c => !containing.includes(c) && c.from > oldLineTo && c.to <= root.to && (c.listDepth ?? 0) > 0)) {
		return null;
	}
	const deepest = containing.reduce((a, b) => a.depth >= b.depth ? a : b);
	const oldPrefix = quotePrefix(oldText, deepest.depth);
	const newPrefix = quotePrefix(newText, deepest.depth);
	if (!oldPrefix || newPrefix !== oldPrefix || minFromA < oldLineFrom + oldPrefix.length) return null;
	const oldBody = oldText.slice(oldPrefix.length);
	const newBody = newText.slice(newPrefix.length);
	if (oldBody.includes('>') || newBody.includes('>')) return null;
	if (/^[ \t]*(?:`{3,}|~{3,}|<)/u.test(oldBody) || /^[ \t]*(?:`{3,}|~{3,}|<)/u.test(newBody)) return null;

	let prevUntouchedEnd = 0;
	let nextUntouchedStart = state.doc.length;
	const cards = prevCards.map(c => {
		if (c.to < oldLineFrom) {
			if (c.to < root.from && c.to + 1 > prevUntouchedEnd) prevUntouchedEnd = c.to + 1;
			return c;
		}
		if (containing.includes(c)) {
			return cloneResizedCard(state, c, c.to + delta);
		}
		const shifted = cloneShiftedCard(state, c, delta);
		if (c.from > root.to && shifted.from - 1 < nextUntouchedStart) {
			nextUntouchedStart = shifted.from - 1;
		}
		return shifted;
	});
	return {
		cards,
		delta: {
			kind: 'interior-body',
			prevUntouchedEnd,
			nextUntouchedStart,
			dirtyFrom: root.from,
			dirtyTo: root.to + delta,
		},
	};
}

/** Native cards render entire quote nodes. This index retains source positions for their ordinary text blocks. */
export function quoteContainers(state: EditorState): readonly CalloutCard[] {
	const previous = cache.get(state);
	if (previous) return previous;
	if (!hasQuoteMarker(state.doc)) {
		deltaCache.set(state, { kind: 'outside-shift' });
		return noCards;
	}
	const shared = sourceCache.get(state.doc);
	const context = containerSourceContext(state);
	if (shared && sameContainerSource(shared.context, context)) {
		cache.set(state, shared.cards);
		return shared.cards;
	}
	const propagated = tryPropagateQuoteContainers(state);
	if (propagated) {
		cache.set(state, propagated.cards);
		deltaCache.set(state, propagated.delta);
		sourceCache.set(state.doc, { context, cards: propagated.cards });
		return propagated.cards;
	}
	const cards: CalloutCard[] = [];
	const tree = documentContentTree(state);
	tree.iterate({ enter(ref) {
		if (ref.name !== 'Blockquote') return;
		let depth = 0, listDepth = 0, listTask = false, listOrderedTask = false;
		for (let parent: SyntaxNode | null = ref.node; parent; parent = parent.parent) {
			if (parent.name === 'Blockquote') depth += 1;
			if (parent.name === 'ListItem') {
				if (!listDepth) {
					const head = state.doc.sliceString(parent.from, Math.min(parent.to, parent.from + 24));
					listTask = /^(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\]/u.test(head);
					listOrderedTask = listTask && /^\d+[.)]/u.test(head);
				}
				listDepth++;
			}
		}
		const line = state.doc.lineAt(ref.from);
		const prefix = quotePrefix(line.text, depth);
		if (prefix === null) return;
		const match = /^\[!([^\]|]+)(?:\|([^\]]*))?\]([+-]?)(?:\s|$)/u.exec(line.text.slice(prefix.length));
		const cardBase: Omit<CalloutCard, 'blocks'> = { kind: match ? 'callout' : 'quote', from: line.from, to: ref.to,
			headerTo: match ? line.to : line.from - 1, depth, listDepth, listTask, ...(listOrderedTask ? {listOrderedTask} : {}),
			type: match?.[1]?.toLowerCase() ?? '', metadata: match?.[2] ?? '', fold: match?.[3] ?? '', header: match ? line.text.slice(prefix.length) : '' };
		cards.push(withLazyBlocks(cardBase, createWeakCardBlocksLoader(state, cardBase)));
	} });
	cache.set(state, cards);
	deltaCache.set(state, { kind: 'full' });
	sourceCache.set(state.doc, { context, cards });
	return cards;
}

registerProvenContainersResolver(state => quoteContainers(state));

export function calloutCards(state: EditorState): readonly CalloutCard[] {
	return quoteContainers(state).filter(card => card.kind === 'callout');
}
