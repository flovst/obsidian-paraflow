import type { Text } from '@codemirror/state';
import type { Parser } from '@lezer/common';
import { blockFor } from '../structured-list/context-analysis.js';
import { isSeparatorlessListMarkerLine, prefixPolicy } from '../structured-list/prefix.js';
import { entryForContext, type ProjectionEntry } from '../structured-list/projection.js';

export interface BodyOutline {
	readonly entries: readonly ProjectionEntry[];
	readonly paragraphLines: readonly number[];
	readonly boundaries: readonly { prevTo: number; nextFrom: number; before: string; after: string }[];
}

/**
 * Only handle bodies whose rows are completely accounted for by paragraphs
 * and tight bullets. Continuations, gaps and other block kinds need the
 * virtual editor's complete ownership analysis.
 */
export function bodyOutline(doc: Text, source: string, grammar: Parser): BodyOutline | null {
	if (/\t|\$\$|%%|<|!\[|^ *$/mu.test(source)) return null;
	const entries: ProjectionEntry[] = [], paragraphLines: number[] = [];
	const boundaries: BodyOutline['boundaries'][number][] = [];
	let previous: { to: number; tag: string } | undefined;
	let nextLine = 1;
	const tree = grammar.parse(source);
	for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
		if (node.name !== 'Paragraph' && node.name !== 'BulletList') return null;
		const tag = node.name === 'Paragraph' ? 'p' : 'list-item';
		if (previous) boundaries.push({ prevTo: previous.to, nextFrom: node.from, before: previous.tag, after: tag });
		previous = { to: node.to, tag };
		if (node.name === 'Paragraph') {
			for (const end = doc.lineAt(node.to).number; nextLine <= end; nextLine++) {
				const line = doc.line(nextLine);
				if (line.from < node.from || isSeparatorlessListMarkerLine(line.text)) return null;
				paragraphLines.push(line.from);
			}
			continue;
		}
		let depth = -1, complete = true;
		node.cursor().iterate(({ name, from, to }) => {
			if (!complete) return false;
			if (name === 'BulletList') { depth++; return undefined; }
			if (name !== 'ListItem') {
				complete = name === 'ListMark' || name === 'Paragraph' || name === 'Task';
				return false;
			}
			const line = doc.lineAt(from);
			const prefix = prefixPolicy.parse(line.text.slice(from - line.from), from);
			if (line.number !== nextLine || line.text.slice(0, from - line.from).trim() ||
				!prefix || prefix.orderedValue !== null || !line.text.slice(prefix.full.to - line.from).trim()) {
				complete = false;
				return false;
			}
			nextLine++;
			const block = blockFor({ itemNode: { from, to }, markerLine: { from, to: line.to }, prefix }, line);
			entries.push(entryForContext({ block, depth, ownedLines: [], blankRuns: [], orderedSequence: null }));
			return undefined;
		}, node => { if (node.name === 'BulletList') depth--; });
		if (!complete || nextLine !== doc.lineAt(node.to).number + 1) return null;
	}
	return nextLine === doc.lines + 1 ? { entries, paragraphLines, boundaries } : null;
}
