import {isolateHistory} from '@codemirror/commands';
import {syntaxTree} from '@codemirror/language';
import {Transaction, type ChangeDesc, type EditorState, type Text, type TransactionSpec} from '@codemirror/state';
import type {Tree} from '@lezer/common';
import {GFM, parser} from '@lezer/markdown';
import { isSingleLineBlockStructureStable, markdownText, sourceGfmTree, sourceGfmTreeFromDoc } from '../runtime/source-markdown.js';
import { codeBlocksIn } from '../code-blocks/source-scan.js';
import { peekCachedCodeBlocks } from '../code-blocks/model.js';
import type {TableModel} from './model';
import {gridToHtml, htmlToGrid, htmlToMarkdown, markdownToHtml, TableSerializationError, type HtmlTable} from './serialization';
import {reconcileRowGroups,type RowStructureChange} from './group-reconciliation';
import {quoteContainers} from '../callout/presentation-model';
import {projectQuoteContent} from '../callout/projection';
import {rewriteMarkdownCellContents} from './markdown-serialization';
import {htmlBlockExtents} from './html-table-range';
import {codeDraft} from '../code-blocks/draft-state.js';
import {quoteDraftMasks} from '../callout/quote-draft.js';
import {acceptedMath} from '../math/syntax.js';
import {pendingMathRanges} from '../math/candidate-ranges.js';
import {createdBodyOwnership,emptyBodies} from '../runtime/empty-body-state.js';
import {preservesListOwnership} from '../structured-list/numbering-intent';

export interface TableSource {
	readonly from: number;
	readonly to: number;
	readonly source: string;
	readonly kind: 'html' | 'markdown';
	readonly container?: {
		readonly kind: 'quote' | 'list';
		readonly depth: number;
		readonly listDepth?: number;
		readonly task?: boolean;
		readonly prefixes: readonly string[];
		readonly rawSource: string;
	};
}

const markdownParser = parser.configure(GFM);

/** Read direct semantic children; projections retain their existing opaque block ownership. */
export function findTableSources(source: string, tree:Tree=sourceGfmTree(source)): TableSource[] {
	const tables: TableSource[] = [];
	let extents:ReturnType<typeof htmlBlockExtents>|undefined;
	let consumed=0;
	for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
		if(node.from<consumed)continue;
		if (node.name === 'Table') tables.push({from:node.from,to:node.to,source:source.slice(node.from, node.to),kind:'markdown'});
		else if (node.name === 'HTMLBlock' && /^<table(?:\s|>)/iu.test(source.slice(node.from, Math.min(node.to, node.from + 16)))) {
			const extent=(extents??=htmlBlockExtents(source)).get(node.from);
			if(extent){tables.push({from:node.from,to:extent.to,source:source.slice(node.from,extent.to),kind:'html'});consumed=extent.to;}
		}
	}
	return tables;
}

function htmlTableEndInDoc(doc: Text, from: number, hintTo: number): number | undefined {
	let windowEnd = Math.min(doc.length, Math.max(hintTo, from + 512));
	for (;;) {
		const slice = doc.sliceString(from, windowEnd);
		let depth = 0;
		let started = false;
		for (const token of slice.matchAll(/<\/?[A-Za-z][\w-]*(?=\s|>)(?:"[^"]*"|'[^']*'|[^<'">])*>/gu)) {
			const name = /^<(\/?)([A-Za-z][\w-]*)(?=\s|>)/u.exec(token[0]);
			if (!name || name[2]!.toLowerCase() !== 'table') continue;
			if (!name[1]) {
				if (!started && token.index !== 0) return undefined;
				started = true;
				depth++;
			} else if (started && /^<\/[A-Za-z][\w-]*\s*>$/u.test(token[0])) {
				depth--;
				if (depth === 0) return from + token.index + token[0].length;
			}
		}
		if (!started || windowEnd >= doc.length) return undefined;
		windowEnd = Math.min(doc.length, from + Math.max(4096, (windowEnd - from) * 4));
	}
}

