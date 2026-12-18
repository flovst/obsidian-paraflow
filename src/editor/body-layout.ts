import { Language, syntaxTreeAvailable } from '@codemirror/language';
import { StateField, type ChangeDesc, type EditorState, type Extension, type Range, type StateEffectType, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view';
import type { EnhancementSettings } from '../enhancement-settings.js';
import { discoverParagraphAuthority } from './paragraph/syntax.js';
import { getParagraphProjectionState } from './paragraph/projection.js';
import { standaloneMediaKind } from './paragraph/media.js';
import { createParagraphEndpointIndex, paragraphGapTags } from './paragraph/model.js';
import { blockBoundarySpacingActive } from './paragraph/boundary-spacing.js';
import { createBodyTabExtension, type BodyTabOptions } from './body-tabs.js';
import { codeBlocksIn } from './code-blocks/source-scan.js';
import { peekCachedCodeBlocks } from './code-blocks/model.js';
import { codeDraft } from './code-blocks/draft-state.js';
import { acceptedMath, type MathExpression } from './math/syntax.js';
import { pendingMathRanges } from './math/candidate-ranges.js';
import { emptyBodies } from './runtime/empty-body-state.js';
import { compositionEnded, compositionStarted } from './runtime/input-state.js';
import { isLineAttributesEffect } from './runtime/rendered-dom-ownership.js';
import { isSingleLineBlockStructureStable } from './runtime/source-markdown.js';
import { setEdgePointer, setVirtualTail } from './runtime/virtual-tail.js';
import { isNumberingIntentEffect } from './structured-list/numbering-intent.js';

export type BodyLayoutOptions = Pick<EnhancementSettings, 'paragraphIndent' | 'paragraphSpacingEm'> & Partial<BodyTabOptions>;

interface BodyLayoutFieldState {
	readonly complete: boolean;
	readonly options: BodyLayoutOptions;
	readonly decorations: DecorationSet;
	readonly listBoundaries: DecorationSet;
}

const FOOTNOTE_PREFIX = /^\s*\[\^/u;
const IMG_TAG = /<img\b/iu;
const LEADING_WS = /^[ \t]*/u;

function paragraphWindowHasMediaOrSpecialToken(doc: Text, lineNo: number): boolean {
	let lo = lineNo;
	while (lo > 1 && /\S/u.test(doc.line(lo - 1).text)) {
		lo--;
		if (lineNo - lo > 16) return true;
	}
	let hi = lineNo;
	while (hi < doc.lines && /\S/u.test(doc.line(hi + 1).text)) {
		hi++;
		if (hi - lo > 16) return true;
	}
	for (let ln = lo; ln <= hi; ln++) {
		const text = doc.line(ln).text;
		if (FOOTNOTE_PREFIX.test(text) || text.includes('![') || IMG_TAG.test(text)) {
			return true;
		}
	}
	return false;
}

function sameShiftedAcceptedMath(
	prev: readonly MathExpression[],
	next: readonly MathExpression[],
	changes: ChangeDesc,
): boolean {
	if (prev === next) return true;
	if (prev.length !== next.length) return false;
	for (let i = 0; i < prev.length; i++) {
		const a = prev[i]!, b = next[i]!;
		if (a.display !== b.display) return false;
		if (b.from !== changes.mapPos(a.from, 1) && b.from !== changes.mapPos(a.from, -1)) return false;
		if (b.to !== changes.mapPos(a.to, -1) && b.to !== changes.mapPos(a.to, 1)) return false;
	}
	return true;
}

function isSafeSingleLineBodyEdit(
	oldDoc: Text,
	newDoc: Text,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
	insertedLines: number,
): boolean {
	if (insertedLines > 1) return false;
	if (!isSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB)) return false;
	const oldLine = oldDoc.lineAt(fromA);
	const newLine = newDoc.lineAt(fromB);
	if (LEADING_WS.exec(oldLine.text)![0] !== LEADING_WS.exec(newLine.text)![0]) return false;
	return !paragraphWindowHasMediaOrSpecialToken(oldDoc, oldLine.number)
		&& !paragraphWindowHasMediaOrSpecialToken(newDoc, newLine.number);
}

function isInsideClosedTopLevelCodeBody(
	oldDoc: Text,
	newDoc: Text,
	fromA: number,
	toA: number,
	fromB: number,
	toB: number,
): boolean {
	const blocks = peekCachedCodeBlocks(oldDoc) ?? codeBlocksIn(oldDoc, false);
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.from <= fromA) lo = mid + 1;
		else hi = mid;
	}
	const block = lo > 0 ? blocks[lo - 1] : undefined;
	if (!block || block.indented || !block.closed || !block.lines.length) return false;
	if (fromA < block.lines[0]!.from || toA > block.lines[block.lines.length - 1]!.to) return false;
	if (oldDoc.lineAt(block.from).text.includes('>')) return false;
	const newEdited = newDoc.sliceString(newDoc.lineAt(fromB).from, newDoc.lineAt(toB).to);
	return !/`{3,}|~{3,}/u.test(newEdited);
}

const languageSetState = Reflect.get(Language, 'setState') as StateEffectType<unknown>;

function hasDisallowedBodyLayoutEffects(tr: Transaction): boolean {
	return tr.reconfigured || tr.effects.some(effect =>
		!effect.is(compositionStarted)
		&& !effect.is(compositionEnded)
		&& !effect.is(setVirtualTail)
		&& !effect.is(setEdgePointer)
		&& !isNumberingIntentEffect(effect)
		&& !isLineAttributesEffect(effect)
		&& !effect.is(languageSetState));
}

function sameAuthorityFacets(tr: Transaction): boolean {
	const prevProj = getParagraphProjectionState(tr.startState);
	const nextProj = getParagraphProjectionState(tr.state);
	if (prevProj !== null || nextProj !== null) {
		return prevProj?.authority === nextProj?.authority;
	}
	return pendingMathRanges(tr.startState) === pendingMathRanges(tr.state)
		&& tr.startState.facet(acceptedMath) === tr.state.facet(acceptedMath)
		&& tr.startState.facet(codeDraft) === tr.state.facet(codeDraft)
		&& emptyBodies(tr.startState) === emptyBodies(tr.state);
}

function canFastMapBodyLayout(tr: Transaction): boolean {
	if (tr.startState.facet(codeDraft) !== null
		|| tr.state.facet(codeDraft) !== null
		|| pendingMathRanges(tr.startState).length > 0
		|| pendingMathRanges(tr.state).length > 0
		|| emptyBodies(tr.startState).length > 0
		|| emptyBodies(tr.state).length > 0
		|| !sameShiftedAcceptedMath(tr.startState.facet(acceptedMath), tr.state.facet(acceptedMath), tr.changes)) {
		return false;
	}
	const prevProj = getParagraphProjectionState(tr.startState);
	const nextProj = getParagraphProjectionState(tr.state);
	if (prevProj !== null || nextProj !== null) {
		if (!prevProj?.authority.complete || !nextProj?.authority.complete) return false;
		if (prevProj.authority.blocks.length !== nextProj.authority.blocks.length
			|| prevProj.authority.paragraphs.length !== nextProj.authority.paragraphs.length) {
			return false;
		}
	}
	const oldDoc = tr.startState.doc, newDoc = tr.newDoc;
	let safe = true;
	tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (!safe) return;
		if (toA - fromA > 512 || toB - fromB > 512) {
			safe = false;
			return;
		}
		if (isSafeSingleLineBodyEdit(oldDoc, newDoc, fromA, toA, fromB, toB, inserted.lines)) return;
		if (isInsideClosedTopLevelCodeBody(oldDoc, newDoc, fromA, toA, fromB, toB)) return;
		safe = false;
	});
	return safe;
}

export function createBodyLayoutExtension(
	isActive: (view: EditorView) => boolean,
	getOptions: () => BodyLayoutOptions,
): Extension {
	function build(state: EditorState): BodyLayoutFieldState {
		const options = { ...getOptions() };
		if (!syntaxTreeAvailable(state, state.doc.length)) {
			return {
				complete: false,
				options,
				decorations: Decoration.none,
				listBoundaries: Decoration.none,
			};
		}
		const projection = getParagraphProjectionState(state);
		const authority = projection?.authority.complete ? projection.authority : discoverParagraphAuthority(state);
		const decorations: Range<Decoration>[] = [];
		const listBoundaries: Range<Decoration>[] = [];
		if (authority.complete) {
			for (let index = 1; index < authority.blocks.length; index += 1) {
				const before = authority.blocks[index - 1]!;
				const after = authority.blocks[index]!;
				if (before.kind !== 'list-item' || after.kind === 'list-item' || state.sliceDoc(before.to, after.from) !== '\n') continue;
				const followingGap = after.kind === 'paragraph' && options.paragraphSpacingEm !== null
					? `${options.paragraphSpacingEm}em` : 'var(--paraflow-block-gap, .8em)';
				listBoundaries.push(Decoration.line({ class: 'paraflow-list-block-boundary', attributes: {
					style: `padding-block-end:calc(var(--paraflow-list-row-padding, .3em) + max(var(--paraflow-block-gap, .8em), ${followingGap}))!important`,
				} }).range(state.doc.lineAt(before.to).from));
			}
			const paragraphs = authority.paragraphs.filter(p => {
				const source = state.sliceDoc(p.from, p.to);
				return !/^\s*\[\^[^\]]+\]:/u.test(source) && standaloneMediaKind(source) === null;
			});
			for (const paragraph of paragraphs) {
				decorations.push(Decoration.line({class: 'paraflow-body-paragraph' + (options.paragraphIndent ? ' paraflow-body-indent' : '')}).range(state.doc.lineAt(paragraph.from).from));
			}
			// Anchor an empty mark decoration across any trailing characters after a mid-line display-math close (e.g. "$$  ")
			// so CodeMirror's DocView rebuilds the split tail LineView instead of reusing stale paragraph LineView attributes.
			for (const math of state.facet(acceptedMath)) {
				if (math.display) {
					const closeLine = state.doc.lineAt(math.to);
					if (math.to > closeLine.from && math.to < closeLine.to) {
						decorations.push(Decoration.mark({}).range(math.to, closeLine.to));
					}
				}
			}
			if (options.paragraphSpacingEm !== null) {
				const endpoints = createParagraphEndpointIndex(authority.blocks);
				for (const run of authority.runs) {
					const tags = paragraphGapTags(authority.blocks, run, endpoints);
					const spacing=`${options.paragraphSpacingEm}em`;
					for(const row of run.rows.filter(row=>row.kind==='gap-head')) {
						const neighbors = tags(row.at), before = neighbors.before === 'p', after = neighbors.after === 'p';
						if (!before && !after) continue;
						// Override only the ordinary paragraph's side of this gap.
						const height=before && after ? spacing : 'max(0px,calc(max(var(--paraflow-gap-before,var(--paraflow-block-gap,0.8em)),var(--paraflow-gap-after,var(--paraflow-block-gap,0.8em))) - var(--paraflow-occupied-gap,0px)))';
						const style=`${before ? `--paraflow-gap-before:${spacing};` : ''}${after ? `--paraflow-gap-after:${spacing};` : ''}min-height:${height}!important;line-height:${height}!important`;
						decorations.push(Decoration.line({class:'paraflow-body-gap',attributes:{style,'data-paraflow-before':neighbors.before,'data-paraflow-after':neighbors.after}}).range(row.at));
					}
				}
			}
		}
		return {complete: authority.complete, options, decorations: Decoration.set(decorations,true), listBoundaries: Decoration.set(listBoundaries,true)};
	}
	const field=StateField.define<BodyLayoutFieldState>({create:build,update(value,tr) {
		const next=getOptions();
		const sameOptions = next.paragraphIndent === value.options.paragraphIndent && next.paragraphSpacingEm === value.options.paragraphSpacingEm;
		if (!tr.reconfigured && sameOptions) {
			if (!tr.docChanged) {
				if (value.complete) {
					if (sameAuthorityFacets(tr)) return value;
				} else if (!syntaxTreeAvailable(tr.state, tr.state.doc.length)) {
					return value;
				}
			} else if (!hasDisallowedBodyLayoutEffects(tr)) {
				if (value.complete) {
					if (canFastMapBodyLayout(tr)) {
						return {
							complete: true,
							options: value.options,
							decorations: value.decorations === Decoration.none ? Decoration.none : value.decorations.map(tr.changes),
							listBoundaries: value.listBoundaries === Decoration.none ? Decoration.none : value.listBoundaries.map(tr.changes),
						};
					}
				} else if (!syntaxTreeAvailable(tr.state, tr.state.doc.length)) {
					return value;
				}
			}
		}
		return build(tr.state);
	}});
	return [createBodyTabExtension(isActive, () => ({bodyTabMode:getOptions().bodyTabMode ?? 'fixed',bodyTabSize:getOptions().bodyTabSize ?? 8})), field, EditorView.decorations.of(view=>isActive(view) ? view.state.field(field).decorations : Decoration.none),
		// Body layout remains independent; the paragraph module takes boundary ownership when active.
		EditorView.decorations.of(view => isActive(view) && !view.state.facet(blockBoundarySpacingActive)
			? view.state.field(field).listBoundaries : Decoration.none),
		EditorView.editorAttributes.of((view): Record<string, string> => {
			const spacing = view.state.field(field).options.paragraphSpacingEm;
			return isActive(view) && spacing !== null ? { style: `--paraflow-body-paragraph-gap:${spacing}em` } : {};
		}),
		ViewPlugin.define(view=>{
			const initial=isActive(view); let destroyed=false;
			queueMicrotask(()=>{if(!destroyed && initial!==isActive(view))view.dispatch({});});
			return {destroy(){destroyed=true;}};
		})];
}
