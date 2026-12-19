import type {Extension,Transaction} from '@codemirror/state';
import {EditorView,ViewPlugin} from '@codemirror/view';
import type {TableEditingOptions} from './editing-types';
import {isVirtualTailActive,virtualTailState} from '../runtime/virtual-tail';

/** Native table receiveSelection treats document edges as inclusive cell boundaries, including Undo. */
interface NativeTableSelectionOwner {containerEl:HTMLElement;end:number;receiveSelection:(transaction:Transaction)=>void;}
export function createNativeTableTailOwner(options:Pick<TableEditingOptions,'isActive'|'isActiveView'>):Extension {
	const setCache=new WeakMap<object,readonly NativeTableSelectionOwner[]>();
	return ViewPlugin.define(view=>{
		const originals=new Map<NativeTableSelectionOwner,{method:NativeTableSelectionOwner['receiveSelection'];wrapper:NativeTableSelectionOwner['receiveSelection'];own:boolean}>();
		let lastSets:readonly unknown[]|null=null;
		const release=(table:NativeTableSelectionOwner)=>{const original=originals.get(table)!;if(table.receiveSelection===original.wrapper){if(original.own)table.receiveSelection=original.method;else Reflect.deleteProperty(table,'receiveSelection');}originals.delete(table);};
		const bind=()=>{
			const sets=view.state.facet(EditorView.decorations);
			if(sets===lastSets)return;
			lastSets=sets;
			const current=new Set<NativeTableSelectionOwner>();
			for(const value of sets){
				if(typeof value==='function'||!value.size)continue;
				let found=setCache.get(value);
				if(!found){
					const list:NativeTableSelectionOwner[]=[];
					for(let cursor=value.iter();cursor.value;cursor.next()){
						const widget=(cursor.value.spec as {widget?:unknown}).widget;
						if(!widget||typeof widget!=='object'||!('receiveSelection' in widget)||typeof widget.receiveSelection!=='function'||!('containerEl' in widget))continue;
						const element=widget.containerEl as HTMLElement|null;
						if(!element||element.nodeType!==1||element.namespaceURI!=='http://www.w3.org/1999/xhtml'||!element.classList.contains('cm-table-widget')||!('end' in widget)||typeof widget.end!=='number')continue;
						list.push(widget as NativeTableSelectionOwner);
					}
					found=list;
					setCache.set(value,found);
				}
				for(const table of found){
					current.add(table);if(originals.has(table))continue;
					const method=table.receiveSelection;
					const wrapper=function(this:NativeTableSelectionOwner,transaction:Transaction){
						const selection=transaction.newSelection;
						if(options.isActive(view)&&options.isActiveView?.(view)!==false&&isVirtualTailActive(transaction.state)){
							const before=transaction.state.field(virtualTailState)!.side==='before';
							if(before?selection.main.head===0:selection.main.head===transaction.newDoc.length&&this.end===transaction.newDoc.length)return;
						}
						method.call(this,transaction);
					};
					originals.set(table,{method,wrapper,own:Object.prototype.hasOwnProperty.call(table,'receiveSelection')});table.receiveSelection=wrapper;
				}
			}
			for(const table of originals.keys())if(!current.has(table))release(table);
		};
		bind();return {update:bind,destroy(){lastSets=null;for(const table of originals.keys())release(table);}};
	});
}
