import { markdownColumns } from '../structured-list/prefix.js';
import { invertedEffects } from '@codemirror/commands';
import { ChangeSet, EditorSelection, MapMode, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension, type Text } from '@codemirror/state';
import { paragraphEditAnnotation } from '../paragraph/edit-plan.js';
import { listExitGaps, structuralEditAnnotation } from '../structured-list/edit-plan.js';
import type { ListExitGaps } from '../structured-list/model.js';
import type { Transaction } from '@codemirror/state';
import { detailsMarkdownSource } from '../rendered-blocks/details-source.js';
import { mathRangeIndex } from '../math/syntax.js';
import {
	DOC_TOKEN_DETAILS,
	DOC_TOKEN_DOLLAR,
	docTokenMask,
	markdownText,
	sourceGfmTree,
	sourceGfmTreeFromDoc,
	sourceMarkdownTreeFromDoc,
} from './source-markdown.js';
import type { SyntaxNode, Tree } from '@lezer/common';

const LIST_MATH_OPEN_RE = /^([ \t]*(?:>[ \t]*)*)((?:[-+*]|\d+[.)])[ \t]+)(\[[ xX]\][ \t]+)?\$\$[ \t]*$/u;
const CALLOUT_HEADER_RE = /^([ \t]*(?:>[ \t]*)+)(\[![^\]]+\][+-]?.*)$/u;
const BLOCK_NON_BODY_GFM_NODES = new Set([
	'FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock', 'Table', 'URL', 'LinkTitle', 'LinkReference',
]);
const INLINE_NON_BODY_GFM_NODES = new Set([
	'InlineCode', 'HTMLTag', 'Comment', 'Autolink',
]);

const bodyTrees = new WeakMap<Text, Tree>();

function gfmTreeForDoc(doc: Text): Tree {
	const cached = bodyTrees.get(doc);
	if (cached) return cached;
	const hasDetails = (docTokenMask(doc) & DOC_TOKEN_DETAILS) !== 0;
	let source = hasDetails ? detailsMarkdownSource(markdownText(doc)) : null;
	let tree = source !== null ? sourceGfmTree(source) : sourceGfmTreeFromDoc(doc);
	const parts: string[] = [];
	let cursor = 0;
	tree.iterate({
		enter(node) {
			// Nested blockquotes can open on the same physical callout header.
			if (node.name !== 'Blockquote' || node.from < cursor) return;
			const openLine = doc.lineAt(node.from);
			const match = CALLOUT_HEADER_RE.exec(openLine.text);
			if (!match) return;
			source ??= markdownText(doc);
			parts.push(source.slice(cursor, openLine.from + match[1]!.length), ' '.repeat(match[2]!.length));
			cursor = openLine.to;
		},
	});
	if (cursor > 0 && source !== null) {
		parts.push(source.slice(cursor));
		tree = sourceGfmTree(parts.join(''));
	}
	bodyTrees.set(doc, tree);
	return tree;
}

export function unclosedListMathItems(state: EditorState): readonly { readonly ownerFrom: number; readonly from: number; readonly to: number }[] {
	const { doc } = state;
	if ((docTokenMask(doc) & DOC_TOKEN_DOLLAR) === 0 || !markdownText(doc).includes('$$')) return [];
	const syntax = mathRangeIndex(state);
	const known = [...syntax.opaque, ...syntax.expressions, ...syntax.candidates];
	const out: { ownerFrom: number; from: number; to: number }[] = [];
	gfmTreeForDoc(doc).iterate({
		enter(node) {
			if (node.name !== 'ListItem') return;
			const openLine = doc.lineAt(node.from);
			const match = LIST_MATH_OPEN_RE.exec(openLine.text);
			if (!match) return;
			const dollarFrom = openLine.from + match[1]!.length + match[2]!.length + (match[3]?.length ?? 0);
			if (known.some(range => range.from <= dollarFrom && dollarFrom < range.to)) return;
			out.push({ ownerFrom: openLine.from, from: dollarFrom, to: node.to });
		},
	});
	return out;
}

