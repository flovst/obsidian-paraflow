import type {EditorView} from '@codemirror/view';
import {requestTableFocus} from './focus-handoff';
import {NativeTableTarget} from './native-target';
import {formatMarkdownTable,moveMarkdownTracks} from './toolbar-source';
import {TableTrackDrag,trackMoveTransaction} from './track-drag';
import {readTrackGeometry} from './track-geometry';

/** Own the complete reorder gesture so the host cannot start a second drag. */
export class NativeTableDragPreview {
	private drag:TableTrackDrag|null=null;
	private observer:MutationObserver|null=null;
	constructor(private readonly view:EditorView,private readonly isActive:()=>boolean){
		view.dom.addEventListener('pointerdown',this.start,true);
		view.dom.addEventListener('mousedown',this.start,true);
	}
	private start=(event:MouseEvent|PointerEvent):void=>{
		this.refreshOwnership();
		if(this.drag){event.preventDefault();event.stopImmediatePropagation();return;}
		if(!this.isActive()||this.view.state.readOnly||event.button!==0||('isPrimary' in event&&!event.isPrimary))return;
		const handle=(event.target as HTMLElement).closest?.<HTMLElement>('.table-col-drag-handle,.table-row-drag-handle');
		if(!handle||!this.view.dom.contains(handle))return;
		const widget=handle.closest<HTMLElement>('.cm-table-widget'),cell=handle.closest<HTMLTableCellElement>('td,th');
		const table=cell?.closest<HTMLTableElement>('table.table-editor');
		if(!widget||!cell||!table)return;
		const axis=handle.classList.contains('table-col-drag-handle')?'column':'row';
		const action=NativeTableTarget.fromView(this.view,cell,false);
		if(!action)return;
		event.preventDefault();event.stopImmediatePropagation();
		const {session,focusBookmark}=action,doc=this.view.state.doc;
		this.drag=new TableTrackDrag({
			root:this.view.dom,widget,table,model:session.envelope,geometry:readTrackGeometry(table,session.table,axis),
			index:focusBookmark.cell[axis],selection:focusBookmark.rectangle,
			isActive:()=>this.isActive()&&!this.view.state.readOnly&&this.view.state.doc===doc,
			finish:move=>{
				this.observer?.disconnect();this.observer=null;this.drag=null;
				if(!move)return;
				const source=formatMarkdownTable(moveMarkdownTracks(session.target.source,axis,move.first,move.last,move.destination));
				const transaction=this.view.state.update(trackMoveTransaction(this.view.state,session,source,move));
				requestTableFocus(this.view,transaction,session.target.from,move.focus,true);
				this.view.dispatch(transaction);
			},
		},event);
		this.observer=new MutationObserver(()=>this.refreshOwnership());
		this.observer.observe(this.view.dom,{childList:true,subtree:true});
	};
	refreshOwnership():void {this.drag?.refreshOwnership();}
	destroy():void {
		this.drag?.cancel();
		this.view.dom.removeEventListener('pointerdown',this.start,true);
		this.view.dom.removeEventListener('mousedown',this.start,true);
	}
}
