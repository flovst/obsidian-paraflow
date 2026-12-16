import type { EditorState, Text } from '@codemirror/state';
import { GFM, parser } from '@lezer/markdown';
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

/** A single dash with a separator can also be a host-confirmed empty bullet.
 * Resolve that ambiguity against the current state, outside the source-only cache. */
export function discoverSetextHeadings(state: EditorState): readonly SetextHeadingBlock[] {
	const headings = sourceSetextHeadings(state);
	const overlapsBullet = (heading: SetextHeadingBlock) =>
		/^[ \t]*-[ \t]+$/u.test(state.sliceDoc(heading.underlineFrom, heading.underlineTo)) &&
		discoverListItem(state, heading.underlineTo)?.markerLine.from === heading.underlineFrom;
	return headings.some(overlapsBullet) ? headings.filter(heading => !overlapsBullet(heading)) : headings;
}

function sourceSetextHeadings(state: EditorState): readonly SetextHeadingBlock[] {
	const cached = cache.get(state.doc);
	if (cached) return cached;
	const headings: SetextHeadingBlock[] = [];
	const source = state.doc.toString();
	// A Setext underline must end the source line, including inside containers.
	if (!/[-=][ \t\r]*(?:\n|$)/u.test(source)) {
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