export function isNonBodySourceSpan(state: EditorState, from: number, to: number): boolean {
	const line = state.doc.lineAt(from);
	const quoteEnd = line.from + (/^[ \t]*(?:>[ \t]*)*/u.exec(line.text)?.[0].length ?? 0);
	const baseFrom = Math.min(to, Math.max(from, quoteEnd));
	const slice = state.sliceDoc(baseFrom, to);
	const lead = /^[ \t]*/u.exec(slice)![0].length;
	const trail = /[ \t]*$/u.exec(slice.slice(lead))![0].length;
	const trimmedFrom = baseFrom + lead, trimmedTo = to - trail;
	const probeFrom = trimmedFrom < trimmedTo ? trimmedFrom : from;
	const probeTo = trimmedFrom < trimmedTo ? trimmedTo : Math.max(from, to);
	const tree = gfmTreeForDoc(state.doc);
	for (const probe of [tree.resolveInner(probeFrom, 1), tree.resolveInner(probeTo, -1)]) {
		for (let node: SyntaxNode | null = probe; node; node = node.parent) {
			if (node.from <= probeFrom && probeTo <= node.to) {
				if (BLOCK_NON_BODY_GFM_NODES.has(node.name)) return true;
				if (INLINE_NON_BODY_GFM_NODES.has(node.name) && (node.from < probeFrom || probeTo < node.to)) return true;
			}
		}
	}
	const syntax = mathRangeIndex(state);
	if (syntax.opaque.some(range => range.from <= probeFrom && probeTo <= range.to &&
		(range.from < probeFrom || probeTo < range.to))) return true;
	if ((docTokenMask(state.doc) & DOC_TOKEN_DOLLAR) !== 0) {
		if (syntax.expressions.some(expr => (expr.display && expr.from <= probeFrom && probeTo <= expr.to) ||
			(expr.from < probeFrom && probeTo < expr.to))) return true;
		if (syntax.candidates.some(range => range.from < probeFrom && probeTo <= range.to)) return true;
		if (unclosedListMathItems(state).some(range => range.from < probeFrom && probeTo <= range.to)) return true;
	}
	return false;
}

function externallyReplacesBody(transaction: Transaction, position: number): boolean {
	if (!transaction.docChanged || transaction.isUserEvent('input') || transaction.isUserEvent('delete') ||
		transaction.isUserEvent('undo') || transaction.isUserEvent('redo') ||
		transaction.annotation(structuralEditAnnotation) !== undefined ||
		transaction.annotation(paragraphEditAnnotation) !== undefined) return false;
	const line = transaction.startState.doc.lineAt(position);
	let replaced = false;
	transaction.changes.iterChangedRanges((from, to) => {
		if (from <= line.from && to >= line.to) replaced = true;
	});
	return replaced;
}

function isBodyCreateTransaction(transaction: Transaction): boolean {
	if (!transaction.docChanged || !transaction.newSelection.main.empty) return false;
	if (transaction.annotation(listExitGaps) !== undefined) return true;
	const operation = transaction.annotation(paragraphEditAnnotation);
	const structural = transaction.annotation(structuralEditAnnotation);
	return operation === 'enter' || operation === 'shift-enter' ||
		structural === 'shift-enter' || structural === 'enter-non-empty' ||
		structural === 'enter-task-non-empty' || structural === 'enter-empty-nested' ||
		structural === 'enter-empty-top-level' || structural === 'backspace-empty-nested' ||
		structural === 'backspace-empty-top-level';
}

function isUserSingleLineClearIntent(transaction: Transaction): boolean {
	if (transaction.isUserEvent('input.paraflow.indent-maintenance')) return false;
	if (transaction.isUserEvent('delete') || transaction.isUserEvent('input')) return true;
	const structural = transaction.annotation(structuralEditAnnotation);
	return structural === 'backspace-delete-inside-content' || structural === 'normal-selection';
}

