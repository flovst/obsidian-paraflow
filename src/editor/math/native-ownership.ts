import { language, syntaxTree } from '@codemirror/language';
import type { EditorState, Text } from '@codemirror/state';
import type { Decoration } from '@codemirror/view';
import { contentSyntaxTree } from '../callout/projection.js';
import { codeDraft } from '../code-blocks/draft-state.js';
import { discoverCodeBlocks } from '../code-blocks/model.js';
import { isNativeReplacement } from '../runtime/native-decoration-ownership.js';
import { DOC_TOKEN_DOLLAR_DRAFT, docTokenMask, forEachDocTokenChunk } from '../runtime/source-markdown.js';
import { mathCandidatesActive, pendingMathRanges } from './candidate-ranges.js';
import { acceptedMath, discoverMath, fastShiftForDoc, type MathExpression } from './syntax.js';
import { createRangeQuery } from './range-query.js';

type Range = { from: number; to: number };
type NativeFilter = (from: number, to: number, decoration: Decoration) => boolean;
interface Analysis {
	readonly drafts: readonly Range[];
	readonly hasUnownedCandidates: boolean;
	readonly owners: readonly Range[];
	readonly filter: NativeFilter;
}

const EMPTY_DRAFTS: readonly Range[] = [];
const DRAFT_LINE_RE = /(?:^|\n)([ \t>]*)(\$+)(?=\n|$)/gu;

function dependencies(state: EditorState) {
	return { tree: syntaxTree(state), language: state.facet(language), pending: pendingMathRanges(state),
		accepted: state.facet(acceptedMath), codeDraft: state.facet(codeDraft) };
}

const analyses = new WeakMap<Text, ReturnType<typeof dependencies> & { analysis: Analysis }>();

function mathDraftContext(state: EditorState, from: number, to: number): boolean {
	let opaque = false;
	for (const tree of [syntaxTree(state), contentSyntaxTree(state)]) tree.iterate({ from, to, enter(node) {
		if (node.from >= to || node.to <= from) return;
		if (/(?:InlineCode|FencedCode|CodeBlock|HTMLBlock|HTMLTag|CalloutNativeMetadata|(?:^|[ _-])(?:comment|frontmatter|yaml)(?:$|[ _-]))/iu.test(node.name) ||
			/CalloutNative/u.test(node.name) && state.sliceDoc(node.from, node.from + 2) === '%%') opaque = true;
	} });
	return !opaque;
}

function discoverDrafts(
	state: EditorState,
	expressions: readonly MathExpression[],
): { readonly drafts: readonly Range[]; readonly hasUnownedCandidates: boolean } {
	if ((docTokenMask(state.doc) & DOC_TOKEN_DOLLAR_DRAFT) === 0) {
		return { drafts: EMPTY_DRAFTS, hasUnownedCandidates: false };
	}
	const drafts: Range[] = [];
	let hasUnownedCandidates = false;
	const owned = createRangeQuery(expressions);
	let code: ReturnType<typeof createRangeQuery> | undefined;
	// Only visit Text leaf chunks containing at least one dollar-only line.
	forEachDocTokenChunk(state.doc, DOC_TOKEN_DOLLAR_DRAFT, (chunk, chunkFrom) => {
		DRAFT_LINE_RE.lastIndex = 0;
		for (let match = DRAFT_LINE_RE.exec(chunk); match; match = DRAFT_LINE_RE.exec(chunk)) {
			const to = chunkFrom + match.index + match[0].length;
			const from = to - match[2]!.length;
			const start = from - match[1]!.length;
			if (owned.overlapsClosed(start, to)) continue;
			hasUnownedCandidates = true;
			if (!mathDraftContext(state, from, to) ||
				(code ??= createRangeQuery(discoverCodeBlocks(state))).overlapsClosed(start, to)) continue;
			drafts.push({ from, to });
		}
	});
	return { drafts: drafts.length ? drafts : EMPTY_DRAFTS, hasUnownedCandidates };
}

