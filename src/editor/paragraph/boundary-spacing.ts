import { createDetachedEl } from '../../dom';
import { Facet, Prec, StateField, type EditorState, type Extension, type Range, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { paragraphBoundaryTag, type TopLevelBlockBoundary } from './model.js';
import { isSingleLineBlockStructureStable } from '../runtime/source-markdown.js';
import { requireParagraphProjectionState, type ParagraphProjectionState } from './projection.js';
import { getStructuredListBlankRuns, getStructuredListProjectionState, getStructuredListSelectionTransparentRanges, structuredListProjectionField, type StructuredListProjectionState } from '../structured-list/projection.js';

export const blockBoundarySpacingActive = Facet.define<boolean, boolean>({ combine: values => values.some(Boolean) });

function listTrailingGapEnds(state: EditorState): Set<number> {
	const ends = new Set<number>();
	if (getStructuredListSelectionTransparentRanges(state).length === 0) return ends;
	for (const run of getStructuredListBlankRuns(state)) {
		let afterBody = 0;
		for (let i = 0; i < run.rows.length; i++) if (run.rows[i]!.kind === 'editable') afterBody = i + 1;
		if (run.rows.slice(afterBody).some(row => row.kind === 'gap-head')) ends.add(run.range.to);
	}
	return ends;
}

class BlockBoundaryGap extends WidgetType {
	constructor(readonly before: string, readonly after: string) { super(); }
	eq(other: BlockBoundaryGap): boolean { return this.before === other.before && this.after === other.after; }
	toDOM(view: EditorView): HTMLElement {
		const gap = createDetachedEl(view.dom.ownerDocument, 'div');
		gap.className = 'paraflow-block-boundary-gap';
		gap.dataset.paraflowBefore = this.before;
		gap.dataset.paraflowAfter = this.after;
		gap.setAttribute('aria-hidden', 'true');
		return gap;
	}
	ignoreEvent(): boolean { return false; }
}

function build(state: EditorState, projection: ParagraphProjectionState): DecorationSet {
	const ranges: Range<Decoration>[] = [];
	const blocks = projection.authority.blocks;
	const listGapEnds = listTrailingGapEnds(state);
	for (let index = 1; index < blocks.length; index += 1) {
		const before = blocks[index - 1]!;
		const after = blocks[index]!;
		// Sibling items share list rhythm. Actual blank runs already have a gap owner.
		if (before.kind === 'list-item' && after.kind === 'list-item') continue;
		if (after.from - before.to !== 1) continue;
		if (listGapEnds.has(after.from)) continue;
		if (state.sliceDoc(before.to, after.from) !== '\n') continue;
		ranges.push(Decoration.widget({
			block: true, side: -1,
			widget: new BlockBoundaryGap(paragraphBoundaryTag(before), paragraphBoundaryTag(after)),
		}).range(after.from));
	}
	const last = blocks.at(-1);
	const trailing = projection.authority.runs.find(run => run.kind === 'trailing' && run.to - run.from === 1);
	if (last && trailing && last.to === trailing.from && last.kind !== 'paragraph') {
		ranges.push(Decoration.widget({ block: true, side: -1,
			widget: new BlockBoundaryGap(paragraphBoundaryTag(last), 'p'),
		}).range(trailing.to));
	}
	return Decoration.set(ranges, true);
}

function isNonBlankSingleLineEdit(tr: Transaction): boolean {
	let safe = true;
	let oldLineFrom = -1, newLineFrom = -1;
	let minFromA = Infinity, maxToA = -1, minFromB = Infinity, maxToB = -1;
	tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		if (!safe) return;
		const oldLine = tr.startState.doc.lineAt(fromA);
		const newLine = tr.newDoc.lineAt(fromB);
		if (toA > oldLine.to || toB > newLine.to) { safe = false; return; }
		if (oldLineFrom === -1) {
			oldLineFrom = oldLine.from;
			newLineFrom = newLine.from;
		} else if (oldLine.from !== oldLineFrom || newLine.from !== newLineFrom) {
			safe = false; return;
		}
		if (oldLine.text.trim().length === 0 || newLine.text.trim().length === 0) { safe = false; return; }
		const oldSlice = fromA < toA ? tr.startState.doc.sliceString(fromA, toA) : '';
		const newSlice = fromB < toB ? tr.newDoc.sliceString(fromB, toB) : '';
		if (oldSlice.includes('\n') || newSlice.includes('\n')) { safe = false; return; }
		if (fromA < minFromA) minFromA = fromA;
		if (toA > maxToA) maxToA = toA;
		if (fromB < minFromB) minFromB = fromB;
		if (toB > maxToB) maxToB = toB;
	});
	if (!safe || minFromA > maxToA) return safe;
	return isSingleLineBlockStructureStable(tr.startState.doc, tr.newDoc, minFromA, maxToA, minFromB, maxToB);
}

