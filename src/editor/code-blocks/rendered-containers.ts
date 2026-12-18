import { createCodeBlockDisplay } from '../../display/code-blocks.js';
import type { CodeBlockOptions } from './model.js';

const CONTAINER_CODE='.cm-embed-block[contenteditable="false"] .markdown-rendered pre, .cm-embed-block.markdown-rendered[contenteditable="false"] pre';

export function createRenderedContainerCodeBlocks(root: HTMLElement, config: {
	isActive: ()=>boolean;
	getOptions: ()=>CodeBlockOptions;
}): {refresh():void; destroy():void} {
	const ownerWindow=root.ownerDocument.defaultView!;
	const owners=new Map<HTMLElement,()=>void>();
	const dirty=new Set<HTMLElement>();
	const inserted=new Set<HTMLElement>();
	let active=false;
	let options: CodeBlockOptions | null=null;
	let frame: number | null=null;
	let destroyed=false;
	const observer=new ownerWindow.MutationObserver(records=>{
		let removed=false;
		for(const record of records) {
			const element=record.target.nodeType===1 ? record.target as HTMLElement : record.target.parentElement;
			const pre=owners.size ? element?.closest<HTMLElement>('pre') ?? null : null;
			if(pre && owners.has(pre) && (element===pre || element?.closest('code')))dirty.add(pre);
			const inEmbed=element?.closest('.cm-embed-block[contenteditable="false"]')!==null;
			for(const node of record.addedNodes) {
				if(node.nodeType!==1)continue;
				const child=node as HTMLElement;
				if(child.tagName==='PRE') {
					if(inEmbed)inserted.add(child);
					continue;
				}
				if(!child.childElementCount)continue;
				if(!inEmbed && !child.classList.contains('cm-embed-block') && !child.getElementsByClassName('cm-embed-block').length)continue;
				for(const candidate of child.getElementsByTagName('pre'))inserted.add(candidate);
			}
			if(owners.size && record.removedNodes.length)removed=true;
		}
		if(dirty.size || inserted.size || (removed && [...owners.keys()].some(owner=>!root.contains(owner)||!owner.matches(CONTAINER_CODE))))schedule();
	});
	function apply(): void {
		frame=null;
		if(destroyed)return;
		observer.disconnect();
		const next=config.getOptions();
		const changed=!options || options.codeLineNumbers!==next.codeLineNumbers || options.codeWordWrap!==next.codeWordWrap;
		const enabled=config.isActive();
		if(enabled && !active && (root.classList.contains('cm-embed-block') || root.getElementsByClassName('cm-embed-block').length)) {
			for(const candidate of root.querySelectorAll<HTMLElement>(CONTAINER_CODE))inserted.add(candidate);
		}
		active=enabled;
		for(const [pre,cleanup] of owners) {
			if(!active || changed || dirty.has(pre) || !root.contains(pre) || !pre.matches(CONTAINER_CODE)) {
				cleanup();owners.delete(pre);inserted.add(pre);
			}
		}
		if(active) {
			for(const pre of inserted)if(!owners.has(pre) && root.contains(pre) && pre.matches(CONTAINER_CODE))
				owners.set(pre,createCodeBlockDisplay(pre,next));
			observer.observe(root,{childList:true,subtree:true});
			for(const pre of owners.keys())observer.observe(pre,{characterData:true,subtree:true});
		}
		inserted.clear();dirty.clear();options={...next};
	}
	function schedule(): void {
		if(!destroyed && frame===null)frame=ownerWindow.requestAnimationFrame(apply);
	}
	schedule();
	return {
		refresh() {
			const next=config.getOptions();
			if(active!==config.isActive() || options?.codeLineNumbers!==next.codeLineNumbers || options.codeWordWrap!==next.codeWordWrap)schedule();
		},
		destroy() {
			destroyed=true;observer.disconnect();
			if(frame!==null)ownerWindow.cancelAnimationFrame(frame);
			frame=null;
			for(const cleanup of owners.values())cleanup();
			owners.clear();dirty.clear();inserted.clear();
		},
	};
}