export function findTableSourcesInDoc(doc: Text, tree: Tree): TableSource[] {
	const tables: TableSource[] = [];
	let consumed = 0;
	for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
		if (node.from < consumed) continue;
		if (node.name === 'Table') {
			tables.push({ from: node.from, to: node.to, source: doc.sliceString(node.from, node.to), kind: 'markdown' });
		} else if (node.name === 'HTMLBlock' && /^<table(?:\s|>)/iu.test(doc.sliceString(node.from, Math.min(node.to, node.from + 16)))) {
			const end = htmlTableEndInDoc(doc, node.from, node.to);
			if (end !== undefined) {
				tables.push({ from: node.from, to: end, source: doc.sliceString(node.from, end), kind: 'html' });
				consumed = end;
			}
		}
	}
	return tables;
}

function scanDocTableChars(doc: Text): { hasTableChar: boolean; hasQuoteChar: boolean } {
	const iter = doc.iter();
	let hasTableChar = false, hasQuoteChar = false;
	while (!iter.next().done) {
		const chunk = iter.value;
		if (!hasTableChar && (chunk.includes('|') || chunk.includes('<'))) hasTableChar = true;
		if (!hasQuoteChar && chunk.includes('>')) hasQuoteChar = true;
		if (hasTableChar && hasQuoteChar) break;
	}
	return { hasTableChar, hasQuoteChar };
}

function isInsideClosedTopLevelCodeBody(oldDoc: Text, newDoc: Text, fromA: number, toA: number, fromB: number, toB: number): boolean {
	const blocks = peekCachedCodeBlocks(oldDoc) ?? codeBlocksIn(oldDoc, false);
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.from <= fromA) lo = mid + 1;
		else hi = mid;
	}
	const block = lo > 0 ? blocks[lo - 1] : undefined;
	if (!block || block.indented || !block.closed || !block.lines.length) return false;
	if (fromA < block.lines[0]!.from || toA > block.lines[block.lines.length - 1]!.to) return false;
	if (oldDoc.lineAt(block.from).text.includes('>')) return false;
	const newEdited = newDoc.sliceString(newDoc.lineAt(fromB).from, newDoc.lineAt(toB).to);
	return !/`{3,}|~{3,}/u.test(newEdited);
}

const EMPTY_TABLES: TableSource[] = Object.freeze([]) as unknown as TableSource[];
const stateSources=new WeakMap<EditorState,TableSource[]>();
function readLightContext(state: EditorState) {
	return {
		draft: state.facet(codeDraft),
		quotes: state.facet(quoteDraftMasks),
		accepted: state.facet(acceptedMath),
		pending: pendingMathRanges(state),
		empty: emptyBodies(state),
		created: createdBodyOwnership(state),
	};
}
type LightContext = ReturnType<typeof readLightContext>;
function sameObj<T extends object>(a: T | null, b: T | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const keys = Object.keys(a) as (keyof T)[];
	return keys.length === Object.keys(b).length && keys.every(k => a[k] === b[k]);
}
function sameArr<T extends object>(a: readonly T[], b: readonly T[]): boolean {
	return a === b || (a.length === b.length && a.every((v, i) => sameObj(v, b[i]!)));
}
function sameLightContext(a: LightContext, b: LightContext): boolean {
	return sameObj(a.draft, b.draft) &&
		sameArr(a.quotes, b.quotes) &&
		sameArr(a.accepted, b.accepted) &&
		sameArr(a.pending, b.pending) &&
		sameArr(a.created, b.created) &&
		(a.empty === b.empty || (a.empty.length === b.empty.length && a.empty.every((v, i) => v === b.empty[i])));
}

// Preserve old-state answers; only the latest ownership variant is shared by states with the same Text.
const sourceCache=new WeakMap<Text,{noCandidates:boolean;light:LightContext;tables:TableSource[]}>();
const tableLineage=new WeakMap<Text,{readonly oldDoc:Text;readonly changes:ChangeDesc}>();
const BR_TAG_RE = /<br[ \t]*\/?[ \t]*>/giu;
const MATH_SPLICE_HAZARD_RE = /[$`~<>\\[\]()]/u;

function hasNonBreakHtmlAngle(text: string): boolean {
	return text.includes('<') && text.replace(BR_TAG_RE, '').includes('<');
}

export function recordTableDocChange(oldDoc: Text, newDoc: Text, changes: ChangeDesc): void {
	if (oldDoc === newDoc || changes.empty) return;
	tableLineage.delete(oldDoc);
	tableLineage.set(newDoc, { oldDoc, changes });
}

