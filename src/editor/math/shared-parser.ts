import { Language, language, ParseContext } from '@codemirror/language';
import { Compartment, Prec, type EditorState, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';
import { Parser, TreeFragment, type Input, type PartialParse, type Tree } from '@lezer/common';
import { mathCandidatesActive, pendingMath, type PendingMathRange } from './candidate-ranges.js';
import { baseMathLanguage, mathParserMasks, acceptedParserMath, projectMathTree } from './semantic-tree.js';
import { codeParserSource, type CodeParserRange, type CodeParserSource } from '../code-blocks/parser-source.js';
import { quoteDraftMasks } from '../callout/quote-draft.js';
import { acceptedMath, discoverMath, fastShiftForDoc, mathFastShift, mathProseEdit, mathRangeIndex, type MathExpression, type ProseEdit } from './syntax.js';
import { detailsContainers, detailsContainersInDoc, type DetailsContainer } from '../rendered-blocks/details-source.js';
import { detailsParsingActive } from '../rendered-blocks/details-state.js';
import { changedSpanFromDocs, DOC_TOKEN_DETAILS, docTokenMask } from '../runtime/source-markdown.js';

function sameMasks(left: readonly PendingMathRange[], right: readonly PendingMathRange[]): boolean {
	return left.length === right.length && left.every((range, index) => range.from === right[index]!.from && range.to === right[index]!.to);
}

interface FlatMask {
	readonly from: number;
	readonly to: number;
	readonly fill: 'x' | ' ';
}
const EMPTY_FLAT_MASKS: readonly FlatMask[] = [];
// Keep a few screens of stream tokens ready so short scrolls reuse one parsed prefix.
const STREAM_PARSE_AHEAD = 8192;
const MATH_CONT_QUOTE_RE = /^[ \t]*(?:>[ \t]*)*/u;
const DETAILS_QUOTE_RE = /^(?:[ \t]*>[ \t]?)+/u;
const DETAILS_AFFECTING_SLICE_RE = /<|`{3}|~{3}|%%|<!--|-->|---/u;

function pushNonCrSegments(line: string, startCol: number, lineDocOffset: number, fill: 'x' | ' ', out: FlatMask[]): void {
	let segStart = startCol;
	for (let i = startCol; i < line.length; i++) {
		if (line.charCodeAt(i) === 13) {
			if (i > segStart) out.push({ from: lineDocOffset + segStart, to: lineDocOffset + i, fill });
			segStart = i + 1;
		}
	}
	if (line.length > segStart) out.push({ from: lineDocOffset + segStart, to: lineDocOffset + line.length, fill });
}

function normalizeLayeredFlatMasks(layered: readonly FlatMask[]): readonly FlatMask[] {
	if (!layered.length) return EMPTY_FLAT_MASKS;
	let strictlyDisjoint = true;
	for (let i = 1; i < layered.length; i++) {
		const prev = layered[i - 1]!, cur = layered[i]!;
		if (cur.from < prev.to || (cur.from === prev.to && cur.fill === prev.fill)) {
			strictlyDisjoint = false;
			break;
		}
	}
	if (strictlyDisjoint) return layered;

	// Later layers override earlier layers on overlap; collect boundary breakpoints.
	const points = new Set<number>();
	for (let i = 0; i < layered.length; i++) {
		const m = layered[i]!;
		if (m.from < m.to) { points.add(m.from); points.add(m.to); }
	}
	const sortedPts = [...points].sort((a, b) => a - b);
	const merged: FlatMask[] = [];
	for (let p = 0; p + 1 < sortedPts.length; p++) {
		const segFrom = sortedPts[p]!, segTo = sortedPts[p + 1]!;
		let fill: 'x' | ' ' | null = null;
		for (let i = layered.length - 1; i >= 0; i--) {
			const m = layered[i]!;
			if (m.from <= segFrom && segTo <= m.to) { fill = m.fill; break; }
		}
		if (fill !== null) {
			const last = merged[merged.length - 1];
			if (last && last.to === segFrom && last.fill === fill) {
				merged[merged.length - 1] = { from: last.from, to: segTo, fill };
			} else {
				merged.push({ from: segFrom, to: segTo, fill });
			}
		}
	}
	return merged.length ? merged : EMPTY_FLAT_MASKS;
}

function applyFlatMasks(raw: string, baseFrom: number, masks: readonly FlatMask[]): string {
	if (!raw.length || !masks.length) return raw;
	const baseTo = baseFrom + raw.length;
	let lo = 0, hi = masks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (masks[mid]!.to <= baseFrom) lo = mid + 1;
		else hi = mid;
	}
	if (lo >= masks.length || masks[lo]!.from >= baseTo) return raw;
	let out = '';
	let relCursor = 0;
	for (let i = lo; i < masks.length; i++) {
		const m = masks[i]!;
		if (m.from >= baseTo) break;
		const segFrom = Math.max(0, m.from - baseFrom);
		const segTo = Math.min(raw.length, m.to - baseFrom);
		if (segFrom > relCursor) out += raw.slice(relCursor, segFrom);
		out += m.fill.repeat(segTo - segFrom);
		relCursor = segTo;
	}
	if (relCursor < raw.length) out += raw.slice(relCursor);
	return out;
}

class MaskedTextInput implements Input {
	private cursorPos = 0;
	private chunkStart = 0;
	private chunkText = '';
	private readonly cursor;

	constructor(
		private readonly doc: Text,
		private readonly masks: readonly FlatMask[],
	) {
		this.cursor = doc.iter();
	}

	get length(): number {
		return this.doc.length;
	}

	get lineChunks(): boolean {
		return true;
	}

	chunk(pos: number): string {
		const raw = this.cursor.next(pos - this.cursorPos).value;
		this.chunkStart = pos;
		this.cursorPos = pos + raw.length;
		this.chunkText = applyFlatMasks(raw, pos, this.masks);
		return this.chunkText;
	}

	read(from: number, to: number): string {
		if (from >= this.chunkStart && to <= this.cursorPos) {
			return this.chunkText.slice(from - this.chunkStart, to - this.chunkStart);
		}
		return applyFlatMasks(this.doc.sliceString(from, to), from, this.masks);
	}
}

function buildFlatMasksForDoc(
	doc: Text,
	mathMasks: readonly PendingMathRange[],
	codeMasks: readonly CodeParserRange[],
	quoteMasks: readonly PendingMathRange[],
	hasDetails: boolean,
): readonly FlatMask[] {
	if (!mathMasks.length && !codeMasks.length && !quoteMasks.length && !hasDetails) return EMPTY_FLAT_MASKS;
	const layered: FlatMask[] = [];
	let maskTouchesDetailsSyntax = false;

	for (let i = 0; i < mathMasks.length; i++) {
		const mask = mathMasks[i]!;
		if (mask.from >= mask.to) continue;
		const slice = doc.sliceString(mask.from, mask.to);
		if (hasDetails && !maskTouchesDetailsSyntax && DETAILS_AFFECTING_SLICE_RE.test(slice)) {
			maskTouchesDetailsSyntax = true;
		}
		if (!slice.includes('\n') && !slice.includes('\r')) {
			layered.push({ from: mask.from, to: mask.to, fill: 'x' });
		} else {
			const lines = slice.split('\n');
			let offset = mask.from;
			for (let index = 0; index < lines.length; index++) {
				const line = lines[index]!;
				const prefixLen = index ? MATH_CONT_QUOTE_RE.exec(line)![0].length : 0;
				pushNonCrSegments(line, prefixLen, offset, 'x', layered);
				offset += line.length + 1;
			}
		}
	}

	for (let i = 0; i < codeMasks.length; i++) {
		const range = codeMasks[i]!;
		if (range.from >= range.to) continue;
		const slice = doc.sliceString(range.from, range.to);
		if (hasDetails && !maskTouchesDetailsSyntax && slice.includes('<')) maskTouchesDetailsSyntax = true;
		const fill = range.fill ?? 'x';
		if (!slice.includes('\n') && !slice.includes('\r')) {
			layered.push({ from: range.from, to: range.to, fill });
		} else {
			const lines = slice.split('\n');
			let offset = range.from;
			for (let index = 0; index < lines.length; index++) {
				const line = lines[index]!;
				pushNonCrSegments(line, 0, offset, fill, layered);
				offset += line.length + 1;
			}
		}
	}

	for (let i = 0; i < quoteMasks.length; i++) {
		const q = quoteMasks[i]!;
		if (q.from < q.to) layered.push({ from: q.from, to: q.to, fill: 'x' });
	}

	if (hasDetails) {
		let blocks: readonly DetailsContainer[];
		if (!maskTouchesDetailsSyntax) {
			blocks = detailsContainersInDoc(doc);
		} else {
			const preMasks = normalizeLayeredFlatMasks(layered);
			const preInput = new MaskedTextInput(doc, preMasks);
			blocks = detailsContainers(preInput.read(0, doc.length));
		}
		if (blocks.length) {
			const detailRanges = blocks.flatMap(b => [
				{ from: b.from, to: b.headerTo },
				{ from: b.closingFrom, to: b.to },
			]).sort((a, b) => a.from - b.from);
			for (let i = 0; i < detailRanges.length; i++) {
				const r = detailRanges[i]!;
				if (r.from >= r.to) continue;
				const slice = doc.sliceString(r.from, r.to);
				const lines = slice.split('\n');
				let offset = r.from;
				for (let index = 0; index < lines.length; index++) {
					const line = lines[index]!;
					const prefixLen = DETAILS_QUOTE_RE.exec(line)?.[0].length ?? 0;
					pushNonCrSegments(line, prefixLen, offset, ' ', layered);
					offset += line.length + 1;
				}
			}
		}
	}

	return normalizeLayeredFlatMasks(layered);
}

function diffFlatMasksInRange(
	oldMasks: readonly FlatMask[],
	newMasks: readonly FlatMask[],
	fragFrom: number,
	fragTo: number,
	offset: number,
): { from: number; to: number } | null {
	let i = 0, hiOld = oldMasks.length;
	while (i < hiOld) {
		const mid = (i + hiOld) >>> 1;
		if (oldMasks[mid]!.to - offset <= fragFrom) i = mid + 1;
		else hiOld = mid;
	}
	let j = 0, hiNew = newMasks.length;
	while (j < hiNew) {
		const mid = (j + hiNew) >>> 1;
		if (newMasks[mid]!.to <= fragFrom) j = mid + 1;
		else hiNew = mid;
	}

	let diffFrom = Infinity;
	let diffTo = -1;
	while (true) {
		const om = i < oldMasks.length ? oldMasks[i]! : null;
		const nm = j < newMasks.length ? newMasks[j]! : null;
		const oStart = om ? Math.max(fragFrom, om.from - offset) : Infinity;
		const oEnd = om ? Math.min(fragTo, om.to - offset) : Infinity;
		const nStart = nm ? Math.max(fragFrom, nm.from) : Infinity;
		const nEnd = nm ? Math.min(fragTo, nm.to) : Infinity;
		const oValid = om !== null && oStart < fragTo && oStart < oEnd;
		const nValid = nm !== null && nStart < fragTo && nStart < nEnd;
		if (!oValid && !nValid) break;
		if (oValid && nValid && oStart === nStart && oEnd === nEnd && om.fill === nm.fill) {
			i++;
			j++;
			continue;
		}
		if (oValid && (!nValid || oEnd <= nStart)) {
			if (oStart < diffFrom) diffFrom = oStart;
			if (oEnd > diffTo) diffTo = oEnd;
			i++;
		} else if (nValid && (!oValid || nEnd <= oStart)) {
			if (nStart < diffFrom) diffFrom = nStart;
			if (nEnd > diffTo) diffTo = nEnd;
			j++;
		} else {
			const minS = Math.min(oStart, nStart);
			const maxE = Math.max(oEnd, nEnd);
			if (minS < diffFrom) diffFrom = minS;
			if (maxE > diffTo) diffTo = maxE;
			if (oEnd <= nEnd) i++;
			if (nEnd <= oEnd) j++;
		}
	}
	return diffFrom < diffTo ? { from: diffFrom, to: diffTo } : null;
}

function trimFragmentForMaskedDiff(
	nativeFragment: TreeFragment,
	oldDoc: Text,
	oldMasks: readonly FlatMask[],
	newDoc: Text,
	newMasks: readonly FlatMask[],
): readonly TreeFragment[] {
	const fragFrom = nativeFragment.from, fragTo = nativeFragment.to, offset = nativeFragment.offset;
	let diffFrom = Infinity, diffTo = -1;

	if (oldDoc !== newDoc) {
		const oldStart = fragFrom + offset, oldEnd = fragTo + offset;
		if (oldStart < 0 || oldEnd > oldDoc.length || !oldDoc.slice(oldStart, oldEnd).eq(newDoc.slice(fragFrom, fragTo))) {
			const span = changedSpanFromDocs(oldDoc, newDoc);
			const textFrom = Math.max(fragFrom, span.from);
			const textTo = Math.min(fragTo, Math.max(span.newTo, span.oldTo - offset));
			if (textFrom < textTo) {
				diffFrom = textFrom;
				diffTo = textTo;
			} else {
				diffFrom = fragFrom;
				diffTo = fragTo;
			}
		}
	}

	const maskDiff = diffFlatMasksInRange(oldMasks, newMasks, fragFrom, fragTo, offset);
	if (maskDiff) {
		if (maskDiff.from < diffFrom) diffFrom = maskDiff.from;
		if (maskDiff.to > diffTo) diffTo = maskDiff.to;
	}

	if (diffFrom >= diffTo) return [nativeFragment];
	return TreeFragment.applyChanges([nativeFragment], [{ fromA: diffFrom, toA: diffTo, fromB: diffFrom, toB: diffTo }]);
}

interface ParserMath {
	state: EditorState;
	doc: Text;
	expressions: readonly MathExpression[];
	masks: readonly PendingMathRange[];
	code: CodeParserSource;
	quotes: readonly PendingMathRange[];
	hasDetails: boolean;
	flatMasks: readonly FlatMask[];
	fastEdit?: ProseEdit;
	fastCleanShift?: boolean;
}

function parserMath(state: EditorState, previous?: ParserMath): ParserMath {
	if (previous?.state === state) return previous;
	const doc = state.doc;
	const pending = state.facet(mathCandidatesActive) ? state.facet(pendingMath) : [];
	const expressions = acceptedParserMath(state, pending);
	const code = state.facet(codeParserSource);
	const quotes = state.facet(quoteDraftMasks);
	const hasDetails = state.facet(detailsParsingActive) && (docTokenMask(doc) & DOC_TOKEN_DETAILS) !== 0;
	const edit = state.field(mathProseEdit, false) ?? state.field(mathFastShift, false) ?? fastShiftForDoc(doc);

	// Check accepted ownership and non-overlapping flat masks (covering math, quoted code, quotes, AND <details> tags!).
	if (edit && previous && previous.doc === edit.before &&
		previous.hasDetails === hasDetails &&
		code.masks.length === previous.code.masks.length &&
		previous.code.masks.every((cm, i) => {
			const shift = cm.from >= edit.to ? edit.delta : 0;
			const next = code.masks[i]!;
			return (cm.to <= edit.from || cm.from >= edit.to) &&
				cm.from + shift === next.from && cm.to + shift === next.to && cm.fill === next.fill;
		}) &&
		quotes.length === previous.quotes.length &&
		previous.quotes.every((q, i) => {
			const shift = q.from >= edit.to ? edit.delta : 0;
			const next = quotes[i]!;
			return (q.to <= edit.from || q.from >= edit.to) &&
				q.from + shift === next.from && q.to + shift === next.to;
		}) &&
		edit.index === mathRangeIndex(state) && expressions.length === previous.expressions.length &&
		previous.expressions.every((item, i) => {
			const shift = item.from > edit.to ? edit.delta : 0;
			const next = expressions[i]!;
			return item.from + shift === next.from && item.to + shift === next.to && item.display === next.display;
		}) &&
		previous.masks.every(mask => mask.to <= edit.from || mask.from >= edit.to) &&
		previous.flatMasks.every(mask => mask.to <= edit.from || mask.from >= edit.to)) {
		const masks = !edit.delta ? previous.masks : previous.masks.map(mask =>
			mask.to <= edit.from ? mask : { from: mask.from + edit.delta, to: mask.to + edit.delta });
		const flatMasks = !edit.delta ? previous.flatMasks : previous.flatMasks.map(mask =>
			mask.to <= edit.from ? mask : { from: mask.from + edit.delta, to: mask.to + edit.delta, fill: mask.fill });
		return { state, doc, expressions, masks, code, quotes, hasDetails, flatMasks, fastEdit: edit, fastCleanShift: true };
	}
	const masks = mathParserMasks(state, pending, expressions);
	const flatMasks = buildFlatMasksForDoc(doc, masks, code.masks, quotes, hasDetails);
	return { state, doc, expressions, masks, code, quotes, hasDetails, flatMasks };
}

/** Obsidian's custom highlighter need not recognize standard Lezer math tags. */
function sourceMathStyles(view: EditorView): DecorationSet {
	if (view.state.facet(mathCandidatesActive)) return Decoration.none;
	const formulas = discoverMath(view.state);
	if (!formulas.length) return Decoration.none;
	const marks: Range<Decoration>[] = [];
	for (const math of formulas) {
		marks.push(Decoration.mark({ class: 'cm-math paraflow-owned-math-source' }).range(math.from, math.to));
		for (const [from, to] of [[math.from, math.contentFrom], [math.contentTo, math.to]] as const)
			marks.push(Decoration.mark({ class: 'cm-formatting cm-formatting-math' }).range(from, to));
	}
	return Decoration.set(marks, true);
}

/** Native syntax highlighting and block consumers share the accepted delimiter input. */
function sharedParser(): Extension {
	const compartment = new Compartment();
	const sourceStyles = ViewPlugin.fromClass(class {
		decorations: DecorationSet;
		constructor(view: EditorView) { this.decorations = sourceMathStyles(view); }
		update(update: ViewUpdate): void {
			const activeAfter = update.state.facet(mathCandidatesActive);
			if (activeAfter) {
				if (!update.startState.facet(mathCandidatesActive)) this.decorations = Decoration.none;
				return;
			}
			if (update.docChanged || update.startState.facet(mathCandidatesActive) !== activeAfter) {
				this.decorations = sourceMathStyles(update.view);
			}
		}
	}, { decorations: value => value.decorations });
	const plugin = ViewPlugin.fromClass(class {
		private disposed = false;
		private clearPrevious: (() => void) | null = null;
		constructor(readonly view: EditorView) {
			// CM finishes constructing all native plugins before it accepts configuration dispatches.
			queueMicrotask(() => { if (!this.disposed) this.install(); });
		}
		private install(): void {
			const native = this.view.state.facet(language);
			if (!native) return;
			let previous: (ParserMath & { details: boolean; language: Language }) | undefined;
			this.clearPrevious = () => { previous = undefined; };
			this.view.dispatch({ effects: compartment.reconfigure([
				baseMathLanguage.of(native),
				Prec.highest(language.computeN(['doc', pendingMath, acceptedMath, mathCandidatesActive, codeParserSource, quoteDraftMasks, detailsParsingActive], state => {
					// Only draft acceptance differs between editor modes; dollar grammar is shared.
					const math = parserMath(state, previous);
					const { expressions, masks, code, quotes } = math;
					const details = state.facet(detailsParsingActive);
					// Document transactions carry native fragments forward. A mode-only change
					// needs a new language because CM otherwise does not restart its parser.
					if (previous && previous.details === details && (previous.doc !== state.doc || (sameMasks(previous.quotes, quotes) && sameMasks(previous.code.masks, code.masks) && sameMasks(previous.code.opaque, code.opaque) && sameMasks(previous.masks, masks) && sameMasks(previous.expressions, expressions) &&
						previous.expressions.every((math, index) => math.display === expressions[index]!.display)))) {
						previous = { ...math, details, language: previous.language };
						return [previous.language];
					}
					const parser = new class extends Parser {
						private readonly nativeTrees = new WeakMap<Tree, {
							tree: Tree; doc: Text; flatMasks: readonly FlatMask[]; initialViewportTo: number;
						}>();
						createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
							const context = ParseContext.get();
							if (!context) {
								// Obsidian can parse a pending edit before the new editor state exists.
								// Only unchanged, unmasked native trees are valid for that raw input.
								const reusable = fragments.filter(({ tree }) => {
									const saved = this.nativeTrees.get(tree);
									return saved?.tree === tree && !saved.flatMasks.length;
								});
								return native.parser.startParse(input, reusable, ranges);
							}
							const parseState = context.state;
							const math = parserMath(parseState, previous);
							const { expressions, code, flatMasks, fastEdit, fastCleanShift } = math;
							const parseDoc = parseState.doc;
							const nativeTrees = this.nativeTrees;
							const fastNewEnd = fastEdit ? fastEdit.from + fastEdit.insert.length : -1;
							// Keep the original viewport boundary across a verified shift
							// after it. Structural edits start at the mapped edit viewport.
							let initialViewportTo = context.viewport.to;
							const nativeFragments = fragments.flatMap(fragment => {
								const saved = nativeTrees.get(fragment.tree);
								if (!saved) return [];
								const shifted = fastEdit && fastCleanShift && saved.doc === fastEdit.before;
								if (saved.doc === parseDoc || (shifted && fastEdit.from >= saved.initialViewportTo))
									initialViewportTo = saved.initialViewportTo;
								const nativeFragment = new TreeFragment(fragment.from, fragment.to, saved.tree, fragment.offset, fragment.openStart, fragment.openEnd);
								if (shifted && (fragment.to <= fastEdit.from || (fragment.from >= fastNewEnd && fragment.offset === -fastEdit.delta))) {
									return [nativeFragment];
								}
								return trimFragmentForMaskedDiff(nativeFragment, saved.doc, saved.flatMasks, parseDoc, flatMasks);
							});
							const viewport = context.viewport;
							let parsing: PartialParse;
							try {
								// A far viewport must not restart stream state inside a fence. Keep
								// saved context at construction; advance retains normal viewport/time limits.
								context.viewport = { from: Math.min(viewport.from, ranges[0]!.from), to: viewport.to };
								parsing = native.parser.startParse(new MaskedTextInput(parseDoc, flatMasks), nativeFragments, ranges);
							} finally {
								context.viewport = viewport;
							}
							return {
								advance() {
									const activeContext = ParseContext.get(), activeViewport = activeContext?.viewport;
									let tree: Tree | null;
									try {
										// Preserve CM's explicit limit, including when it asks for a prefix
										// past a smaller viewport. Buffer unbounded work only after
										// moving beyond the initial viewport.
										if (activeContext && activeViewport) {
											const to = parsing.stoppedAt ?? (activeViewport.from > initialViewportTo
												? Math.min(parseDoc.length, activeViewport.to + STREAM_PARSE_AHEAD)
												: activeViewport.to);
											if (to > activeViewport.to) activeContext.viewport = { from: activeViewport.from, to };
										}
										tree = parsing.advance();
									} finally {
										if (activeContext && activeViewport) activeContext.viewport = activeViewport;
									}
									if (!tree) return null;
									const projected = projectMathTree(tree, expressions.filter(math => math.to <= tree.length), code.opaque.filter(range => range.to <= tree.length));
									nativeTrees.set(projected, { tree, doc: parseDoc, flatMasks, initialViewportTo });
									return projected;
								},
								get parsedPos() { return parsing.parsedPos; },
								get stoppedAt() { return parsing.stoppedAt; },
								stopAt(pos: number) { parsing.stopAt(pos); },
							};
						}
					}();
					const adapted = new class extends Language { get allowsNesting(): boolean { return native.allowsNesting; } }(native.data, parser, [], native.name);
					previous = { ...math, details, language: adapted };
					return [adapted];
				})),
			]) });
		}
		destroy(): void { this.disposed = true; this.clearPrevious?.(); this.clearPrevious = null; }
	});
	return [mathProseEdit, mathFastShift, compartment.of([]), plugin, sourceStyles];
}


// Both independently enabled features install the same compartment and view plugin.
const shared = sharedParser();
export function createSharedMathParser(): Extension { return shared; }
