import {StateEffect,type EditorState,type TransactionSpec} from '@codemirror/state';
import {admittedFragment} from './admitted-dom';
import {TableDragPreview,type TableDragPoint} from './drag-preview';
import type {TableEditSession} from './edit-session';
import type {TableFocusBookmark} from './focus-handoff';
import type {RowStructureChange} from './group-reconciliation';
import type {CellRectangle,TableAxis} from './model';
import {rowDropValidator} from './reordering';
import type {HtmlTable} from './serialization';
import {TableTrackDragCursor} from './track-drag-cursor';
import {markdownCellBoundary} from './toolbar-source';
import {type readTrackGeometry,trackDropTarget,type TrackDropTarget} from './track-geometry';

export interface TrackMove {
	readonly axis:TableAxis;
	readonly first:number;
	readonly last:number;
	readonly destination:number;
	readonly focus:TableFocusBookmark;
	readonly before:TableFocusBookmark;
}

export const trackHistory=StateEffect.define<{from:number;before:TableFocusBookmark;after:TableFocusBookmark}>({
	map:(value,changes)=>({...value,from:changes.mapPos(value.from)}),
});

/** Keep the native source selection in the dropped cell. A selection on the
 * table's opening pipe makes the host activate its first cell after the drop. */
export function trackMoveTransaction(state:EditorState,session:TableEditSession,source:string,move:TrackMove,change?:RowStructureChange):TransactionSpec {
	const {from,container}=session.target,{cell}=move.focus;
	const anchor=!container&&!/^\s*<table\b/iu.test(source)?from+markdownCellBoundary(source,cell.row,cell.column,'start'):from;
	return {...session.replace(state,source,change),selection:{anchor},effects:trackHistory.of({from,before:move.before,after:move.focus})};
}

interface TrackDragOptions {
	readonly root:HTMLElement;
	readonly widget:HTMLElement;
	readonly table:HTMLTableElement;
	readonly model:HtmlTable;
	readonly geometry:ReturnType<typeof readTrackGeometry>;
	readonly index:number;
	readonly selection?:CellRectangle;
	readonly isActive:()=>boolean;
	readonly finish:(move:TrackMove|null)=>void;
}

/** One captured gesture owns the preview and the release, even outside the table. */
export class TableTrackDrag {
	readonly cursor:TableTrackDragCursor;
	private readonly listeners:AbortController;
	private readonly preview:TableDragPreview;
	private readonly pointerId:number|undefined;
	private readonly first:number;
	private readonly last:number;
	private readonly grouped:boolean;
	private readonly allowed?: (destination:number)=>boolean;

	constructor(private readonly options:TrackDragOptions,event:MouseEvent|PointerEvent){
		const {root,widget,table,geometry,model,index,selection}=options;
		const {axis,blocks}=geometry,row=axis==='row',doc=table.ownerDocument,win=doc.defaultView!;
		const whole=selection&&(row
			?selection.left===0&&selection.right===model.table.columns-1&&selection.top<=index&&index<=selection.bottom
			:selection.top===0&&selection.bottom===model.table.rows-1&&selection.left<=index&&index<=selection.right);
		this.grouped=!!whole;
		const block=blocks.find(b=>b.first<=index&&index<=b.last)!;
		this.first=whole?(row?selection.top:selection.left):block.first;
		this.last=whole?(row?selection.bottom:selection.right):block.last;
		if(row)this.allowed=rowDropValidator(model,this.first,this.last);
		const cells=geometry.cells.filter((_,i)=>{
			const track=model.table.cells[i]![axis];
			return this.first<=track&&track<=this.last;
		});
		widget.dataset.pfTrackDrag=axis;
		this.preview=new TableDragPreview(table,cells,axis,{x:event.clientX,y:event.clientY},this.resolve);
		this.cursor=new TableTrackDragCursor(root,axis);
		this.cursor.move(event.target);

		this.pointerId='pointerId' in event?event.pointerId:undefined;
		this.listeners=new win.AbortController();
		const input=event.type==='pointerdown'?'pointer':'mouse';
		const listen={capture:true,signal:this.listeners.signal};
		doc.addEventListener(input==='pointer'?'pointermove':'mousemove',this.move,listen);
		doc.addEventListener(input==='pointer'?'pointerup':'mouseup',this.end,listen);
		doc.addEventListener('pointercancel',this.end,listen);
		doc.addEventListener('keydown',this.key,listen);
		for(const type of ['contextmenu','dragstart','drop'])doc.addEventListener(type,this.cancel,listen);
		win.addEventListener('blur',this.cancel,{signal:this.listeners.signal});
		win.addEventListener('resize',this.cancel,{signal:this.listeners.signal});
	}

	refreshOwnership():void {
		const {root,table,isActive}=this.options;
		if(!table.isConnected||!isActive()||!root.contains(table)||!this.preview.dom.isConnected||table.ownerDocument!==this.preview.dom.ownerDocument)this.cancel();
	}

	private resolve=(point:TableDragPoint,box:DOMRect):TrackDropTarget|null=>{
		const {geometry}=this.options;
		const coordinate=geometry.axis==='row'?point.y:point.x;
		const target=trackDropTarget(geometry.measure(box),this.first,this.last,coordinate,this.allowed);
		return target&&target.destination!==this.first?target:null;
	};

	private accepts(event:MouseEvent|PointerEvent):boolean {
		if('pointerId' in event&&event.pointerId!==this.pointerId)return false;
		this.refreshOwnership();
		return !this.listeners.signal.aborted;
	}
	private move=(event:MouseEvent|PointerEvent):void=>{
		if(!this.accepts(event))return;
		event.preventDefault();event.stopImmediatePropagation();
		this.cursor.move(event.target);
		this.preview.update({x:event.clientX,y:event.clientY});
	};
	private end=(event:MouseEvent|PointerEvent):void=>{
		if(!this.accepts(event))return;
		event.preventDefault();event.stopImmediatePropagation();
		if(event.type==='pointercancel'){this.cancel();return;}
		const target=this.resolve({x:event.clientX,y:event.clientY},this.options.table.getBoundingClientRect());
		this.finish(target?.destination);
	};
	private key=(event:KeyboardEvent):void=>{
		if(event.key!=='Escape')return;
		event.stopPropagation();
		this.cancel();
	};
	cancel=():void=>this.finish();

	private finish(destination?:number):void {
		if(this.listeners.signal.aborted)return;
		this.listeners.abort();
		this.cursor.destroy();this.preview.destroy();
		const {widget,model,geometry:{axis},finish}=this.options;
		delete widget.dataset.pfTrackDrag;
		if(destination===undefined){finish(null);return;}
		const {first,last}=this,row=axis==='row',end=destination+last-first;
		const cell=model.table.cells.find(c=>c[axis]===first&&(row?c.column:c.row)===0)!;
		const text=admittedFragment(widget.ownerDocument,cell.html).textContent??'';
		const rectangle=this.grouped?(row
			?{top:destination,bottom:end,left:0,right:model.table.columns-1}
			:{top:0,bottom:model.table.rows-1,left:destination,right:end}):undefined;
		const focus={cell:{row:row?destination:0,column:row?0:destination},from:0,to:0,text,rectangle};
		const before={...focus,cell:{row:cell.row,column:cell.column},rectangle:this.grouped?this.options.selection:undefined};
		finish({axis,first,last,destination,focus,before});
	}
}