function buildFilter(owners: readonly Range[]): NativeFilter {
	if (!owners.length) return () => false;
	const owned = createRangeQuery(owners);
	return (from, to, decoration) => {
		const spec = decoration.spec as { block?: boolean; widget?: { math?: unknown; block?: boolean } };
		const displayWidget = spec.widget?.block === true && typeof spec.widget.math === 'string';
		if (!spec.block && !displayWidget) return false;
		return isNativeReplacement(decoration) && from < to && owned.containsPoint(from) ||
			!!spec.widget && from === to && owned.containsEndPoint(from);
	};
}

function analysisFor(state: EditorState): Analysis {
	const current = dependencies(state), cached = analyses.get(state.doc);
	if (cached && cached.language === current.language && cached.pending === current.pending &&
		cached.accepted === current.accepted && cached.codeDraft === current.codeDraft &&
		(cached.tree === current.tree || !cached.analysis.hasUnownedCandidates)) {
		return cached.analysis;
	}
	const expressions = discoverMath(state);
	let drafts: readonly Range[] | undefined;
	let hasUnownedCandidates = false;
	const shift = !current.codeDraft ? fastShiftForDoc(state.doc) : undefined;
	if (shift) {
		const prev = analyses.get(shift.before);
		if (prev && prev.language === current.language && !prev.codeDraft &&
			(!prev.analysis.hasUnownedCandidates || current.tree.length === prev.tree.length + shift.delta || (docTokenMask(state.doc) & DOC_TOKEN_DOLLAR_DRAFT) === 0) &&
			prev.analysis.drafts.every(d => d.to <= shift.from || d.from >= shift.to)) {
			hasUnownedCandidates = prev.analysis.hasUnownedCandidates;
			drafts = !shift.delta || !prev.analysis.drafts.length
				? prev.analysis.drafts
				: prev.analysis.drafts.map(d => d.to <= shift.from ? d : { from: d.from + shift.delta, to: d.to + shift.delta });
			if (current.pending.length === prev.pending.length &&
				prev.analysis.owners.every(o => o.to < shift.from || o.from > shift.to)) {
				const anyOwnerShifted = shift.delta !== 0 && prev.analysis.owners.length > 0 &&
					prev.analysis.owners.some(o => o.from >= shift.from);
				if (!anyOwnerShifted) {
					const analysis: Analysis = { drafts, hasUnownedCandidates, owners: prev.analysis.owners, filter: prev.analysis.filter };
					analyses.set(state.doc, { ...current, analysis });
					return analysis;
				}
				const owners = prev.analysis.owners.map(o => o.to < shift.from ? o : { from: o.from + shift.delta, to: o.to + shift.delta });
				const analysis: Analysis = { drafts, hasUnownedCandidates, owners, filter: buildFilter(owners) };
				analyses.set(state.doc, { ...current, analysis });
				return analysis;
			}
		}
	}
	if (!drafts) {
		const discovered = discoverDrafts(state, expressions);
		drafts = discovered.drafts;
		hasUnownedCandidates = discovered.hasUnownedCandidates;
	}
	const owners = [...expressions.filter(math => math.display || math.contentFrom - math.from === 2), ...drafts, ...current.pending];
	const analysis: Analysis = { drafts, hasUnownedCandidates, owners, filter: buildFilter(owners) };
	analyses.set(state.doc, { ...current, analysis });
	return analysis;
}

/** Parsing/candidate dependencies own this analysis; cursor and measurement updates do not. */
export function mathDraftRanges(state: EditorState): readonly Range[] { return analysisFor(state).drafts; }
/** Structural Enter owners defer only a complete standalone math opener. */
export function hasMathCreationDraft(state: EditorState): boolean {
	return state.facet(mathCandidatesActive) && state.selection.ranges.length === 1 && state.selection.main.empty &&
		mathDraftRanges(state).some(range => range.to === state.selection.main.head && range.to - range.from === 2);
}
export function mathNativeOwnership(state: EditorState): NativeFilter { return analysisFor(state).filter; }
