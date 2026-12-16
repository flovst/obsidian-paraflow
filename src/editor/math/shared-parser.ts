import { Language, language, ParseContext } from '@codemirror/language';
import { Compartment, Prec, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';
import { Parser, TreeFragment, type Input, type PartialParse, type Tree } from '@lezer/common';
import { mathCandidatesActive, pendingMath, type PendingMathRange } from './candidate-ranges.js';
import { maskMathSource } from './source-mask.js';
import { baseMathLanguage, mathParserMasks, acceptedParserMath, projectMathTree } from './semantic-tree.js';
import { codeParserSource, maskCodeSource, type CodeParserSource } from '../code-blocks/parser-source.js';
import { quoteDraftMasks, maskQuoteDraftSource } from '../callout/quote-draft.js';
import { acceptedMath, discoverMath, mathProseEdit, mathRangeIndex, type MathExpression } from './syntax.js';
import { detailsMarkdownSource } from '../rendered-blocks/details-source.js';
import { detailsParsingActive } from '../rendered-blocks/details-state.js';

function sameMasks(left: readonly PendingMathRange[], right: readonly PendingMathRange[]): boolean {
	return left.length === right.length && left.every((range, index) => range.from === right[index]!.from && range.to === right[index]!.to);
}

interface ParserMath {
	state: EditorState;
	expressions: readonly MathExpression[];
	masks: readonly PendingMathRange[];
	source?: string;
}

function parserMath(state: EditorState, previous?: ParserMath): ParserMath {
	if (previous?.state === state) return previous;
	const pending = state.facet(mathCandidatesActive) ? state.facet(pendingMath) : [];
	const expressions = acceptedParserMath(state, pending);
	const edit = state.field(mathProseEdit);
	// Check accepted ownership again. Confirming a draft can change masks far from the edit.
	if (edit && previous && previous.state.doc === edit.before &&
		edit.index === mathRangeIndex(state) && expressions.length === previous.expressions.length &&
		previous.expressions.every((item, i) => {
			const shift = item.from > edit.to ? edit.delta : 0;
			const next = expressions[i]!;
			return item.from + shift === next.from && item.to + shift === next.to && item.display === next.display;
		}) && previous.masks.every(mask => mask.to <= edit.from || mask.from >= edit.to)) {
		const masks = !edit.delta ? previous.masks : previous.masks.map(mask =>
			mask.to <= edit.from ? mask : { from: mask.from + edit.delta, to: mask.to + edit.delta });
		const source = previous.source === undefined ? undefined :
			previous.source.slice(0, edit.from) + edit.insert + previous.source.slice(edit.to);
		return { state, expressions, masks, source };
	}
	return { state, expressions, masks: mathParserMasks(state, pending, expressions) };
}

/** Obsidian's custom highlighter need not recognize standard Lezer math tags. */
function sourceMathStyles(view: EditorView): DecorationSet {
	if (view.state.facet(mathCandidatesActive)) return Decoration.none;
	const marks: Range<Decoration>[] = [];
	for (const math of discoverMath(view.state)) {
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
			if (update.docChanged || update.startState.facet(mathCandidatesActive) !== update.state.facet(mathCandidatesActive)) this.decorations = sourceMathStyles(update.view);
		}
	}, { decorations: value => value.decorations });
	const plugin = ViewPlugin.fromClass(class {
		private disposed = false;
		constructor(readonly view: EditorView) {
			// CM finishes constructing all native plugins before it accepts configuration dispatches.
			queueMicrotask(() => { if (!this.disposed) this.install(); });
		}
		private install(): void {
			const native = this.view.state.facet(language);
			if (!native) return;
			let previous: ParserMath & { code: CodeParserSource; quotes: readonly PendingMathRange[]; details: boolean; language: Language } | undefined;
			this.view.dispatch({ effects: compartment.reconfigure([
				baseMathLanguage.of(native),
				Prec.highest(language.computeN(['doc', pendingMath, acceptedMath, mathCandidatesActive, codeParserSource, quoteDraftMasks, detailsParsingActive], state => {
					// Only draft acceptance differs between editor modes; dollar grammar is shared.
					const math = parserMath(state, previous);
					const { expressions, masks } = math, code = state.facet(codeParserSource), quotes = state.facet(quoteDraftMasks);
					const details = state.facet(detailsParsingActive);
					// Document transactions carry native fragments forward. A mode-only change
					// needs a new language because CM otherwise does not restart its parser.
					if (previous && previous.details === details && (previous.state.doc !== state.doc || (sameMasks(previous.quotes, quotes) && sameMasks(previous.code.masks, code.masks) && sameMasks(previous.code.opaque, code.opaque) && sameMasks(previous.masks, masks) && sameMasks(previous.expressions, expressions) &&
						previous.expressions.every((math, index) => math.display === expressions[index]!.display)))) {
						previous = { ...math, code, quotes, details, language: previous.language };
						return [previous.language];
					}
					const parser = new class extends Parser {
						private readonly nativeTrees = new WeakMap<Tree, { tree: Tree; source: string }>();
						createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
							const context = ParseContext.get();
							if (!context) throw new Error('Shared editor parser requires a ParseContext');
							const parseState = context.state;
							const math = parserMath(parseState, previous);
							const { expressions, masks } = math;
							const code = parseState.facet(codeParserSource), quotes = parseState.facet(quoteDraftMasks);
							const masked = math.source ??= maskMathSource(input.read(0, input.length), masks);
							const normalized = maskQuoteDraftSource(maskCodeSource(masked, code.masks), quotes);
							const source = parseState.facet(detailsParsingActive) ? detailsMarkdownSource(normalized) : normalized;
							const nativeTrees = this.nativeTrees;
							const nativeFragments = fragments.flatMap(fragment => {
								const saved = nativeTrees.get(fragment.tree);
								if (!saved) return [];
								const nativeFragment = new TreeFragment(fragment.from, fragment.to, saved.tree, fragment.offset, fragment.openStart, fragment.openEnd);
								// Acceptance can change masked bytes outside the literal document edit.
								let from = fragment.from, to = fragment.to;
								if (source.slice(from, to) === saved.source.slice(from + fragment.offset, to + fragment.offset)) return [nativeFragment];
								while (from < to && source.charCodeAt(from) === saved.source.charCodeAt(from + fragment.offset)) from++;
								while (to > from && source.charCodeAt(to - 1) === saved.source.charCodeAt(to - 1 + fragment.offset)) to--;
								return from === to ? [nativeFragment] : TreeFragment.applyChanges([nativeFragment], [{ fromA: from, toA: to, fromB: from, toB: to }]);
							});
							const viewport = context.viewport;
							let parsing: PartialParse;
							try {
								// A far viewport must not restart stream state inside a fence. Keep
								// saved context at construction; advance retains normal viewport/time limits.
								if (context && viewport) context.viewport = { from: Math.min(viewport.from, ranges[0]!.from), to: viewport.to };
								parsing = native.parser.startParse({ length: input.length, lineChunks: false,
									chunk: pos => source.slice(pos), read: (start, end) => source.slice(start, end) }, nativeFragments, ranges);
							} finally {
								if (context && viewport) context.viewport = viewport;
							}
							return {
								advance() {
									const activeContext = ParseContext.get(), activeViewport = activeContext?.viewport;
									let tree: Tree | null;
									try {
										// CM may request the previous parsed prefix beyond a smaller viewport.
										if (activeContext && activeViewport && parsing.stoppedAt !== null)
											activeContext.viewport = { from: activeViewport.from, to: Math.max(activeViewport.to, parsing.stoppedAt) };
										tree = parsing.advance();
									} finally {
										if (activeContext && activeViewport) activeContext.viewport = activeViewport;
									}
									if (!tree) return null;
									const projected = projectMathTree(tree, expressions.filter(math => math.to <= tree.length), code.opaque.filter(range => range.to <= tree.length));
									nativeTrees.set(projected, { tree, source });
									return projected;
								},
								get parsedPos() { return parsing.parsedPos; },
								get stoppedAt() { return parsing.stoppedAt; },
								stopAt(pos: number) { parsing.stopAt(pos); },
							};
						}
					}();
					const adapted = new class extends Language { get allowsNesting(): boolean { return native.allowsNesting; } }(native.data, parser, [], native.name);
					previous = { ...math, code, quotes, details, language: adapted };
					return [adapted];
				})),
			]) });
		}
		destroy(): void { this.disposed = true; }
	});
	return [mathProseEdit, compartment.of([]), plugin, sourceStyles];
}


// Both independently enabled features install the same compartment and view plugin.
const shared = sharedParser();
export function createSharedMathParser(): Extension { return shared; }