function tryMapTableSources(
	oldDoc: Text,
	newDoc: Text,
	changes: ChangeDesc,
	previous: readonly TableSource[],
): { noCandidates: boolean; tables: TableSource[] } | null {
	const ranges: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = [];
	changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
	if (!ranges.length) return { noCandidates: false, tables: previous.length ? [...previous] : EMPTY_TABLES };

	for (const { fromA, toA, fromB, toB } of ranges) {
		for (const table of previous) {
			const margin = table.container?.kind === 'list' ? 2 : 1;
			const safeStart = oldDoc.line(Math.max(1, oldDoc.lineAt(table.from).number - margin)).from;
			const safeEnd = oldDoc.line(Math.min(oldDoc.lines, oldDoc.lineAt(table.to).number + margin)).to;
			if (fromA <= safeEnd && toA >= safeStart) return null;
		}
		if (isInsideClosedTopLevelCodeBody(oldDoc, newDoc, fromA, toA, fromB, toB)) continue;
		if (!isSingleLineBlockStructureStable(oldDoc, newDoc, fromA, toA, fromB, toB)) return null;
		const oldLine = oldDoc.lineAt(fromA);
		const newLine = newDoc.lineAt(fromB);
		const oldLineText = oldLine.text;
		const newLineText = newLine.text;
		if (oldLineText.includes('$') || newLineText.includes('$')) {
			const oldLocal = oldDoc.sliceString(Math.max(oldLine.from, fromA - 4), Math.min(oldLine.to, toA + 4));
			const newLocal = newDoc.sliceString(Math.max(newLine.from, fromB - 4), Math.min(newLine.to, toB + 4));
			if (MATH_SPLICE_HAZARD_RE.test(oldLocal) || MATH_SPLICE_HAZARD_RE.test(newLocal)) return null;
		}
		if (hasNonBreakHtmlAngle(oldLineText) || hasNonBreakHtmlAngle(newLineText)) return null;
	}

	if (!previous.length) return { noCandidates: false, tables: EMPTY_TABLES };
	const mapped = previous.map(table => {
		const delta = changes.mapPos(table.from) - table.from;
		return delta === 0 ? table : { ...table, from: table.from + delta, to: table.to + delta };
	});
	return { noCandidates: false, tables: mapped };
}

