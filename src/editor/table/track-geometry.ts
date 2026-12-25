import type {TableAxis,TableModel} from './model';

export interface TrackGeometry {
	readonly axis:TableAxis;
	readonly edges:readonly number[];
	readonly blocks:readonly {first:number;last:number}[];
}

/** Keep the span topology for one gesture. Its pixel boundaries can change on
 * scroll or reflow, including when the overall table size stays the same. */
export function readTrackGeometry(table:HTMLTableElement,model:TableModel,axis:TableAxis) {
	const rows=Array.from(table.rows),cells=rows.flatMap(row=>Array.from(row.cells));
	const count=axis==='row'?model.rows:model.columns;
	const span=axis==='row'?'rowSpan':'columnSpan';
	const rtl=axis==='column'&&table.ownerDocument.defaultView!.getComputedStyle(table).direction==='rtl';
	const start=(box:DOMRect)=>axis==='row'?box.top:rtl?box.right:box.left;
	const end=(box:DOMRect)=>axis==='row'?box.bottom:rtl?box.left:box.right;
	const joined=Array<boolean>(count).fill(false);
	const measured=new Set<number>();
	const representatives:number[]=[];
	for(const [index,cell] of model.cells.entries()){
		const first=cell[axis],next=first+cell[span];
		for(let track=first+1;track<next;track++)joined[track]=true;
		if(measured.has(first)&&measured.has(next))continue;
		measured.add(first);measured.add(next);representatives.push(index);
	}
	const blocks:{first:number;last:number}[]=[];
	for(let first=0;first<count;){
		let last=first;
		while(last+1<count&&joined[last+1])last++;
		blocks.push({first,last});first=last+1;
	}
	const measure=(box=table.getBoundingClientRect()):TrackGeometry=>{
		const edges=Array<number>(count+1).fill(Number.NaN);
		edges[0]=start(box);edges[count]=end(box);
		for(const index of representatives){
			const cell=model.cells[index]!,rect=cells[index]!.getBoundingClientRect();
			if(!rect.width||!rect.height)continue;
			edges[cell[axis]]=start(rect);edges[cell[axis]+cell[span]]=end(rect);
		}
		if(axis==='row')rows.forEach((row,index)=>{
			const rect=row.getBoundingClientRect();
			if(rect.height){edges[index]=rect.top;edges[index+1]=rect.bottom;}
		});
		return {axis,edges,blocks};
	};
	return {...measure(),cells,measure};
}

export interface TrackDropTarget {readonly destination:number;readonly boundary:number;}

/** A shared border belongs to the following track, just like the native handles. */
export function trackAt({blocks,edges}:TrackGeometry,coordinate:number):number {
	const sign=edges[edges.length-1]!>=edges[0]!?1:-1;
	return blocks.findIndex((block,index)=>coordinate*sign>=edges[block.first]!*sign&&
		(coordinate*sign<edges[block.last+1]!*sign||index===blocks.length-1&&coordinate===edges[block.last+1]));
}

/** After a handle has been grabbed, only the coordinate along its axis matters. */
export function trackDropTarget(geometry:TrackGeometry,first:number,last:number,coordinate:number,allowed?:(destination:number)=>boolean):TrackDropTarget|null {
	const {edges,blocks}=geometry,sign=edges[edges.length-1]!>=edges[0]!?1:-1;
	const before=coordinate*sign<edges[0]!*sign,after=coordinate*sign>edges[edges.length-1]!*sign;
	const index=before?0:after?blocks.length-1:trackAt(geometry,coordinate);
	// Beyond the table walk inwards to the nearest legal end. Inside, never
	// show a line over a different row to work around a header or group split.
	for(let i=index;i>=0&&i<blocks.length;i+=before?1:-1){
		const hit=blocks[i]!;
		if(hit.first<=last&&hit.last>=first)return {destination:first,boundary:edges[first]!};
		const destination=hit.last<first?hit.first:hit.last-(last-first);
		if(!allowed||allowed(destination))return {destination,boundary:edges[hit.last<first?hit.first:hit.last+1]!};
		if(!before&&!after)break;
	}
	return null;
}