function clearedSingleLineEdit(transaction: Transaction): {
	readonly beforeFrom: number;
	readonly afterTo: number;
	readonly nonBody: boolean;
} | null {
	const startMain = transaction.startState.selection.main;
	const singleLineStart = transaction.startState.selection.ranges.length === 1 &&
		(startMain.empty || transaction.startState.doc.lineAt(startMain.from).number === transaction.startState.doc.lineAt(startMain.to).number);
	if (!transaction.docChanged || !isUserSingleLineClearIntent(transaction) || !singleLineStart ||
		transaction.newSelection.ranges.length !== 1 || !transaction.newSelection.main.empty) return null;
	let delFrom = -1, delTo = -1, rangeCount = 0;
	transaction.changes.iterChangedRanges((fromA, toA) => {
		rangeCount++;
		delFrom = fromA;
		delTo = toA;
	});
	if (rangeCount !== 1 || delFrom < 0 || delFrom >= delTo) return null;
	const before = transaction.startState.doc.lineAt(delFrom);
	const after = transaction.newDoc.lineAt(transaction.newSelection.main.head);
	if (transaction.startState.doc.lineAt(delTo).number !== before.number ||
		transaction.changes.mapPos(before.from, -1) !== after.from ||
		transaction.changes.mapPos(before.to, 1) !== after.to ||
		/^[ \t]*(?:>[ \t]*)*$/u.test(before.text) ||
		!/^[ \t]*(?:>[ \t]*)*$/u.test(after.text)) return null;
	return {
		beforeFrom: before.from,
		afterTo: after.to,
		nonBody: isNonBodySourceSpan(transaction.startState, delFrom, delTo),
	};
}

function lineConsumedByChange(changes: ChangeDesc, doc: Text, anchor: number): boolean {
	const lineFrom = doc.lineAt(anchor).from;
	let consumed = false;
	changes.iterChangedRanges((fromA, toA) => {
		if (fromA < lineFrom && toA >= anchor) consumed = true;
	});
	return consumed;
}

export const registerEmptyBody = StateEffect.define<number>({
	map: (anchor, changes) => changes.mapPos(anchor, 1, MapMode.TrackDel) ?? undefined,
});
export const unregisterEmptyBody = StateEffect.define<number>({
	map: (lineFrom, changes) => changes.mapPos(lineFrom, -1, MapMode.TrackDel) ?? undefined,
});
const restoreBodies = StateEffect.define<readonly number[]>({map:(anchors,changes)=>anchors.flatMap(anchor=>{
	const mapped=changes.mapPos(anchor,1,MapMode.TrackDel);return mapped===null?[]:[mapped];
})});

export const emptyBodyState = StateField.define<readonly number[]>({
	create:()=>[],
	update(value,transaction) {
		const hasBodyEffect=transaction.effects.some(effect=>effect.is(restoreBodies)||effect.is(registerEmptyBody)||effect.is(unregisterEmptyBody));
		if(!transaction.docChanged&&!hasBodyEffect)return value;
		const isCreateOp = isBodyCreateTransaction(transaction);
		const clearedEdit = clearedSingleLineEdit(transaction);
		if (!value.length && !hasBodyEffect && !isCreateOp && !clearedEdit) return value;

		let anchors=value.flatMap(anchor=>{
			if (externallyReplacesBody(transaction, anchor)) return [];
			if (lineConsumedByChange(transaction.changes, transaction.startState.doc, anchor)) return [];
			if (clearedEdit?.nonBody && transaction.startState.doc.lineAt(anchor).from === clearedEdit.beforeFrom) return [];
			const mapped=transaction.changes.mapPos(anchor,1,MapMode.TrackDel);return mapped===null?[]:[mapped];
		});
		const unregisteredLines = new Set<number>();
		for(const effect of transaction.effects) {
			if(effect.is(restoreBodies))anchors=[...effect.value];
			if(effect.is(registerEmptyBody))anchors.push(effect.value);
			if(effect.is(unregisterEmptyBody))unregisteredLines.add(effect.value);
		}
		if(isCreateOp)anchors.push(transaction.newSelection.main.head);
		if (clearedEdit && !clearedEdit.nonBody) anchors.push(clearedEdit.afterTo);
		if (unregisteredLines.size > 0) {
			anchors = anchors.filter(anchor => !unregisteredLines.has(transaction.newDoc.lineAt(anchor).from));
		}
		if (!anchors.length) return value.length === 0 ? value : [];
		return [...new Set(anchors)].filter(anchor=>{
			const line=transaction.newDoc.lineAt(anchor);
			return anchor===line.to&&/^[ \t]*(?:>[ \t]*)*$/u.test(line.text);
		});
	},
});

