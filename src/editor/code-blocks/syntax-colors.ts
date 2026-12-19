import { Prec, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { discoverCodeBlocks } from './model.js';
import { type CodeBlock } from './source-scan.js';
import { codeDraftStart } from './draft-state.js';
import { quoteContainers } from '../callout/presentation-model.js';
import { projectQuoteContent } from '../callout/projection.js';

export interface CodePrism {
	languages: Record<string, unknown>;
	highlight: (source: string, grammar: unknown, language: string) => string;
}
interface TokenRange { from: number; to: number; classes: string }
interface CodeSource { text: string; lines: Array<{ from: number; to: number; offset: number }> }

function sourceFor(state: EditorState, block: CodeBlock, containers = quoteContainers(state)): CodeSource {
	const lines: CodeSource['lines']=[];
	const opening=state.doc.lineAt(block.from);
	const depth=containers.length ? containers.filter(container=>container.from<=opening.from && container.to>=opening.to).at(-1)?.depth : undefined;
	const openingPrefix=depth ? projectQuoteContent(state,opening.from,opening.to,depth)!.toSource(0) : opening.from;
	const indent=block.listDepth ? 0 : /^ */u.exec(state.sliceDoc(openingPrefix,opening.to))![0].length;
	let text='';
	for(const line of block.lines) {
		const lineDepth=depth ? containers.filter(container=>container.from<=line.from && container.to>=line.to).at(-1)?.depth : undefined;
		const prefix=lineDepth ? projectQuoteContent(state,line.from,line.to,lineDepth)!.toSource(0) : line.from;
		let from=Math.max(line.contentFrom ?? line.from,prefix);
		for(let count=0;count<indent && state.sliceDoc(from,from+1)===' ';count++)from++;
		lines.push({from,to:line.to,offset:text.length});text+=state.sliceDoc(from,line.to)+'\n';
	}
	return {text,lines};
}

export function codeSyntaxRanges(prism: CodePrism, source: string, language: string, document: Document): TokenRange[] {
	if(!prism.languages[language])return [{from:0,to:source.length,classes:'paraflow-code-syntax paraflow-code-plain'}];
	// Prism escapes source and runs its grammar/wrap hooks; only classes and text offsets leave this inert tree.
	const parsed=new document.defaultView!.DOMParser().parseFromString(`<body>${prism.highlight(source,prism.languages[language],language)}</body>`,'text/html').body;
	// Prism.util.encode normalizes NBSP to one ordinary space; both have the same source width.
	if(parsed.textContent!==source.replace(/\u00a0/gu,' '))throw new Error('Prism highlighting changed code text; cannot map syntax decorations');
	const ranges: TokenRange[]=[];
	let offset=0;
	function visit(node: Node, nested: boolean): void {
		if(node.nodeType===3) {
			const length=node.textContent!.length;
			if(!nested && length)ranges.push({from:offset,to:offset+length,classes:'paraflow-code-syntax paraflow-code-plain'});
			offset+=length;
		}else if(node.nodeType===1) {
			const range={from:offset,to:offset,classes:`paraflow-code-syntax ${(node as Element).className}`};
			ranges.push(range);for(const child of node.childNodes)visit(child,true);range.to=offset;
		}
	}
	for(const child of parsed.childNodes)visit(child,false);
	return ranges;
}

const VIEWPORT_MARGIN = 512;
const MAX_CACHE_PER_LANGUAGE = 128;

function overlapsVisibleRanges(view: EditorView, docLength: number, blockFrom: number, blockTo: number): boolean {
	const ranges = view.visibleRanges;
	if (ranges.length > 0) {
		for (let i = 0; i < ranges.length; i++) {
			const r = ranges[i]!;
			const from = Math.max(0, r.from - VIEWPORT_MARGIN);
			const to = Math.min(docLength, r.to + VIEWPORT_MARGIN);
			if (blockTo >= from && blockFrom <= to) return true;
		}
		return false;
	}
	const from = Math.max(0, view.viewport.from - VIEWPORT_MARGIN);
	const to = Math.min(docLength, view.viewport.to + VIEWPORT_MARGIN);
	return blockTo >= from && blockFrom <= to;
}

function visibleCodeBlocks(view: EditorView, blocks: readonly CodeBlock[], draft: number | null, docLength: number): CodeBlock[] {
	if (!blocks.length) return [];
	const ranges = view.visibleRanges;
	const outerFrom = Math.max(0, (ranges.length > 0 ? ranges[0]!.from : view.viewport.from) - VIEWPORT_MARGIN);
	const outerTo = Math.min(docLength, (ranges.length > 0 ? ranges[ranges.length - 1]!.to : view.viewport.to) + VIEWPORT_MARGIN);
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.to < outerFrom) lo = mid + 1;
		else hi = mid;
	}
	const result: CodeBlock[] = [];
	for (let i = lo; i < blocks.length; i++) {
		const block = blocks[i]!;
		if (block.from > outerTo) break;
		if (block.indented || block.from === draft) continue;
		if (overlapsVisibleRanges(view, docLength, block.from, block.to)) result.push(block);
	}
	return result;
}

