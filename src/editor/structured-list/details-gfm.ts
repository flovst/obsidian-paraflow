import { ChangeSet, type Text } from '@codemirror/state';
import { TreeFragment, type Tree } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';
import {
	DOC_TOKEN_DETAILS,
	changedSpan,
	createTextInput,
	docTokenMask,
	sourceGfmTreeFromDoc,
} from '../runtime/source-markdown.js';
import { detailsContainersInDoc } from '../rendered-blocks/details-source.js';

const sourceTrees = new WeakMap<Text, Tree>();
const maskedDetailsDocs = new WeakMap<Text, Text>();
const maskedGfmTrees = new WeakMap<Text, Tree>();
const maskedGfmGrammar = parser.configure(GFM);

interface MaskedDocSlot {
	ref: WeakRef<Text>;
	tempDoc: Text | null;
}
const recentMaskedSlots: MaskedDocSlot[] = [];
let maskedClearScheduled = false;

function scheduleMaskedSlotClear(): void {
	if (maskedClearScheduled) return;
	maskedClearScheduled = true;
	queueMicrotask(() => {
		maskedClearScheduled = false;
		for (let i = 0; i < recentMaskedSlots.length; i++) {
			recentMaskedSlots[i]!.tempDoc = null;
		}
	});
}

function sharesTextChild(a: Text, b: Text): boolean {
	const aKids = a.children, bKids = b.children;
	if (!aKids || !bKids) return false;
	for (let i = 0; i < aKids.length; i++) {
		const child = aKids[i]!;
		for (let j = 0; j < bKids.length; j++) if (child === bKids[j]) return true;
	}
	return false;
}

function skipSharedPrefix(aKids: readonly Text[], bKids: readonly Text[], bounds: { from: number }): number {
	const limit = Math.min(aKids.length, bKids.length);
	let index = 0;
	while (index < limit && aKids[index] === bKids[index]) {
		bounds.from += aKids[index]!.length + 1;
		index++;
	}
	return index;
}

function skipSharedSuffix(
	aKids: readonly Text[],
	bKids: readonly Text[],
	minIndex: number,
	bounds: { oldTo: number; newTo: number },
): { aEnd: number; bEnd: number } {
	let aEnd = aKids.length - 1, bEnd = bKids.length - 1;
	while (aEnd > minIndex && bEnd > minIndex && aKids[aEnd] === bKids[bEnd]) {
		bounds.oldTo -= aKids[aEnd]!.length + 1;
		bounds.newTo -= bKids[bEnd]!.length + 1;
		aEnd--;
		bEnd--;
	}
	return { aEnd, bEnd };
}

function narrowSharedDocBounds(before: Text, after: Text): { from: number; oldTo: number; newTo: number } {
	const bounds = { from: 0, oldTo: before.length, newTo: after.length };
	let curA: Text = before, curB: Text = after;
	while (curA.children && curB.children) {
		const idx = skipSharedPrefix(curA.children, curB.children, bounds);
		const { aEnd, bEnd } = skipSharedSuffix(curA.children, curB.children, idx, bounds);
		if (idx !== aEnd || idx !== bEnd) break;
		curA = curA.children[idx]!;
		curB = curB.children[idx]!;
	}
	return bounds.from > bounds.oldTo || bounds.from > bounds.newTo
		? { from: 0, oldTo: before.length, newTo: after.length }
		: bounds;
}

function diffTextSpan(before: Text, after: Text): { fromA: number; toA: number; fromB: number; toB: number } | null {
	if (before === after) return null;
	const { from, oldTo, newTo } = narrowSharedDocBounds(before, after);
	const inner = changedSpan(before.sliceString(from, oldTo), after.sliceString(from, newTo));
	const fromA = from + inner.from, toA = from + inner.oldTo, toB = from + inner.newTo;
	return fromA === toA && toA === toB ? null : { fromA, toA, fromB: fromA, toB };
}

function findParentMaskedSlot(masked: Text): { parentDoc: Text | undefined; parentIdx: number } {
	for (let i = recentMaskedSlots.length - 1; i >= 0; i--) {
		const candidate = recentMaskedSlots[i]!.tempDoc ?? recentMaskedSlots[i]!.ref.deref();
		if (!candidate) {
			recentMaskedSlots.splice(i, 1);
			continue;
		}
		if (candidate !== masked && maskedGfmTrees.has(candidate) && sharesTextChild(candidate, masked)) {
			return { parentDoc: candidate, parentIdx: i };
		}
	}
	return { parentDoc: undefined, parentIdx: -1 };
}

function fragmentsFromParentMasked(parentDoc: Text | undefined, masked: Text): readonly TreeFragment[] {
	if (!parentDoc) return [];
	const prevTree = maskedGfmTrees.get(parentDoc)!;
	const diff = diffTextSpan(parentDoc, masked);
	return diff
		? TreeFragment.applyChanges(TreeFragment.addTree(prevTree), [diff])
		: TreeFragment.addTree(prevTree);
}

function parseMaskedGfmDoc(masked: Text): Tree {
	const cached = maskedGfmTrees.get(masked);
	if (cached) return cached;
	scheduleMaskedSlotClear();
	const { parentDoc, parentIdx } = findParentMaskedSlot(masked);
	const tree = maskedGfmGrammar.parse(createTextInput(masked), fragmentsFromParentMasked(parentDoc, masked));
	maskedGfmTrees.set(masked, tree);
	const nextSlot: MaskedDocSlot = { ref: new WeakRef(masked), tempDoc: masked };
	if (parentIdx >= 0) recentMaskedSlots.splice(parentIdx, 1);
	recentMaskedSlots.push(nextSlot);
	if (recentMaskedSlots.length > 2) recentMaskedSlots.shift();
	return tree;
}

function maskDetailsTagSlice(slice: string): string {
	return slice.split('\n').map(line => {
		const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(line)?.[0] ?? '';
		return prefix + line.slice(prefix.length).replace(/[^\r]/g, ' ');
	}).join('\n');
}

function maskedDetailsDoc(doc: Text): Text {
	const cached = maskedDetailsDocs.get(doc);
	if (cached) return cached;
	const blocks = detailsContainersInDoc(doc);
	if (blocks.length === 0) {
		maskedDetailsDocs.set(doc, doc);
		return doc;
	}
	const ranges = blocks.flatMap(block => [
		{ from: block.from, to: block.headerTo },
		{ from: block.closingFrom, to: block.to },
	]).sort((a, b) => a.from - b.from);
	const specs = ranges.map(r => ({
		from: r.from,
		to: r.to,
		insert: maskDetailsTagSlice(doc.sliceString(r.from, r.to)),
	}));
	const masked = ChangeSet.of(specs, doc.length).apply(doc);
	maskedDetailsDocs.set(doc, masked);
	return masked;
}

export function detailsGfmTree(doc: Text): Tree {
	let tree = sourceTrees.get(doc);
	if (!tree) {
		if ((docTokenMask(doc) & DOC_TOKEN_DETAILS) === 0) {
			tree = sourceGfmTreeFromDoc(doc);
		} else {
			const masked = maskedDetailsDoc(doc);
			tree = masked === doc ? sourceGfmTreeFromDoc(doc) : parseMaskedGfmDoc(masked);
		}
		sourceTrees.set(doc, tree);
	}
	return tree;
}
