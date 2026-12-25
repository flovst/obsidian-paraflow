import { createDetachedEl } from '../../dom';
import { blockWidgetShell, blockWidgetContent } from '../runtime/block-widget-shell.js';
import {clearTableActivationResume,clearTableFocus,hasTableActivationRequest,hasTableFocusOrActivation,hasTableFocusRequest,requestTableFocus,resumeHtmlActivationFocus,restoreTableFocus,tableFocusOwner,type TableFocusBookmark} from './focus-handoff';
import {Language} from '@codemirror/language';
import {Prec,StateEffect,StateField,type EditorState,type Extension,type Range,type StateEffectType} from '@codemirror/state';
import {Decoration,EditorView,ViewPlugin,WidgetType} from '@codemirror/view';
import {compositionEnded,compositionStarted} from '../runtime/input-state';
import {isSingleLineBlockStructureStable} from '../runtime/source-markdown';
import {isNumberingIntentEffect} from '../structured-list/numbering-intent';
import {findEditableTableSources,recordTableDocChange,TableEditSession,type TableSource} from './edit-session';
import type {TableEditingOptions} from './editing-types';
import {HtmlTableController,insertedRowFocus} from './html-editor';
import {createTable,gridToHtml,TableSerializationError,type HtmlTable} from './serialization';
import {invertedEffects,isolateHistory} from '@codemirror/commands';
import {NativeTableTarget} from './native-target';
import {clearTableActions,showTableActions} from './table-actions';
import {isTableMenuTarget} from './native-menu';
import {TableFocusToolbar,type TableToolbarTarget} from './focus-toolbar';
import {deleteMarkdownTracks,insertMarkdownTrack,markdownDimensions} from './toolbar-source';
import {tableMergeActions} from './merge-actions';
import type {TableMenuItem} from './popup';
import {showTableContextMenu} from './html-context-menu';
import {tableSourceActions} from './source-actions';
import {nativeSourceMenu} from './native-source-menu';
import {NativeTableControls} from './native-controls';
import {NativeTableDragPreview} from './native-drag-preview';
import {trackHistory} from './track-drag';
import {NativeTableTextSelection} from './native-text-selection';
import {createNativeTableKeyboardExit} from './native-keyboard-exit';
import {createNativeTableTailOwner} from './native-tail-owner';
import {createTableKeyboardEntry} from './keyboard-entry';
import {createTableKeyboardBoundaries} from './keyboard-boundaries';
import {listTableBoundaryRows} from './list-boundary-spacing';
import {containerBlockFrame,containerPresentation,wrapContainerBlock,type ContainerFrame} from '../callout/container-surface';
import {recordCalloutLineage} from '../callout/projection';
import {admittedFragment} from './admitted-dom';
import {setEdgePointer,setVirtualTail,virtualTailState} from '../runtime/virtual-tail';
import {isLineAttributesEffect} from '../runtime/rendered-dom-ownership';
import {renderedSourcePointerPosition} from '../runtime/rendered-source-click';
import {selectionPointerPressed} from '../runtime/selection-session';
import {moveTableTracks} from './track-movement';
import {tableSourceRevealState} from './source-reveal';
import {tableLinkMenuItems,tableLinkTarget} from './link-actions';
import {NativeTableLinkInteraction} from './native-link-interaction';

const controllers=new WeakMap<EditorView,Set<HtmlTableController>>();
const domControllers=new WeakMap<HTMLElement,HtmlTableController>();
const nativeContexts=new WeakMap<EditorView,{target:HTMLElement;point:{x:number;y:number};linkTarget:string|null}>();
const actionLifecycles=new WeakMap<EditorView,symbol>();
const nativeLinkOwners=new WeakMap<EditorView,NativeTableLinkInteraction>();

export function ownsTableLinkGesture(view:EditorView,target:Element,options:TableEditingOptions):boolean {
	if(!options.isActive(view)||options.isActiveView?.(view)===false||options.editLinksOnPlainClick?.()===false)return false;
	return Array.from(controllers.get(view)??[]).some(controller=>controller.dom.contains(target))||nativeLinkOwners.get(view)?.owns(target)===true;
}