/** Reading and LP share Prism semantics; CM retains its text and editing decorations. */
export function createCodeSyntaxColors(config: {isActive:(view:EditorView)=>boolean;loadPrism:()=>Promise<CodePrism>}): Extension {
	return Prec.highest(ViewPlugin.fromClass(class {
		decorations: DecorationSet=Decoration.none;
		private prism: CodePrism | null=null;
		private destroyed=false;
		private active=false;
		private decoratedBlocks: CodeBlock[]=[];
		private cache=new Map<string,Map<string,TokenRange[]>>();
		constructor(readonly view: EditorView) {
			void config.loadPrism().then(prism=>{
				if(this.destroyed)return;
				this.prism=prism;this.rebuild();this.view.dispatch({});
			});
		}
		update(update: ViewUpdate): void {
			const nextActive=config.isActive(this.view);
			const draftBefore=update.startState.facet(codeDraftStart),draftAfter=update.state.facet(codeDraftStart);
			if(nextActive!==this.active || draftBefore!==draftAfter) {
				this.rebuild();
				return;
			}
			if(!this.prism || !nextActive)return;
			if(!update.docChanged) {
				const allBlocks=discoverCodeBlocks(update.state);
				if(!allBlocks.length)return;
				const afterVisible=visibleCodeBlocks(this.view,allBlocks,draftAfter,update.state.doc.length);
				if(afterVisible.length===this.decoratedBlocks.length && afterVisible.every((b,i)=>b===this.decoratedBlocks[i]))return;
				this.rebuildVisible(update.state,afterVisible);
				return;
			}
			const afterVisible=visibleCodeBlocks(this.view,discoverCodeBlocks(update.state),draftAfter,update.state.doc.length);
			if(!afterVisible.length) {
				if(this.decorations!==Decoration.none)this.decorations=Decoration.none;
				this.decoratedBlocks=[];
				return;
			}
			if(this.decoratedBlocks.length===afterVisible.length && draftAfter===null) {
				let touchedIndex=-1;
				let compatible=true;
				for(let i=0;i<this.decoratedBlocks.length;i++) {
					const before=this.decoratedBlocks[i]!,after=afterVisible[i]!;
					if(before.indented!==after.indented) {compatible=false;break;}
					if(!update.changes.touchesRange(before.from,before.to) &&
						after.from===update.changes.mapPos(before.from) &&
						after.to-after.from===before.to-before.from &&
						after.lines.length===before.lines.length &&
						after.listDepth===before.listDepth &&
						!update.state.doc.lineAt(after.from).text.includes('>')) {
						continue;
					}
					if(touchedIndex>=0 || after.indented || after.listDepth || update.state.doc.lineAt(after.from).text.includes('>')) {
						compatible=false;break;
					}
					touchedIndex=i;
				}
				if(compatible && touchedIndex<0) {
					this.decorations=this.decorations.map(update.changes);
					this.decoratedBlocks=afterVisible;
					return;
				}
				if(compatible && touchedIndex>=0) {
					const after=afterVisible[touchedIndex]!;
					const blockRanges=this.decorateBlock(update.state,after,[]);
					this.decorations=this.decorations.map(update.changes).update({
						filterFrom:after.from,
						filterTo:after.to,
						filter:()=>false,
						add:blockRanges,
						sort:true,
					});
					this.decoratedBlocks=afterVisible;
					return;
				}
			}
			this.rebuildVisible(update.state,afterVisible);
		}
		private decorateBlock(state: EditorState, block: CodeBlock, containers: ReturnType<typeof quoteContainers>): Range<Decoration>[] {
			const ranges: Range<Decoration>[]=[];
			const info=/(?:`{3,}|~{3,})\s*([^\s`~]*)/u.exec(state.doc.lineAt(block.from).text)?.[1] ?? '';
			// Prism's language-* class lookup accepts complete word/hyphen identifiers.
			const language=/^[\w-]+$/u.test(info) ? info.toLowerCase() : 'none';
			const source=sourceFor(state,block,containers);
			let entries=this.cache.get(language);
			let tokens=entries?.get(source.text);
			if(tokens) {
				entries!.delete(source.text);
				entries!.set(source.text,tokens);
			} else {
				tokens=codeSyntaxRanges(this.prism!,source.text,language,this.view.dom.ownerDocument);
				if(!entries) {entries=new Map();this.cache.set(language,entries);}
				else if(entries.size>=MAX_CACHE_PER_LANGUAGE)entries.delete(entries.keys().next().value!);
				entries.set(source.text,tokens);
			}
			for(const line of source.lines)ranges.push(Decoration.line({class:`paraflow-code-syntax-line language-${language}`}).range(state.doc.lineAt(line.from).from));
			let firstLine=0;
			for(const token of tokens) {
				while(firstLine<source.lines.length && source.lines[firstLine]!.offset+source.lines[firstLine]!.to-source.lines[firstLine]!.from<=token.from)firstLine++;
				for(let index=firstLine;index<source.lines.length && source.lines[index]!.offset<token.to;index++) {
					const line=source.lines[index]!;
					const from=Math.max(token.from,line.offset),to=Math.min(token.to,line.offset+line.to-line.from);
					if(from<to)ranges.push(Decoration.mark({class:token.classes}).range(line.from+from-line.offset,line.from+to-line.offset));
				}
			}
			return ranges;
		}
		private rebuild(): void {
			this.active=config.isActive(this.view);
			if(!this.prism || !this.active) {this.decorations=Decoration.none;this.decoratedBlocks=[];return;}
			const state=this.view.state;
			const visible=visibleCodeBlocks(this.view,discoverCodeBlocks(state),state.facet(codeDraftStart),state.doc.length);
			this.rebuildVisible(state,visible);
		}
		private rebuildVisible(state: EditorState, visible: CodeBlock[]): void {
			this.decoratedBlocks=visible;
			if(!visible.length) {this.decorations=Decoration.none;return;}
			const containers=visible.some(block=>state.doc.lineAt(block.from).text.includes('>')) ? quoteContainers(state) : [];
			const ranges: Range<Decoration>[]=[];
			for(const block of visible) {
				ranges.push(...this.decorateBlock(state,block,containers));
			}
			this.decorations=Decoration.set(ranges,true);
		}
		destroy(): void {this.destroyed=true;this.decoratedBlocks=[];this.cache.clear();}
	},{decorations:value=>value.decorations}));
}
