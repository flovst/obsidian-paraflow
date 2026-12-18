import { markdownText } from '../runtime/source-markdown.js';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import type { ChangeDesc, EditorState, Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';
import { metadataGrammar, nativeInlineGrammarFor } from '../markdown-grammar.js';
import { mathRangeIndex } from '../math/syntax.js';

const normalizedLabel = (label: string): string => label.trim().replace(/\s+/gu, ' ').toUpperCase();
const tokens = (node: SyntaxNode): string[] => node.name.split('_');

export interface ResolvedReferenceLink {
	readonly from: number;
	readonly to: number;
	readonly destination: string;
}

interface ReferenceIndexData {
	readonly definitions: ReadonlyMap<string, string>;
	readonly definitionRanges: readonly { readonly from: number; readonly to: number }[];
	readonly links: readonly ResolvedReferenceLink[];
}

const referenceParser = parser.configure([GFM, metadataGrammar]);
const indexes = new WeakMap<Text, ReferenceIndexData>();
const referenceDefinitionPattern = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}\[(?!\^)(?:\\.|[^[\]\\]){1,999}\]:/mu;
const refSensitiveChars = /[\n[\]:`~$<>\\]/u;

/** Propagate cached reference index across plain edits that cannot alter link definitions or reference links. */
export function propagateReferenceIndex(oldDoc: Text, newDoc: Text, changes: ChangeDesc): void {
	if (indexes.has(newDoc)) return;
	const previous = indexes.get(oldDoc);
	if (!previous) return;
	let safe = true;
	let firstChange = Infinity;
	changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		if (!safe) return;
		if (fromA < firstChange) firstChange = fromA;
		const oldSlice = fromA < toA ? oldDoc.sliceString(fromA, toA) : '';
		const newSlice = fromB < toB ? newDoc.sliceString(fromB, toB) : '';
		if (refSensitiveChars.test(oldSlice) || refSensitiveChars.test(newSlice)) { safe = false; return; }
		const oldLine = oldDoc.lineAt(fromA);
		const newLine = newDoc.lineAt(fromB);
		if (toA > oldLine.to || toB > newLine.to) { safe = false; return; }
		if (oldLine.text.includes(']:') || newLine.text.includes(']:')) { safe = false; return; }
		if (previous.definitionRanges.some(r => r.from <= oldLine.to && oldLine.from <= r.to) ||
			previous.links.some(l => l.from <= oldLine.to && oldLine.from <= l.to)) {
			safe = false;
		}
	});
	if (!safe) return;
	if (previous.definitionRanges.length === 0 && previous.links.length === 0) {
		indexes.set(newDoc, previous);
		return;
	}
	indexes.set(newDoc, {
		definitions: previous.definitions,
		definitionRanges: previous.definitionRanges.map(r => r.to < firstChange ? r : {
			from: changes.mapPos(r.from, 1),
			to: changes.mapPos(r.to, -1),
		}),
		links: previous.links.map(l => l.to < firstChange ? l : {
			from: changes.mapPos(l.from, 1),
			to: changes.mapPos(l.to, -1),
			destination: l.destination,
		}),
	});
}

/** HyperMD exposes reference paint tokens but no resolved destination. */
function referenceIndex(state: EditorState): ReferenceIndexData {
	const cached = indexes.get(state.doc);
	if (cached) return cached;
	const source = markdownText(state.doc);
	// A non-footnote reference definition requires `[label]:` (excluding `[^footnote]:`).
	if (!source.includes(']:') || !referenceDefinitionPattern.test(source)) {
		const index: ReferenceIndexData = { definitions: new Map<string, string>(), definitionRanges: [], links: [] };
		indexes.set(state.doc, index);
		return index;
	}
	const tree = referenceParser.configure(nativeInlineGrammarFor(mathRangeIndex(state).expressions)).parse(source);
	const definitions = new Map<string, string>();
	const definitionRanges: { from: number; to: number }[] = [];
	tree.iterate({ enter(ref) {
		if (ref.name !== 'LinkReference') return;
		definitionRanges.push({ from: ref.from, to: ref.to });
		const labelNode = ref.node.getChild('LinkLabel')!;
		const url = ref.node.getChild('URL')!;
		const label = normalizedLabel(state.sliceDoc(labelNode.from + 1, labelNode.to - 1));
		if (label.startsWith('^') || definitions.has(label)) return;
		const raw = state.sliceDoc(url.from, url.to);
		definitions.set(label, raw.startsWith('<') ? raw.slice(1, -1) : raw);
	} });
	const links: ResolvedReferenceLink[] = [];
	if (definitions.size > 0) {
		tree.iterate({ enter(ref) {
			if (ref.name === 'Image') return false;
			if (ref.name !== 'Link' || ref.node.getChild('URL')) return;
			const marks = ref.node.getChildren('LinkMark');
			const before = state.sliceDoc(Math.max(0, ref.from - 1), ref.from);
			if (marks.length !== 2 || state.sliceDoc(ref.from, ref.from + 2) === '[[' ||
				before === '^' || (before === '[' && state.sliceDoc(ref.to, ref.to + 1) === ']')) return false;
			const explicit = ref.node.getChild('LinkLabel');
			const label = normalizedLabel(explicit && explicit.to - explicit.from > 2
				? state.sliceDoc(explicit.from + 1, explicit.to - 1)
				: state.sliceDoc(marks[0]!.to, marks[1]!.from));
			const destination = definitions.get(label);
			if (destination !== undefined) links.push({ from: ref.from, to: ref.to, destination });
			return false;
		} });
	}
	const index: ReferenceIndexData = { definitions, definitionRanges, links };
	indexes.set(state.doc, index);
	return index;
}

export function resolvedReferenceLinkAt(state: EditorState, position: number): ResolvedReferenceLink | null {
	return referenceIndex(state).links.find(link => link.from <= position && position < link.to) ?? null;
}

function shortcutRange(state: EditorState, opening: SyntaxNode) {
	const names = tokens(opening);
	if (!names.includes('hmd-barelink') || !names.includes('formatting-link') ||
		names.includes('footref') || names.includes('hmd-footnote') ||
		state.sliceDoc(opening.from, opening.to) !== '[') return null;
	const body = opening.nextSibling;
	const closing = body?.nextSibling;
	if (!body || !closing || body.from !== opening.to || closing.from !== body.to ||
		!tokens(body).includes('hmd-barelink') || state.sliceDoc(closing.from, closing.to) !== ']' ||
		state.doc.lineAt(opening.from).to < closing.to) return null;
	const suffix = state.sliceDoc(closing.to, closing.to + 1);
	if (suffix === '[' || suffix === '(' || state.sliceDoc(opening.from - 1, opening.from) === '!') return null;
	return { from: opening.from, to: closing.to, label: normalizedLabel(state.sliceDoc(body.from, body.to)) };
}

/** Definitions can occur after the viewport; absence requires a complete document tree. */
export function unresolvedShortcutReferences(state: EditorState, ranges: readonly { from: number; to: number }[]) {
	if (!syntaxTreeAvailable(state, state.doc.length) || ranges.length === 0) return [];
	const candidates: { from: number; to: number; label: string }[] = [];
	const tree = syntaxTree(state);
	for (const range of ranges) tree.iterate({ from: range.from, to: range.to, enter(ref) {
		const shortcut = shortcutRange(state, ref.node);
		if (shortcut) candidates.push(shortcut);
	} });
	if (candidates.length === 0) return [];
	const { definitions } = referenceIndex(state);
	return candidates
		.filter(shortcut => !definitions.has(shortcut.label))
		.map(({ from, to }) => ({ from, to }));
}