export function emptyBodies(state:EditorState):readonly number[] {
	return state.field(emptyBodyState,false)??[];
}

const extension = ():Extension => [emptyBodyState,createdBodyOwnershipState,invertedEffects.of(transaction=>{
		if(!transaction.docChanged)return [];
		const before=emptyBodies(transaction.startState),after=emptyBodies(transaction.state);
		const ownedBefore=createdBodyOwnership(transaction.startState),ownedAfter=createdBodyOwnership(transaction.state);
		return [...(before.length||after.length?[restoreBodies.of(before)]:[]),
			...(ownedBefore.length||ownedAfter.length?[restoreOwnership.of(ownedBefore)]:[])];
	})];

export function createEmptyBodies():Extension {
	return extension();
}

/** A body created by an editing command keeps its structural boundary while its text changes. */
export interface CreatedBodyOwnership {
 readonly lineFrom:number;
 readonly bodyFrom:number;
 readonly ownerFrom:number|null;
 readonly prefix:string;
 readonly ownerPrefix:string;
 readonly maintenanceFrom?:number;
 readonly listExitGaps?:ListExitGaps;
}
function mapOwnership(record:CreatedBodyOwnership,changes:ChangeDesc):CreatedBodyOwnership|null {
 const lineFrom=changes.mapPos(record.lineFrom,-1,MapMode.TrackDel);
 const bodyFrom=changes.mapPos(record.bodyFrom,-1,MapMode.TrackDel);
 const ownerFrom=record.ownerFrom===null?null:changes.mapPos(record.ownerFrom,-1,MapMode.TrackDel);
 if(lineFrom===null||bodyFrom===null||(record.ownerFrom!==null&&ownerFrom===null))return null;
 const originalMarker=record.maintenanceFrom;
 let markerDeleted=false;
 if(originalMarker!==undefined)changes.iterChangedRanges((from,to)=>{
  if(from<=originalMarker&&originalMarker<to)markerDeleted=true;
 });
 const maintenanceFrom=originalMarker===undefined||markerDeleted?null:changes.mapPos(originalMarker,1,MapMode.TrackDel);
 return {lineFrom,bodyFrom,ownerFrom,prefix:record.prefix,ownerPrefix:record.ownerPrefix,
  ...(maintenanceFrom===null?{}:{maintenanceFrom}),
  ...(record.listExitGaps?{listExitGaps:{...record.listExitGaps,separators:record.listExitGaps.separators.flatMap(from=>{
   const mapped=changes.mapPos(from,1,MapMode.TrackDel);return mapped===null?[]:[mapped];
  })}}:{})};
}

function blankQuoteDepth(text:string):number|null {
 return /^[ \t]*(?:>[ \t]*)*$/u.test(text)?text.split('>').length-1:null;
}

function refreshExitGaps(record:CreatedBodyOwnership,doc:Text,bodies:ReadonlySet<number>,separators:ReadonlySet<number>):CreatedBodyOwnership {
 const gaps=record.listExitGaps;
 if(!gaps)return record;
 const body=doc.lineAt(record.lineFrom),retained:number[]=[];
 const depth=record.prefix.split('>').length-1;
 const ownerColumns=record.ownerPrefix?markdownColumns(record.ownerPrefix):Infinity;
 const count=(direction:-1|1):number=>{
  let authored=0;
  for(let number=body.number+direction;number>=1&&number<=doc.lines;number+=direction){
   const line=doc.line(number);
   if(bodies.has(line.from)||blankQuoteDepth(line.text)!==depth)break;
   if(separators.has(line.from)){retained.push(line.from);continue;}
   if(direction<0&&authored>=gaps.before&&markdownColumns(line.text)>=ownerColumns)break;
   authored++;
  }
  return authored;
 };
 const before=count(-1),after=count(1);
 return {...record,listExitGaps:{before,after,separators:retained.sort((a,b)=>a-b)}};
}

const ownerMarker = /^([ \t]*(?:>[ \t]*)*)(?:[-+*]|\d+[.)])[ \t]+/u;

