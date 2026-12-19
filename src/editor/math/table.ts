import { EditorView } from '@codemirror/view';
import type { MathFormula } from '../../display/math-location.js';
import { sourceGfmTreeFromDoc } from '../runtime/source-markdown.js';
import { mathDocument, mathLocation, refreshMathContext } from './document.js';

// Rows -> columns -> formula indices in the outer note. A single table may render
// hundreds of independent cell fragments, often before they have a DOM parent.
type Table = number[][][];
const tables = new WeakMap<readonly MathFormula[], Map<number, Table>>();

function indexTable(view: EditorView, from: number, formulas: readonly MathFormula[]): Table {
	const rows: Table = [];
	const doc = view.state.doc;
	const line = doc.lineAt(from);
	const start = Math.max(from, line.from + line.text.length - line.text.trimStart().length);
	let table = sourceGfmTreeFromDoc(doc).resolve(start, 1);
	while (table.name !== 'Table' && table.parent) table = table.parent;
	if (table.name !== 'Table') return rows;
	let i = 0, end = formulas.length;
	while (i < end) {
		const mid = (i + end) >>> 1;
		if (formulas[mid]!.from < table.from) i = mid + 1;
		else end = mid;
	}
	if (i === formulas.length || formulas[i]!.from >= table.to) return rows;
	for (let row = table.firstChild; row; row = row.nextSibling) {
		if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue;
		const columns: number[][] = [];
		rows.push(columns);
		// Counting non-empty TableCells would shift every cell after an empty
		// one. Let the GFM grammar distinguish delimiters from escaped pipes.
		let column = 0;
		for (let part = row.firstChild; part; part = part.nextSibling) {
			if (part.name === 'TableDelimiter' && part.from !== row.from) column++;
			if (part.name !== 'TableCell') continue;
			while (i < formulas.length && formulas[i]!.from < part.to) {
				if (formulas[i]!.from >= part.from) (columns[column] ??= []).push(i);
				i++;
			}
		}
	}
	return rows;
}

function tableRows(view: EditorView, widget: Element) {
	const formulas = view.state.field(mathDocument, false)?.formulas;
	if (!formulas?.length || !view.contentDOM.contains(widget)) return;
	let from: number;
	try { from = view.posAtDOM(widget); }
	catch { return; } // Native Markdown rendering can precede CM attaching its widget.
	let byPosition = tables.get(formulas);
	if (!byPosition) tables.set(formulas, byPosition = new Map<number, Table>());
	let rows = byPosition.get(from);
	if (!rows) byPosition.set(from, rows = indexTable(view, from, formulas));
	return rows;
}

/** Resolve a native rendered cell or its temporary nested editor to the outer note. */
export function tableMathLocation(element: HTMLElement, source: string, display: boolean, localIndex?: number) {
	const widget = element.closest<HTMLElement>('.cm-table-widget');
	if (!widget) return;
	const cell = element.closest<HTMLTableCellElement>('td,th');
	const row = cell?.parentElement as HTMLTableRowElement | null;
	const root = widget.closest<HTMLElement>('.cm-editor');
	if (!cell || !row || !root || element.closest('.internal-embed, .markdown-embed') !== root.closest('.internal-embed, .markdown-embed')) return;
	const view = EditorView.findFromDOM(root);
	if (!view) return;
	const indices = tableRows(view, widget)?.[row.rowIndex]?.[cell.cellIndex];
	if (!indices?.length) return;
	const { formulas } = view.state.field(mathDocument);
	const wrapper = element.closest('.table-cell-wrapper') ?? cell;
	const ordinal = localIndex ?? (indices.length === 1 ? 0 : Array.from(wrapper.querySelectorAll('.math')).indexOf(element));
	const matches = (i: number) => {
		const formula = formulas[i]!;
		return formula.display === display && (formula.source.trim() === source.trim() ||
			formula.source.trim().replace(/\\\|/gu, '|') === source.trim());
	};
	const index = indices[ordinal];
	if (index !== undefined && matches(index)) return mathLocation(view, index);
	// A native cell may omit a formula. Do not guess between equal occurrences.
	const candidates = indices.filter(matches);
	return candidates.length === 1 ? mathLocation(view, candidates[0]!) : undefined;
}

const cellBindings = new WeakMap<EditorView, { version: object; cell: Element | null }>();

export function editorMathLocation(view: EditorView, source: string, display: boolean, index: number) {
	const location = tableMathLocation(view.dom, source, display, index);
	if (location) {
		cellBindings.set(view, { version: location.version!, cell: view.dom.closest('td,th') });
		return location;
	}
	// The host constructs an entire cell editor before inserting its wrapper.
	// Its isolated document cannot resolve any preceding macro or reference.
	cellBindings.delete(view);
	if (view.dom.closest('.table-cell-wrapper') && !view.dom.closest('.cm-table-widget')?.closest('.cm-editor')) return;
	return mathLocation(view, index);
}

export function refreshCellEditor(child: EditorView, parent: EditorView) {
	const binding = cellBindings.get(child);
	if (binding?.version === parent.state.field(mathDocument).version && binding.cell === child.dom.closest('td,th')) return;
	if (child.state.field(mathDocument, false)?.formulas.length) child.dispatch({ effects: refreshMathContext.of(null) });
}

/** Observe only visible native tables containing TeX. Cell mount is independent
 * of CM updates and can happen several frames after initial rendering. */
export function watchMathTables(view: EditorView, refresh: (root: HTMLElement) => void) {
	let observer: MutationObserver | undefined;
	let widgets: Element[] = [];
	let version: object | undefined;
	const mounted = (records: MutationRecord[]) => {
		const roots = new Set<HTMLElement>();
		for (const record of records) {
			const target = record.target as HTMLElement;
			if (target.closest('.math, .paraflow-math-rendered, mjx-container, svg') || target.closest('.cm-editor') !== view.dom) continue;
			for (const added of record.addedNodes) {
				if (added.nodeType !== 1) continue;
				const node = added as HTMLElement;
				if (node.matches('.cm-editor, .table-cell-wrapper, .math') || node.querySelector('.table-cell-wrapper, .cm-editor'))
					roots.add(node.matches('.math') ? target : node);
			}
		}
		for (const root of roots) if (view.contentDOM.contains(root)) refresh(root);
	};
	return {
		sync(): boolean {
			const next = view.state.field(mathDocument);
			const visible = view.contentDOM.getElementsByClassName('cm-table-widget');
			if (version === next.version && widgets.length === visible.length && widgets.every((item, i) => item === visible[i])) return false;
			version = next.version;
			const previous = new Set(widgets);
			widgets = Array.from(visible);
			observer?.disconnect();
			if (!next.formulas.length) return false;
			let added = false;
			for (const widget of widgets) {
				if (widget.closest('.cm-editor') !== view.dom || !tableRows(view, widget)?.length) continue;
				observer ??= new view.dom.ownerDocument.defaultView!.MutationObserver(mounted);
				observer.observe(widget, { childList: true, subtree: true });
				if (!previous.has(widget)) added = true;
			}
			return added;
		},
		destroy() { observer?.disconnect(); widgets.length = 0; version = undefined; },
	};
}
