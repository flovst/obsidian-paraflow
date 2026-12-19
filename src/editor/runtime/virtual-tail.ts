import { createDetachedEl } from '../../dom';
import { syntaxTree } from '@codemirror/language';
import {EditorSelection, EditorState, Facet, Prec, StateEffect, StateField, Transaction, type Extension, type Text, type TransactionSpec} from '@codemirror/state';
import {Decoration, EditorView, ViewPlugin, WidgetType, getDrawSelectionConfig} from '@codemirror/view';
import {invertedEffects, isolateHistory} from '@codemirror/commands';
import {compositionStateField, selectionModeAnnotation} from './input-state';
import { codeBlocksIn } from '../code-blocks/source-scan';
import {codeDraft} from '../code-blocks/draft-state';
import {discoverSetextHeadings} from '../paragraph/setext';
import {createBlankPointerExtension} from './blank-pointer.js';
import {getParagraphProjectionState} from '../paragraph/projection';
import {normalizeParagraphSelectionEndpoint} from '../paragraph/selection-protection';
import {paragraphBoundaryTag} from '../paragraph/model';
import {quoteContainers,calloutTitleBlock} from '../callout/presentation-model';
import {documentBodyStart} from './document-body-start';
import {isSingleLineBlockStructureStable} from './source-markdown';
export {documentBodyStart} from './document-body-start';

export interface VirtualTail {
	readonly side?: 'before'|'after';
	readonly returnTo: number;
	readonly goalColumn?: number;
	readonly input?: 'keyboard'|'pointer';
}
export const setVirtualTail = StateEffect.define<VirtualTail|null>({map:(value,changes)=>value&&({...value,returnTo:changes.mapPos(value.returnTo,-1)})});
export const setEdgePointer = StateEffect.define<'before'|'after'|null>();
const edgePointer = StateField.define<'before'|'after'|null>({create:()=>null,update(value,tr){
	const effect=tr.effects.find(effect=>effect.is(setEdgePointer));
	return effect?effect.value:tr.docChanged?null:value;
}});
const restoreVirtualTail=StateEffect.define<{tail:VirtualTail|null;anchor:number}>({map:(value,changes)=>{
	// Removing a cancelled provisional row also removes its empty history event.
	if(changes.touchesRange(value.anchor,value.anchor+1))return undefined;
	return {tail:value.tail&&({...value.tail,returnTo:changes.mapPos(value.tail.returnTo,-1)}),anchor:changes.mapPos(value.anchor,-1)};
}});
export const virtualTailState = StateField.define<VirtualTail|null>({
	create:()=>null,
	update(value,tr) {
		const effect=tr.effects.filter(effect=>effect.is(setVirtualTail)).at(-1);
		if(effect)return tr.state.readOnly?null:effect.value;
		const replay=tr.effects.find(effect=>effect.is(restoreVirtualTail));
		if(replay)return tr.state.readOnly?null:replay.value.tail;
		if(value&&!tr.docChanged&&(tr.newSelection.main.empty||tr.isUserEvent('select.pointer'))&&
			tr.newSelection.main.head===edgePosition(tr.state,value))return value;
		if(tr.docChanged||tr.selection&&!tr.newSelection.eq(tr.startState.selection))return null;
		return value;
	},
});
/** An edge range paints its head here, but retains ordinary source replacement semantics. */
export function isVirtualEdgeActive(state:EditorState):boolean {return !!state.field(virtualTailState,false);}
export function isVirtualTailActive(state:EditorState):boolean {return state.selection.main.empty&&isVirtualEdgeActive(state);}
/** Evaluate post-transaction virtual-tail activity without forcing premature `tr.state` materialization. */
export function willVirtualTailBeActive(tr:Transaction):boolean {
	if(!tr.newSelection.main.empty)return false;
	const before=tr.startState.field(virtualTailState,false)??null;
	let hasEffect=false;
	let latestSet:VirtualTail|null|undefined;
	let replayTail:VirtualTail|null|undefined;
	for(let i=0;i<tr.effects.length;i++){
		const effect=tr.effects[i]!;
		if(effect.is(setVirtualTail)){hasEffect=true;latestSet=effect.value;}
		else if(effect.is(restoreVirtualTail)&&replayTail===undefined){hasEffect=true;replayTail=effect.value.tail;}
	}
	if(!before&&!hasEffect)return false;
	const readOnly=tr.reconfigured?tr.state.readOnly:tr.startState.readOnly;
	if(readOnly)return false;
	if(latestSet!==undefined)return latestSet!==null;
	if(replayTail!==undefined)return replayTail!==null;
	if(!before||tr.docChanged)return false;
	const edgePos=before.side==='before'?documentBodyStart(tr.startState):tr.newDoc.length;
	if(tr.newSelection.main.head===edgePos)return true;
	if(tr.selection&&!tr.newSelection.eq(tr.startState.selection))return false;
	return true;
}

function terminalNewlineStart(state:EditorState):number {
	let end=state.doc.length;
	const cursor=state.doc.iter(-1);
	while(cursor.next().lineBreak)end--;
	return end;
}

/** A parsed trailing paragraph is source content, independent of virtual-edge settings. */
function existingTrailingParagraph(state:EditorState):boolean {
	return state.doc.length-terminalNewlineStart(state)>=2&&
		(getParagraphProjectionState(state)?.rangeIndex.editableAnchors.includes(state.doc.length)??false);
}

const unclosedEofFenceByDoc = new WeakMap<Text, boolean>();

function hasUnclosedEofCodeFence(doc: Text): boolean {
	const cached = unclosedEofFenceByDoc.get(doc);
	if (cached !== undefined) return cached;
	const found = codeBlocksIn(doc).some(block => !block.indented && !block.closed && block.to === doc.length);
	unclosedEofFenceByDoc.set(doc, found);
	return found;
}

