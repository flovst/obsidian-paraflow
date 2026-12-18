import { Annotation, Text, type ChangeDesc, type EditorState } from '@codemirror/state';
import { language, syntaxTree, syntaxTreeAvailable, type Language } from '@codemirror/language';
import type { EnhancementSettings } from '../../enhancement-settings.js';
import { discoverFootnoteDefinitionBoundaries } from '../paragraph/syntax.js';
import {codeDraft} from './draft-state.js';
import { acceptedMath, discoverMath, type MathExpression } from '../math/syntax.js';
import { pendingMath, type PendingMathRange } from '../math/candidate-ranges.js';
import { createRangeQuery } from '../math/range-query.js';
import { maskMathSource } from '../math/source-mask.js';
import { codeBlocksIn, getCodeDocLineage, reconcileCodeBlockIds, tryMapCodeBlocks, type CodeBlock } from './source-scan.js';
import { nodeNameTokens } from '../runtime/node-name-tokens.js';

export type CodeBlockOptions = Pick<EnhancementSettings, 'codeWordWrap' | 'codeLineNumbers'> & Partial<Pick<EnhancementSettings, 'codeLanguagePosition'>>;
export const codeBlockEdit = Annotation.define<boolean>();
const owned = new WeakMap<Text, {
	lang: Language | null;
	tree: ReturnType<typeof syntaxTree>;
	scannedTo: number;
	hasIndentedCandidate: boolean;
	draft: number | null;
	draftTo: number | null;
	accepted: readonly MathExpression[];
	pending: readonly PendingMathRange[];
	blocks: CodeBlock[];
}>();

export function peekCachedCodeBlocks(doc: Text): readonly CodeBlock[] | null {
	return owned.get(doc)?.blocks ?? null;
}

/** An ordinary opener preserves block separation; blank TeX rows cannot start code. */
function codeSourceWithoutMath(doc: Text, expressions: readonly MathExpression[]): Text {
	const masked=maskMathSource(doc.toString(),expressions,' '), parts: string[]=[];
	let from=0;
	for(const expression of expressions) {
		parts.push(masked.slice(from,expression.from),'x');
		from=expression.from+1;
	}
	parts.push(masked.slice(from));
	return Text.of(parts.join('').split('\n'));
}