function mapSplitOwner(record: CreatedBodyOwnership, mapped: CreatedBodyOwnership, transaction: Transaction): CreatedBodyOwnership {
 if (record.ownerFrom === null) return mapped;
 const before = transaction.startState.doc.lineAt(record.ownerFrom);
 const after = transaction.newDoc.lineAt(transaction.changes.mapPos(before.to, 1));
 if (after.from === mapped.ownerFrom || after.from >= mapped.lineFrom) return mapped;
 const marker = ownerMarker.exec(after.text);
 // A split transfers the following bodies to the marker carrying the original suffix.
 if (!marker || marker[1] !== ownerMarker.exec(before.text)?.[1]) return mapped;
 return { ...mapped, ownerFrom: after.from, ownerPrefix: marker[0] };
}
const restoreOwnership = StateEffect.define<readonly CreatedBodyOwnership[]>({
 map:(records,changes)=>records.flatMap(record=>{const mapped=mapOwnership(record,changes);return mapped?[mapped]:[];}),
});

function slicePrefixColumns(text: string, maxColumns: number): string {
 let column = 0;
 let index = 0;
 while (index < text.length && column < maxColumns) {
  const next = text[index] === '\t' ? column + (4 - column % 4) : column + 1;
  if (next > maxColumns) break;
  column = next;
  index += 1;
 }
 return text.slice(0, index);
}

function clearedLinePrefixBounds(
 tr: Transaction,
 line: { readonly from: number; readonly to: number; readonly text: string },
 isCreateOp: boolean,
): { readonly candidatePrefix: string; readonly fallbackPrefix: string } | null {
 if (isCreateOp || !tr.docChanged) return null;
 let beforeText: string | null = null;
 tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
  if (fromA < toA && line.from <= fromB && toB <= line.to) {
   const beforeLine = tr.startState.doc.lineAt(fromA);
   if (tr.startState.doc.lineAt(toA).number === beforeLine.number &&
    !/^[ \t]*(?:>[ \t]*)*$/u.test(beforeLine.text) &&
    !ownerMarker.test(beforeLine.text)) {
    beforeText = beforeLine.text;
   }
  }
 });
 if (beforeText === null) return null;
 const afterQuote = /^[ \t]*(?:>[ \t]?)+/u.exec(line.text)?.[0] ?? '';
 const beforeLead = /^[ \t]*(?:>[ \t]*)*/u.exec(beforeText)![0];
 const beforeQuote = /^[ \t]*(?:>[ \t]?)+/u.exec(beforeLead)?.[0] ?? '';
 const preContentCols = markdownColumns(afterQuote) + Math.max(0, markdownColumns(beforeLead) - markdownColumns(beforeQuote));
 return {
  candidatePrefix: slicePrefixColumns(line.text, preContentCols),
  fallbackPrefix: afterQuote,
 };
}

