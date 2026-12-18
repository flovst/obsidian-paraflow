import { createDetachedEl } from '../../dom';
import { Prec, RangeSet, StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { discoverCodeBlocks, type CodeBlockOptions } from './model.js';
import { codeBlockId, recordCodeDocChange, type CodeBlock } from './source-scan.js';
import { createRenderedContainerCodeBlocks } from './rendered-containers.js';
import { createCodeMarkerExtension } from './markers.js';
import { codeDraftStart } from './draft-state.js';
import { containerBlockFrame, wrapContainerBlock, type ContainerFrame } from '../callout/container-surface.js';
import { projectQuoteContent, recordCalloutLineage } from '../callout/projection.js';
import { listBlockInset } from '../paragraph/list-block-geometry.js';
import { createCodeKeyboardExit } from './keyboard-exit.js';
import {createNativeDecorationOwnership,nativeBlockOwnership,isNativeReplacement} from '../runtime/native-decoration-ownership.js';
import {createCodeSyntaxColors,type CodePrism} from './syntax-colors.js';
import { createCodeParserSource } from './parser-source.js';
import { createSharedMathParser } from '../math/shared-parser.js';
import { createCodeBodySelection } from './selection.js';
import { blockWidgetShell } from '../runtime/block-widget-shell.js';
import { projectLineLayout } from '../runtime/line-layout.js';
export { CODE_BLOCK_CSS } from './styles.js';
export type { CodeBlockOptions } from './model.js';

const offsets=new WeakMap<EditorView,Map<number,number>>();
const flairToDomCache=new WeakMap<(view:EditorView)=>HTMLElement,boolean>();

function isCodeFlairWidget(widget:{toDOM:(view:EditorView)=>HTMLElement}):boolean {
	const fn=widget.toDOM;
	if(typeof fn!=='function')return false;
	let cached=flairToDomCache.get(fn);
	if(cached===undefined) {
		cached=Function.prototype.toString.call(fn).includes('code-block-flair');
		flairToDomCache.set(fn,cached);
	}
	return cached;
}

function scrollBlock(view: EditorView, stableId: number, blockFrom: number | undefined, offset: number, lines?: readonly HTMLElement[]): void {
	if(blockFrom!==undefined) {
		let values=offsets.get(view);
		if(!values) {values=new Map();offsets.set(view,values);}
		values.set(blockFrom,offset);
	}
	for(const line of lines ?? view.contentDOM.querySelectorAll<HTMLElement>(`.paraflow-code-line[data-paraflow-code-id="${stableId}"]`)) {
		if(line.scrollLeft!==offset)line.scrollLeft=offset;
		// Keep the inset container frame at the viewport edge while code scrolls beneath it.
		const actual=offset ? `${line.scrollLeft}px` : '';
		if(line.style.getPropertyValue('--paraflow-code-scroll-offset')!==actual) {
			if(actual)line.style.setProperty('--paraflow-code-scroll-offset',actual);
			else line.style.removeProperty('--paraflow-code-scroll-offset');
		}
	}
}

class CodeScrollWidget extends WidgetType {
	private static mounted=new WeakMap<HTMLElement,{bar:HTMLElement;widget:CodeScrollWidget;release:()=>void}>();
	constructor(readonly id: number, readonly resolveFrom: (view:EditorView,id:number)=>number|undefined, readonly frame: ContainerFrame | null, readonly listDepth = 0, readonly listInset?: string) {super();}
	private sameLayout(other: CodeScrollWidget):boolean {return this.frame?.key===other.frame?.key && this.listDepth===other.listDepth && this.listInset===other.listInset;}
	eq(other: CodeScrollWidget): boolean {return this.id===other.id && this.sameLayout(other);}
	updateDOM(dom:HTMLElement):boolean {
		const mounted=CodeScrollWidget.mounted.get(dom);
		if(!mounted || !this.sameLayout(mounted.widget))return false;
		const id=String(this.id);
		if(mounted.bar.dataset.paraflowCodeId!==id)mounted.bar.dataset.paraflowCodeId=id;
		mounted.widget=this;
		return true;
	}
	toDOM(view: EditorView): HTMLElement {
		const bar=createDetachedEl(view.dom.ownerDocument, 'div');
		bar.className='paraflow-code-scroll';bar.setAttribute('data-paraflow-code-id',String(this.id));
		bar.style.setProperty('--paraflow-code-list-depth', String(this.listDepth));
		if(this.listInset)bar.style.setProperty('--paraflow-code-list-inset',this.listInset);
		bar.hidden=true;
		bar.setAttribute('aria-label','横向滚动代码');bar.setAttribute('role','region');bar.tabIndex=0;
		const track=createDetachedEl(view.dom.ownerDocument, 'div');track.className='paraflow-code-scroll-track';bar.append(track);
		const scroll=()=>{
			const stableId=Number(bar.dataset.paraflowCodeId);
			scrollBlock(view,stableId,this.resolveFrom(view,stableId),bar.scrollLeft);
		};
		bar.addEventListener('scroll',scroll);
		const dom=blockWidgetShell(wrapContainerBlock(view,bar,this.frame));dom.hidden=true;
		if(dom!==bar)dom.classList.add('paraflow-code-scroll-container');
		CodeScrollWidget.mounted.set(dom,{bar,widget:this,release:()=>bar.removeEventListener('scroll',scroll)});
		return dom;
	}
	destroy(dom: HTMLElement): void {
		CodeScrollWidget.mounted.get(dom)?.release();
		CodeScrollWidget.mounted.delete(dom);
	}
	ignoreEvent(): boolean {return true;}
}

class CodeExtentWidget extends WidgetType {
	eq(): boolean {return true;}
	toDOM(view: EditorView): HTMLElement {
		const extent=createDetachedEl(view.dom.ownerDocument, 'span');
		extent.className='paraflow-code-extent';extent.setAttribute('aria-hidden','true');
		return extent;
	}
	ignoreEvent(): boolean {return true;}
}

const cachedBlockDecorations = new WeakMap<CodeBlock, { key: string; ranges: Range<Decoration>[] }>();
const sharedExtentWidget = new CodeExtentWidget();
const quoteLinePrefixPattern = /^(?:[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)*[ \t]*>/u;

function decorate(state: EditorState, blocks: CodeBlock[], options: CodeBlockOptions, resolveFrom: (view:EditorView,id:number)=>number|undefined): DecorationSet {
	if(!blocks.length)return Decoration.none;
	const draft=state.facet(codeDraftStart);
	const ranges: Range<Decoration>[]=[];
	for(const block of blocks) {
		if(block.from===draft)continue;
		const stableId=codeBlockId(block);
		const openingLine=state.doc.lineAt(block.from);
		const frame = quoteLinePrefixPattern.test(openingLine.text) ? containerBlockFrame(state,block.from,openingLine.to) : null;
		const cacheKey = `${options.codeLineNumbers ? 1 : 0}:${options.codeWordWrap ? 1 : 0}:${frame?.key ?? ''}`;
		const cached = !frame ? cachedBlockDecorations.get(block) : undefined;
		if(cached?.key === cacheKey) {
			ranges.push(...cached.ranges);
			continue;
		}
		const blockRanges: Range<Decoration>[]=[];
		const fencedList = !block.indented && !!block.listDepth;
		const listInset = fencedList ? listBlockInset(Math.max(0,block.listDepth!-(frame?.rails.cards.at(-1)?.listDepth ?? 0)),block.listTask,block.listOrderedTask) : undefined;
		const digits = options.codeLineNumbers ? String(block.lines.length).length : 0;
		for(const line of block.lines) {
			const attributes: Record<string,string>={'data-paraflow-code-id':String(stableId)};
			const style: string[] = [];
			if (block.indented) style.push(`--paraflow-code-list-depth:${block.listDepth ?? 0}`);
			if(listInset)style.push(`--paraflow-code-list-inset:${listInset}`);
			if(options.codeLineNumbers) {
				attributes['data-paraflow-line']=String(line.number);
				style.push(`--paraflow-code-number-digits:${digits}`);
			}
			if (style.length) attributes.style = style.join(';');
			blockRanges.push(Decoration.line({class:'paraflow-code-line'+(block.indented ? ' paraflow-code-indented' +
				(line.number === 1 ? ' paraflow-code-start' : '') + (line.number === block.lines.length ? ' paraflow-code-end' : '') : '')+
				(fencedList ? ' paraflow-code-fenced-list' : '')+(options.codeWordWrap ? ' paraflow-code-wrap' : ''),attributes}).range(line.from));
			const lineFrame = frame ? containerBlockFrame(state, line.from, line.to) : null;
			const prefixFrom = lineFrame ? projectQuoteContent(state, line.from, line.to, lineFrame.rails.cards.at(-1)!.depth)!.toSource(0) : line.from;
			if (line.contentFrom !== undefined && prefixFrom < line.contentFrom) blockRanges.push(Decoration.replace({}).range(prefixFrom, line.contentFrom));
			if(!options.codeWordWrap && line.to>(line.contentFrom??prefixFrom))blockRanges.push(Decoration.widget({widget:sharedExtentWidget,side:1}).range(line.to));
		}
		if(!options.codeWordWrap && block.lines.length)blockRanges.push(Decoration.widget({widget:new CodeScrollWidget(stableId,resolveFrom,frame,block.listDepth,listInset),block:true,side:block.closed ? -1 : 1}).range(block.barAt));
		if(!frame)cachedBlockDecorations.set(block,{key:cacheKey,ranges:blockRanges});
		ranges.push(...blockRanges);
	}
	return Decoration.set(ranges,true);
}

interface BlockMeasure {stableId:number; blockFrom:number; lines:HTMLElement[]; width:number; offset:number; overflowing:boolean; extents:Array<{element:HTMLElement; width:number}>; frameBorders:Array<{element:HTMLElement; left:string; right:string}>; bar:HTMLElement | null}

function codeLineAt(block: CodeBlock, position: number): CodeBlock['lines'][number] | undefined {
	let low=0,high=block.lines.length;
	while(low<high) {const middle=(low+high)>>>1;if(block.lines[middle]!.from<=position)low=middle+1;else high=middle;}
	const line=block.lines[low-1];
	return line && position<=line.to ? line : undefined;
}

function hasCodeCaret(blocks: readonly CodeBlock[], position: number): boolean {
	let low=0,high=blocks.length;
	while(low<high) {const middle=(low+high)>>>1;if(blocks[middle]!.from<=position)low=middle+1;else high=middle;}
	const block=blocks[low-1];
	return !!block && !!codeLineAt(block,position);
}

// Called only for untouched source. The surrounding list or quote can still change.
function sameCodeLayout(block:CodeBlock,next:CodeBlock):boolean {
	if(next.to-next.from!==block.to-block.from || next.lines.length!==block.lines.length ||
		next.indented!==block.indented || next.listDepth!==block.listDepth ||
		next.listTask!==block.listTask || next.listOrderedTask!==block.listOrderedTask ||
		next.closed!==block.closed || next.barAt-next.from!==block.barAt-block.from)return false;
	if(!block.indented && !block.listDepth)return true;
	return next.lines.every((line,index)=>{
		const previous=block.lines[index]!;
		return (line.contentFrom??line.from)-line.from===(previous.contentFrom??previous.from)-previous.from;
	});
}

export function createCodeBlockExtension(config: {
	isActive: (view: EditorView)=>boolean;
	getOptions: ()=>CodeBlockOptions;
	loadPrism?: ()=>Promise<CodePrism>;
}): Extension {
	const activate=StateEffect.define<boolean>();
	const resolveFrom=(view:EditorView,stableId:number):number|undefined=>view.state.field(field).byStableId.get(stableId)?.from;
	const field=StateField.define({
		create(state) {
			const blocks=discoverCodeBlocks(state);
			return {active:false,blocks,byId:new Map(blocks.map(block=>[block.from,block])),byStableId:new Map(blocks.map(block=>[codeBlockId(block),block])),options:{...config.getOptions()},decorations:Decoration.none,layoutDecorations:Decoration.none};
		},
		update(value,tr) {
			if(tr.docChanged) {
				recordCodeDocChange(tr.startState.doc,tr.newDoc,tr.changes);
				recordCalloutLineage(tr);
			}
			const active=tr.effects.find(effect=>effect.is(activate))?.value ?? value.active;
			const options=config.getOptions();
			const draft=tr.state.facet(codeDraftStart);
			const syntaxChanged=syntaxTree(tr.startState)!==syntaxTree(tr.state);
			const sameConfig=draft===tr.startState.facet(codeDraftStart) && active===value.active && options.codeLineNumbers===value.options.codeLineNumbers && options.codeWordWrap===value.options.codeWordWrap;
			if(!tr.docChanged && !syntaxChanged && sameConfig)return value;
			const blocks=tr.docChanged || syntaxChanged ? discoverCodeBlocks(tr.state) : value.blocks;
			if((blocks===value.blocks || (blocks.length===value.blocks.length && blocks.every((b,i)=>b===value.blocks[i]))) && sameConfig && (!tr.docChanged || !blocks.some(block=>quoteLinePrefixPattern.test(tr.state.doc.lineAt(block.from).text)))) {
				return blocks===value.blocks ? value : {...value,blocks};
			}
			if(tr.docChanged && sameConfig && draft===null && blocks.length===value.blocks.length) {
				let canMapDecorations=true;
				for(let i=0;i<blocks.length;i++) {
					const prev=value.blocks[i]!,next=blocks[i]!;
					if(codeBlockId(prev)!==codeBlockId(next) ||
						tr.changes.touchesRange(prev.from,prev.to) ||
						next.from!==tr.changes.mapPos(prev.from) ||
						!sameCodeLayout(prev,next) ||
						quoteLinePrefixPattern.test(tr.state.doc.lineAt(next.from).text)) {
						canMapDecorations=false;
						break;
					}
				}
				if(canMapDecorations) {
					const decorations=active && value.decorations.size ? value.decorations.map(tr.changes) : Decoration.none;
					const layoutDecorations=decorations.size && value.layoutDecorations.size ? value.layoutDecorations.map(tr.changes) : Decoration.none;
					return {active,blocks,byId:new Map(blocks.map(block=>[block.from,block])),byStableId:new Map(blocks.map(block=>[codeBlockId(block),block])),options:{...options},decorations,layoutDecorations};
				}
			}
			const decorations=active ? decorate(tr.state,blocks,options,resolveFrom) : Decoration.none;
			const layoutDecorations=decorations.size ? projectLineLayout(decorations,'paraflow-code-line','padding-inline-start:var(--paraflow-code-line-padding-start)') : Decoration.none;
			return {active,blocks,byId:blocks===value.blocks ? value.byId : new Map(blocks.map(block=>[block.from,block])),byStableId:blocks===value.blocks ? value.byStableId : new Map(blocks.map(block=>[codeBlockId(block),block])),options:{...options},decorations,layoutDecorations};
		},
		provide: value=>[EditorView.decorations.from(value,state=>state.decorations),
			Prec.lowest(EditorView.decorations.from(value,state=>state.layoutDecorations))],
	});
	return [createSharedMathParser(), createCodeParserSource(), config.loadPrism ? createCodeSyntaxColors({...config,loadPrism:config.loadPrism}) : [],createNativeDecorationOwnership(),nativeBlockOwnership.of((state,view)=>{
		if(!config.isActive(view))return null;
		const allBlocks=discoverCodeBlocks(state);
		if(!allBlocks.length)return null;
		const draft=state.facet(codeDraftStart);
		let hasFenced=false,hasVirtual=false,minFrom=Infinity,maxTo=-1;
		for(let i=0;i<allBlocks.length;i++) {
			const b=allBlocks[i]!;
			if(b.indented || b.from===draft)continue;
			hasFenced=true;
			if(!b.lines.length)hasVirtual=true;
			if(b.from<minFrom)minFrom=b.from;
			if(b.to>maxTo)maxTo=b.to;
		}
		if(!hasFenced)return null;
		return (from,to,decoration)=>{
			if(to<minFrom || from>maxTo)return false;
			const widget=(decoration.spec as {widget?:{toDOM:(view:EditorView)=>HTMLElement}}).widget;
			// The native empty replacement otherwise hides the caret's font-metric glyph.
			if(!widget) {
				if(!hasVirtual || !isNativeReplacement(decoration))return false;
				let lo=0,hi=allBlocks.length;
				while(lo<hi) {const mid=(lo+hi)>>>1;if(allBlocks[mid]!.from<from)lo=mid+1;else hi=mid;}
				for(let i=lo;i<allBlocks.length;i++) {
					const b=allBlocks[i]!;
					if(b.from>to)break;
					if(b.indented || b.from===draft || b.lines.length>0)continue;
					const line=state.doc.lineAt(b.from);
					if(line.from===from && line.to===to)return true;
				}
				return false;
			}
			if(from!==to || !isCodeFlairWidget(widget))return false;
			let lo=0,hi=allBlocks.length;
			while(lo<hi) {const mid=(lo+hi)>>>1;if(allBlocks[mid]!.from<=from)lo=mid+1;else hi=mid;}
			const candidate=lo>0 ? allBlocks[lo-1] : undefined;
			if(!candidate || candidate.indented || candidate.from===draft || from>candidate.to)return false;
			return state.doc.lineAt(candidate.from).to===from;
		};
	}),createCodeBodySelection(config.isActive),createCodeKeyboardExit(config.isActive),createCodeMarkerExtension(config.isActive,config.getOptions),field,ViewPlugin.fromClass(class {
		private destroyed=false;
		private activationPending=false;
		private naturalWidths=new Map<number,{width:number; typography:string}>();
		private rendered: ReturnType<typeof createRenderedContainerCodeBlocks>;
		private contextDocument: Document | null=null;
		private contextAncestors: Element[]=[];
		private contextObserver: MutationObserver | null=null;
		private visibility: IntersectionObserver | null=null;
		private visibilityDocument:Document | null=null;
		private visible=true;
		private pendingDocGeometry=false;
		private contextChanged=():void=>this.schedule();
		private fontsChanged=():void=>{this.naturalWidths.clear();this.schedule();};
		private syncContextMenuAttr=(event:MouseEvent):void=>{
			if(event.type==='mousedown' && event.button!==2)return;
			const target=event.target as Element | null;
			if(!target?.closest || !this.view.contentDOM.contains(target))return;
			const widget=target.closest<HTMLElement>('.paraflow-code-heading[data-paraflow-code-id],.paraflow-code-ending[data-paraflow-code-id],.paraflow-code-scroll[data-paraflow-code-id]');
			if(!widget)return;
			const block=this.view.state.field(field).byStableId.get(Number(widget.dataset.paraflowCodeId));
			if(block)widget.dataset.paraflowCodeBlock=String(block.from);
		};
		constructor(readonly view: EditorView) {
			this.rendered=createRenderedContainerCodeBlocks(view.contentDOM,{isActive:()=>this.visible && config.isActive(view),getOptions:config.getOptions});
			this.observeVisibility();
			this.syncActivation();
		}
		private observeVisibility():void {
			this.visibility?.disconnect();
			this.visibilityDocument=this.view.dom.ownerDocument;
			this.visible=true;
			const win=this.visibilityDocument.defaultView!;
			if(win.IntersectionObserver) {
				const observer=new win.IntersectionObserver(entries=>{
					const visible=entries.at(-1)!.isIntersecting;
					if(this.destroyed || this.visibility!==observer || this.visible===visible)return;
					this.visible=visible;
					this.rendered.refresh();
					if(visible)this.schedule();
				});
				this.visibility=observer;
				observer.observe(this.view.dom);
			}
		}
		update(update: ViewUpdate): void {
			if(this.visibilityDocument!==this.view.dom.ownerDocument)this.observeVisibility();
			const before=update.startState.field(field),after=update.state.field(field);
			let mapped=update.docChanged && before.blocks.length===after.blocks.length &&
				before.active===after.active && before.options.codeWordWrap===after.options.codeWordWrap &&
				before.options.codeLineNumbers===after.options.codeLineNumbers &&
				update.startState.facet(codeDraftStart)===null && update.state.facet(codeDraftStart)===null;
			if(update.docChanged && before.blocks.length) {
				const scroll=offsets.get(this.view);
				const widths=new Map<number,{width:number; typography:string}>(),positions=new Map<number,number>();
				for(const block of before.blocks) {
					if(update.changes.touchesRange(block.from,block.to)) {mapped=false;continue;}
					const from=update.changes.mapPos(block.from), next=after.byId.get(from);
					if(!next || !sameCodeLayout(block,next)) {
						mapped=false;
						continue;
					}
					if(mapped && this.visible && next.to>=this.view.viewport.from && from<=this.view.viewport.to) {
						const oldOpening=update.startState.doc.lineAt(block.from);
						const newOpening=update.state.doc.lineAt(from);
						const oldFrameKey=quoteLinePrefixPattern.test(oldOpening.text) ? containerBlockFrame(update.startState,block.from,oldOpening.to)?.key : undefined;
						const newFrameKey=quoteLinePrefixPattern.test(newOpening.text) ? containerBlockFrame(update.state,from,newOpening.to)?.key : undefined;
						if(oldFrameKey!==newFrameKey)mapped=false;
					}
					const width=this.naturalWidths.get(block.from),offset=scroll?.get(block.from);
					if(width)widths.set(from,width);
					if(offset!==undefined)positions.set(from,offset);
				}
				this.naturalWidths=widths;offsets.set(this.view,positions);
			}
			if(before.options.codeLineNumbers!==after.options.codeLineNumbers)this.naturalWidths.clear();
			this.rendered.refresh();
			if(config.isActive(this.view)!==after.active || !update.docChanged || update.transactions.some(tr=>tr.reconfigured || tr.effects.length>0)) {
				this.syncActivation();
			}
			if(!after.active || !after.decorations.size) {
				if(this.contextDocument)this.releaseContext();
				return;
			}
			if(this.bindContext() || !this.visible)return;
			const {from,to}=this.view.viewport;
			const rowsChanged=!mapped && before!==after && (!RangeSet.eq([before.decorations],[after.decorations],from,to) ||
				before.blocks.some(block=>block.to>=from && block.from<=to && update.changes.touchesRange(block.from,block.to)));
			const movedHead=update.startState.selection.main.head!==update.state.selection.main.head;
			if(update.docChanged)this.pendingDocGeometry=!rowsChanged;
			let externalGeometry=!update.docChanged && (update.viewportChanged || update.geometryChanged);
			if(externalGeometry && !update.viewportChanged && this.pendingDocGeometry) {
				this.pendingDocGeometry=false;
				externalGeometry=false;
			}
			// CM reports geometryChanged for every document edit, including IME preedit.
			if(rowsChanged || update.viewportMoved || externalGeometry || update.focusChanged || update.transactions.some(tr=>tr.reconfigured) ||
				(movedHead && after.active && !after.options.codeWordWrap && this.view.hasFocus && hasCodeCaret(after.blocks,update.state.selection.main.head)))this.schedule();
		}
		private bindContext(): boolean {
			const owner=this.view.dom.ownerDocument,ancestors:Element[]=[];
			for(let node:Element|null=this.view.dom;node;node=node.parentElement)ancestors.push(node);
			if(owner===this.contextDocument && ancestors.length===this.contextAncestors.length && ancestors.every((node,index)=>node===this.contextAncestors[index]))return false;
			this.releaseContext();this.contextDocument=owner;this.contextAncestors=ancestors;
			const win=owner.defaultView!;
			// CM temporarily locks content min-height during redraw; vertical min-height never alters code line widths.
			const horizontalContentStyle=()=>this.view.contentDOM.style.cssText.replace(/(?:^|;\s*)min-height\s*:[^;]*/giu,'').trim();
			const layoutClassTokens=(raw:string|null)=>(raw??'').split(/\s+/u).filter(token=>token.length>0 &&
				token!=='cm-focused' && token!=='paraflow-composing' && token!=='paraflow-table-focus-pending' &&
				!token.startsWith('paraflow-selection-') && !token.startsWith('paraflow-pointer-')).sort().join(' ');
			let contentStyle=horizontalContentStyle();
			this.contextObserver=new win.MutationObserver(records=>{
				const current=horizontalContentStyle();
				const changed=current!==contentStyle;
				contentStyle=current;
				if(changed || records.some(record=>{
					if(record.type!=='attributes') {
						return record.target.nodeName==='STYLE' ||
							(record.type==='characterData' && record.target.parentNode?.nodeName==='STYLE') ||
							[...record.addedNodes,...record.removedNodes].some(node=>node.nodeName==='STYLE' || node.nodeName==='LINK');
					}
					if(record.target===this.view.contentDOM && record.attributeName==='style')return false;
					if(owner.head.contains(record.target) && record.target.nodeName!=='STYLE' && record.target.nodeName!=='LINK')return false;
					const nextValue=(record.target as Element).getAttribute(record.attributeName!);
					if(record.target===this.view.dom && record.attributeName==='class') {
						return layoutClassTokens(record.oldValue)!==layoutClassTokens(nextValue);
					}
					return record.oldValue!==nextValue;
				}))this.schedule();
			});
			this.contextObserver.observe(owner.head,{childList:true,subtree:true,characterData:true,attributes:true,attributeOldValue:true});
			for(const node of ancestors)this.contextObserver.observe(node,{attributes:true,attributeFilter:['class','style'],attributeOldValue:true});
			for(const node of [this.view.contentDOM,this.view.scrollDOM])this.contextObserver.observe(node,{attributes:true,attributeFilter:['class','style'],attributeOldValue:true});
			win.addEventListener('resize',this.contextChanged);
			win.addEventListener('mousedown',this.syncContextMenuAttr,true);
			win.addEventListener('contextmenu',this.syncContextMenuAttr,true);
			win.visualViewport?.addEventListener('resize',this.contextChanged);
			owner.fonts?.addEventListener('loadingdone',this.fontsChanged);
			this.schedule();
			return true;
		}
		private releaseContext(): void {
			this.contextObserver?.disconnect();
			const win=this.contextDocument?.defaultView;
			win?.removeEventListener('resize',this.contextChanged);
			win?.removeEventListener('mousedown',this.syncContextMenuAttr,true);
			win?.removeEventListener('contextmenu',this.syncContextMenuAttr,true);
			win?.visualViewport?.removeEventListener('resize',this.contextChanged);
			this.contextDocument?.fonts?.removeEventListener('loadingdone',this.fontsChanged);
			this.contextDocument=null;this.contextAncestors=[];this.contextObserver=null;
		}
		private syncActivation(): void {
			if(!this.activationPending) {
				this.activationPending=true;
				queueMicrotask(()=>{
					this.activationPending=false;
					if(this.destroyed)return;
					const active=config.isActive(this.view);
					if(active!==this.view.state.field(field).active)this.view.dispatch({effects:activate.of(active)});
				});
			}
		}
		private schedule(): void {
			if(this.destroyed || !this.visible || !this.contextDocument || !this.view.dom.isConnected)return;
			const blocks=this.view.state.field(field).blocks;
			if(!blocks.length)return;
			if(!this.view.visibleRanges.some(({from,to})=>blocks.some(block=>block.lines.length && block.to>=from && block.from<=to)))return;
			this.pendingDocGeometry=false;
			this.view.requestMeasure({key:this,read:view=>this.measure(view),write:measurements=>{
				if(this.destroyed)return;
				let insetChanged=false;
				for(const entry of measurements) {
					for(const frame of entry.frameBorders)for(const side of ['left','right'] as const) {
						const property=`--paraflow-code-frame-border-${side}`;
						if(frame.element.style.getPropertyValue(property)!==frame[side]) {
							frame.element.style.setProperty(property,frame[side]);
							insetChanged=true;
						}
					}
					for(const extent of entry.extents) {
						const width=`${extent.width}px`;
						if(extent.element.style.width!==width)extent.element.style.width=width;
					}
					if(entry.bar) {
						const shell=entry.bar.closest<HTMLElement>('.paraflow-block-widget-shell')!;
						const frame=entry.bar.closest<HTMLElement>('.paraflow-container-block');
						for(const element of [entry.bar,shell,frame])if(element && element.hidden===entry.overflowing)element.hidden=!entry.overflowing;
						const track=entry.bar.firstElementChild as HTMLElement;
						const width=`${entry.width}px`;
						if(track.style.width!==width)track.style.width=width;
						if(entry.bar.scrollLeft!==entry.offset)entry.bar.scrollLeft=entry.offset;
					}
					scrollBlock(this.view,entry.stableId,entry.blockFrom,entry.offset,entry.lines);
				}
				if(insetChanged)this.schedule();
			}});
		}
		private measure(view: EditorView): BlockMeasure[] {
			// CodeMirror may flush this queued request after reconfiguration removes us.
			if(this.destroyed || !this.visible)return [];
			const state=view.state.field(field);
			if(!state.active || !state.decorations.size)return [];
			const result: BlockMeasure[]=[];
			const mounted=new Map<number,HTMLElement[]>();
			for(const line of view.contentDOM.querySelectorAll<HTMLElement>('.paraflow-code-line[data-paraflow-code-id]')) {
				const id=Number(line.dataset.paraflowCodeId);
				const lines=mounted.get(id);if(lines)lines.push(line);else mounted.set(id,[line]);
			}
			const bars=new Map<number,HTMLElement>();
			if(mounted.size)for(const bar of view.contentDOM.querySelectorAll<HTMLElement>('.paraflow-code-scroll[data-paraflow-code-id]'))bars.set(Number(bar.dataset.paraflowCodeId),bar);
			for(const [stableId,mountedLines] of mounted) {
				const block=state.byStableId.get(stableId);
				if(!block)continue;
				// Hidden editors have no layout width; retain their last valid overflow geometry.
				const lines=mountedLines.filter(line=>line.clientWidth>0);
				if(!lines.length)continue;
				const bar=bars.get(stableId) ?? null;
				const style=view.dom.ownerDocument.defaultView!.getComputedStyle(lines[0]!);
				// Container frames are painted outside layout; reserve their actual themed borders.
				const frameBorders=lines.filter(line=>line.classList.contains('paraflow-callout-line')).map(element=>{
					const frame=view.dom.ownerDocument.defaultView!.getComputedStyle(element,'::after');
					return {element,left:frame.borderLeftWidth,right:frame.borderRightWidth};
				});
				const paddingRight=Number.parseFloat(style.paddingRight)||0;
				const borderLeft=Number.parseFloat(style.borderLeftWidth)||0;
				const extents=lines.flatMap(line=>{
					const element=line.querySelector<HTMLElement>('.paraflow-code-extent');
					// clientWidth includes padding but excludes borders; the extent's rect does not.
					return element ? [{element,natural:element.getBoundingClientRect().left-line.getBoundingClientRect().left+line.scrollLeft+paddingRight-borderLeft}] : [];
				});
				// A virtualized viewport may no longer contain the block's widest line.
				// Retain that width only while its font and horizontal spacing still apply.
				const typography=[style.fontFamily,style.fontSize,style.fontWeight,style.fontStyle,style.getPropertyValue('font-stretch'),
					style.fontVariant,style.fontFeatureSettings,style.fontVariationSettings,style.letterSpacing,
					style.wordSpacing,style.paddingLeft,style.paddingRight,style.borderLeftWidth,style.borderRightWidth,style.getPropertyValue('zoom'),
					view.scaleX,view.scaleY,view.dom.ownerDocument.defaultView!.devicePixelRatio].join(';');
				const previous=this.naturalWidths.get(block.from);
				const naturalWidth=Math.max(previous?.typography===typography ? previous.width : 0,...extents.map(extent=>extent.natural));
				if(!state.options.codeWordWrap)this.naturalWidths.set(block.from,{width:naturalWidth,typography});
				const width=Math.max(...lines.map(line=>line.clientWidth),state.options.codeWordWrap ? 0 : naturalWidth);
				const maximum=Math.max(0,...lines.map(line=>width-line.clientWidth));
				let offset=state.options.codeWordWrap ? 0 : Math.min(maximum,offsets.get(view)?.get(block.from) ?? 0);
				const head=view.state.selection.main.head;
				const current=codeLineAt(block,head);
				if(current && view.hasFocus && !state.options.codeWordWrap) {
					const line=lines.find(element=>view.posAtDOM(element)===current.from);
					const caret=view.coordsAtPos(head);
					if(line && caret) {
						const rect=line.getBoundingClientRect();
						const contentStart=view.coordsAtPos(current.from);
						const left=(contentStart?.left ?? rect.left)+line.scrollLeft;
						if(caret.left<left)offset=Math.max(0,offset+caret.left-left);
						else if(caret.right>rect.right-8)offset=Math.min(maximum,offset+caret.right-rect.right+8);
					}
				}
				result.push({stableId,blockFrom:block.from,lines:mountedLines,width,offset,overflowing:maximum>0,extents:extents.map(extent=>({element:extent.element,width:width-extent.natural})),frameBorders,bar});
			}
			return result;
		}
		destroy(): void {this.destroyed=true;this.visibility?.disconnect();this.releaseContext();this.rendered.destroy();offsets.delete(this.view);this.naturalWidths.clear();}
	})];
}
