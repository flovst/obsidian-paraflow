import { markdownColumns } from '../structured-list/prefix.js';
import { invertedEffects } from '@codemirror/commands';
import { MapMode, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension, type Text } from '@codemirror/state';
import { paragraphEditAnnotation } from '../paragraph/edit-plan.js';
import { listExitGaps, structuralEditAnnotation } from '../structured-list/edit-plan.js';
import type { ListExitGaps } from '../structured-list/model.js';
import type { Transaction } from '@codemirror/state';
import { sourceMarkdownTreeFromDoc } from './source-markdown.js';
import type { SyntaxNode } from '@lezer/common';

function externallyReplacesBody(transaction: Transaction, position: number): boolean {
	if (!transaction.docChanged || transaction.isUserEvent('input') || transaction.isUserEvent('delete') ||
		transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) return false;
	const line = transaction.startState.doc.lineAt(position);
	let replaced = false;
	transaction.changes.iterChangedRanges((from, to) => {
		if (from <= line.from && to >= line.to) replaced = true;
	});
	return replaced;
}

export const registerEmptyBody = StateEffect.define<number>({
	map: (anchor, changes) => changes.mapPos(anchor, 1, MapMode.TrackDel) ?? undefined,
});
const restoreBodies = StateEffect.define<readonly number[]>({map:(anchors,changes)=>anchors.flatMap(anchor=>{
	const mapped=changes.mapPos(anchor,1,MapMode.TrackDel);return mapped===null?[]:[mapped];
})});

export const emptyBodyState = StateField.define<readonly number[]>({
	create:()=>[],
	update(value,transaction) {
		const hasBodyEffect=transaction.effects.some(effect=>effect.is(restoreBodies)||effect.is(registerEmptyBody));
		if(!transaction.docChanged&&!hasBodyEffect)return value;
		const operation=transaction.annotation(paragraphEditAnnotation);
		const structuralOperation = transaction.annotation(structuralEditAnnotation);
		// Removing an empty marker creates the same editable body as a body split.
		// The final line check excludes conversions that instead promote a child item.
		const createsListBody = structuralOperation === 'shift-enter' || structuralOperation === 'enter-non-empty' ||
			structuralOperation === 'enter-task-non-empty' || structuralOperation === 'enter-empty-nested' ||
			structuralOperation === 'enter-empty-top-level' || structuralOperation === 'backspace-empty-nested' ||
			structuralOperation === 'backspace-empty-top-level';
		const isCreateOp = transaction.docChanged && (operation === 'enter' || operation === 'shift-enter' || createsListBody) && transaction.newSelection.main.empty;
		const isDeleteOp = transaction.docChanged && transaction.isUserEvent('delete') && transaction.startState.selection.main.empty && transaction.newSelection.main.empty;
		if (!value.length && !hasBodyEffect && !isCreateOp && !isDeleteOp) return value;

		let anchors=value.flatMap(anchor=>{
			if (externallyReplacesBody(transaction, anchor)) return [];
			const mapped=transaction.changes.mapPos(anchor,1,MapMode.TrackDel);return mapped===null?[]:[mapped];
		});
		for(const effect of transaction.effects) {
			if(effect.is(restoreBodies))anchors=[...effect.value];
			if(effect.is(registerEmptyBody))anchors.push(effect.value);
		}
		if(isCreateOp)anchors.push(transaction.newSelection.main.head);
		if (isDeleteOp) {
			const before = transaction.startState.doc.lineAt(transaction.startState.selection.main.head);
			const after = transaction.newDoc.lineAt(transaction.newSelection.main.head);
			// Removing the last character preserves its editable body; imported whitespace is not newly created.
			if (transaction.newSelection.main.head === after.to && !/^[ \t]*(?:>[ \t]*)*$/u.test(before.text) &&
				/^[ \t]*(?:>[ \t]*)*$/u.test(after.text)) anchors.push(after.to);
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
 const count=(direction:-1|1):number=>{
  let authored=0;
  for(let number=body.number+direction;number>=1&&number<=doc.lines;number+=direction){
   const line=doc.line(number);
   if(bodies.has(line.from)||blankQuoteDepth(line.text)!==depth)break;
   if(separators.has(line.from))retained.push(line.from);else authored++;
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

export const createdBodyOwnershipState = StateField.define<readonly CreatedBodyOwnership[]>({
 create:()=>[],
 update(value,tr) {
  const hasOwnershipEffect=tr.effects.some(effect=>effect.is(restoreOwnership)||effect.is(registerEmptyBody));
  if (!tr.docChanged && !hasOwnershipEffect)return value;
  const activeEmptyBodies = emptyBodies(tr.state);
  if (!value.length && !hasOwnershipEffect && !activeEmptyBodies.length) return value;
  let records:CreatedBodyOwnership[]=value.flatMap(record=>{
   if (externallyReplacesBody(tr, record.lineFrom)) return [];
   const positions=mapOwnership(record,tr.changes);
   if(!positions)return [];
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
   const prefix=line.text;
   const tree=sourceMarkdownTreeFromDoc(tr.newDoc,tr.changes,tr.startState.doc);
   let owner:CreatedBodyOwnership={lineFrom:line.from,bodyFrom:line.to,ownerFrom:null,prefix,ownerPrefix:''};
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
    owner={lineFrom:line.from,bodyFrom:line.to,ownerFrom:candidate.from,prefix,ownerPrefix:marker[0]};
    break;
   }
   const gaps=tr.annotation(listExitGaps);
   const separators=gaps?[
    ...(gaps.before===0&&line.number>1?[tr.newDoc.line(line.number-1).from]:[]),
    ...(gaps.after===0&&line.number<tr.newDoc.lines?[tr.newDoc.line(line.number+1).from]:[]),
   ]:[];
   records.push({...owner,...(gaps?{listExitGaps:{...gaps,separators}}:{})});
  }
  if (!records.length) return value.length === 0 ? value : [];
  const bodies=new Set(records.map(body=>body.lineFrom));
  const separators=new Set(records.flatMap(body=>body.listExitGaps?.separators??[]));
  return records.map(record=>refreshExitGaps(record,tr.newDoc,bodies,separators));
 }
});
export function createdBodyOwnership(state:EditorState):readonly CreatedBodyOwnership[] {
 return state.field(createdBodyOwnershipState,false)??[];
}