function confirmedTreeEnd(state: EditorState, treeLen: number): number {
	const docLen = state.doc.length;
	if (syntaxTreeAvailable(state, docLen)) return docLen;
	if (treeLen < docLen && syntaxTreeAvailable(state, treeLen) && !syntaxTreeAvailable(state, treeLen + 1)) {
		return treeLen;
	}
	let lo = 0, hi = docLen;
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (syntaxTreeAvailable(state, mid)) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

function treeSpanHasHostIndentedCode(
	tree: ReturnType<typeof syntaxTree>,
	from: number,
	to: number,
	checkListMarkers: boolean,
): boolean {
	if (from >= to) return false;
	let found = false;
	tree.iterate({
		from,
		to,
		enter(node) {
			if (found) return false;
			if (!node.name.includes('hmd-indented-code') && (!checkListMarkers || !node.name.includes('HyperMD-list-line'))) {
				return true;
			}
			const tokens = nodeNameTokens(node.name);
			if (tokens.includes('hmd-indented-code') && !tokens.includes('hmd-list-indent')) {
				found = true;
				return false;
			}
			if (checkListMarkers && tokens.includes('HyperMD-list-line') && !tokens.includes('HyperMD-list-line-nobullet')) {
				found = true;
				return false;
			}
			return true;
		},
	});
	return found;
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

export function discoverCodeBlocks(state: EditorState): CodeBlock[] {
	const lang=state.facet(language);
	const tree=syntaxTree(state);
	const draft=state.facet(codeDraft);
	const accepted=state.facet(acceptedMath), pending=state.facet(pendingMath);
	const cached=owned.get(state.doc);
	if(cached&&cached.lang===lang&&cached.draft===(draft?.from??null)&&cached.draftTo===(draft?.to??null)&&cached.accepted===accepted&&cached.pending===pending) {
		if(cached.tree===tree)return cached.blocks;
		const nextScannedTo = confirmedTreeEnd(state, tree.length);
		if(cached.scannedTo > 0 && nextScannedTo >= cached.scannedTo && !treeSpanHasHostIndentedCode(tree, cached.scannedTo, nextScannedTo, cached.hasIndentedCandidate)) {
			cached.tree = tree;
			cached.scannedTo = nextScannedTo;
			return cached.blocks;
		}
	}
	const scannedTo = confirmedTreeEnd(state, tree.length);
	if(!draft&&!pending.length) {
		const lineage=getCodeDocLineage(state.doc);
		if(lineage) {
			const previous=owned.get(lineage.oldDoc);
			if(previous&&previous.lang===lang&&previous.draft===null&&!previous.pending.length&&sameShiftedAcceptedMath(previous.accepted,accepted,lineage.changes)) {
				const mapped=tryMapCodeBlocks(lineage.oldDoc,state.doc,lineage.changes,previous.blocks,true);
				if(mapped) {
					const mappedScannedTo = Math.min(scannedTo, lineage.changes.mapPos(previous.scannedTo, 1));
					owned.set(state.doc,{
						lang,
						tree,
						scannedTo: scannedTo >= state.doc.length ? state.doc.length : mappedScannedTo,
						hasIndentedCandidate: previous.hasIndentedCandidate,
						draft:null,
						draftTo:null,
						accepted,
						pending,
						blocks:mapped,
					});
					return mapped;
				}
			}
		}
	}
	const expressions=discoverMath(state), math=createRangeQuery(expressions);
	const definitions=discoverFootnoteDefinitionBoundaries(state);
	const hostMarkerLines = new Set<number>();
	const hostCodeLines = new Map<number, { from: number; to: number; contentFrom: number; listDepth: number }>();
	tree.iterate({ enter(node) {
		const tokens = nodeNameTokens(node.name);
		const code = tokens.includes('hmd-indented-code') && !tokens.includes('hmd-list-indent');
		const marker = tokens.includes('HyperMD-list-line') && !tokens.includes('HyperMD-list-line-nobullet');
		if (!code && !marker) return;
		const line = state.doc.lineAt(node.from);
		if (marker && /^[ \t]*(?:>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+/u.test(line.text)) hostMarkerLines.add(line.from);
		if (!code) return;
		let listDepth = 0;
		for (let ancestor = node.node.parent; ancestor; ancestor = ancestor.parent) {
			const level = /(?:^|[\s_])HyperMD-list-line-(\d+)(?:$|[\s_])/u.exec(ancestor.name);
			if (level) { listDepth = Number(level[1]); break; }
		}
		// Only the first tab is a code prefix. Later tabs are content.
		const tabPrefix = /^[ ]*\t/u.exec(line.text);
		hostCodeLines.set(line.from, { from: line.from, to: line.to,
			contentFrom: tabPrefix ? line.from + tabPrefix[0].length : node.from, listDepth });
	} });
	// Only the pending opener is literal; existing suffix blocks retain their own grammar.
	const source=draft?state.doc.replace(draft.from,draft.to,Text.of([' '.repeat(draft.to-draft.from)])):state.doc;
	let parsed=codeBlocksIn(source);
	// Reparse the exceptional overlap so genuine code after TeX retains its own extent.
	if(parsed.some(block=>math.overlaps(block.from,block.to)))parsed=codeBlocksIn(codeSourceWithoutMath(source,expressions));
	const blocks=parsed.flatMap(block=>{
		if (definitions.some(definition=>block.from<=definition.to && block.to>=definition.from)) return [];
		if (!block.indented || !hostMarkerLines.has(block.from) || hostCodeLines.has(block.from)) return [block];
		// HyperMD owns the marker row as list body even when Lezer treats its wide separator as code.
		// Later source lines can still contain genuine list code and retain their own projection.
		const first = block.lines.findIndex((line,index)=>index>0 && /\S/u.test(state.sliceDoc(line.from,line.to)));
		if (first<0) return [];
		const lines = block.lines.slice(first).map((line,index)=>({...line,number:index+1}));
		return [{...block,from:lines[0]!.from,lines}];
	});
	if(draft)blocks.push({from:draft.from,to:draft.to,barAt:draft.to,closed:false,indented:false,lines:[]});
	for(const definition of definitions) {
		const first=state.doc.lineAt(definition.from).number;
		const last=state.doc.lineAt(definition.to).number;
		if(first===last)continue;
		const content: string[]=[];
		for(let number=first;number<=last;number++) {
			const text=state.doc.line(number).text;
			if(number===first)content.push(text.replace(/^ {0,3}\[\^[^\s[\]]+\]:[ \t]?/u,''));
			else {
				let index=0,columns=0;
				while(columns<4 && (text[index]===' ' || text[index]==='\t')) {
					columns=text[index]==='\t' ? columns+4-columns%4 : columns+1;
					index++;
				}
				content.push(text.slice(index));
			}
		}
		// Four columns belong to the footnote container, not to indented code.
		const body=Text.of(content);
		const originalLine=(position:number)=>state.doc.line(first+body.lineAt(position).number-1);
		const originalPosition=(position:number)=>{
			const line=body.lineAt(position),original=originalLine(position);
			return original.to-line.length+position-line.from;
		};
		for(const block of codeBlocksIn(body)) {
			// A fence on the definition marker's own line remains native-owned.
			if(body.lineAt(block.from).number===1)continue;
			blocks.push({...block,from:originalLine(block.from).from,to:originalPosition(block.to),
				barAt:block.closed ? originalLine(block.barAt).from : originalPosition(block.barAt),
				lines:block.lines.map(line=>({from:originalLine(line.from).from,to:originalLine(line.to).to,number:line.number,
					contentFrom: originalPosition(line.contentFrom ?? line.from)})),
			});
		}
	}
	// HyperMD's imported indented-code classification can differ from Lezer inside lists.
	// Its explicit code token establishes code ownership; a bare Tab alone does not.
	let hostBlock: CodeBlock | null = null;
	for (const line of hostCodeLines.values()) {
		if (math.overlaps(line.from, line.to)) continue;
		if (draft && line.from >= draft.from && line.from <= draft.end) continue;
		if (blocks.some(block => block.from <= line.from && line.from < block.to)) continue;
		if (definitions.some(definition => definition.from <= line.to && line.from <= definition.to)) continue;
		if (!hostBlock || line.from !== hostBlock.to + 1 || hostBlock.listDepth !== line.listDepth) {
			hostBlock = { from: line.from, to: line.to, barAt: line.to, closed: false, indented: true, listDepth: line.listDepth, lines: [] };
			blocks.push(hostBlock);
		}
		hostBlock.lines.push({ from: line.from, to: line.to, contentFrom: line.contentFrom, number: hostBlock.lines.length + 1 });
		hostBlock.to = line.to;
		hostBlock.barAt = line.to;
	}
	const result=blocks.filter(block=>!math.overlaps(block.from,block.to)).sort((left,right)=>left.from-right.from);
	const lineage=getCodeDocLineage(state.doc);
	reconcileCodeBlockIds(lineage ? owned.get(lineage.oldDoc)?.blocks : undefined, result, lineage?.changes);
	const hasIndentedCandidate = parsed.some(b => b.indented) || hostCodeLines.size > 0;
	owned.set(state.doc,{lang,tree,scannedTo,hasIndentedCandidate,draft:draft?.from??null,draftTo:draft?.to??null,accepted,pending,blocks:result});
	return result;
}
