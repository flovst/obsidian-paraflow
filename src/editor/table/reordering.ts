import {validateTable} from './grid';
import type {CellRole,TableAxis,TableCell,TableModel} from './model';
import type {HtmlTable} from './serialization';

/** Header roles stay with the grid positions as the contents move. */
function rowRoles(table:TableModel) {
	const slots=new Array<CellRole>(table.rows*table.columns);
	for(const cell of table.cells)for(let r=cell.row;r<cell.row+cell.rowSpan;r++){
		const start=r*table.columns+cell.column;
		slots.fill(cell.role,start,start+cell.columnSpan);
	}
	return (cell:TableCell,row:number):CellRole|null=>{
		const role=slots[row*table.columns+cell.column]!;
		for(let r=row;r<row+cell.rowSpan;r++)for(let c=cell.column;c<cell.column+cell.columnSpan;c++){
			if(slots[r*table.columns+c]!==role)return null;
		}
		return role;
	};
}

/** Only merged cells can cross a role or group boundary during a whole-row drag. */
export function rowDropValidator({table,rowGroups}:HtmlTable,first:number,last:number):((destination:number)=>boolean)|undefined {
	const merged=table.cells.filter(cell=>cell.rowSpan>1||cell.columnSpan>1);
	if(!merged.length)return;
	const roleAt=rowRoles(table),size=last-first+1;
	return destination=>merged.every(cell=>{
		const row=cell.row<first?cell.row+(cell.row>=destination?size:0)
			:cell.row>last?cell.row-(cell.row<destination+size?size:0)
			:destination+cell.row-first;
		return row===cell.row||roleAt(cell,row)!==null&&!rowGroups.some(group=>group.startRow>row&&group.startRow<row+cell.rowSpan);
	});
}

export function duplicateTracks(table:TableModel,axis:TableAxis,first:number,last:number):TableModel {
	validateTable(table);const span=axis==='row'?'rowSpan':'columnSpan',size=last-first+1;
	if(table.cells.some(cell=>cell[axis]<first&&cell[axis]+cell[span]>first||cell[axis]<=last&&cell[axis]+cell[span]>last+1))throw new Error('复制会切开合并单元格，请选择完整合并范围或先取消合并。');
	const cells=table.cells.flatMap(cell=>cell[axis]>=first&&cell[axis]<=last?[cell,{...cell,[axis]:cell[axis]+size}]:[{...cell,[axis]:cell[axis]>last?cell[axis]+size:cell[axis]}]).sort((a,b)=>a.row-b.row||a.column-b.column);
	const result={...table,[axis==='row'?'rows':'columns']:(axis==='row'?table.rows:table.columns)+size,cells};validateTable(result);return result;
}

/** Reorder tracks only when every existing merged rectangle remains contiguous. */
export function moveTracks(table:TableModel,axis:TableAxis,first:number,last:number,direction:-1|1):TableModel {
	return moveTracksTo(table,axis,first,last,first+direction);
}

/** Destination is the first track index after removing the selected block. */
export function moveTracksTo(table:TableModel,axis:TableAxis,first:number,last:number,destination:number):TableModel {
	validateTable(table);const count=axis==='row'?table.rows:table.columns;
	if(!Number.isInteger(first)||!Number.isInteger(last)||first<0||last>=count||first>last)throw new Error('无效的行列范围。');
	if(destination<0||destination>count-(last-first+1)||destination===first)return table;
	const order=Array.from({length:count},(_,index)=>index);const block=order.splice(first,last-first+1);order.splice(destination,0,...block);
	const positions=new Map(order.map((old,index)=>[old,index]));const span=axis==='row'?'rowSpan':'columnSpan';
	const roleAt=axis==='row'?rowRoles(table):null;
	const cells=table.cells.map(cell=>{
		const mapped=Array.from({length:cell[span]},(_,offset)=>positions.get(cell[axis]+offset)!).sort((a,b)=>a-b);
		if(mapped[mapped.length-1]!-mapped[0]!+1!==cell[span])throw new Error('移动会分开已有合并单元格。请选择完整合并范围，或先取消合并。');
		const moved={...cell,[axis]:mapped[0]!};
		if(roleAt){
			const role=roleAt(moved,moved.row);
			if(!role)throw new Error('移动后的合并单元格会跨越表头与正文。请先取消合并。');
			moved.role=role;
		}
		return moved;
	}).sort((a,b)=>a.row-b.row||a.column-b.column);
	const result={...table,cells};validateTable(result);return result;
}
