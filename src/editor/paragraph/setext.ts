import { markdownText } from '../runtime/source-markdown.js';
import type { EditorState, Text, Transaction } from '@codemirror/state';
import { GFM, parser } from '@lezer/markdown';
import { codeDraft } from '../code-blocks/draft-state.js';
import { metadataGrammar, nativeInlineGrammarFor } from '../markdown-grammar.js';
import { mathRangeIndex } from '../math/syntax.js';
import { discoverListItem } from '../structured-list/syntax.js';
import type { SetextHeadingBlock } from './model.js';

const grammar = parser.configure([GFM, metadataGrammar, {
	defineNodes: [{ name: 'SetextCalloutHeader', block: true }],
	parseBlock: [{ name: 'SetextCalloutHeader', before: 'FencedCode', parse(context, line) {
		if (context.parentType().name !== 'Blockquote' || !/^\[![^\]\r\n]+\][+-]?(?:\s|$)/u.test(line.text.slice(line.pos))) return false;
		context.addElement(context.elt('SetextCalloutHeader', context.lineStart + line.pos, context.lineStart + line.text.length));
		context.nextLine();
		return true;
	} }],
}]);
const cache = new WeakMap<Text, readonly SetextHeadingBlock[]>();

const setextUnderlineLinePattern = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:=+|-+)[ \t\r]*$/u;
const setextUnderlineDocPattern = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:=+|-+)[ \t\r]*$/mu;
const containerDelimiterChars = /[\n`~$<>]/u;

export function isPotentialSetextUnderlineText(text: string): boolean {
	return setextUnderlineLinePattern.test(text);
}

export function mapSetextHeading(heading: SetextHeadingBlock, transaction: Transaction, firstChange: number): SetextHeadingBlock {
	if (heading.to < firstChange) return heading;
	return {
		...heading,
		from: transaction.changes.mapPos(heading.from, 1),
		to: transaction.changes.mapPos(heading.to, -1),
		contentFrom: transaction.changes.mapPos(heading.contentFrom, 1),
		contentTo: transaction.changes.mapPos(heading.contentTo, -1),
		underlineFrom: transaction.changes.mapPos(heading.underlineFrom, 1),
		underlineTo: transaction.changes.mapPos(heading.underlineTo, -1),
		lines: heading.lines.map(line => line.to < firstChange ? line : {
			from: transaction.changes.mapPos(line.from, 1),
			contentFrom: transaction.changes.mapPos(line.contentFrom, 1),
			to: transaction.changes.mapPos(line.to, -1),
		}),
	};
}

export function shiftSetextHeading(heading: SetextHeadingBlock, delta: number, afterPos: number): SetextHeadingBlock {
	if (delta === 0 || heading.to < afterPos) return heading;
	return {
		...heading,
		from: heading.from + delta,
		to: heading.to + delta,
		contentFrom: heading.contentFrom + delta,
		contentTo: heading.contentTo + delta,
		underlineFrom: heading.underlineFrom + delta,
		underlineTo: heading.underlineTo + delta,
		lines: heading.lines.map(line => ({
			from: line.from + delta,
			contentFrom: line.contentFrom + delta,
			to: line.to + delta,
		})),
	};
}

/** Fast-path propagate cached source setext headings across single-line edits that cannot alter setext structure. */
export function propagateSetextHeadings(transaction: Transaction): readonly SetextHeadingBlock[] | null {
	if (!transaction.docChanged || transaction.reconfigured) return null;
	if (transaction.startState.facet(codeDraft) !== transaction.state.facet(codeDraft)) return null;
	const previous = cache.get(transaction.startState.doc);
	if (!previous) return null;
	if (cache.has(transaction.newDoc)) return cache.get(transaction.newDoc)!;
	let safe = true;
	let firstChange = Infinity;
	let maxToA = -1;
	let spanCount = 0;
	transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (!safe) return;
		spanCount++;
		if (fromA < firstChange) firstChange = fromA;
		if (toA > maxToA) maxToA = toA;
		const ins = inserted.toString();
		if (containerDelimiterChars.test(ins)) { safe = false; return; }
		const oldSlice = fromA < toA ? transaction.startState.doc.sliceString(fromA, toA) : '';
		if (containerDelimiterChars.test(oldSlice)) { safe = false; return; }
		const oldLine = transaction.startState.doc.lineAt(fromA);
		const newLine = transaction.newDoc.lineAt(fromB);
		if (toA > oldLine.to || toB > newLine.to) { safe = false; return; }
		if (setextUnderlineLinePattern.test(oldLine.text) || setextUnderlineLinePattern.test(newLine.text)) {
			safe = false;
			return;
		}
		if (oldLine.number < transaction.startState.doc.lines &&
			setextUnderlineLinePattern.test(transaction.startState.doc.line(oldLine.number + 1).text)) {
			safe = false;
			return;
		}
		if (newLine.number < transaction.newDoc.lines &&
			setextUnderlineLinePattern.test(transaction.newDoc.line(newLine.number + 1).text)) {
			safe = false;
			return;
		}
		if (previous.some(h => h.from <= oldLine.to && oldLine.from <= h.to)) {
			safe = false;
		}
	});
	if (!safe) return null;
	const delta = transaction.newDoc.length - transaction.startState.doc.length;
	const mapped = previous.length === 0
		? previous
		: spanCount === 1
			? previous.map(h => shiftSetextHeading(h, delta, maxToA))
			: previous.map(h => mapSetextHeading(h, transaction, firstChange));
	cache.set(transaction.newDoc, mapped);
	return mapped;
}

/** A single dash with a separator can also be a host-confirmed empty bullet.
 * Resolve that ambiguity against the current state, outside the source-only cache. */
export function discoverSetextHeadings(state: EditorState): readonly SetextHeadingBlock[] {
	const headings = sourceSetextHeadings(state);
	if (headings.length === 0) return headings;
	const overlapsBullet = (heading: SetextHeadingBlock) =>
		/^[ \t]*-[ \t]+$/u.test(state.sliceDoc(heading.underlineFrom, heading.underlineTo)) &&
		discoverListItem(state, heading.underlineTo)?.markerLine.from === heading.underlineFrom;
	return headings.some(overlapsBullet) ? headings.filter(heading => !overlapsBullet(heading)) : headings;
}

function sourceSetextHeadings(state: EditorState): readonly SetextHeadingBlock[] {
	const cached = cache.get(state.doc);
	if (cached) return cached;
	const headings: SetextHeadingBlock[] = [];
	const source = markdownText(state.doc);
	// A Setext underline must occupy a line of '=' or '-' after optional quote prefixes.
	if (!setextUnderlineDocPattern.test(source)) {
		cache.set(state.doc, headings);
		return headings;
	}
	grammar.configure(nativeInlineGrammarFor(mathRangeIndex(state).expressions)).parse(source).iterate({ enter(node) {
		if (!/^SetextHeading[12]$/u.test(node.name)) return;
		const first = state.doc.lineAt(node.from), underline = state.doc.lineAt(node.to);
		const lines = [];
		for (let number = first.number; number < underline.number; number++) {
			const line = state.doc.line(number);
			const contentFrom = number === first.number ? node.from : line.from + /^[ \t]*(?:>[ \t]*)*/u.exec(line.text)![0].length;
			lines.push({ from: line.from, contentFrom, to: line.to });
		}
		headings.push({ from: first.from, to: node.to, contentFrom: node.from, contentTo: lines.at(-1)!.to,
			underlineFrom: underline.from, underlineTo: node.to, level: Number(node.name.at(-1)) as 1 | 2,
			topLevel: node.node.parent?.name === 'Document', lines });
	} });
	cache.set(state.doc, headings);
	return headings;
}