export const createdBodyOwnershipState = StateField.define<readonly CreatedBodyOwnership[]>({
 create:()=>[],
 update(value,tr) {
  const hasOwnershipEffect=tr.effects.some(effect=>effect.is(restoreOwnership)||effect.is(registerEmptyBody)||effect.is(unregisterEmptyBody));
  if (!tr.docChanged && !hasOwnershipEffect)return value;
  const activeEmptyBodies = emptyBodies(tr.state);
  if (!value.length && !hasOwnershipEffect && !activeEmptyBodies.length) return value;
  const isCreateOp = isBodyCreateTransaction(tr);
  const clearedNonBody = clearedSingleLineEdit(tr);
  const unregisteredLines = new Set<number>();
  for (const effect of tr.effects) if (effect.is(unregisterEmptyBody)) unregisteredLines.add(effect.value);
  let records:CreatedBodyOwnership[]=value.flatMap(record=>{
   if (externallyReplacesBody(tr, record.lineFrom)) return [];
   if (clearedNonBody?.nonBody && record.lineFrom === clearedNonBody.beforeFrom) return [];
   const positions=mapOwnership(record,tr.changes);
   if(!positions || unregisteredLines.has(positions.lineFrom))return [];
   const mapped=mapSplitOwner(record,positions,tr);
   const {maintenanceFrom:marker,...body}=mapped;
   const {lineFrom,bodyFrom,ownerFrom}=body;
   const maintenanceFrom=marker!==undefined&&tr.newDoc.sliceString(marker,marker+1)==='\u200b'?marker:undefined;
   const line=tr.newDoc.lineAt(lineFrom),owner=ownerFrom===null?null:tr.newDoc.lineAt(ownerFrom);
   return line.from===lineFrom&&tr.newDoc.sliceString(lineFrom,bodyFrom)===mapped.prefix&&(owner===null||(owner.from===ownerFrom&&owner.text.startsWith(mapped.ownerPrefix)))
    ? [maintenanceFrom===undefined?body:{...body,maintenanceFrom}] : [];
  });
  for(const effect of tr.effects)if(effect.is(restoreOwnership))records=[...effect.value];

  if(tr.isUserEvent('input.paraflow.indent-maintenance'))tr.changes.iterChanges((from,to,newFrom,_newTo,insert)=>{
   if(from!==to||!insert.toString().endsWith('\u200b'))return;
   const established=value.find(body=>body.bodyFrom===from);
   if(!established)return;
   const lineFrom=tr.changes.mapPos(established.lineFrom,-1);
   records=records.map(body=>body.lineFrom===lineFrom?{...body,maintenanceFrom:newFrom+insert.length-1}:body);
  });

  for(const anchor of activeEmptyBodies) {
   const line=tr.newDoc.lineAt(anchor);
   if(records.some(record=>record.lineFrom===line.from))continue;
   const clearedBounds = clearedLinePrefixBounds(tr, line, isCreateOp);
   const prefix = clearedBounds ? clearedBounds.candidatePrefix : line.text;
   const defaultPrefix = clearedBounds ? clearedBounds.fallbackPrefix : line.text;
   const tree=sourceMarkdownTreeFromDoc(tr.newDoc,tr.changes,tr.startState.doc);
   let owner:CreatedBodyOwnership={lineFrom:line.from,bodyFrom:line.from+defaultPrefix.length,ownerFrom:null,prefix:defaultPrefix,ownerPrefix:''};
   for(let number=line.number-1;number>=1;number--) {
    const candidate=tr.newDoc.line(number);
    let paragraph=false,codeFrom:number|null=null,listOwnedCode=false;
    for(let node:SyntaxNode|null=tree.resolveInner(candidate.to,-1);node;node=node.parent){
     if(node.name==='Paragraph')paragraph=true;
     if(node.name==='FencedCode'||node.name==='CodeBlock')codeFrom=node.from;
     if(codeFrom!==null&&node.name==='ListItem')listOwnedCode=true;
    }
    if(codeFrom!==null){
     if(!listOwnedCode)break;
     number=tr.newDoc.lineAt(codeFrom).number;
     continue;
    }
    const marker=ownerMarker.exec(candidate.text);
    if(!marker) {
     const blankDepth=blankQuoteDepth(candidate.text);
     if(blankDepth!==null){
      if(blankDepth!==(prefix.match(/>/gu)?.length??0))break;
      continue;
     }
     const candidatePrefix=/^[ \t]*(?:>[ \t]*)*/u.exec(candidate.text)![0];
     if((candidatePrefix.match(/>/gu)?.length??0)!==(prefix.match(/>/gu)?.length??0))break;
     const column=markdownColumns(candidatePrefix),bodyColumn=markdownColumns(prefix);
     const containerColumn=markdownColumns(/^[ \t]*(?:>[ \t]?)+/u.exec(candidatePrefix)?.[0]??'');
     // Equal-indent continuation paragraphs belong to the same list body; ordinary container text is a boundary.
     if(column<bodyColumn||(column===bodyColumn&&(!paragraph||column===containerColumn)))break;
     continue;
    }
    if ((marker[1]!.match(/>/gu)?.length ?? 0) !== (prefix.match(/>/gu)?.length ?? 0)) break;
    if(markdownColumns(marker[0])>markdownColumns(prefix))continue;
    const ownedPrefix = clearedBounds ? slicePrefixColumns(prefix, markdownColumns(marker[0])) : prefix;
    owner={lineFrom:line.from,bodyFrom:line.from+ownedPrefix.length,ownerFrom:candidate.from,prefix:ownedPrefix,ownerPrefix:marker[0]};
    break;
   }
   const gaps=tr.annotation(listExitGaps);
   const startLine=tr.startState.doc.lineAt(tr.startState.selection.main.head);
   const insertedFrom=tr.changes.mapPos(startLine.from,-1),insertedTo=tr.changes.mapPos(startLine.to,1);
   const quoteDepth=prefix.split('>').length-1;
   const isSeparator=(number:number)=>blankQuoteDepth(tr.newDoc.line(number).text)===quoteDepth;
   const separators=gaps?[
    ...(tr.newDoc.lineAt(insertedFrom).number<line.number&&isSeparator(line.number-1)?[tr.newDoc.line(line.number-1).from]:[]),
    ...(tr.newDoc.lineAt(insertedTo).number>line.number&&isSeparator(line.number+1)?[tr.newDoc.line(line.number+1).from]:[]),
   ]:[];
   records.push({...owner,...(gaps?{listExitGaps:{...gaps,separators}}:{})});
  }
  if (!records.length) return value.length === 0 ? value : [];
  const bodies=new Set(records.map(body=>body.lineFrom));
  const carriedSeparators=value.flatMap(body=>body.listExitGaps?.separators??[]).flatMap(from=>{
   const mapped=tr.changes.mapPos(from,1,MapMode.TrackDel);
   return mapped!==null&&tr.newDoc.lineAt(mapped).from===mapped?[mapped]:[];
  });
  const separators=new Set([...carriedSeparators,...records.flatMap(body=>body.listExitGaps?.separators??[])]);
  return records.map(record=>refreshExitGaps(record,tr.newDoc,bodies,separators));
 }
});
export function createdBodyOwnership(state:EditorState):readonly CreatedBodyOwnership[] {
 return state.field(createdBodyOwnershipState,false)??[];
}