function toolbarTarget(view:EditorView,context:HTMLElement|null):TableToolbarTarget|null {
	const active=view.dom.ownerDocument.activeElement as HTMLElement|null;
	const hit=context?.closest('td,th')?context:active;
	const controller=Array.from(controllers.get(view)??[]).find(candidate=>!!hit&&candidate.dom.contains(hit));
	if(controller){const table=controller.session.table;return {source:controller.session.target,element:controller.dom.querySelector('table')!,cell:hit?.closest<HTMLElement>('td,th')??null,rows:table.rows,columns:table.columns,firstColumn:controller.trackRectangle.left,lastColumn:controller.trackRectangle.right,html:controller};}
	const widget=hit?.closest<HTMLElement>('.cm-table-widget')??view.dom.querySelector<HTMLElement>('.cm-table-widget.has-focus');
	if(!widget||!view.dom.contains(widget))return null;
	const table=widget.querySelector<HTMLTableElement>('table');if(!table)return null;
	const position=view.posAtDOM(widget);const source=findEditableTableSources(view.state).find(source=>source.kind==='markdown'&&!source.container&&source.from<=position&&position<=source.to);if(!source)return null;
	const cell=hit?.closest<HTMLTableCellElement>('td,th')??table.querySelector<HTMLTableCellElement>('td,th');
	const selected=Array.from(table.querySelectorAll<HTMLTableCellElement>('.is-selected')).filter(element=>element.matches('td,th'));
	const columns=(selected.length&&(!cell||selected.includes(cell))?selected:cell?[cell]:[]).map(element=>element.cellIndex);
	return {source,element:table,cell,...markdownDimensions(source.source),firstColumn:columns.length?Math.min(...columns):0,lastColumn:columns.length?Math.max(...columns):0};
}

class TableWidget extends WidgetType {
	constructor(readonly session:TableEditSession,readonly options:TableEditingOptions,readonly frame:ContainerFrame|null){super();}
	eq(other:TableWidget):boolean {
		const target = this.session.target, previous = other.session.target;
		return target.from === previous.from && target.source === previous.source &&
			target.container?.rawSource === previous.container?.rawSource &&
			target.container?.kind === previous.container?.kind && target.container?.depth === previous.container?.depth &&
			this.listDepth === other.listDepth &&
			target.container?.task === previous.container?.task && this.frame?.key === other.frame?.key;
	}
	private get listDepth(): number | undefined {
		const container = this.session.target.container;
		return container?.kind === 'list' ? container.depth : container?.listDepth;
	}
	private listStyle(root:HTMLElement, depth:number):void {
		root.style.setProperty('--paraflow-table-list-depth', String(depth - 1));
		root.style.setProperty('--paraflow-table-list-hanging', this.session.target.container?.task ? '0px' : '.625em');
	}
	toDOM(view:EditorView):HTMLElement {
		const controller=new HtmlTableController(view,this.session,this.options);let set=controllers.get(view);if(!set){set=new Set();controllers.set(view,set);}set.add(controller);
		let root = controller.dom;
		const depth = this.listDepth;
		if (depth !== undefined) {
			root=createDetachedEl(view.dom.ownerDocument, 'div');root.className='paraflow-list-table-container';root.contentEditable='false';
			this.listStyle(root, depth);root.append(controller.dom);
		}
		root = blockWidgetShell(wrapContainerBlock(view, root, this.frame));
		domControllers.set(root, controller);
		return root;
	}
	updateDOM(dom:HTMLElement,view:EditorView):boolean {
		const content=blockWidgetContent(dom);
		if(content.dataset.paraflowContainerFrame!==this.frame?.key)return false;
		const body = this.frame ? content.lastElementChild as HTMLElement : content, depth = this.listDepth;
		if (body.classList.contains('paraflow-list-table-container') !== (depth !== undefined)) return false;
		if (depth !== undefined) this.listStyle(body, depth);
		const controller=domControllers.get(dom);if(!controller||controller.view!==view)return false;controller.update(this.session);return true;
	}
	destroy(dom:HTMLElement):void {
		const controller=domControllers.get(dom);if(!controller)return;controller.destroy();controllers.get(controller.view)?.delete(controller);domControllers.delete(dom);
	}
	ignoreEvent():boolean{return true;}
}