/** Only root separator rows belong to the tail; block-internal blanks remain source. */
export function documentContentEnd(state:EditorState):number {
	if(hasUnclosedEofCodeFence(state.doc)&&!state.facet(codeDraft)?.typed)return state.doc.length;
	const length=state.doc.length,newlines=length-terminalNewlineStart(state);
	if(newlines===length)return length;
	// Earlier pairs are real empty paragraphs. The final gap also owns its odd folded LF.
	const from=length-Math.min(newlines,newlines%2===1?3:2);
	const anchors=getParagraphProjectionState(state)?.rangeIndex.editableAnchors.filter(at=>from<at&&at<length);
	return anchors?.at(-1)??from;
}

export function documentContentStart(state: EditorState): number {
	let start = documentBodyStart(state);
	for (let length = firstBlankRowLength(state.doc, start); length; length = firstBlankRowLength(state.doc, start)) {
		start += length;
	}
	return start;
}
function firstBlankRowLength(doc:Text,from=0):number {const line=doc.lineAt(from);return /^[ \t]*$/u.test(line.text)&&line.number<doc.lines?line.to+1-from:0;}
function edgePosition(state:EditorState,tail:VirtualTail):number {return tail.side==='before'?documentBodyStart(state):state.doc.length;}

function materializeTail(state:EditorState,text:string):TransactionSpec {
	if(state.field(virtualTailState)?.side==='before'){
		const from=documentBodyStart(state),prefix=from===state.doc.length&&from>0&&state.doc.lineAt(from).length?'\n':'';
		return {changes:{from,to:from+firstBlankRowLength(state.doc,from),insert:prefix+text+'\n\n'},selection:{anchor:from+prefix.length+text.length},effects:setVirtualTail.of(null)};
	}
	const from=documentContentEnd(state),prefix=from?'\n\n':'';
	return {changes:{from,to:state.doc.length,insert:prefix+text+'\n\n'},selection:{anchor:from+prefix.length+text.length},effects:setVirtualTail.of(null)};
}

/** The selection remains a legal source position; the effect owns its distinct visual meaning. */
export function enterVirtualTail(state:EditorState,options:Partial<VirtualTail>&{anchor?:number}={}):TransactionSpec {
	const side=options.side??'after',input=options.input??'keyboard',projection=getParagraphProjectionState(state);
	const trailingStart=terminalNewlineStart(state);
	const existing=side==='after'&&existingTrailingParagraph(state);
	const real=projection?.rangeIndex.editableAnchors.filter(at=>side==='before'?at>=documentBodyStart(state)&&at<documentContentStart(state):at>trailingStart&&at>state.selection.main.head&&(at<state.doc.length||existing));
	const position=real?.length?real[0]!:side==='before'?documentBodyStart(state):state.doc.length;
	const selection=EditorSelection.create([options.anchor===undefined?EditorSelection.cursor(position,side==='before'?-1:1,undefined,options.goalColumn):EditorSelection.range(options.anchor,position,options.goalColumn)]);
	if(real?.length||existing)return {selection,effects:setVirtualTail.of(null),annotations:selectionModeAnnotation.of('normal'),userEvent:'move.line',scrollIntoView:true};
	if(!entryEnabled(state,input))return {selection:state.selection,effects:setVirtualTail.of(null)};
	return {selection,
		effects:setVirtualTail.of({side,returnTo:options.returnTo??state.selection.main.head,goalColumn:options.goalColumn,input}),
		annotations:selectionModeAnnotation.of('normal'),userEvent:'move.line',scrollIntoView:true};
}

const activeOwners=Facet.define<(view:EditorView)=>boolean>();
const edgeOptions=Facet.define<()=>{keyboard:boolean;pointer:boolean}>();
function entryEnabled(state:EditorState,input:'keyboard'|'pointer'):boolean{return state.facet(edgeOptions).every(options=>options()[input]);}
function enabled(view:EditorView):boolean {return !view.state.readOnly&&view.state.facet(activeOwners).some(owner=>owner(view));}