function maintainedEmptyBodyMarkers(state: EditorState): readonly number[] {
	const markers: number[] = [];
	for (const owner of createdBodyOwnership(state)) {
		if (owner.maintenanceFrom === undefined || owner.maintenanceFrom !== owner.bodyFrom) continue;
		const line = state.doc.lineAt(owner.lineFrom);
		if (line.to === owner.maintenanceFrom + 1 && state.sliceDoc(owner.maintenanceFrom, line.to) === '\u200b') {
			markers.push(owner.maintenanceFrom);
		}
	}
	return markers.sort((left, right) => left - right);
}

// Plan Backspace without save markers, then map the edit and surviving markers
// back together so the source receives a single undoable change.
export function stripMaintainedEmptyBodies(state: EditorState) {
	const markers = maintainedEmptyBodyMarkers(state);
	if (markers.length === 0) return null;
	const head = state.selection.main.head;
	const onMaintained = markers.some(marker => head === marker || head === marker + 1);
	if (!onMaintained && !/^[ \t]*(?:>[ \t]*)*$/u.test(state.doc.lineAt(head).text)) return null;
	const changes = state.changes(markers.map(from => ({ from, to: from + 1, insert: '' })));
	const inverse = changes.invertedDesc;
	const toSource = (position: number) => inverse.mapPos(position, 1);
	return {
		toSource,
		state: state.update({
			changes,
			selection: EditorSelection.cursor(changes.mapPos(head, -1)),
			effects: markers.map(from => registerEmptyBody.of(changes.mapPos(from, -1))),
		}).state,
		mapEdit(edit: ChangeSet) {
			const mappedChanges: { from: number; to: number; insert: string }[] = [];
			edit.iterChanges((from, to, _fromB, _toB, insert) => {
				mappedChanges.push({ from: toSource(from), to: toSource(to), insert: insert.toString() });
			});
			const composed = changes.compose(edit);
			const surviving = markers.filter(marker => !mappedChanges.some(c => c.from <= marker && marker < c.to));
			const restore = ChangeSet.of(
				surviving.map(marker => ({ from: composed.mapPos(marker, -1), insert: '\u200b' })),
				edit.newLength,
			);
			return { mappedChanges, restore };
		},
	};
}
