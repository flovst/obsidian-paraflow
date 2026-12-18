import { createDetachedEl } from '../../dom';
import type {EditorView} from '@codemirror/view';
import {findEditableTableSources} from './edit-session.js';
import {markdownCellContents} from './toolbar-source.js';

/** Native preview spacers reserve hint width; authored text and HTML editing stay unchanged. */
export class TableBreakHints {
 private readonly layer:HTMLElement;
 private readonly nativeCells=new WeakMap<HTMLTableElement,{sourceText:string;cells:readonly (readonly string[])[]}>();
 private readonly terminalBodies=new Set<HTMLElement>();
 private readonly nativeSpacers=new Map<HTMLElement,HTMLSpanElement>();
 private activeBreaks:HTMLElement[]=[];
 private structureDirty=true;
 private lastEnabled:boolean|null=null;
 private lastLayoutEnabled:boolean|null=null;
 private lastLayerRect='';
 constructor(private readonly view:EditorView){
  this.layer=createDetachedEl(view.dom.ownerDocument, 'div');
  this.layer.className='paraflow-table-break-hints';this.layer.setAttribute('aria-hidden','true');this.layer.setAttribute('contenteditable','false');
  view.dom.ownerDocument.body.append(this.layer);
 }
 invalidateStructure():void {
  this.structureDirty=true;
 }
 hasOverlayWork(enabled:boolean,layoutEnabled=enabled):boolean {
  if(this.structureDirty||enabled!==this.lastEnabled||layoutEnabled!==this.lastLayoutEnabled)return true;
  return (enabled&&this.activeBreaks.length>0)||this.layer.childElementCount>0;
 }
 update(enabled:boolean,layoutEnabled=enabled):void {
  let needsStructure=this.structureDirty||enabled!==this.lastEnabled||layoutEnabled!==this.lastLayoutEnabled;
  if(!needsStructure){
   for(let i=0;i<this.activeBreaks.length;i++){
    if(!this.activeBreaks[i]!.isConnected){needsStructure=true;break;}
   }
  }
  if(needsStructure){
   this.structureDirty=false;
   this.lastEnabled=enabled;
   this.lastLayoutEnabled=layoutEnabled;
   const tables=this.view.contentDOM.getElementsByTagName('table');
   let hasTableBreaks=false;
   for(let i=0;i<tables.length;i++)if(tables[i]!.getElementsByTagName('br').length>0){hasTableBreaks=true;break;}
   if(!hasTableBreaks&&!this.nativeSpacers.size&&!this.terminalBodies.size){
    this.activeBreaks=[];
    if(this.layer.childElementCount)this.layer.replaceChildren();
    const nextHidden=!enabled;
    if(this.layer.hidden!==nextHidden)this.layer.hidden=nextHidden;
    return;
   }
   const nativeBreaks=new Set<HTMLElement>();
   const wrapperBreaks=(enabled||layoutEnabled)&&hasTableBreaks?Array.from(this.view.contentDOM.querySelectorAll<HTMLElement>('.cm-table-widget table.table-editor .table-cell-wrapper br')):[];
   if(enabled)for(const br of wrapperBreaks){
    const body=br.closest<HTMLElement>('.table-cell-wrapper')!;
    if(body.querySelector('.cm-editor')||this.nativeEmptyCell(br))continue;
    nativeBreaks.add(br);
    const existing=this.nativeSpacers.get(br);
    if(existing?.nextSibling===br)continue;
    existing?.remove();
    const spacer=createDetachedEl(br.ownerDocument, 'span');spacer.className='paraflow-table-break-spacer';spacer.setAttribute('aria-hidden','true');spacer.setAttribute('contenteditable','false');
    br.before(spacer);this.nativeSpacers.set(br,spacer);
   }
   for(const [br,spacer] of this.nativeSpacers)if(!nativeBreaks.has(br)){spacer.remove();this.nativeSpacers.delete(br);}
   const terminalBodies=new Set<HTMLElement>();
   if(layoutEnabled)for(const br of wrapperBreaks){
    const body=br.closest<HTMLElement>('.table-cell-wrapper')!;
    if(body.querySelector('.cm-editor')||this.nativeEmptyCell(br))continue;
    let tail:Node|null=br.nextSibling;
    while(tail?.nodeType===3&&/^[\t\r\n ]*$/u.test(tail.textContent!))tail=tail.nextSibling;
    if(br.parentElement===body&&!tail)terminalBodies.add(body);
   }
   for(const body of this.terminalBodies)if(!terminalBodies.has(body))body.classList.remove('paraflow-table-terminal-break');
   for(const body of terminalBodies)if(!body.classList.contains('paraflow-table-terminal-break'))body.classList.add('paraflow-table-terminal-break');
   this.terminalBodies.clear();for(const body of terminalBodies)this.terminalBodies.add(body);
   const nextBreaks:HTMLElement[]=[];
   if(enabled&&hasTableBreaks){
    for(const br of this.view.contentDOM.querySelectorAll<HTMLElement>(':is(.cm-table-widget,.paraflow-html-table-editor, .cm-html-embed table) :is(td,th) br:not([data-paraflow-cell-placeholder])')){
     // Nested CM owns both source hints and visual breaks, including its caret carriers.
     if(br.closest('.cm-editor')!==this.view.dom||this.nativeEmptyCell(br))continue;
     nextBreaks.push(br);
    }
   }
   this.activeBreaks=nextBreaks;
  }
  const nextHidden=!enabled;
  if(this.layer.hidden!==nextHidden)this.layer.hidden=nextHidden;
  if(!enabled||!this.activeBreaks.length){
   if(this.layer.childElementCount)this.layer.replaceChildren();
   return;
  }
  const viewport=this.view.scrollDOM.getBoundingClientRect();
  const layerRect=`${viewport.left},${viewport.top},${viewport.width},${viewport.height}`;
  if(layerRect!==this.lastLayerRect){
   this.lastLayerRect=layerRect;
   this.layer.style.left=`${viewport.left}px`;this.layer.style.top=`${viewport.top}px`;
   this.layer.style.width=`${viewport.width}px`;this.layer.style.height=`${viewport.height}px`;
  }
  let usedHints=0;
  for(let i=0;i<this.activeBreaks.length;i++){
   const br=this.activeBreaks[i]!;
   if(!br.isConnected||br.hasAttribute('data-paraflow-cell-placeholder'))continue;
   const cellEl=br.closest('td,th');
   if(!cellEl)continue;
   const box=(this.nativeSpacers.get(br)??br).getBoundingClientRect(),cell=cellEl.getBoundingClientRect();
   if(!box.height||box.bottom<=viewport.top||box.top>=viewport.bottom||box.left>=viewport.right)continue;
   let left=viewport.left,right=Math.min(cell.right,viewport.right);
   const win=br.ownerDocument.defaultView!;
   for(let parent=br.parentElement;parent&&parent!==this.view.scrollDOM;parent=parent.parentElement){
    if(!/^(?:auto|scroll|hidden|clip|overlay)$/u.test(win.getComputedStyle(parent).overflowX))continue;
    const clip=parent.getBoundingClientRect();left=Math.max(left,clip.left);right=Math.min(right,clip.right);
   }
   if(right<=left||box.left>=right)continue;
   let hint=this.layer.children[usedHints] as HTMLSpanElement|undefined;
   const isRich=br.closest('.paraflow-html-table-editor')!==null;
   if(!hint){
    hint=createDetachedEl(br.ownerDocument, 'span');
    hint.className=isRich?'paraflow-table-break-hint paraflow-table-break-hint-rich':'paraflow-table-break-hint';
    hint.textContent='<br>';
    this.layer.append(hint);
   }else if(hint.classList.contains('paraflow-table-break-hint-rich')!==isRich){
    hint.classList.toggle('paraflow-table-break-hint-rich',isRich);
   }
   usedHints++;
   const font=win.getComputedStyle(br);
   const nextColor=font.getPropertyValue('--paraflow-source-color')||font.getPropertyValue('--text-faint');
   if(hint.style.color!==nextColor)hint.style.color=nextColor;
   for(const property of ['font-family','font-size','font-weight','font-style']){
    const val=font.getPropertyValue(property);
    if(hint.style.getPropertyValue(property)!==val)hint.style.setProperty(property,val);
   }
   const nextLeft=`${box.left-viewport.left}px`,nextTop=`${box.top-viewport.top}px`;
   const nextLH=`${box.height}px`,nextMW=`${Math.max(0,right-box.left)}px`,nextClip=`inset(0 0 0 ${Math.max(0,left-box.left)}px)`;
   if(hint.style.left!==nextLeft)hint.style.left=nextLeft;
   if(hint.style.top!==nextTop)hint.style.top=nextTop;
   if(hint.style.lineHeight!==nextLH)hint.style.lineHeight=nextLH;
   if(hint.style.maxWidth!==nextMW)hint.style.maxWidth=nextMW;
   if(hint.style.clipPath!==nextClip)hint.style.clipPath=nextClip;
  }
  while(this.layer.childElementCount>usedHints)this.layer.lastElementChild!.remove();
 }
 private nativeEmptyCell(br:HTMLElement):boolean {
  const cell=br.closest<HTMLTableCellElement>('td,th')!,table=cell.closest('table')!;
  if(!table.matches('.cm-table-widget table.table-editor'))return false;
  const position=this.view.posAtDOM(table);
  const source=findEditableTableSources(this.view.state).find(target=>target.kind==='markdown'&&target.from<=position&&position<=target.to);
  if(!source)return false;
  let cached=this.nativeCells.get(table);
  if(cached?.sourceText!==source.source){
   cached={sourceText:source.source,cells:markdownCellContents(source.source)};
   this.nativeCells.set(table,cached);
  }
  return !(cached.cells[(cell.parentElement as HTMLTableRowElement).rowIndex]?.[cell.cellIndex]??'').trim();
 }
 destroy():void {this.activeBreaks=[];for(const spacer of this.nativeSpacers.values())spacer.remove();this.nativeSpacers.clear();for(const body of this.terminalBodies)body.classList.remove('paraflow-table-terminal-break');this.terminalBodies.clear();this.layer.remove();}
}