class TailWidget extends WidgetType {
	constructor(readonly active:boolean,readonly blinkRate:number,readonly side:'before'|'after',readonly tag:string){super();}
	eq(other:TailWidget):boolean{return this.active===other.active&&this.blinkRate===other.blinkRate&&this.side===other.side&&this.tag===other.tag;}
	toDOM(view:EditorView):HTMLElement {
		const row=createDetachedEl(view.dom.ownerDocument, 'div');row.className=this.side==='after'?'paraflow-virtual-tail':'paraflow-virtual-head';
		row.classList.toggle('paraflow-virtual-edge-inactive',!this.active);
		if(this.side==='before'&&!this.active)return row;
		const gap=createDetachedEl(view.dom.ownerDocument, 'div');gap.className='paraflow-block-boundary-gap';gap.dataset.paraflowBefore=this.side==='after'?this.tag:'p';gap.dataset.paraflowAfter=this.side==='after'?'p':this.tag;
		if(this.side==='after')row.append(gap);
		const body=createDetachedEl(view.dom.ownerDocument, 'div');body.className='paraflow-virtual-edge-body';row.append(body);
		row.setAttribute('aria-hidden','true');
		if(this.active){const caret=createDetachedEl(view.dom.ownerDocument, 'span');caret.className='paraflow-virtual-tail-caret';caret.textContent='\u200b';
			const blink=this.blinkRate;
			caret.style.animationDuration=`${blink}ms`;caret.classList.toggle('paraflow-virtual-tail-caret-static',blink<=0);body.append(caret);}
		if(this.side==='before')row.append(gap);
		return row;
	}
	ignoreEvent():boolean{return false;}
}
const activateTail=StateEffect.define<boolean>();
const tailEnabled=StateField.define({create:()=>false,update:(value,tr)=>tr.effects.find(effect=>effect.is(activateTail))?.value??value});
const disabledPointerEndpoint=EditorState.transactionFilter.of(tr=>{
	if(tr.docChanged||!tr.selection||!tr.isUserEvent('select.pointer')||tr.newSelection.ranges.length!==1||
		!tr.startState.field(tailEnabled)||entryEnabled(tr.reconfigured?tr.state:tr.startState,'pointer'))return tr;
	if(existingTrailingParagraph(tr.state))return tr;
	const end=documentContentEnd(tr.state),range=tr.newSelection.main;
	if(range.head<=end)return tr;
	// Collapsed tail source is not an editable mouse destination when the
	// temporary-line gesture is disabled. Preserve a range's original anchor.
	return [tr,{selection:range.empty?EditorSelection.cursor(end):EditorSelection.range(range.anchor,end),
		effects:setVirtualTail.of(null),sequential:true}];
});
const endpointSelection=EditorState.transactionExtender.of(tr=>{
	const history=tr.isUserEvent('undo')||tr.isUserEvent('redo');
	if((tr.docChanged&&!history)||tr.isUserEvent('input'))return null;
	const activated=tr.effects.find(effect=>effect.is(activateTail))?.value;
	if(!(activated??tr.startState.field(tailEnabled))||(!tr.selection&&!activated))return null;
	if((!tr.reconfigured&&tr.startState.readOnly)||tr.effects.some(effect=>effect.is(setVirtualTail)))return null;
	const facetState=tr.reconfigured?tr.state:tr.startState;
	// Native mouse selection is followed by unannotated DOM selection echoes.
	// Only explicit navigation may create an edge; history/mode restore retains
	// its own source endpoint without classifying a programmatic update as a key.
	const input=tr.isUserEvent('select.pointer')?'pointer':tr.isUserEvent('move')||tr.isUserEvent('select')?'keyboard':undefined;
	if(input?!entryEnabled(facetState,input):!history&&!activated)return null;
	if(!input&&!entryEnabled(facetState,'keyboard')&&!entryEnabled(facetState,'pointer'))return null;
	const selection=tr.newSelection;
	if(selection.ranges.length!==1)return null;
	if(selection.main.empty&&selection.main.head!==tr.newDoc.length)return null;
	if(!selection.main.empty&&selection.main.head!==tr.newDoc.length&&!tr.docChanged&&selection.main.head!==documentBodyStart(tr.startState))return null;
	if(tr.reconfigured&&tr.state.readOnly)return null;
	if(!selection.main.empty&&selection.main.head===documentBodyStart(tr.state)&&documentContentStart(tr.state)>documentBodyStart(tr.state))
		return {effects:setVirtualTail.of({side:'before',input,returnTo:tr.startState.selection.main.head})};
	if(selection.main.head!==tr.newDoc.length)return null;
	if(existingTrailingParagraph(tr.state))return null;
	const end=documentContentEnd(tr.state);
	if(end===tr.newDoc.length)return null;
	// Source history carries a source caret, so LP must reclaim its replaced EOF destination.
	return {effects:setVirtualTail.of({side:'after',input,returnTo:Math.min(tr.startState.selection.main.head,end)})};
});
interface TailDecoMeta {
	readonly bodyStart: number;
	readonly headGapLen: number;
	readonly tailGapLen: number;
	readonly existing: boolean;
	readonly edgeMode: 'none' | 'before' | 'after';
	readonly blinkRate: number;
	readonly beforeTag: string;
	readonly afterTag: string;
	readonly firstBlockTo: number;
	readonly partialAuthorityEnd: number;
	readonly safeTailFrom: number;
	readonly safeAfterHeadPos: number;
	readonly line2SetextCandidate: boolean;
	readonly unclosedEofFence: boolean;
}
const tailDecoMeta = new WeakMap<object, TailDecoMeta>();
const TAIL_FAST_SENSITIVE_WINDOW_RE = /[`~<>|[\]]/u;
const TAIL_PLAIN_FIRST_LINE_RE = /^[a-zA-Z0-9\p{L}]/u;
const TAIL_ORDERED_LIST_FIRST_LINE_RE = /^\d{1,9}[.)](?:[ \t]|$)/u;
const TAIL_LINE2_SETEXT_OR_TABLE_RE = /^[ \t]*(?:[-=]+[ \t]*|\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*)$/u;
const TAIL_SAFE_HEAD_EDITABLE_LINE_RE = /^(?:#{1,6}[ \t]+\S|[a-zA-Z\p{Script=Han}])/u;

function isPlainFirstParagraphLine(text: string): boolean {
	return TAIL_PLAIN_FIRST_LINE_RE.test(text) &&
		!TAIL_ORDERED_LIST_FIRST_LINE_RE.test(text) &&
		!text.includes('|') && !text.includes('$$') && !text.includes('%%') && !text.includes('<!--');
}

function countQuoteMarkers(text: string): number {
	let n = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 62) n++;
	return n;
}

const tailDecoration=StateField.define({
	create:()=>Decoration.none,
	update(prev,tr){
		const isTailEnabled=tr.state.field(tailEnabled);
		if(!isTailEnabled||!tr.newDoc.length)return Decoration.none;
		const edge=tr.state.field(virtualTailState);
		const blinkRate=getDrawSelectionConfig(tr.state).cursorBlinkRate!;
		if(!tr.docChanged&&!tr.reconfigured&&isTailEnabled===tr.startState.field(tailEnabled)&&edge===tr.startState.field(virtualTailState)){
			return prev;
		}
		const edgeMode:'none'|'before'|'after'=!edge?'none':edge.side==='before'?'before':'after';
		const prevMeta=prev!==Decoration.none?tailDecoMeta.get(prev):undefined;
		if(prevMeta&&tr.docChanged&&!tr.reconfigured&&
			isTailEnabled===tr.startState.field(tailEnabled)&&
			prevMeta.edgeMode===edgeMode&&prevMeta.blinkRate===blinkRate){
			let count=0,fromA=0,toA=0,fromB=0,toB=0;
			tr.changes.iterChangedRanges((fA,tA,fB,tB)=>{count++;fromA=fA;toA=tA;fromB=fB;toB=tB;});
			// When authority is only partially parsed (e.g. JSDOM viewport 0..1.1KB), edits strictly past
			// `partialAuthorityEnd` and before `safeTailFrom` (near actual EOF) cannot change either `afterTag` or `contentEnd`!
			if(count===1&&toA<prevMeta.safeTailFrom&&(prevMeta.partialAuthorityEnd<0||fromA>prevMeta.partialAuthorityEnd)){
				const oldLine=tr.startState.doc.lineAt(fromA),newLine=tr.newDoc.lineAt(fromB);
				if(toA<=oldLine.to&&toB<=newLine.to&&
					(/\S/u.test(oldLine.text))===(/\S/u.test(newLine.text))&&
					countQuoteMarkers(oldLine.text)===countQuoteMarkers(newLine.text)){
					const oldWin=tr.startState.doc.sliceString(Math.max(oldLine.from,fromA-3),Math.min(oldLine.to,toA+3));
					const newWin=tr.newDoc.sliceString(Math.max(newLine.from,fromB-3),Math.min(newLine.to,toB+3));
					if(!TAIL_FAST_SENSITIVE_WINDOW_RE.test(oldWin)&&!TAIL_FAST_SENSITIVE_WINDOW_RE.test(newWin)&&
						isSingleLineBlockStructureStable(tr.startState.doc,tr.newDoc,fromA,toA,fromB,toB)){
						const afterFirstBlock=fromA>prevMeta.firstBlockTo;
						const safeFirstParagraph=!afterFirstBlock&&
							prevMeta.bodyStart===0&&prevMeta.headGapLen===0&&prevMeta.beforeTag!=='code-block'&&
							oldLine.number===1&&!prevMeta.line2SetextCandidate&&
							isPlainFirstParagraphLine(oldLine.text)&&isPlainFirstParagraphLine(newLine.text);
						if(afterFirstBlock||safeFirstParagraph){
							unclosedEofFenceByDoc.set(tr.newDoc,prevMeta.unclosedEofFence);
							const delta=toB-toA;
							const mapped=prev.map(tr.changes);
							tailDecoMeta.set(mapped,{
								...prevMeta,
								firstBlockTo:afterFirstBlock?prevMeta.firstBlockTo:prevMeta.firstBlockTo+delta,
								partialAuthorityEnd:prevMeta.partialAuthorityEnd<0?-1:(prevMeta.partialAuthorityEnd<fromA?prevMeta.partialAuthorityEnd:prevMeta.partialAuthorityEnd+delta),
								safeTailFrom:prevMeta.safeTailFrom+delta,
								safeAfterHeadPos:prevMeta.safeAfterHeadPos<0?-1:(afterFirstBlock?prevMeta.safeAfterHeadPos:prevMeta.safeAfterHeadPos+delta),
							});
							return mapped;
						}
					}
				}
			}
		}
		const codes=codeBlocksIn(tr.newDoc);
		const unclosedEofFence=codes.some(block=>!block.indented&&!block.closed&&block.to===tr.newDoc.length);
		unclosedEofFenceByDoc.set(tr.newDoc,unclosedEofFence);
		const end=tr.newDoc.length,contentEnd=documentContentEnd(tr.state),start=documentContentStart(tr.state);
		const authority=getParagraphProjectionState(tr.state)?.authority;
		const blocks=authority?.blocks;
		const beforeTag=codes.some(block=>block.from===start)?'code-block':paragraphBoundaryTag(blocks?.[0]),afterTag=codes.some(block=>block.to===contentEnd)?'code-block':paragraphBoundaryTag(blocks?.at(-1));
		const existing=existingTrailingParagraph(tr.state);
		const bodyStart=documentBodyStart(tr.state);
		const tailGapLen=!existing&&contentEnd<end?end-contentEnd:0;
		const headGapLen=edgeMode==='before'&&start>bodyStart?start-bodyStart:0;
		const firstBlock=blocks?.[0];
		const lastBlock=blocks?.at(-1);
		const lastCode=codes.at(-1);
		const firstCode=codes[0];
		const firstBlockTo=Math.max(bodyStart+headGapLen,firstBlock?.to??tr.newDoc.lineAt(Math.min(end,start)).to,firstCode?.from===start?firstCode.to:0)+2;
		const authorityComplete=authority?authority.complete:true;
		const partialAuthorityEnd=!authorityComplete?(lastBlock?lastBlock.to+2:firstBlockTo):-1;
		const lastEndStart=Math.min(
			contentEnd,
			authorityComplete&&lastBlock?lastBlock.from:contentEnd,
			lastCode&&lastCode.to>=contentEnd?lastCode.from:contentEnd,
			tr.newDoc.line(Math.max(1,tr.newDoc.lines-2)).from,
		);
		const safeTailFrom=Math.max(0,lastEndStart-2);
		const startLine=tr.newDoc.lineAt(Math.min(end,start));
		const safeAfterHeadPos=!codes.some(c=>c.from<=startLine.from&&startLine.from<=c.to)&&
			TAIL_SAFE_HEAD_EDITABLE_LINE_RE.test(startLine.text)&&
			!startLine.text.includes('|')&&!startLine.text.includes('$$')&&!startLine.text.includes('%%')&&!startLine.text.includes('<!--')
			?startLine.to:-1;
		const line2SetextCandidate=tr.newDoc.lines>=2&&TAIL_LINE2_SETEXT_OR_TABLE_RE.test(tr.newDoc.line(2).text);
		const nextMeta:TailDecoMeta={bodyStart,headGapLen,tailGapLen,existing,edgeMode,blinkRate,beforeTag,afterTag,firstBlockTo,partialAuthorityEnd,safeTailFrom,safeAfterHeadPos,line2SetextCandidate,unclosedEofFence};
		if(prevMeta&&tr.docChanged&&
			prevMeta.bodyStart===bodyStart&&prevMeta.headGapLen===headGapLen&&prevMeta.tailGapLen===tailGapLen&&
			prevMeta.existing===existing&&prevMeta.edgeMode===edgeMode&&prevMeta.blinkRate===blinkRate&&
			prevMeta.beforeTag===beforeTag&&prevMeta.afterTag===afterTag&&
			!tr.changes.touchesRange(0,bodyStart+headGapLen)&&
			!tr.changes.touchesRange(tr.startState.doc.length-tailGapLen,tr.startState.doc.length)){
			const mapped=prev.map(tr.changes);
			tailDecoMeta.set(mapped,nextMeta);
			return mapped;
		}
		const ranges=tailGapLen>0?[Decoration.replace({block:true,inclusiveStart:false,inclusiveEnd:false}).range(contentEnd,end)]:[];
		if(headGapLen>0)ranges.push(Decoration.replace({block:true,inclusiveStart:false,inclusiveEnd:false}).range(bodyStart,start));
		// Block endings at EOF use side 1; the outside paragraph follows those surfaces.
		if(!existing)ranges.push(Decoration.widget({widget:new TailWidget(edgeMode==='after',blinkRate,'after',afterTag),block:true,side:2}).range(end));
		ranges.push(Decoration.widget({widget:new TailWidget(edgeMode==='before',blinkRate,'before',beforeTag),block:true,side:-2}).range(bodyStart));
		const built=Decoration.set(ranges,true);
		tailDecoMeta.set(built,nextMeta);
		return built;
	},
	provide:field=>EditorView.decorations.from(field),
});

const tailInput=Prec.highest(EditorState.transactionFilter.of(tr=>{
	const tail=tr.startState.field(virtualTailState,false);
	if(!tail||!tr.startState.selection.main.empty||tr.startState.readOnly||!tr.docChanged||!tr.isUserEvent('input')||tr.isUserEvent('input.virtual-tail')||tr.effects.some(effect=>effect.is(setVirtualTail)))return tr;
	let inserted:string|null=null,count=0;
	tr.changes.iterChanges((from,to,_fromB,_toB,text)=>{count++;if(from===edgePosition(tr.startState,tail)&&to===from)inserted=text.toString();});
	if(count!==1||!inserted)return tr;
	// Replace the original insertion, including only separators owned by this root destination.
	return {...materializeTail(tr.startState,inserted),userEvent:tr.annotation(Transaction.userEvent),annotations:isolateHistory.of('before')};
}));
const edgePointerSelection=Prec.highest(EditorState.transactionFilter.of(tr=>{
	const side=tr.startState.field(edgePointer);
	if(!side||tr.docChanged||!tr.selection||!tr.isUserEvent('select.pointer')||tr.newSelection.ranges.length!==1||
		!entryEnabled(tr.reconfigured?tr.state:tr.startState,'pointer'))return tr;
	const head=side==='before'?documentBodyStart(tr.reconfigured?tr.state:tr.startState):tr.newDoc.length;
	return [tr,{selection:EditorSelection.single(tr.newSelection.main.empty?head:tr.newSelection.main.anchor,head),effects:setVirtualTail.of({side,input:'pointer',returnTo:tr.startState.field(virtualTailState)?.returnTo??tr.startState.selection.main.head}),sequential:true}];
}));
const prepareTailComposition=StateEffect.define<boolean>();
const tailCompositionPrepared=StateField.define({create:()=>false,update:(value,tr)=>tr.effects.find(effect=>effect.is(prepareTailComposition))?.value??(tr.docChanged?false:value)});
const nativeTailInput=Prec.highest(EditorView.inputHandler.of((view,_from,_to,text,insert)=>{
	if(view.state.field(tailCompositionPrepared)) {
		// Consume CM's first-composition bookkeeping before correcting the caret.
		const native=insert();
		view.dispatch({changes:native.changes,selection:{anchor:_from+text.length},effects:[...native.effects,prepareTailComposition.of(false)],userEvent:'input.type.compose',scrollIntoView:native.scrollIntoView});
		if(!view.compositionStarted)commitCompositionHead(view);
		return true;
	}
	const tail=view.state.field(virtualTailState);
	if(!tail||!view.state.selection.main.empty||!enabled(view))return false;
	if(!text)return true;
	const native=insert();
	view.dispatch({...materializeTail(view.state,text),
		userEvent:native.annotation(Transaction.userEvent)??'input.type',annotations:isolateHistory.of('before'),scrollIntoView:true});
	return true;
}));
const compositionTails=new WeakMap<EditorView,{doc:Text;tail:VirtualTail;appendOnly:boolean;from:number;beforeInsert:string}>();
function commitCompositionHead(view:EditorView):void {
	const session=compositionTails.get(view);
	if(session?.tail.side!=='before')return;
	compositionTails.delete(view);
	const prefix=firstBlankRowLength(session.doc,session.from);
	if(prefix<=1)return;
	const inserted=view.state.doc.length-session.doc.length;
	// The deferred native commit may already have been undone.
	if(inserted<1||session.from+inserted>view.state.doc.length||!view.state.doc.eq(session.doc.replace(session.from,session.from,view.state.doc.slice(session.from,session.from+inserted))))return;
	const from=session.from+inserted+prefix-1;
	view.dispatch({changes:{from:from-(prefix-1),to:from},userEvent:'input.type.compose'});
}
function prepareCompositionTail(view:EditorView):void {
	const tail=view.state.field(virtualTailState);
	if(!tail||!view.state.selection.main.empty||!enabled(view))return;
	const before=tail.side==='before';
	const from=before?documentBodyStart(view.state):documentContentEnd(view.state),suffix=before?view.state.sliceDoc(from,documentContentStart(view.state)):view.state.sliceDoc(from),appendOnly=!before&&/^\n*$/u.test(suffix)&&suffix.length<=(from?4:2);
	const prefix=before&&from===view.state.doc.length&&from>0&&view.state.doc.lineAt(from).length?'\n':'';
	const beforeInsert=prefix+(firstBlankRowLength(view.state.doc,from)?'\n':'\n\n');
	compositionTails.set(view,{doc:view.state.doc,tail,appendOnly,from,beforeInsert});
	const prepared=before?{changes:{from,insert:beforeInsert},selection:{anchor:from+prefix.length}}:appendOnly?{changes:{from:view.state.doc.length,insert:'\n'.repeat((from?4:2)-suffix.length)},selection:{anchor:from+(from?2:0)}}:materializeTail(view.state,'');
	view.dispatch({...prepared,effects:[setVirtualTail.of(null),prepareTailComposition.of(true)],
		userEvent:'input.type.compose',annotations:isolateHistory.of('before'),scrollIntoView:true});
}
const compositionTailInput=Prec.highest(EditorView.domEventHandlers({compositionstart(_event,view){
	prepareCompositionTail(view);
	return false;
},compositionend(event,view){
	if(event.data&&compositionTails.get(view)?.tail.side==='before'){
		const session=compositionTails.get(view);
		// Native compositionend precedes the final DOM input mutation.
		view.dom.ownerDocument.defaultView!.setTimeout(()=>{if(view.plugin(tailView)&&compositionTails.get(view)===session)commitCompositionHead(view);},0);
		return false;
	}
	const session=compositionTails.get(view);compositionTails.delete(view);
	if(session&&!event.data)queueMicrotask(()=>{
		if(!view.plugin(tailView)||view.compositionStarted)return;
		const {doc,tail,appendOnly,from,beforeInsert}=session;
		if(tail.side==='before'){
			if(!view.state.doc.eq(doc.replace(from,from,view.state.toText(beforeInsert))))return;
			view.dispatch({changes:{from,to:from+beforeInsert.length},selection:{anchor:from},effects:[setVirtualTail.of(tail),prepareTailComposition.of(false)],annotations:Transaction.addToHistory.of(false)});return;
		}
		const expectedSuffix=(from?'\n\n':'')+'\n\n';
		if(!view.state.doc.eq(doc.replace(from,doc.length,view.state.toText(expectedSuffix))))return;
		view.dispatch({changes:appendOnly?{from:doc.length,to:view.state.doc.length}:{from,to:view.state.doc.length,insert:doc.sliceString(from)},selection:{anchor:doc.length},effects:[setVirtualTail.of(tail),prepareTailComposition.of(false)],annotations:Transaction.addToHistory.of(false)});
	});
	return false;
}}));

const tailHistory=invertedEffects.of(tr=>{
	if(!tr.docChanged)return [];
	const before=tr.startState.field(virtualTailState,false)??null;
	if(!before&&!tr.effects.some(effect=>effect.is(setVirtualTail)||effect.is(restoreVirtualTail)))return [];
	const after=tr.state.field(virtualTailState,false)??null;
	return before||after?[restoreVirtualTail.of({tail:before,anchor:before?.side==='before'?documentBodyStart(tr.startState):tr.startState.doc.length})]:[];
});

const tailView=ViewPlugin.define(view=>{
	let destroyed=false;
	let pending=false;
	let edgeBoundCache:{doc:Text;tree:unknown;beforeMax:number|null;afterMin:number|null}|null=null;
	const styledCarriers=new Set<HTMLElement>();
	const refresh=()=>{if(pending||view.state.field(tailEnabled)===enabled(view))return;pending=true;queueMicrotask(()=>{pending=false;if(!destroyed)view.dispatch({effects:activateTail.of(enabled(view)),annotations:Transaction.addToHistory.of(false)});});};
	refresh();
	const leave=(extend:boolean)=>{const tail=view.state.field(virtualTailState)!;view.dispatch({selection:extend?{anchor:view.state.selection.main.anchor,head:tail.returnTo}:{anchor:tail.returnTo},effects:setVirtualTail.of(null),userEvent:'move.line',scrollIntoView:true});};
	const capture=(event:KeyboardEvent)=>{
		if(event.defaultPrevented||event.ctrlKey||event.altKey||event.metaKey||event.isComposing||view.composing||view.state.field(compositionStateField,false)||!enabled(view)||
			(event.target as Element).closest('.cm-content,[contenteditable="true"]')!==view.contentDOM)return;
		const selection=view.state.selection;
		if(selection.ranges.length!==1||!selection.main.empty&&!event.shiftKey)return;
		if(event.shiftKey&&!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key))return;
		if(isVirtualEdgeActive(view.state)) {
			// Windows acquires its DOM range before compositionstart; Process precedes it.
			if(event.key==='Process'){prepareCompositionTail(view);return;}
			const before=view.state.field(virtualTailState)!.side==='before';
			if((before?['ArrowRight','ArrowDown','Delete','End']:['ArrowLeft','ArrowUp','Backspace','Home']).includes(event.key))leave(event.shiftKey);
			else if(event.key==='Enter') {
				view.dispatch({...materializeTail(view.state,''),userEvent:'input.virtual-tail',annotations:isolateHistory.of('full')});
			} else if(!(before?['ArrowLeft','ArrowUp','Backspace','Home']:['ArrowDown','ArrowRight','Delete','End']).includes(event.key))return;
		} else {
			if(!entryEnabled(view.state,'keyboard'))return;
			if(!['ArrowDown','ArrowRight','ArrowUp','ArrowLeft'].includes(event.key))return;
			const before=event.key==='ArrowUp'||event.key==='ArrowLeft',head=selection.main.head;
			const meta=tailDecoMeta.get(view.state.field(tailDecoration));
			if(before&&meta&&meta.safeAfterHeadPos>=0&&head>meta.safeAfterHeadPos)return;
			const currentTree=syntaxTree(view.state);
			if(!edgeBoundCache||edgeBoundCache.doc!==view.state.doc||edgeBoundCache.tree!==currentTree){
				edgeBoundCache={doc:view.state.doc,tree:currentTree,beforeMax:null,afterMin:null};
			}
			if(before&&edgeBoundCache.beforeMax!==null&&head>edgeBoundCache.beforeMax)return;
			if(!before&&edgeBoundCache.afterMin!==null&&head<edgeBoundCache.afterMin)return;
			const boundary=before?documentContentStart(view.state):documentContentEnd(view.state);
			const boundaryLine=view.state.doc.lineAt(boundary);
			const quote=before&&boundaryLine.text.includes('>')?quoteContainers(view.state).find(card=>card.from===boundary&&card.depth===1):undefined;
			const firstText=quote?.blocks[0]?.positions[0];
			// A later paragraph must not stand in for an initial table, code or math block.
			const quoteStart=quote?.kind==='callout'?calloutTitleBlock(view.state,quote)?.positions[0]:
				firstText!==undefined&&view.state.doc.lineAt(firstText).from===quote?.from?firstText:undefined;
			let endpoint=quoteStart??normalizeParagraphSelectionEndpoint(view.state,boundary,before?1:-1);
			if(before){
				// Leave a generous 128-char / full-line margin so near-BOF keys always run exact checks.
				edgeBoundCache.beforeMax=view.state.doc.lineAt(Math.min(view.state.doc.length,endpoint)).to+128;
			}
			if(!before) {
				const possibleSetext=/[=-][ \t]*$/u.test(boundaryLine.text);
				// A Setext suffix can move the edge back one source row. Other hidden
				// code/math/container boundaries have already been normalized above.
				const earliest=possibleSetext&&boundaryLine.number>1?Math.min(endpoint,boundaryLine.from-1):endpoint;
				edgeBoundCache.afterMin=Math.max(0,view.state.doc.lineAt(earliest).from-128);
				if(event.key==='ArrowRight'?head<earliest:view.state.doc.lineAt(head).number<view.state.doc.lineAt(earliest).number)return;
				if(possibleSetext) {
					const setext=discoverSetextHeadings(view.state).find(heading=>heading.to===boundary);
					if(setext)endpoint=normalizeParagraphSelectionEndpoint(view.state,setext.contentTo,-1);
				}
			}
			if(event.key==='ArrowRight'&&head<endpoint||event.key==='ArrowLeft'&&head>endpoint)return;
			if(event.key==='ArrowDown'||event.key==='ArrowUp') {
				if(before?view.state.doc.lineAt(head).number>view.state.doc.lineAt(endpoint).number:view.state.doc.lineAt(head).number<view.state.doc.lineAt(endpoint).number)return;
				const caret=view.coordsAtPos(head),edge=view.coordsAtPos(endpoint,before?1:-1);
				if(!caret||!edge||(before?caret.top>edge.top+1:caret.top<edge.top-1))return;
			}
			const vertical=event.key==='ArrowDown'||event.key==='ArrowUp';
			const goalColumn=vertical?selection.main.goalColumn??view.coordsAtPos(head)!.left-view.contentDOM.getBoundingClientRect().left:undefined;
			view.dispatch(enterVirtualTail(view.state,{side:before?'before':'after',input:'keyboard',anchor:event.shiftKey?selection.main.anchor:undefined,goalColumn}));
		}
		event.preventDefault();event.stopPropagation();
	};
	view.dom.addEventListener('keydown',capture,true);
	return {update(update){
		refresh();
		if(update.docChanged||update.selectionSet||update.viewportChanged||update.geometryChanged||update.transactions.some(tr=>tr.effects.length)||update.startState.field(virtualTailState)!==view.state.field(virtualTailState)||update.startState.field(tailEnabled)!==view.state.field(tailEnabled)){
			const currentTail=view.state.field(virtualTailState);
			// Edge carriers only exist at `before` head or within the final 3 trailing newlines at EOF.
			const nearEof=view.viewport.to>=view.state.doc.length-4;
			if(currentTail?.side==='before'||nearEof||styledCarriers.size>0){
				view.requestMeasure({key:'paraflow-edge-carriers',read:()=>{
					if(destroyed)return [];
					const tail=view.state.field(virtualTailState),start=documentContentStart(view.state),end=documentContentEnd(view.state);
					const length=view.state.doc.length;
					const retainedEnd=end<length&&end>terminalNewlineStart(view.state);
					// An unfinished code block's empty final line remains an ordinary source destination.
					const internalEmptyEnd=end===length&&view.state.doc.lineAt(length).length===0;
					const ownsEnd=view.state.field(tailEnabled)&&length>0&&!internalEmptyEnd&&!existingTrailingParagraph(view.state);
					let neighbor=false;
					const children=view.contentDOM.children;
					const results:{row:HTMLElement;collapse:boolean;first:boolean}[]=[];
					for(let i=0;i<children.length;i++){
						const row=children[i] as HTMLElement;
						const isLineOrGap=row.classList.contains('cm-line')||row.classList.contains('paraflow-block-boundary-gap');
						const eligible=isLineOrGap&&row.childElementCount<=1&&!row.textContent;
						const at=eligible?view.posAtDOM(row):0;
						const collapse=eligible&&((tail?.side==='before'&&at<=start)||(ownsEnd&&at>=end&&!(retainedEnd&&at===end)));
						const first=tail?.side==='before'&&!neighbor&&!collapse&&!row.classList.contains('paraflow-virtual-head')&&!row.classList.contains('paraflow-virtual-tail')&&row.getBoundingClientRect().height>0;
						if(first)neighbor=true;
						results.push({row,collapse,first});
					}
					return results;
				},write:rows=>{if(destroyed)return;
					styledCarriers.clear();
					for(const {row,collapse,first} of rows){
						if(row.classList.contains('paraflow-edge-carrier')!==collapse)row.classList.toggle('paraflow-edge-carrier',collapse);
						if(row.classList.contains('paraflow-edge-first-block')!==first)row.classList.toggle('paraflow-edge-first-block',first);
						if(collapse||first)styledCarriers.add(row);
					}
				}});
			}
		}
		// Follow an explicit caret movement, not viewport updates from manual scrolling.
		if(isVirtualEdgeActive(view.state)&&(update.transactions.some(tr=>tr.scrollIntoView)||update.startState.field(virtualTailState)!==view.state.field(virtualTailState)))view.requestMeasure({key:tailView,read:()=>{
			if(destroyed)return 0;
			const row=view.contentDOM.querySelector<HTMLElement>(view.state.field(virtualTailState)?.side==='before'?'.paraflow-virtual-head':'.paraflow-virtual-tail')?.getBoundingClientRect(),scroll=view.scrollDOM.getBoundingClientRect();
			return row?row.top<scroll.top?row.top-scroll.top:Math.max(0,row.bottom-scroll.bottom):0;
		},write:delta=>{if(!destroyed)view.scrollDOM.scrollTop+=delta;}});
		const active=view.state.field(virtualTailState);
		if(active&&(!enabled(view)||active.input&&!entryEnabled(view.state,active.input)))queueMicrotask(()=>{if(!destroyed&&isVirtualEdgeActive(view.state))view.dispatch({effects:setVirtualTail.of(null),annotations:Transaction.addToHistory.of(false)});});
	},destroy(){destroyed=true;
		for(const row of styledCarriers)row.classList.remove('paraflow-edge-carrier','paraflow-edge-first-block');
		styledCarriers.clear();
		for(const row of view.contentDOM.querySelectorAll<HTMLElement>('.paraflow-edge-carrier,.paraflow-edge-first-block'))row.classList.remove('paraflow-edge-carrier','paraflow-edge-first-block');
		view.dom.removeEventListener('keydown',capture,true);}};
});

const blankPointerExtension = createBlankPointerExtension(enabled,view=>entryEnabled(view.state,'pointer'));

/** One input owner and one row per editor; no nested contenteditable or out-of-document positions. */
export function createVirtualTailExtension(options:{isActive:(view:EditorView)=>boolean;getOptions?:()=>{keyboard:boolean;pointer:boolean}}):Extension {
	return [activeOwners.of(options.isActive),options.getOptions?edgeOptions.of(options.getOptions):[],virtualTailState,tailEnabled,tailCompositionPrepared,edgePointer,tailDecoration,disabledPointerEndpoint,endpointSelection,tailInput,edgePointerSelection,nativeTailInput,compositionTailInput,tailHistory,tailView,blankPointerExtension,
		EditorView.editorAttributes.of(view=>({class:isVirtualEdgeActive(view.state)?'paraflow-virtual-tail-active'+(view.state.field(virtualTailState)?.side==='before'?' paraflow-virtual-head-active':''):''})),EditorView.baseTheme({
		'.cm-content > .paraflow-virtual-tail,.cm-content > .paraflow-virtual-head':{height:'auto',minHeight:'1lh',position:'relative',cursor:'text'},
		'.cm-content > .paraflow-virtual-head.paraflow-virtual-edge-inactive':{height:'0',minHeight:'0',overflow:'hidden'},
		'.paraflow-virtual-edge-body':{height:'1lh',minHeight:'1em'},
		'.paraflow-edge-first-block':{marginBlockStart:'0!important'},
		'.cm-content > .paraflow-edge-carrier, .markdown-source-view.mod-cm6.is-live-preview > &.paraflow-paragraph-editing-active .cm-content > .paraflow-edge-carrier:is(.cm-line,.paraflow-block-boundary-gap)':{height:'0!important',minHeight:'0!important',lineHeight:'0!important',paddingBlock:'0!important',border:'0!important',marginBlock:'0!important'},
		'.paraflow-virtual-tail-caret':{display:'inline',height:'auto',verticalAlign:'baseline',borderLeft:'1px solid currentColor',visibility:'hidden',animation:'steps(1) cm-blink 1.2s infinite'},
		'.paraflow-virtual-tail-caret-static':{animationName:'none'},
		'&.cm-focused.paraflow-virtual-tail-active .paraflow-virtual-tail-caret':{visibility:'visible'},
		'&.paraflow-virtual-tail-active .cm-cursor':{visibility:'hidden'},
		'&.paraflow-virtual-tail-active .cm-content':{caretColor:'transparent !important'},
	})];
}
