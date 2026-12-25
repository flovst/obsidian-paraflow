import { createDetachedEl } from '../../dom';
import type {TableAxis} from './model';
import type {TrackDropTarget} from './track-geometry';

export interface TableDragPoint {readonly x:number;readonly y:number;}

const contentStyles=['color','background-color','font-family','font-size','font-weight','font-style','line-height','text-align','text-decoration','vertical-align','white-space','overflow-wrap','word-break','direction','margin-top','margin-right','margin-bottom','margin-left','padding-top','padding-right','padding-bottom','padding-left','border-top','border-right','border-bottom','border-left'] as const;
const chrome='.table-col-drag-handle,.table-row-drag-handle,.table-row-btn,.table-col-btn,.table-drag-target,.cm-gutters,.cm-cursorLayer,.cm-selectionLayer,.cm-announced,.paraflow-html-table-rail,.markdown-embed-link,.edit-block-button';
let nextPreviewId=0;

function copyAppearance(style:CSSStyleDeclaration,clone:HTMLElement):void {
	for(const property of contentStyles)clone.style.setProperty(property,style.getPropertyValue(property));
}

function snapshotCell(source:HTMLTableCellElement,origin:{left:number;top:number},zoom:number):HTMLTableCellElement {
	const clone=source.cloneNode(true) as HTMLTableCellElement,win=source.ownerDocument.defaultView!;
	const computed=win.getComputedStyle(source);copyAppearance(computed,clone);
	// Absolutely positioned cells are blocks. Restore table-cell alignment and
	// the usable width of collapsed borders so a tight line does not wrap.
	const style=clone.style;
	if(style.verticalAlign==='middle')style.alignContent='center';
	else if(style.verticalAlign==='bottom')style.alignContent='end';
	if(computed.borderCollapse==='collapse'){
		for(const side of ['top','right','bottom','left']){
			const border=Number.parseFloat(computed.getPropertyValue(`border-${side}-width`));
			const padding=Number.parseFloat(computed.getPropertyValue(`padding-${side}`));
			if(border>0&&padding>0)style.setProperty(`padding-${side}`,`${Math.max(0,padding-border/2)}px`);
		}
	}
	const originals=Array.from(source.querySelectorAll<HTMLElement>('*'));const copies=Array.from(clone.querySelectorAll<HTMLElement>('*'));
	for(let index=0;index<originals.length;index++){
		const original=originals[index]!,copy=copies[index]!,style=win.getComputedStyle(original);
		if(original.hidden||style.display==='none'||style.visibility==='hidden')copy.remove();else copyAppearance(style,copy);
	}
	for(const node of clone.querySelectorAll(chrome))node.remove();
	for(const element of [clone,...Array.from(clone.querySelectorAll<HTMLElement>('*'))]){
		element.classList.remove('is-selected','mod-dragging','has-focus');
		element.removeAttribute('aria-selected');element.removeAttribute('data-pf-selection-edges');
		for(const name of element.getAttributeNames())if(name==='contenteditable'||name==='tabindex'||name==='autofocus'||name==='aria-label'||name==='aria-labelledby'||name.startsWith('on'))element.removeAttribute(name);
	}
	for(const editor of clone.querySelectorAll('.cm-editor')){const content=editor.querySelector('.cm-content');if(content)editor.replaceWith(content);}
	const box=source.getBoundingClientRect();
	clone.style.left=`${(box.left-origin.left)/zoom}px`;clone.style.top=`${(box.top-origin.top)/zoom}px`;
	clone.style.width=`${box.width/zoom}px`;clone.style.height=`${box.height/zoom}px`;
	return clone;
}