function findListTableSources(state:EditorState,tree:Tree):TableSource[] {
	const tables:TableSource[]=[];
	tree.iterate({enter(node){
		if(node.name==='Blockquote')return false;
		if(node.name!=='Table'&&node.name!=='HTMLBlock')return;
		let depth=0,owner=node.node.parent;
		for(let parent=owner;parent;parent=parent.parent)if(parent.name==='ListItem')depth++;
		if(!depth)return false;
		while(owner&&owner.name!=='ListItem')owner=owner.parent;
		const first=state.doc.lineAt(node.from),prefix=state.sliceDoc(first.from,node.from);
		if(!/^[ \t]+$/u.test(prefix))return false;
		const last=state.doc.lineAt(node.to),prefixes:string[]=[],lines:string[]=[];
		for(let number=first.number;number<=last.number;number++){
			const line=state.doc.line(number),text=state.sliceDoc(line.from,Math.min(line.to,node.to));
			if(text&&!text.startsWith(prefix))return false;
			const leading=text?prefix:'';prefixes.push(leading);lines.push(text.slice(leading.length));
		}
		const semantic=lines.join('\n'),table=findTableSources(semantic)[0];
		if(!table||table.from!==0)return false;
		const rowCount=table.source.split('\n').length;
		const to=first.from+table.to+prefixes.slice(0,rowCount).reduce((length,value)=>length+value.length,0);
		const ownerLine=state.doc.lineAt(owner!.from).text;
		tables.push({...table,from:first.from,to,container:{kind:'list',depth,task:/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\][ \t]/u.test(ownerLine),
			prefixes:prefixes.slice(0,rowCount),rawSource:state.sliceDoc(first.from,to)}});
		return false;
	}});
	return tables;
}
/** Containers contribute only source mapping; their body uses the ordinary table parser. */
export function findEditableTableSources(state:EditorState):TableSource[] {
	const cached=stateSources.get(state);if(cached)return cached;
	const shared=sourceCache.get(state.doc);
	const light=readLightContext(state);
	if(shared&&(shared.noCandidates||sameLightContext(shared.light,light))){stateSources.set(state,shared.tables);return shared.tables;}
	const lineage=tableLineage.get(state.doc);
	if(lineage)tableLineage.delete(state.doc);
	if(!shared&&!light.draft&&!light.quotes.length&&!light.pending.length&&lineage){
		const previous=sourceCache.get(lineage.oldDoc);
		if(previous&&!previous.light.draft&&!previous.light.quotes.length&&!previous.light.pending.length){
			const mapped=tryMapTableSources(lineage.oldDoc,state.doc,lineage.changes,previous.tables);
			if(mapped){
				const noCandidates=previous.noCandidates&&!mapped.tables.length;
				sourceCache.set(state.doc,{noCandidates,light,tables:mapped.tables});
				stateSources.set(state,mapped.tables);
				return mapped.tables;
			}
		}
	}
	const { hasTableChar, hasQuoteChar } = scanDocTableChars(state.doc);
	// Every GFM table has a literal pipe, and every HTML table has a literal opening angle bracket.
	if(!hasTableChar){
		sourceCache.set(state.doc,{noCandidates:true,light,tables:EMPTY_TABLES});stateSources.set(state,EMPTY_TABLES);return EMPTY_TABLES;
	}
	const tree=sourceGfmTreeFromDoc(state.doc,lineage?.changes,lineage?.oldDoc);
	const tables=[...findTableSourcesInDoc(state.doc,tree),...findListTableSources(state,tree)];
	if(hasQuoteChar){
		for(const card of quoteContainers(state)){
			const body=projectQuoteContent(state,card.kind==='callout'?card.headerTo+1:card.from,card.to,card.depth);if(!body)continue;
			// Check the mapped text before asking for the body's editing state.
			if (!body.lines.some(line => line.text.includes('|') || line.text.includes('<'))) continue;
			const bodyText = markdownText(body.state.doc);
			const projectedTree = syntaxTree(body.state);
			const projectedTables = [
				...findTableSources(bodyText, projectedTree),
				...findListTableSources(body.state, projectedTree),
			];
			for (const table of projectedTables) {
				const mappedFrom = body.toSource(table.from);
				const from = state.doc.lineAt(mappedFrom).from, to = body.toSource(table.to);
				const first = body.state.doc.lineAt(table.from).number, last = body.state.doc.lineAt(table.to).number;
				const list = table.container;
				const prefixes = body.lines.slice(first - 1, last).map((line, index) => line.prefix + (list?.prefixes[index] ?? ''));
				if (!list) prefixes[0] = state.sliceDoc(from, mappedFrom);
				tables.push({ ...table, from, to, container: {
					kind: 'quote', depth: card.depth, listDepth: list?.depth, task: list?.task,
					prefixes, rawSource: state.sliceDoc(from, to),
				} });
			}
		}
	}
	tables.sort((a,b)=>a.from-b.from);
	const result=tables.length?tables:EMPTY_TABLES;
	sourceCache.set(state.doc,{noCandidates:false,light,tables:result});stateSources.set(state,result);return result;
}

export function assertTableSourceCurrent(state:EditorState,target:TableSource):void {
	if(!findEditableTableSources(state).some(table=>table.from===target.from&&table.to===target.to&&table.kind===target.kind&&table.source===target.source&&table.container?.kind===target.container?.kind&&table.container?.depth===target.container?.depth&&table.container?.rawSource===target.container?.rawSource))throw new Error('The table changed while the operation was open. Please select it again.');
}
export function withTablePrefixes(target:TableSource,source:string,change?:RowStructureChange):string {
	if(!target.container)return source;
	const prefixes=[...target.container.prefixes],continuation=prefixes[0]!;
	// Keep the container's structural prefix when its table is removed.
	if(!source)return continuation;
	if(target.kind==='markdown'&&change){
		const separator=prefixes.splice(1,1)[0]!;
		if(change.kind==='insert')prefixes.splice(change.index,0,continuation);
		else if(change.kind==='delete')prefixes.splice(change.index,change.count);
		else if(change.kind==='move'){const moved=prefixes.splice(change.first,change.last-change.first+1);prefixes.splice(change.first+change.direction,0,...moved);}
		else if(change.kind==='sort'){const original=[...prefixes];prefixes.splice(0,prefixes.length,...change.origins.map(row=>original[row]!));}
		else if(change.kind==='duplicate')prefixes.splice(change.last+1,0,...prefixes.slice(change.first,change.last+1));
		else {prefixes.splice(change.rows);while(prefixes.length<change.rows)prefixes.push(continuation);}
		prefixes.splice(1,0,separator);
	}
	return source.split('\n').map((line,index)=>(prefixes[index]??continuation)+line).join('\n');
}