const quoteLinePrefixPattern = /^(?:[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)*[ \t]*>/u;
interface BuiltTableEntry {
	readonly table: TableSource;
	readonly before: boolean;
	readonly after: boolean;
	readonly frame: ContainerFrame | null;
	readonly envelope: HtmlTable;
	readonly range: Range<Decoration>;
}

export function createTableEditingExtension(options:TableEditingOptions):Extension {
	const activation=StateEffect.define<{active:boolean;containers:boolean}>();
	const build=(
		state:EditorState,
		tables:readonly TableSource[],
		active:boolean,
		containers:boolean,
		previous:ReadonlyMap<string,HtmlTable>,
		prevEntries:readonly BuiltTableEntry[]=[],
		reuse:{oldEditFrom:number;oldEditTo:number;delta:number}|null=null,
	)=>{
		const models=new Map<string,HtmlTable>();
		const entries:BuiltTableEntry[]=[];
		if(!active)return {decorations:Decoration.none,models,entries};
		const ranges:Range<Decoration>[]=[];
		const edge=state.field(virtualTailState,false);
		const revealedFrom=state.field(tableSourceRevealState)?.from;
		let prevCursor=0;
		for(const table of tables){
			if(table.container?table.container.kind==='quote'&&!containers:table.kind!=='html')continue;
			if(revealedFrom===table.from)continue;
			let matchedPrev:BuiltTableEntry|undefined;
			if(reuse){
				while(prevCursor<prevEntries.length){
					const cand=prevEntries[prevCursor]!;
					if(cand.table===table||(cand.table.from+reuse.delta===table.from&&cand.table.to+reuse.delta===table.to&&cand.table.source===table.source&&cand.table.kind===table.kind)){
						matchedPrev=cand;prevCursor++;break;
					}
					if(cand.table.from+Math.min(0,reuse.delta)>table.from)break;
					prevCursor++;
				}
			}
			try{
				const before=!!edge&&edge.side==='before'&&!table.container&&!state.sliceDoc(0,Math.min(table.from,256)).trim()&&!state.sliceDoc(0,table.from).trim();
				const after=!!edge&&edge.side!=='before'&&!table.container&&!state.sliceDoc(table.to,Math.min(state.doc.length,table.to+256)).trim()&&!state.sliceDoc(table.to).trim();
				const lineText=state.doc.lineAt(table.from).text;
				const needsQuoteFrame=table.container?.kind==='quote'||quoteLinePrefixPattern.test(lineText);
				let frame:ContainerFrame|null=null;
				if(needsQuoteFrame){
					const outer=matchedPrev?.frame?.rails.cards[0];
					if(matchedPrev?.frame&&outer&&reuse&&(
						(matchedPrev.table===table&&reuse.oldEditFrom>outer.to+2)||
						(matchedPrev.table.from+reuse.delta===table.from&&reuse.oldEditTo+2<outer.from&&(outer.listDepth??0)===0&&lineText.startsWith('>'))
					)){
						frame=matchedPrev.frame;
					}else{
						frame=containerBlockFrame(state,table.from,table.to);
					}
				}
				const key=table.kind+':'+table.source;
				if(matchedPrev&&matchedPrev.table===table&&matchedPrev.before===before&&matchedPrev.after===after&&matchedPrev.frame?.key===frame?.key){
					models.set(key,matchedPrev.envelope);
					entries.push(matchedPrev);
					ranges.push(matchedPrev.range);
					continue;
				}
				const session=new TableEditSession(table,table.to,matchedPrev?.envelope??models.get(key)??previous.get(key));
				models.set(key,session.envelope);
				const range=Decoration.replace({block:true,...(before?{inclusiveStart:false}:{}),...(after?{inclusiveEnd:false}:{}),widget:new TableWidget(session,options,frame)}).range(table.from,table.to);
				entries.push({table,before,after,frame,envelope:session.envelope,range});
				ranges.push(range);
			}catch{/* Unsupported HTML retains the native/source editor; commands report its exact reason. */}
		}
		const hasListTable=tables.some(t=>t.container?.kind==='list');
		if(hasListTable){
			for(const [from,gap] of listTableBoundaryRows(state,tables))ranges.push(Decoration.line({class:'paraflow-block-boundary-gap',attributes:{'data-paraflow-before':gap.before,'data-paraflow-after':gap.after}}).range(from));
		}
		return {decorations:Decoration.set(ranges,true),models,entries};
	};
	const field=StateField.define({
		create(state){return {tables:findEditableTableSources(state),active:false,containers:false,decorations:Decoration.none,models:new Map<string,HtmlTable>(),entries:[] as readonly BuiltTableEntry[]};},
		update(value,tr){
			if(tr.docChanged){
				recordTableDocChange(tr.startState.doc,tr.newDoc,tr.changes);
				recordCalloutLineage(tr);
			}
			const active=tr.effects.find(effect=>effect.is(activation))?.value;
			const languageSetState=Reflect.get(Language,'setState') as StateEffectType<unknown>;
			const hasTableEffect=tr.effects.some(effect=>!effect.is(compositionStarted)&&!effect.is(compositionEnded)&&!effect.is(setVirtualTail)&&!effect.is(setEdgePointer)&&!isNumberingIntentEffect(effect)&&!isLineAttributesEffect(effect)&&!effect.is(languageSetState));
			const tables=findEditableTableSources(tr.state);
			if(active===undefined&&!tr.reconfigured&&tr.startState.field(virtualTailState,false)===tr.state.field(virtualTailState,false)&&tr.startState.field(tableSourceRevealState,false)===tr.state.field(tableSourceRevealState,false)){
				if(tables===value.tables&&(!hasTableEffect||!tables.some(t=>t.container?.kind==='quote')))return value;
				if(!value.active)return {...value,tables};
				if(!tables.length&&!value.tables.length)return value;
				const needsBuild=(list:readonly TableSource[])=>list.some(t=>t.container?t.container.kind!=='quote'||value.containers:t.kind==='html');
				if(!needsBuild(tables)&&!needsBuild(value.tables))return {...value,tables};
				if(tables.length===value.tables.length&&!tr.state.field(virtualTailState,false)&&tables.every((t,i)=>t===value.tables[i])&&!tables.some(t=>t.container?.kind==='list'||t.container?.kind==='quote'))return value;
			}
			let reuse:{oldEditFrom:number;oldEditTo:number;delta:number}|null=null;
			if(tr.docChanged&&!tr.reconfigured&&!hasTableEffect){
				let oldEditFrom=Infinity,oldEditTo=-1,delta=0,safe=true;
				tr.changes.iterChangedRanges((fromA,toA,fromB,toB)=>{
					if(!safe)return;
					if(!isSingleLineBlockStructureStable(tr.startState.doc,tr.newDoc,fromA,toA,fromB,toB)){safe=false;return;}
					if(fromA<oldEditFrom)oldEditFrom=fromA;
					if(toA>oldEditTo)oldEditTo=toA;
					delta+=(toB-fromB)-(toA-fromA);
				});
				if(safe)reuse={oldEditFrom,oldEditTo,delta};
			}
			const enabled=active?.active??value.active,containers=active?.containers??value.containers;
			const built=build(tr.state,tables,enabled,containers,value.models,value.entries,reuse);
			if(
				active===undefined&&built.entries.length===value.entries.length&&
				built.entries.every((e,i)=>e===value.entries[i])&&
				!tables.some(t=>t.container?.kind==='list')&&!value.tables.some(t=>t.container?.kind==='list')
			){
				return {...value,tables};
			}
			return {tables,active:enabled,containers,...built};
		},provide:field=>Prec.highest(EditorView.decorations.from(field,value=>value.decorations)),
	});
	return [tableSourceRevealState,tableFocusOwner.of(view=>options.isActive(view)&&options.isActiveView?.(view)!==false),EditorView.editorAttributes.of(view=>({class:hasTableActivationRequest(view)?'paraflow-table-focus-pending':''})),EditorView.baseTheme({'&.paraflow-table-focus-pending > .cm-scroller .cm-cursorLayer':{visibility:'hidden'},'&.paraflow-table-focus-pending > .cm-scroller .cm-content':{caretColor:'transparent'},':is(.paraflow-block-widget-shell, .paraflow-container-block) > .paraflow-list-table-container':{boxSizing:'border-box',
		paddingInlineStart:'calc(var(--paraflow-live-list-base-indent, .5em) + var(--paraflow-table-list-depth) * var(--paraflow-live-list-indent, 30px) + var(--paraflow-live-list-content-offset, .75em) + var(--paraflow-table-list-hanging))'},
		'.paraflow-list-table-container > .paraflow-html-table-editor':{marginBlock:'0'}}),
		invertedEffects.of(transaction=>transaction.effects.filter(effect=>effect.is(insertedRowFocus)||effect.is(trackHistory))),
		createNativeTableTailOwner(options),createNativeTableKeyboardExit(options),createTableKeyboardBoundaries(options,(view,cell)=>{
			const controller=Array.from(controllers.get(view)??[]).find(candidate=>candidate.dom.contains(cell));
			if(controller){const removed=controller.session.table.rows===1;controller.deleteCurrent('row',true);if(removed)view.focus();return true;}
			const target=NativeTableTarget.fromView(view,cell,false);if(!target)return false;
			const row=(cell.parentElement as HTMLTableRowElement).rowIndex;
			const next=deleteMarkdownTracks(target.session.target.source,'row',row,row);
			let focus;
			if(next){
				const session=new TableEditSession({...target.session.target,source:next}),position={row:Math.min(row,session.table.rows-1),column:cell.cellIndex};
				const model=session.table.cells.find(candidate=>candidate.row===position.row&&candidate.column===position.column)!;
				focus={cell:position,from:0,to:0,text:admittedFragment(view.dom.ownerDocument,model.html).textContent??''};
			}
			target.replaceSource(next,{kind:'delete',index:row,count:1},focus);if(!next)view.focus();return true;
		},(view,cell)=>{
			const controller=Array.from(controllers.get(view)??[]).find(candidate=>candidate.dom.contains(cell));
			if(controller){controller.insertRowAfter(Number(cell.dataset.pfRow));return true;}
			const target=toolbarTarget(view,cell);if(!target)return false;
			const row=(cell.parentElement as HTMLTableRowElement).rowIndex+1;
			const to=Math.min(target.source.to,view.state.doc.line(view.state.doc.lineAt(target.source.from).number+cell.closest('table')!.rows.length).to);
				const next=insertMarkdownTrack(view.state.doc.sliceString(target.source.from,to),'row',row);
			NativeTableTarget.replaceMarkdownSource(view,target.source,cell,next,{cell:{row,column:0},from:0,to:0,text:''},to);return true;
		},(view,cell,axis,direction)=>{
   try{const target=Array.from(controllers.get(view)??[]).find(candidate=>candidate.dom.contains(cell))??NativeTableTarget.fromView(view,cell);if(!target)return false;moveTableTracks(target,axis,direction);
    // Keep repeated keys in the cell when the host has already mounted its replacement.
    if(target instanceof NativeTableTarget)restoreTableFocus(view,true,()=>false);
   }
   catch(error){options.notify(error instanceof Error?error.message:String(error));}
   return true;
  }),createTableKeyboardEntry(options),field,ViewPlugin.define(view=>{
		let destroyed=false;let pending=false;let surface:HTMLElement|null=null;
		let lifecycle=Symbol();actionLifecycles.set(view,lifecycle);
		const nativeControls=new NativeTableControls(view.dom,()=>options.getHideAddControls?.()??true,()=>options.isActive(view)&&options.isActiveView?.(view)!==false);
		const nativeDragPreview=new NativeTableDragPreview(view,()=>options.isActive(view)&&options.isActiveView?.(view)!==false);
		const nativeTextSelection=new NativeTableTextSelection(view,()=>options.isActive(view)&&options.isActiveView?.(view)!==false,()=>!options.isActive(view)&&options.isActiveView?.(view)!==false&&(options.isSourceMode?.(view)??true));
		const nativeLinks=new NativeTableLinkInteraction(view,options);nativeLinkOwners.set(view,nativeLinks);
		const toolbar=new TableFocusToolbar(view,options,context=>toolbarTarget(view,context));
		const restoreHtml=(from:number,bookmark:TableFocusBookmark)=>{
			const controller=Array.from(controllers.get(view)??[]).find(controller=>controller.session.target.from===from);if(!controller)return false;
			const rectangle=bookmark.rectangle;if(rectangle)controller.select({row:rectangle.top,column:rectangle.left},{row:rectangle.bottom,column:rectangle.right});
			controller.restoreTextSelection(bookmark);return true;
		};
		const restoreSourceSelection=()=>Array.from(controllers.get(view)??[]).some(controller=>controller.restoreSourceSelection());
		// Source gestures focus the outer editor before publishing their range; the prior cell cannot reclaim it.
		const sourceGesture=()=>renderedSourcePointerPosition(view)!==null||selectionPointerPressed(view.state);
		// Keep the semantic HTML destination through the host's final mode-focus call.
		// eslint-disable-next-line @typescript-eslint/unbound-method -- restored verbatim and invoked with its original view receiver.
		const originalFocus=view.focus,focusWasOwn=Object.prototype.hasOwnProperty.call(view,'focus'),focus=()=>{if(!sourceGesture()&&options.isActive(view)&&options.isActiveView?.(view)!==false&&(resumeHtmlActivationFocus(view,restoreHtml)||restoreSourceSelection()))return;originalFocus.call(view);};view.focus=focus;
		// Native cell editors can stop bubbling before the root editor sees the menu.
		const captureContext=(event:MouseEvent)=>{
			nativeContexts.delete(view);
			const target=event.target as HTMLElement|null;
			if(!options.isActive(view)||!target||target.nodeType!==1)return;
			nativeContexts.set(view,{target,point:{x:event.clientX,y:event.clientY},linkTarget:tableLinkTarget(target)});
			if(target.closest('.cm-table-widget td,.cm-table-widget th')){
				try{if(showCurrentTableMenu(view,options,{x:event.clientX,y:event.clientY},true)){event.preventDefault();event.stopPropagation();}}
				catch(error){options.notify(error instanceof Error?error.message:String(error));}
			}
		};
		view.dom.addEventListener('contextmenu',captureContext,true);
		const refresh=()=>{
			if(pending||destroyed)return;pending=true;
			queueMicrotask(()=>{
				pending=false;if(destroyed)return;
				if(surface!==view.dom.parentElement){surface=view.dom.parentElement;observer.disconnect();observer.observe(view.contentDOM,{childList:true,subtree:true});if(surface?.matches('.markdown-source-view.mod-cm6'))observer.observe(surface,{attributes:true,attributeFilter:['class']});}
				const active=options.isActive(view),containers=view.state.facet(containerPresentation).some(owner=>owner.isActive(view)&&owner.isActiveState?.(view.state)!==false);
				nativeControls.update(active);for(const controller of controllers.get(view)??[])controller.refreshOptions();
				const previous=view.state.field(field);if(active!==previous.active||containers!==previous.containers)view.dispatch({effects:activation.of({active,containers})});
				if(hasTableFocusRequest(view)){
					const restored=restoreTableFocus(view,active&&options.isActiveView?.(view)!==false,restoreHtml);
					if(restored)toolbar.schedule();
				}
				else if(active&&!previous.active&&view.hasFocus&&options.isActiveView?.(view)!==false)restoreSourceSelection();
				nativeTextSelection.refresh();
			});
		};
		const cancelFocus=(event:Event)=>{
			if(!hasTableFocusOrActivation(view))return;
			const target=event.target as HTMLElement;
			if(isTableMenuTarget(target))return;
			if(event.type==='focusin'&&(target===view.dom.ownerDocument.body||target===view.contentDOM))return;
			if(target.closest?.('.paraflow-table-toolbar,.paraflow-table-menu,.paraflow-table-size-popup,.modal,.modal-container'))return;
			clearTableFocus(view);
		};
		const cancelActivation=()=>{if(!hasTableFocusOrActivation(view))return;clearTableActivationResume(view);if(hasTableActivationRequest(view))clearTableFocus(view);};
		view.dom.ownerDocument.addEventListener('pointerdown',cancelFocus,true);view.dom.ownerDocument.addEventListener('focusin',cancelFocus,true);view.dom.addEventListener('keydown',cancelActivation,true);
		const hasTableWidgetNode=(nodes:NodeList):boolean=>{
			for(let i=0;i<nodes.length;i++){
				const node=nodes[i]!;if(node.nodeType!==1)continue;
				const el=node as HTMLElement;
				if(el.classList.contains('cm-table-widget')||el.getElementsByClassName('cm-table-widget').length>0)return true;
			}
			return false;
		};
		const onMutation=(records:MutationRecord[])=>{
			if(pending||destroyed)return;
			if(hasTableFocusRequest(view)||nativeTextSelection.hasWork()||nativeControls.hasDisconnectedWidget){refresh();return;}
			for(let i=0;i<records.length;i++){
				const r=records[i]!;
				if(r.type==='attributes'||hasTableWidgetNode(r.addedNodes)||hasTableWidgetNode(r.removedNodes)){refresh();return;}
				const target=r.target.nodeType===1?r.target as Element:r.target.parentElement;
				if(target?.closest?.('.cm-table-widget')){refresh();return;}
			}
		};
		const observer=new view.dom.ownerDocument.defaultView!.MutationObserver(onMutation);observer.observe(view.contentDOM,{childList:true,subtree:true});
		refresh();return {update(update){
			if(update.docChanged||update.selectionSet)clearTableActivationResume(view);
			const active=options.isActive(view);
			if(!active)actionLifecycles.set(view,lifecycle=Symbol());
			if(update.docChanged||!active){clearTableActions(view);nativeContexts.delete(view);toolbar.hide();const set=controllers.get(view);if(set)for(const controller of set)controller.clearPreview();}
			if(toolbar.hasActiveContext()||hasTableFocusRequest(view))toolbar.schedule();
			const currentField=view.state.field(field);
			const containers=view.state.facet(containerPresentation).some(owner=>owner.isActive(view)&&owner.isActiveState?.(view.state)!==false);
			nativeControls.repairClasses(active);
			const languageSetState=Reflect.get(Language,'setState') as StateEffectType<unknown>;
			if(surface!==view.dom.parentElement||active!==currentField.active||containers!==currentField.containers||hasTableFocusRequest(view)||nativeTextSelection.hasWork()||nativeControls.hasDisconnectedWidget||update.transactions.some(tr=>tr.reconfigured||tr.effects.some(e=>!e.is(compositionStarted)&&!e.is(compositionEnded)&&!e.is(setVirtualTail)&&!e.is(setEdgePointer)&&!isNumberingIntentEffect(e)&&!isLineAttributesEffect(e)&&!e.is(languageSetState))))refresh();
			const history=update.transactions.find(tr=>tr.docChanged&&(tr.isUserEvent('undo')||tr.isUserEvent('redo')));
			const moved=history?.effects.find(effect=>effect.is(trackHistory))?.value;
			const inserted=history?.effects.find(effect=>effect.is(insertedRowFocus));
			if(history&&moved){
				const {from,before,after}=moved;
				const selection=history.newSelection.main;
				const target=findEditableTableSources(history.state).find(table=>table.from===from);
				if(target&&selection.empty&&(history.isUserEvent('redo')||selection.head>=from&&selection.head<=target.to)){
					requestTableFocus(view,history,from,history.isUserEvent('redo')?after:before,true);
					refresh();
				}
				// Removing a focused cell can leave the document body handling the next shortcut.
				queueMicrotask(()=>{
					const doc=view.dom.ownerDocument;
					if(!destroyed&&view.state.doc===history.newDoc&&doc.activeElement===doc.body&&options.isActive(view)&&options.isActiveView?.(view)!==false&&!sourceGesture())view.focus();
				});
			}else if(history?.isUserEvent('redo')&&inserted){
				requestTableFocus(view,history,history.newSelection.main.head,inserted.value);
			}else if(history){
				const state=view.state;
				// Host display effects may create another state before the restored widget receives focus.
				queueMicrotask(()=>{if(!destroyed&&view.state.doc===state.doc&&view.state.selection.eq(state.selection)&&options.isActive(view)&&options.isActiveView?.(view)!==false&&!sourceGesture())restoreSourceSelection();});
			}
			if(update.selectionSet||!active)for(const controller of controllers.get(view)??[]){const selection=view.state.selection.main,target=controller.session.target;if(!active||selection.from<target.from||selection.to>target.to)controller.releaseSelection();}
			nativeDragPreview.refreshOwnership();
		},destroy(){destroyed=true;clearTableFocus(view);if(view.focus===focus){if(focusWasOwn)view.focus=originalFocus;else Reflect.deleteProperty(view,'focus');}view.dom.ownerDocument.removeEventListener('pointerdown',cancelFocus,true);view.dom.ownerDocument.removeEventListener('focusin',cancelFocus,true);view.dom.removeEventListener('keydown',cancelActivation,true);if(actionLifecycles.get(view)===lifecycle)actionLifecycles.delete(view);observer.disconnect();nativeControls.destroy();nativeDragPreview.destroy();nativeTextSelection.destroy();nativeLinks.destroy();nativeLinkOwners.delete(view);toolbar.destroy();view.dom.removeEventListener('contextmenu',captureContext,true);clearTableActions(view);for(const controller of controllers.get(view)??[])controller.destroy();controllers.delete(view);nativeContexts.delete(view);}};
	})];
}

export function canEditCurrentTable(view:EditorView,options:TableEditingOptions,fromContextMenu=false):boolean {
	if(!options.isActive(view))return false;
	if(fromContextMenu){
		const context=nativeContexts.get(view);
		if(!context||!view.dom.contains(context.target)||!context.target.closest('td,th'))return false;
		const position=view.posAtDOM(context.target.closest('.cm-table-widget')??context.target);
		return findEditableTableSources(view.state).some(table=>table.from<=position&&position<=table.to);
	}
	const source=findEditableTableSources(view.state);const position=view.state.selection.main.head;
	return source.some(table=>table.from<=position&&position<=table.to)||Array.from(controllers.get(view)??[]).some(controller=>controller.dom.contains(view.dom.ownerDocument.activeElement));
}

export function currentTableMergeActions(view:EditorView,options:TableEditingOptions):TableMenuItem[] {
	const lifecycle=actionLifecycles.get(view);
	if(!lifecycle||!canEditCurrentTable(view,options,true))return [];
	const context=nativeContexts.get(view)!;
	try{
		const target=Array.from(controllers.get(view)??[]).find(controller=>controller.dom.contains(context.target))??NativeTableTarget.fromView(view,context.target,false);
		return target?tableMergeActions(target,options,()=>{if(actionLifecycles.get(view)!==lifecycle)throw new Error('表格编辑目标已变化，请重新选择。');}):[];
	}catch(error){if(error instanceof TableSerializationError)return [];throw error;}
}

export function currentTableSourceActions(view:EditorView,options:TableEditingOptions):TableMenuItem[] {
	const lifecycle=actionLifecycles.get(view),context=nativeContexts.get(view);
	if(!lifecycle||!context||!canEditCurrentTable(view,options,true))return [];
	const controller=Array.from(controllers.get(view)??[]).find(controller=>controller.dom.contains(context.target));
	const position=controller?.session.target.from??view.posAtDOM(context.target.closest('.cm-table-widget')??context.target);
	const source=findEditableTableSources(view.state).find(source=>source.from<=position&&position<=source.to)!;
	return tableSourceActions(view,source,options,context.target.closest('td,th'),controller,()=>{if(actionLifecycles.get(view)!==lifecycle)throw new Error('表格编辑目标已变化，请重新选择。');});
}

export function showCurrentTableMenu(view:EditorView,options:TableEditingOptions,point?:{x:number;y:number},fromContextMenu=false,objectOnly=false):boolean {
	if(!options.isActive(view))return false;
	if(fromContextMenu&&!canEditCurrentTable(view,options,true))return false;
	const position=view.state.selection.main.head;
	const context=fromContextMenu?nativeContexts.get(view):undefined;
	const controller=context?Array.from(controllers.get(view)??[]).find(controller=>controller.dom.contains(context.target)):
		Array.from(controllers.get(view)??[]).find(controller=>controller.dom.contains(view.dom.ownerDocument.activeElement))??Array.from(controllers.get(view)??[]).find(controller=>controller.session.target.from<=position&&position<=controller.session.target.to);
	const box=view.dom.getBoundingClientRect();const menuPoint=point??context?.point??{x:box.left+24,y:box.top+24};
	if(controller){if(objectOnly)showTableActions(controller,options,menuPoint);else controller.showContextMenu(menuPoint,context?.linkTarget);return true;}
	let target:NativeTableTarget|null;
	try{target=NativeTableTarget.fromView(view,context?.target??null);}
	catch(error){
		if(!(error instanceof TableSerializationError))throw error;
		const cell=context?.target.closest<HTMLElement>('td,th')??null;
		const anchor=cell?view.posAtDOM(cell.closest('.cm-table-widget')??cell):position;
		const source=findEditableTableSources(view.state).find(source=>source.from<=anchor&&anchor<=source.to);
		if(!source)return false;
		const links=objectOnly?[]:tableLinkMenuItems(view,context?.linkTarget??null,options),items=nativeSourceMenu(view,source,cell,options,objectOnly);
		options.showMenu!(view.dom.ownerDocument,menuPoint,[...links,...items.map((item,index)=>links.length&&index===0?{...item,separatorBefore:true}:item)]);return true;
	}
	if(!target)return false;
	if(objectOnly)showTableActions(target,options,menuPoint);else showTableContextMenu(target,options,menuPoint,undefined,context?.linkTarget);return true;
}

export async function insertNewTable(view:EditorView,options:TableEditingOptions):Promise<void> {
	if(!options.isActive(view))return;
	const before=view.state.doc;const selection=view.state.selection.main;const dimensions=await options.requestDimensions();if(!dimensions)return;
	if(view.state.doc!==before||!options.isActive(view))throw new Error('文档已变化，请重新选择插入位置。');
	const table=gridToHtml(createTable(dimensions.rows,dimensions.columns));
	const prefix=selection.from>0?'\n\n':'';const suffix=selection.to<view.state.doc.length?'\n\n':'';
	view.dispatch({changes:{from:selection.from,to:selection.to,insert:prefix+table+suffix},selection:{anchor:selection.from+prefix.length},annotations:isolateHistory.of('full')});
}

export type {TableEditingOptions,TableValueRequest} from './editing-types';