function snapshotTable(table:HTMLTableElement,selectedCells:readonly HTMLElement[],box:{left:number;top:number;width:number;height:number}):HTMLTableElement {
	const doc=table.ownerDocument;const snapshot=createDetachedEl(doc, 'table');snapshot.className='paraflow-table-drag-preview-table';copyAppearance(doc.defaultView!.getComputedStyle(table),snapshot);
	// The body portal loses editor zoom. Cell rectangles are already scaled,
	// while computed text, padding and borders are in local CSS pixels.
	const zoom=table.currentCSSZoom??1;
	snapshot.style.zoom=String(zoom);
	snapshot.style.width=`${box.width/zoom}px`;snapshot.style.height=`${box.height/zoom}px`;
	const rows=new Map<number,HTMLTableCellElement[]>();
	for(const cell of selectedCells as readonly HTMLTableCellElement[]){const index=(cell.parentElement as HTMLTableRowElement).rowIndex;const cells=rows.get(index)??[];cells.push(cell);rows.set(index,cells);}
	const body=createDetachedEl(doc, 'tbody');snapshot.append(body);
	for(const [,cells] of Array.from(rows).sort(([first],[second])=>first-second)){
		const row=createDetachedEl(doc, 'tr');body.append(row);
		for(const cell of cells.sort((a,b)=>a.cellIndex-b.cellIndex))row.append(snapshotCell(cell,box,zoom));
	}
	const ids=new Map<string,string>(),prefix=`pf-table-drag-${++nextPreviewId}-`;
	for(const element of snapshot.querySelectorAll<HTMLElement>('[id]')){const id=element.id,newId=prefix+id;ids.set(id,newId);element.id=newId;}
	for(const element of snapshot.querySelectorAll('*'))for(const attribute of element.attributes){
		const local=attribute.value.startsWith('#')?ids.get(attribute.value.slice(1)):undefined;
		if(local)element.setAttribute(attribute.name,`#${local}`);
		else if(attribute.value.includes('url('))element.setAttribute(attribute.name,attribute.value.replace(/url\((['"]?)#([^)'"\s]+)\1\)/gu,(value:string,quote:string,id:string)=>ids.has(id)?`url(${quote}#${ids.get(id)!}${quote})`:value));
	}
	return snapshot;
}

/** Render the content snapshot and insertion line in the same clipped frame. */
export class TableDragPreview {
	readonly dom:HTMLElement;
	readonly ghost:HTMLElement;
	private readonly startBox:DOMRect;
	private readonly contentBox:{left:number;top:number;width:number;height:number};
	private readonly clips:Array<{element:HTMLElement;x:boolean;y:boolean}>=[];
	private point:TableDragPoint;
	private frame:number|null=null;
	private destroyed=false;
	private readonly cue:HTMLElement;
	constructor(private readonly table:HTMLTableElement,selectedCells:readonly HTMLElement[],private readonly axis:TableAxis,private readonly start:TableDragPoint,
		private readonly resolve?:(point:TableDragPoint,box:DOMRect)=>TrackDropTarget|null){
		const doc=table.ownerDocument;this.startBox=table.getBoundingClientRect();this.point=start;
		for(let element=table.parentElement;element;element=element.parentElement){
			const style=doc.defaultView!.getComputedStyle(element),scroller=element.classList.contains('cm-scroller');
			const x=scroller||/(auto|scroll|hidden|clip)/u.test(style.overflowX||style.overflow),y=scroller||/(auto|scroll|hidden|clip)/u.test(style.overflowY||style.overflow);
			if(x||y)this.clips.push({element,x,y});
		}
		const boxes=selectedCells.map(cell=>cell.getBoundingClientRect());const left=Math.min(...boxes.map(box=>box.left)),top=Math.min(...boxes.map(box=>box.top));
		this.contentBox={left,top,width:Math.max(...boxes.map(box=>box.right))-left,height:Math.max(...boxes.map(box=>box.bottom))-top};
		this.dom=createDetachedEl(doc, 'div');this.dom.className='paraflow-table-drag-preview-layer';this.dom.setAttribute('aria-hidden','true');this.dom.setAttribute('inert','');
		this.ghost=createDetachedEl(doc, 'div');this.ghost.className=`paraflow-table-drag-preview mod-${axis==='column'?'col':'row'}`;this.ghost.style.width=`${this.contentBox.width}px`;this.ghost.style.height=`${this.contentBox.height}px`;
		this.cue=createDetachedEl(doc,'div');this.cue.className='paraflow-table-drag-cue';this.cue.dataset.pfAxis=axis;this.cue.hidden=true;
		this.ghost.append(snapshotTable(table,selectedCells,this.contentBox));this.dom.append(this.ghost,this.cue);doc.body.append(this.dom);this.position();
		doc.addEventListener('scroll',this.schedule,true);doc.defaultView!.addEventListener('resize',this.schedule);
	}
	update(point:TableDragPoint):void {this.point=point;this.schedule();}
	private schedule=():void=>{
		if(this.destroyed||this.frame!==null)return;
		this.frame=this.dom.ownerDocument.defaultView!.requestAnimationFrame(()=>{this.frame=null;this.position();});
	};
	private clipBounds(table:DOMRect):{left:number;top:number;right:number;bottom:number} {
		const win=this.table.ownerDocument.defaultView!;
		let left=Math.max(0,table.left),top=Math.max(0,table.top),right=Math.min(win.innerWidth,table.right),bottom=Math.min(win.innerHeight,table.bottom);
		for(const clip of this.clips){
			const box=clip.element.getBoundingClientRect();
			if(clip.x){left=Math.max(left,box.left);right=Math.min(right,box.right);}
			if(clip.y){top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);}
		}
		return {left,top,right,bottom};
	}
	private position():void {
		if(!this.table.isConnected||this.table.ownerDocument!==this.dom.ownerDocument){this.destroy();return;}
		const table=this.table.getBoundingClientRect(),{left,top,right,bottom}=this.clipBounds(table);
		const target=this.resolve?.(this.point,table);
		this.dom.hidden=right<=left||bottom<=top;
		for(const [property,value] of [['left',left],['top',top],['width',Math.max(0,right-left)],['height',Math.max(0,bottom-top)]] as const){const pixels=`${value}px`;if(this.dom.style.getPropertyValue(property)!==pixels)this.dom.style.setProperty(property,pixels);}
		const x=this.contentBox.left+(this.axis==='column'?this.point.x-this.start.x:table.left-this.startBox.left)-left;
		const y=this.contentBox.top+(this.axis==='row'?this.point.y-this.start.y:table.top-this.startBox.top)-top;
		const transform=`translate3d(${x}px, ${y}px, 0)`;if(this.ghost.style.transform!==transform)this.ghost.style.transform=transform;
		this.cue.hidden=!target;
		if(!target){delete this.cue.dataset.pfDestination;return;}
		this.cue.dataset.pfDestination=String(target.destination);
		if(this.axis==='column'){
			this.cue.style.left=`${Math.max(table.left,Math.min(target.boundary-1,table.right-2))-left}px`;
			this.cue.style.top=`${table.top-top}px`;this.cue.style.height=`${table.height}px`;
		}else{
			this.cue.style.top=`${Math.max(table.top,Math.min(target.boundary-1,table.bottom-2))-top}px`;
			this.cue.style.left=`${table.left-left}px`;this.cue.style.width=`${table.width}px`;
		}
	}
	destroy():void {
		if(this.destroyed)return;this.destroyed=true;
		const doc=this.dom.ownerDocument;if(this.frame!==null)doc.defaultView!.cancelAnimationFrame(this.frame);this.frame=null;
		doc.removeEventListener('scroll',this.schedule,true);doc.defaultView!.removeEventListener('resize',this.schedule);this.dom.remove();
	}
}