function completeMarkdownTable(source:string):boolean {
	const table=markdownParser.parse(source).topNode.firstChild;
	return table?.name==='Table' && table.from===0 && table.to===source.length;
}

/** The host can stop rendering before GFM's plain-text continuation. */
export function replaceTableSource(
	state:EditorState, target:TableSource, source:string, to=target.to, change?:RowStructureChange,
):TransactionSpec {
	assertTableSourceCurrent(state,target);
	const {from}=target;
	const insert=withTablePrefixes(target,source,change);
	const changes={from,to,insert};
	const opaque=target.kind==='markdown' && !target.container && completeMarkdownTable(insert) &&
		(to===target.to || (to<target.to && state.doc.lineAt(to).to===to && completeMarkdownTable(state.sliceDoc(from,to))));
	return {
		changes, selection:{anchor:from},
		annotations:[Transaction.userEvent.of('input.table'),isolateHistory.of('full'),
			...(opaque?[preservesListOwnership.of({from,to,insert})]:[])],
	};
}

/** Parsed content has no DOM or source positions; sessions can safely share these values. */
function immutableEnvelope(envelope:HtmlTable):HtmlTable {
	for(const cell of envelope.table.cells) {
		Object.freeze(cell.attributes);Object.freeze(cell.style);Object.freeze(cell);
	}
	Object.freeze(envelope.table.cells);Object.freeze(envelope.table);
	for(const group of envelope.rowGroups)Object.freeze(group);
	Object.freeze(envelope.rowGroups);
	return Object.freeze(envelope);
}

/** A snapshot is intentionally invalid after any change to its source range. */
export class TableEditSession {
	readonly envelope: HtmlTable;
	readonly target:TableSource;
	get table(): TableModel { return this.envelope.table; }
	constructor(private readonly parsedTarget:TableSource,renderedTo=parsedTarget.to,parsedEnvelope?:HtmlTable) {
		this.target=renderedTo===parsedTarget.to?parsedTarget:{...parsedTarget,to:renderedTo,source:parsedTarget.source.slice(0,renderedTo-parsedTarget.from)};
		this.envelope = parsedEnvelope ?? immutableEnvelope(htmlToGrid(this.target.kind === 'html' ? this.target.source : markdownToHtml(this.target.source)));
	}
	assertCurrent(state: EditorState): void {
		assertTableSourceCurrent(state,this.parsedTarget);
	}
	serialize(table: TableModel, structureChanged = true, change?:RowStructureChange): string {
		return gridToHtml({...this.envelope,table,rowGroups:structureChanged?reconcileRowGroups(this.envelope,table,change):this.envelope.rowGroups});
	}
	serializeContent(table:TableModel):string {return this.target.kind==='markdown'?rewriteMarkdownCellContents(this.target.source,this.table,table):this.serialize(table,false);}
	/** Only explicit format/structure commits choose the smallest lossless representation. */
	serializeAction(table:TableModel,structureChanged=true,change?:RowStructureChange):string {
		const html=this.serialize(table,structureChanged,change);
		try{return htmlToMarkdown(html,'native');}catch(error){if(error instanceof TableSerializationError)return html;throw error;}
	}
	transaction(state: EditorState, table: TableModel | null, structureChanged = true, change?:RowStructureChange): TransactionSpec {
		this.assertCurrent(state);
		const insert = table ? this.serialize(table,structureChanged,change) : '';
		return this.replace(state,insert);
	}
	toMarkdown(state: EditorState): TransactionSpec {
		this.assertCurrent(state);
		return this.replace(state,htmlToMarkdown(this.serialize(this.table,false),'native'));
	}
	replace(state: EditorState, insert: string,change?:RowStructureChange): TransactionSpec {
		return replaceTableSource(state,this.parsedTarget,insert,this.target.to,change);
	}
}