function sameBlockBoundary(a: TopLevelBlockBoundary, b: TopLevelBlockBoundary): boolean {
	return a.from === b.from && a.to === b.to && a.kind === b.kind && a.headingLevel === b.headingLevel;
}

function tryExtendBoundaryDecorationsOnParseGrowth(
	state: EditorState,
	oldProjection: ParagraphProjectionState,
	newProjection: ParagraphProjectionState,
	oldDecorations: DecorationSet,
): DecorationSet | null {
	const oldBlocks = oldProjection.authority.blocks;
	const newBlocks = newProjection.authority.blocks;
	if (oldProjection.authority.complete || newBlocks.length < oldBlocks.length) return null;
	for (let i = 0; i < oldBlocks.length; i++) {
		if (!sameBlockBoundary(oldBlocks[i]!, newBlocks[i]!)) return null;
	}
	const startIdx = Math.max(1, oldBlocks.length);
	const filterFrom = oldBlocks.length > 0 ? oldBlocks[oldBlocks.length - 1]!.to : 0;
	const add: Range<Decoration>[] = [];
	const listGapEnds = listTrailingGapEnds(state);
	for (let index = startIdx; index < newBlocks.length; index++) {
		const before = newBlocks[index - 1]!, after = newBlocks[index]!;
		if (before.kind === 'list-item' && after.kind === 'list-item') continue;
		if (after.from - before.to !== 1 || listGapEnds.has(after.from)) continue;
		if (state.sliceDoc(before.to, after.from) !== '\n') continue;
		add.push(Decoration.widget({
			block: true, side: -1,
			widget: new BlockBoundaryGap(paragraphBoundaryTag(before), paragraphBoundaryTag(after)),
		}).range(after.from));
	}
	const last = newBlocks.at(-1);
	const trailing = newProjection.authority.runs.find(run => run.kind === 'trailing' && run.to - run.from === 1);
	if (last && trailing && last.to === trailing.from && last.kind !== 'paragraph') {
		add.push(Decoration.widget({ block: true, side: -1,
			widget: new BlockBoundaryGap(paragraphBoundaryTag(last), 'p'),
		}).range(trailing.to));
	}
	return oldDecorations.update({
		filterFrom,
		filter: (from) => from < filterFrom,
		add,
		sort: true,
	});
}

function isUnparsedSuffixOnlyChange(tr: Transaction, maxConfirmedTo: number): boolean {
	let afterConfirmed = true;
	tr.changes.iterChangedRanges((fromA) => {
		if (fromA <= maxConfirmedTo) afterConfirmed = false;
	});
	return afterConfirmed;
}

