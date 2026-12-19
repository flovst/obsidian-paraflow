import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { ChangeSet, EditorSelection, EditorState, Prec, StateField, Transaction, type ChangeDesc, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import { isolateHistory } from '@codemirror/commands';
import type { EnhancementSettings } from '../enhancement-settings.js';
import { contentSyntaxTree, projectCallout, type CalloutProjection } from './callout/projection.js';
import { confirmedSyntaxEnd, discoverAtxHeadings, discoverParagraphAuthority } from './paragraph/syntax.js';
import type { AtxHeadingBlock, ParagraphAuthority } from './paragraph/model.js';
import { buildProjectionContexts } from './structured-list/context.js';
import { enumerateListItems } from './structured-list/syntax.js';
import { classifyCurrentSelectionMode, compositionStateField, excludedSelectionModeForTransaction, recognizedNormalSelectionTransaction } from './runtime/input-state.js';
import { bodyTabDelimiterOffset, literalBodyTab } from './literal-tab.js';
import { quotePrefix } from './callout/prefix.js';
import { completionOwnsTab } from './runtime/tab-ownership.js';
import { DOC_TOKEN_TAB, DOC_TOKEN_ZWSP, docTokenMask, forEachDocTokenChunk, isSingleLineBlockStructureStable } from './runtime/source-markdown.js';

export type BodyTabOptions = Pick<EnhancementSettings, 'bodyTabMode' | 'bodyTabSize'>;

type PrefixRanges = readonly { from: number; to: number }[];

interface BodyTabScanCache {
	readonly headings: Map<EditorState, readonly AtxHeadingBlock[]>;
	readonly authorities: Map<EditorState, ParagraphAuthority>;
	readonly prefixes: Map<EditorState, PrefixRanges>;
	readonly quotes: Map<number, CalloutProjection | null>;
}

function createScanCache(): BodyTabScanCache {
	return {
		headings: new Map(),
		authorities: new Map(),
		prefixes: new Map(),
		quotes: new Map(),
	};
}

function headingsFor(state: EditorState, cache?: BodyTabScanCache): readonly AtxHeadingBlock[] {
	if (!cache) return discoverAtxHeadings(state);
	let result = cache.headings.get(state);
	if (!result) {
		result = discoverAtxHeadings(state);
		cache.headings.set(state, result);
	}
	return result;
}

function authorityFor(state: EditorState, cache?: BodyTabScanCache): ParagraphAuthority {
	if (!cache) return discoverParagraphAuthority(state);
	let result = cache.authorities.get(state);
	if (!result) {
		result = discoverParagraphAuthority(state);
		cache.authorities.set(state, result);
	}
	return result;
}

function prefixesFor(state: EditorState, cache: BodyTabScanCache): PrefixRanges {
	let owned = cache.prefixes.get(state);
	if (!owned) {
		owned = buildProjectionContexts(state, enumerateListItems(state)).flatMap(list =>
			[list.block.prefix.full, ...list.ownedLines.map(line => line.prefix)]);
		cache.prefixes.set(state, owned);
	}
	return owned;
}

/** Project first: a quoted HTML block can overrun its closing tag in the host tree. */
function bodyProjection(state: EditorState, position: number, cache?: BodyTabScanCache): CalloutProjection | null {
	if (!cache) return projectCallout(state, EditorSelection.cursor(position));
	let quote: SyntaxNode | null = contentSyntaxTree(state).resolveInner(position, 1);
	while (quote && quote.name !== 'Blockquote') quote = quote.parent;
	if (quote) {
		let projection = cache.quotes.get(quote.from);
		if (projection === undefined) {
			projection = projectCallout(state, EditorSelection.cursor(position));
			cache.quotes.set(quote.from, projection);
		}
		return projection;
	}
	return projectCallout(state, EditorSelection.cursor(position));
}

function projectedPosition(state: EditorState, projection: CalloutProjection, sourcePos: number): number | null {
	const lineIndex = state.doc.lineAt(sourcePos).number - state.doc.lineAt(projection.lines[0]!.from).number;
	const line = projection.lines[lineIndex];
	if (!line) return null;
	if (sourcePos < line.from + line.prefix.length) return line.virtualFrom;
	return line.virtualFrom + sourcePos - line.from - line.prefix.length;
}

function originalParagraphTab(state: EditorState, position: number): boolean {
	const text = state.sliceDoc(position, state.doc.lineAt(position).to);
	const content = position + (/^[ \t]*/u.exec(text)![0].length);
	for (let node: SyntaxNode | null = contentSyntaxTree(state).resolveInner(content, 1); node; node = node.parent) {
		if (node.name === 'Paragraph') {
			for (let parent = node.parent; parent && parent.name !== 'Blockquote'; parent = parent.parent) if (parent.name === 'ListItem') return false;
			return true;
		}
		if (/CodeBlock|FencedCode|InlineCode/u.test(node.name)) return false;
	}
	return false;
}

function specialInline(state: EditorState, position: number, to = position): boolean {
	for (const tree of [syntaxTree(state), contentSyntaxTree(state)]) {
		for (const side of [-1, 1] as const) {
			for (let node: SyntaxNode | null = tree.resolveInner(position, side); node?.parent; node = node.parent) {
				if ((to === position ? node.from < position && position < node.to : node.from < to && position < node.to) &&
					/(?:InlineCode|CodeBlock|FencedCode|HTMLTag|HTMLBlock|Table|LinkMark|URL|CalloutNative|(?:^|[ _-])(?:code|math|comment|frontmatter|yaml)(?:$|[ _-]))/iu.test(node.name)) return true;
			}
		}
	}
	return false;
}

function plainBodyStart(state: EditorState, position: number, cache?: BodyTabScanCache): number | null {
	const line = state.doc.lineAt(position);
	if (!syntaxTreeAvailable(state, line.to) || specialInline(state, position)) return null;
	const heading = headingsFor(state, cache).find(block => block.contentFrom <= position && position <= block.to);
	if (heading) return heading.contentFrom;
	const authority = authorityFor(state, cache);
	const paragraph = authority.blocks.find(block => block.kind === 'paragraph' &&
		state.doc.lineAt(block.from).from <= position && position <= block.to);
	if (paragraph) return line.from;
	// Only complete authority can identify an empty ordinary row by absence.
	if (authority.complete && /^[ \t]*$/u.test(line.text) && !authority.blocks.some(block => block.from <= position && position <= block.to)) return line.from;
	return null;
}

export function insertBodyTab(view: EditorView): boolean {
	const state = view.state;
	if (state.readOnly || view.composing || classifyCurrentSelectionMode(state) !== 'caret' ||
		completionOwnsTab(view)) return false;
	const caret = state.selection.main.head;
	const projection = bodyProjection(state, caret);
	const content = projection?.state ?? state;
	const position = content.selection.main.head;
	// Removing a quote prefix changes Tab stops; preserve the original paragraph owner.
	const from = plainBodyStart(content, position) ?? (projection && originalParagraphTab(state, caret) && !specialInline(state, caret) ? content.doc.lineAt(position).from : null);
	if (from === null) return false;
	const line = content.doc.lineAt(position), body = content.sliceDoc(from, line.to);
	const leading = /^[ \t]*(?:\u200b(?=[ \t]*\t)[ \t]*)?/u.exec(body)![0];
	if (position <= from + leading.length && leading.includes('\t')) {
		const anchor = bodyTabDelimiterOffset(body), sourceFrom = projection?.toSource(from) ?? from;
		const clean = leading.replace('\u200b', ''), offset = position - from - (anchor !== null && position > from + anchor ? 1 : 0);
		const insert = '\u200b' + clean.slice(0, offset) + '\t' + clean.slice(offset);
		view.dispatch({ changes: { from: sourceFrom, to: sourceFrom + leading.length, insert }, selection: EditorSelection.cursor(sourceFrom + offset + 2), scrollIntoView: true, userEvent: 'input' });
		return true;
	}
	const insert = literalBodyTab(content.sliceDoc(from, position));
	view.dispatch({
		changes: { from: caret, insert }, selection: EditorSelection.single(caret + insert.length),
		scrollIntoView: true, annotations: Transaction.userEvent.of('input'),
	});
	return true;
}

/** Only a proven ordinary-body start owns the formatting delimiter inserted with leading tabs. */
interface BodyDelimiter { readonly at: number; readonly bodyFrom: number }
interface LeadingRun { readonly from: number; readonly to: number; readonly depth: number }

function collectCharOffsets(doc: Text, tokenMask: number, ch: string): number[] {
	const offsets: number[] = [];
	forEachDocTokenChunk(doc, tokenMask, (chunk, chunkFrom) => {
		for (let idx = chunk.indexOf(ch); idx >= 0; idx = chunk.indexOf(ch, idx + 1)) {
			offsets.push(chunkFrom + idx);
		}
	});
	return offsets;
}

function bodyDelimiters(state: EditorState, confirmedTo: number, cache: BodyTabScanCache): BodyDelimiter[] {
	if ((docTokenMask(state.doc) & DOC_TOKEN_ZWSP) === 0) return [];
	const zwspOffsets = collectCharOffsets(state.doc, DOC_TOKEN_ZWSP, '\u200b');
	const result: BodyDelimiter[] = [];
	for (let i = 0; i < zwspOffsets.length; i++) {
		const position = zwspOffsets[i]!;
		if (state.doc.lineAt(position).to > confirmedTo) continue;
		const projection = bodyProjection(state, position, cache);
		const content = projection?.state ?? state;
		const at = projection ? (projectedPosition(state, projection, position) ?? position) : position;
		const from = plainBodyStart(content, at, cache);
		if (from === null || bodyTabDelimiterOffset(content.sliceDoc(from, content.doc.lineAt(at).to)) !== at - from) continue;
		result.push({ at: position, bodyFrom: projection?.toSource(from) ?? from });
	}
	return result;
}

const POTENTIAL_LIST_PREFIX_SLICE_RE = /^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?[ \t]*$/u;

function contentTab(state: EditorState, position: number, cache: BodyTabScanCache): boolean {
	if (specialInline(state, position, position + 1)) return false;
	const line = state.doc.lineAt(position);
	// Blank body rows have no Paragraph node, but still own their literal Tab width.
	if (/^[ \t]*$/u.test(line.text) && plainBodyStart(state, position, cache) !== null) return true;
	const headingBlocks = headingsFor(state, cache);
	const heading = headingBlocks.find(heading => heading.from <= position && position < heading.to);
	if (heading) return heading.contentFrom <= position;
	let paragraph: SyntaxNode | null = null;
	for (let node: SyntaxNode | null = contentSyntaxTree(state).resolveInner(position, 1); node; node = node.parent) {
		if (node.name === 'Paragraph') paragraph = node;
		if (node.name === 'Blockquote') return false;
	}
	if (!paragraph || position < paragraph.from) return false;
	if (!POTENTIAL_LIST_PREFIX_SLICE_RE.test(line.text.slice(0, position - line.from))) return true;
	const owned = prefixesFor(state, cache);
	return !owned.some(prefix => prefix.from <= position && position < prefix.to);
}

function tabPositions(state: EditorState, confirmedTo: number, cache: BodyTabScanCache): { positions: number[]; hasUnconfirmed: boolean } {
	if ((docTokenMask(state.doc) & DOC_TOKEN_TAB) === 0) return { positions: [], hasUnconfirmed: false };
	const result: number[] = [];
	let hasUnconfirmed = false;
	const rawTabs = collectCharOffsets(state.doc, DOC_TOKEN_TAB, '\t');
	for (let i = 0; i < rawTabs.length; i++) {
		const position = rawTabs[i]!;
		if (state.doc.lineAt(position).to > confirmedTo) {
			hasUnconfirmed = true;
			continue;
		}
		let quote: SyntaxNode | null = contentSyntaxTree(state).resolveInner(position, 1);
		while (quote && quote.name !== 'Blockquote') quote = quote.parent;
		if (!quote) {
			if (contentTab(state, position, cache)) result.push(position);
			continue;
		}
		let projection = cache.quotes.get(quote.from);
		if (projection === undefined) {
			projection = projectCallout(state, EditorSelection.cursor(position));
			cache.quotes.set(quote.from, projection);
		}
		if (!projection) continue;
		const line = projection.lines[state.doc.lineAt(position).number - state.doc.lineAt(projection.lines[0]!.from).number];
		if (!line || position < line.from + line.prefix.length) continue;
		const virtual = line.virtualFrom + position - line.from - line.prefix.length;
		if (contentTab(projection.state, virtual, cache) ||
			/^[ \t]*$/u.test(line.text.slice(0, virtual - line.virtualFrom)) && !specialInline(state, position, position + 1) && originalParagraphTab(state, position)) result.push(position);
	}
	return { positions: result, hasUnconfirmed };
}

interface BodyTabFieldValue {
	readonly tree: Tree;
	readonly confirmedTo: number;
	readonly hasUnconfirmed: boolean;
	readonly options: BodyTabOptions;
	readonly positions: readonly number[];
	readonly delimiters: readonly BodyDelimiter[];
	readonly leading: readonly LeadingRun[];
	readonly decorations: DecorationSet;
}

const EMPTY_NUMBERS: readonly number[] = [];
const EMPTY_DELIMITERS: readonly BodyDelimiter[] = [];
const EMPTY_LEADING: readonly LeadingRun[] = [];
const DELIMITER_REPLACE = Decoration.replace({});
const BODY_TAB_WINDOW_SENSITIVE_RE = /[\t\u200b`~$%<>|\\[\]()]/u;
const BODY_TAB_HTML_ATTR_RE = /['"=/]/u;

function hasTabOrZwspInRange(doc: Text, from: number, to: number): boolean {
	if (from >= to || (docTokenMask(doc) & (DOC_TOKEN_TAB | DOC_TOKEN_ZWSP)) === 0) return false;
	let found = false;
	forEachDocTokenChunk(doc, DOC_TOKEN_TAB | DOC_TOKEN_ZWSP, (chunk, chunkFrom) => {
		if (found) return;
		const chunkTo = chunkFrom + chunk.length;
		if (chunkTo <= from || chunkFrom >= to) return;
		const slice = (chunkFrom < from || chunkTo > to)
			? chunk.slice(Math.max(0, from - chunkFrom), Math.min(chunk.length, to - chunkFrom))
			: chunk;
		if (slice.includes('\t') || slice.includes('\u200b')) found = true;
	});
	return found;
}

function buildDecorationsFromPositions(
	positions: readonly number[],
	delimiters: readonly BodyDelimiter[],
	options: BodyTabOptions,
): DecorationSet {
	if (!positions.length && !delimiters.length) return Decoration.none;
	const style = `display:${options.bodyTabMode === 'fixed' ? 'inline-block' : 'inline'};white-space:pre;tab-size:${options.bodyTabSize}`;
	const ranges = [
		...positions.map(position => Decoration.mark({
			class: 'paraflow-body-tab',
			attributes: { 'data-paraflow-tab': String(position), style },
		}).range(position, position + 1)),
		...delimiters.map(({ at }) => DELIMITER_REPLACE.range(at, at + 1)),
	];
	return Decoration.set(ranges, true);
}

function tryShiftBodyTabs(
	prev: BodyTabFieldValue,
	before: Text,
	after: Text,
	changes: ChangeDesc,
	nextState: EditorState,
	options: BodyTabOptions,
): BodyTabFieldValue | null {
	let count = 0, fromA = 0, toA = 0, fromB = 0, toB = 0;
	changes.iterChangedRanges((fA, tA, fB, tB) => { count++; fromA = fA; toA = tA; fromB = fB; toB = tB; });
	if (count !== 1) return null;
	const oldLine = before.lineAt(fromA);
	if (toA > oldLine.to) return null;
	const newLine = after.lineAt(fromB);
	if (toB > newLine.to) return null;
	if (oldLine.text.includes('\t') || oldLine.text.includes('\u200b') ||
		newLine.text.includes('\t') || newLine.text.includes('\u200b')) return null;

	const oldWindow = before.sliceString(Math.max(oldLine.from, fromA - 2), Math.min(oldLine.to, toA + 2));
	const newWindow = after.sliceString(Math.max(newLine.from, fromB - 2), Math.min(newLine.to, toB + 2));
	if (BODY_TAB_WINDOW_SENSITIVE_RE.test(oldWindow) || BODY_TAB_WINDOW_SENSITIVE_RE.test(newWindow)) return null;
	if ((BODY_TAB_HTML_ATTR_RE.test(oldWindow) || BODY_TAB_HTML_ATTR_RE.test(newWindow)) &&
		before.sliceString(Math.max(0, oldLine.from - 512), oldLine.to).includes('<')) return null;
	const firstLinkDest = oldLine.text.indexOf('](');
	if (firstLinkDest >= 0 && fromA > oldLine.from + firstLinkDest) {
		const deleted = before.sliceString(fromA, toA);
		const inserted = after.sliceString(fromB, toB);
		if (/\s/u.test(deleted) || /\s/u.test(inserted)) return null;
	}
	if (!isSingleLineBlockStructureStable(before, after, fromA, toA, fromB, toB)) return null;

	const delta = toB - toA;
	const nextTree = syntaxTree(nextState);
	const mappedConfirmedTo = prev.confirmedTo < fromA ? prev.confirmedTo : Math.min(after.length, prev.confirmedTo + delta);
	let nextConfirmedTo = mappedConfirmedTo;
	let nextHasUnconfirmed = prev.hasUnconfirmed;
	if (prev.hasUnconfirmed) {
		const hostConfirmed = confirmedSyntaxEnd(nextState);
		if (hostConfirmed > mappedConfirmedTo) {
			if (hasTabOrZwspInRange(after, mappedConfirmedTo, hostConfirmed)) return null;
			nextConfirmedTo = hostConfirmed;
			nextHasUnconfirmed = nextConfirmedTo < after.length;
		}
	} else {
		nextConfirmedTo = after.length;
		nextHasUnconfirmed = false;
	}

	const anyShifted = delta !== 0 && (
		(prev.positions.length > 0 && prev.positions[prev.positions.length - 1]! >= fromA) ||
		(prev.delimiters.length > 0 && prev.delimiters[prev.delimiters.length - 1]!.at >= fromA) ||
		(prev.leading.length > 0 && prev.leading[prev.leading.length - 1]!.from >= fromA)
	);
	if (!anyShifted) {
		return {
			...prev,
			tree: nextTree,
			confirmedTo: nextConfirmedTo,
			hasUnconfirmed: nextHasUnconfirmed,
		};
	}
	const positions = prev.positions.map(p => p < fromA ? p : p + delta);
	const delimiters = prev.delimiters.map(d => d.at < fromA ? d : {
		at: d.at + delta,
		bodyFrom: d.bodyFrom < fromA ? d.bodyFrom : d.bodyFrom + delta,
	});
	const leading = prev.leading.map(r => r.from < fromA ? r : {
		from: r.from + delta,
		to: r.to + delta,
		depth: r.depth,
	});
	return {
		tree: nextTree,
		confirmedTo: nextConfirmedTo,
		hasUnconfirmed: nextHasUnconfirmed,
		options: prev.options,
		positions,
		delimiters,
		leading,
		decorations: buildDecorationsFromPositions(positions, delimiters, options),
	};
}

export function createBodyTabExtension(isActive: (view: EditorView) => boolean, getOptions: () => BodyTabOptions): Extension {
	function build(state: EditorState): BodyTabFieldValue {
		const options = { ...getOptions() };
		const tree = syntaxTree(state);
		if ((docTokenMask(state.doc) & (DOC_TOKEN_TAB | DOC_TOKEN_ZWSP)) === 0) {
			return {
				tree,
				confirmedTo: tree.length,
				hasUnconfirmed: false,
				options,
				positions: EMPTY_NUMBERS,
				delimiters: EMPTY_DELIMITERS,
				leading: EMPTY_LEADING,
				decorations: Decoration.none,
			};
		}
		const cache = createScanCache();
		const confirmedTo = confirmedSyntaxEnd(state);
		const { positions, hasUnconfirmed } = tabPositions(state, confirmedTo, cache);
		const delimiters = bodyDelimiters(state, confirmedTo, cache);
		const seenLeading = new Set<number>();
		const leading: LeadingRun[] = [];
		for (let i = 0; i < positions.length; i++) {
			const at = positions[i]!;
			const projection = bodyProjection(state, at, cache);
			const content = projection?.state ?? state;
			const position = projection ? (projectedPosition(state, projection, at) ?? at) : at;
			const from = plainBodyStart(content, position, cache);
			if (from === null) continue;
			const sourceFrom = projection?.toSource(from) ?? from;
			if (seenLeading.has(sourceFrom)) continue;
			const text = content.sliceDoc(from, content.doc.lineAt(position).to);
			const run = /^[ \t]*(?:\u200b(?=[ \t]*\t)[ \t]*)?/u.exec(text)![0];
			if (position < from + run.length) {
				seenLeading.add(sourceFrom);
				leading.push({ from: sourceFrom, to: sourceFrom + run.length, depth: projection?.depth ?? 0 });
			}
		}
		return {
			tree,
			confirmedTo,
			hasUnconfirmed: hasUnconfirmed || confirmedTo < state.doc.length,
			options,
			positions,
			delimiters,
			leading,
			decorations: buildDecorationsFromPositions(positions, delimiters, options),
		};
	}

	const field = StateField.define<BodyTabFieldValue>({
		create: build,
		update(value, tr) {
			const options = getOptions();
			const optionsChanged = options.bodyTabMode !== value.options.bodyTabMode || options.bodyTabSize !== value.options.bodyTabSize;
			if (tr.reconfigured || optionsChanged) return build(tr.state);
			const nextTree = syntaxTree(tr.state);
			if (!tr.docChanged) {
				if (value.tree === nextTree || !value.hasUnconfirmed) return value;
				if ((docTokenMask(tr.state.doc) & (DOC_TOKEN_TAB | DOC_TOKEN_ZWSP)) === 0) return value;
				const nextConfirmed = confirmedSyntaxEnd(tr.state);
				if (nextConfirmed <= value.confirmedTo) return value;
				if (!hasTabOrZwspInRange(tr.state.doc, value.confirmedTo, nextConfirmed)) {
					return { ...value, tree: nextTree, confirmedTo: nextConfirmed, hasUnconfirmed: nextConfirmed < tr.state.doc.length };
				}
				return build(tr.state);
			}
			if ((docTokenMask(tr.state.doc) & (DOC_TOKEN_TAB | DOC_TOKEN_ZWSP)) === 0) {
				if (!value.positions.length && !value.delimiters.length && !value.leading.length) {
					return value.tree === nextTree ? value : { ...value, tree: nextTree, confirmedTo: nextTree.length, hasUnconfirmed: false };
				}
				return build(tr.state);
			}
			return tryShiftBodyTabs(value, tr.startState.doc, tr.state.doc, tr.changes, tr.state, value.options)
				?? build(tr.state);
		},
	});

	const views = new Set<EditorView>();
	return [field, ViewPlugin.fromClass(class {
		constructor(readonly view: EditorView) { views.add(view); }
		destroy() { views.delete(this.view); }
	}), EditorView.decorations.of(view => isActive(view) ? view.state.field(field).decorations : Decoration.none),
		EditorState.transactionFilter.of(transaction => {
			if (transaction.newSelection.ranges.length !== 1) return transaction;
			const startField = transaction.startState.field(field);
			if (!startField.leading.length && !startField.delimiters.length &&
				(!transaction.docChanged || (docTokenMask(transaction.newDoc) & DOC_TOKEN_ZWSP) === 0)) {
				return transaction;
			}
			let owner: EditorView | undefined;
			for (const candidate of views) {
				if (candidate.state === transaction.startState) { owner = candidate; break; }
			}
			if (!owner || !isActive(owner) || owner.composing || transaction.startState.field(compositionStateField, false) ||
				excludedSelectionModeForTransaction(transaction) !== null) return transaction;
			const range = transaction.newSelection.main, previous = transaction.startState.selection.main;
			if (transaction.docChanged && transaction.isUserEvent('input') && startField.leading.length > 0) {
				const splits = startField.leading.filter(run => {
					let split = false; transaction.changes.iterChanges((from, to, _a, _b, insert) => { if (run.from <= from && to <= run.to && insert.toString().includes('\n')) split = true; }); return split;
				});
				const changes: { from: number; to?: number; insert: string }[] = [];
				for (const run of splits) {
					const first = transaction.newDoc.lineAt(transaction.changes.mapPos(run.from, -1)).number, last = transaction.newDoc.lineAt(transaction.changes.mapPos(run.to, 1)).number;
					for (let number = first; number <= last; number++) {
						const line = transaction.newDoc.line(number), prefix = run.depth ? quotePrefix(line.text, run.depth) : '';
						if (prefix === null) continue;
						const from = line.from + prefix.length, body = line.text.slice(prefix.length), owned = startField.delimiters.find(item => run.from <= item.at && item.at < run.to);
						const marker = owned ? transaction.changes.mapPos(owned.at, -1) : -1;
						const hasMarker = from <= marker && marker < line.to && transaction.newDoc.sliceString(marker, marker + 1) === '\u200b';
						const clean = hasMarker ? body.slice(0, marker - from) + body.slice(marker - from + 1) : body;
						const tabs = /^[ \t]*/u.exec(clean)![0].includes('\t');
						if (hasMarker && !tabs) changes.push({ from: marker, to: marker + 1, insert: '' });
						if (!hasMarker && tabs) changes.push({ from, insert: '\u200b' });
					}
				}
				if (changes.length) return [transaction, { changes, selection: transaction.newSelection.map(ChangeSet.of(changes, transaction.newDoc.length), 1), sequential: true }];
			}
			const delimiter = previous.head - 1;
			if (previous.empty && startField.delimiters.length > 0 && (transaction.isUserEvent('delete.backward') || transaction.isUserEvent('input')) &&
				startField.delimiters.some(item => item.at === delimiter)) {
				const deleted: { from: number; to: number; insert: string }[] = [];
				transaction.changes.iterChanges((from, to, _newFrom, _newTo, insert) => deleted.push({ from, to, insert: insert.toString() }));
				if (deleted.length === 1 && deleted[0]!.from === delimiter && deleted[0]!.to === previous.head && deleted[0]!.insert === '') {
					const owned = startField.delimiters.find(item => item.at === delimiter)!;
					if (owned.bodyFrom < delimiter) return {
						changes: { from: delimiter - 1, to: delimiter, insert: '' }, selection: EditorSelection.cursor(delimiter),
						userEvent: 'delete.backward', annotations: isolateHistory.of('full'),
					};
					const projection = bodyProjection(transaction.startState, delimiter);
					const content = projection?.state ?? transaction.startState;
					const at = projection ? content.selection.main.head : delimiter;
					const blocks = discoverParagraphAuthority(content).blocks;
					const index = blocks.findIndex(block => block.kind === 'paragraph' && block.from <= at && at <= block.to);
					const block = blocks[index], before = blocks[index - 1];
					const from = block && block.from < at ? at - 1 : before?.kind === 'paragraph' ? before.to : null;
					if (from === null) return { selection: transaction.startState.selection };
					const sourceFrom = projection?.toSource(from) ?? from;
					return {
						changes: { from: sourceFrom, to: previous.head, insert: '' }, selection: EditorSelection.cursor(sourceFrom),
						userEvent: 'delete.backward', annotations: isolateHistory.of('full'),
					};
				}
			}
			if (transaction.docChanged && startField.delimiters.length > 0 && (transaction.isUserEvent('delete') || transaction.isUserEvent('input'))) {
				const cleanup = startField.delimiters.flatMap(({ at }) => {
					const whitespace = /^[ \t]*/u.exec(transaction.startState.sliceDoc(at + 1, transaction.startState.doc.lineAt(at).to))![0];
					let anchorDeleted = false, whitespaceChanged = false;
					transaction.changes.iterChanges((from, to, _newFrom, _newTo, insert) => {
						if (from <= at && at < to) anchorDeleted = true;
						if (from < at + 1 + whitespace.length && at + 1 < to) whitespaceChanged = true;
						if (insert.length && at + 1 <= from && from <= at + 1 + whitespace.length) whitespaceChanged = true;
					});
					if (anchorDeleted || !whitespaceChanged) return [];
					const mapped = transaction.changes.mapPos(at, 1);
					const body = transaction.newDoc.sliceString(mapped, transaction.newDoc.lineAt(mapped).to);
					return bodyTabDelimiterOffset(body) === null ? [{ from: mapped, to: mapped + 1 }] : [];
				});
				if (cleanup.length) return [transaction, { changes: cleanup, sequential: true }];
			}
			if (!recognizedNormalSelectionTransaction(transaction)) return transaction;
			if (!range.empty && range.from === 0 && range.to === transaction.newDoc.length) return transaction;
			// Avoid forcing transaction.state materialization when selection endpoints are not on a \u200b delimiter!
			if (!startField.delimiters.length && (docTokenMask(transaction.newDoc) & DOC_TOKEN_ZWSP) === 0) return transaction;
			const headOnZwsp = range.head < transaction.newDoc.length && transaction.newDoc.sliceString(range.head, range.head + 1) === '\u200b';
			const anchorOnZwsp = !range.empty && range.anchor < transaction.newDoc.length && transaction.newDoc.sliceString(range.anchor, range.anchor + 1) === '\u200b';
			if (!headOnZwsp && !anchorOnZwsp) return transaction;
			const delimiters = (!transaction.docChanged && !transaction.reconfigured ? startField : transaction.state.field(field)).delimiters;
			if (!delimiters.length) return transaction;
			const normalize = (at: number) => delimiters.some(item => item.at === at) ? at + 1 : at;
			let head = normalize(range.head);
			const owned = delimiters.find(item => item.at === range.head);
			if (range.empty && !transaction.docChanged && !transaction.isUserEvent('select.pointer') &&
				owned && previous.head === range.head + 1) {
				if (owned.bodyFrom < owned.at) head = owned.at - 1;
				else if (transaction.newDoc.lineAt(range.head).from > 0) head = transaction.newDoc.lineAt(range.head).from - 1;
			}
			const anchor = range.empty ? head : normalize(range.anchor);
			if (head === range.head && anchor === range.anchor) return transaction;
			return [transaction, { selection: EditorSelection.create([range.empty ? EditorSelection.cursor(head, 1) : EditorSelection.range(anchor, head, range.goalColumn)]), sequential: true }];
		}),
		Prec.high(keymap.of([{ key: 'Tab', run: view => isActive(view) && insertBodyTab(view) }])),
		Prec.highest(keymap.of([
			{
				key: 'Home', run: view => {
					if (!isActive(view) || view.composing || view.state.field(compositionStateField, false) || classifyCurrentSelectionMode(view.state) !== 'caret') return false;
					const delimiters = view.state.field(field).delimiters;
					if (!delimiters.length) return false;
					const range = view.state.selection.main, line = view.state.doc.lineAt(range.head);
					const delimiter = delimiters.find(({ at }) => line.from <= at && at <= range.head);
					if (delimiter === undefined) return false;
					const start = delimiter.bodyFrom === delimiter.at ? delimiter.at + 1 : delimiter.bodyFrom;
					view.dispatch({ selection: EditorSelection.cursor(Math.max(start, view.moveToLineBoundary(range, false, true).head), 1), userEvent: 'select', scrollIntoView: true }); return true;
				},
			}]))];
}