function canMapBoundaryDecorations(
	tr: Transaction,
	oldProjection: ParagraphProjectionState,
	newProjection: ParagraphProjectionState,
): boolean {
	if (oldProjection.authority === newProjection.authority &&
		!newProjection.authority.complete &&
		isNonBlankSingleLineEdit(tr) &&
		isUnparsedSuffixOnlyChange(tr, oldProjection.authority.blocks.at(-1)?.to ?? 0)) {
		return true;
	}
	const oldBlocks = oldProjection.authority.blocks;
	const newBlocks = newProjection.authority.blocks;
	if (oldBlocks.length !== newBlocks.length) return false;
	if (!isNonBlankSingleLineEdit(tr)) {
		const oldEnds = listTrailingGapEnds(tr.startState);
		const newEnds = listTrailingGapEnds(tr.state);
		if (oldEnds.size !== newEnds.size || [...oldEnds].some(end => !newEnds.has(end))) return false;
	}
	// Verify every changed span stayed inside an existing block whose boundary tag and adjacency did not change.
	let safe = true;
	tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
		if (!safe) return;
		let low = 0, high = oldBlocks.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (oldBlocks[mid]!.to < fromA) low = mid + 1;
			else high = mid;
		}
		const oldBlock = oldBlocks[low];
		const newBlock = newBlocks[low];
		if (!oldBlock || !newBlock) { safe = false; return; }
		if (fromA < oldBlock.from || toA > oldBlock.to || fromB < newBlock.from || toB > newBlock.to) {
			safe = false;
			return;
		}
		if (oldBlock.kind !== newBlock.kind || oldBlock.headingLevel !== newBlock.headingLevel) {
			safe = false;
			return;
		}
		if (low > 0 && (oldBlock.from - oldBlocks[low - 1]!.to === 1) !== (newBlock.from - newBlocks[low - 1]!.to === 1)) {
			safe = false;
			return;
		}
		if (low + 1 < oldBlocks.length && (oldBlocks[low + 1]!.from - oldBlock.to === 1) !== (newBlocks[low + 1]!.from - newBlock.to === 1)) {
			safe = false;
		}
	});
	if (!safe) return false;
	const oldLast = oldBlocks.at(-1);
	const newLast = newBlocks.at(-1);
	const oldTrail = oldProjection.authority.runs.at(-1);
	const newTrail = newProjection.authority.runs.at(-1);
	const hadTrailGap = Boolean(oldLast && oldTrail?.kind === 'trailing' && oldTrail.to - oldTrail.from === 1 && oldLast.to === oldTrail.from && oldLast.kind !== 'paragraph');
	const hasTrailGap = Boolean(newLast && newTrail?.kind === 'trailing' && newTrail.to - newTrail.from === 1 && newLast.to === newTrail.from && newLast.kind !== 'paragraph');
	return hadTrailGap === hasTrailGap;
}

/** Direct field decorations keep the gap outside host replacement widgets. */
export function createBlockBoundarySpacing(isActive: (state: EditorState) => boolean): Extension {
	const field = StateField.define<{
		projection: ParagraphProjectionState;
		listProjection: StructuredListProjectionState | null | undefined;
		active: boolean;
		decorations: DecorationSet;
	}>({
		create(state) {
			const projection = requireParagraphProjectionState(state);
			const active = isActive(state);
			const listProjection = active ? getStructuredListProjectionState(state) : undefined;
			return { projection, listProjection, active, decorations: active ? build(state, projection) : Decoration.none };
		},
		update(value, tr) {
			const projection = requireParagraphProjectionState(tr.state);
			const active = isActive(tr.state);
			if (!tr.docChanged) {
				if (projection === value.projection && active === value.active) {
					if (value.listProjection === undefined) {
						if (tr.startState.field(structuredListProjectionField, false) === tr.state.field(structuredListProjectionField, false)) {
							return value;
						}
					} else if (getStructuredListProjectionState(tr.state) === value.listProjection) {
						return value;
					}
				}
				const listProjection = active ? getStructuredListProjectionState(tr.state) : undefined;
				const extended = active && value.active && !tr.reconfigured
					? tryExtendBoundaryDecorationsOnParseGrowth(tr.state, value.projection, projection, value.decorations)
					: null;
				return {
					projection,
					listProjection,
					active,
					decorations: active ? (extended ?? build(tr.state, projection)) : Decoration.none,
				};
			}
			if (!active) {
				return { projection, listProjection: undefined, active, decorations: Decoration.none };
			}
			if (value.active && canMapBoundaryDecorations(tr, value.projection, projection)) {
				return { projection, listProjection: undefined, active, decorations: value.decorations.map(tr.changes) };
			}
			const listProjection = getStructuredListProjectionState(tr.state);
			return {
				projection, listProjection, active, decorations: build(tr.state, projection),
			};
		},
		provide: value => [EditorView.decorations.from(value, state => state.decorations),
			blockBoundarySpacingActive.from(value, state => state.active)],
	});
	return Prec.highest(field);
}
