import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { isNativeTableEditor, isVisibleCellWrapper, MediaTableDisplayController, type MediaTableDisplayOptions } from '../display/media-table.js';
import { isPrimaryLivePreviewEditor } from './surface.js';
import { createImageSourceActivation } from './image-source.js';
import { TableBreakHints } from './table/break-hints.js';
import { findEditableTableSources } from './table/edit-session.js';

function touchesTableSource(update: ViewUpdate): boolean {
	const before = findEditableTableSources(update.startState);
	const after = findEditableTableSources(update.state);
	if (before.length !== after.length) return true;
	for (let i = 0; i < before.length; i++) {
		const prev = before[i]!, next = after[i]!;
		if (
			prev.kind !== next.kind ||
			prev.to - prev.from !== next.to - next.from ||
			update.changes.touchesRange(prev.from, prev.to) ||
			prev.source !== next.source
		) {
			return true;
		}
	}
	return false;
}

export function createMediaTableDisplayExtension(
	isActive: (view: EditorView) => boolean,
	getOptions: () => MediaTableDisplayOptions,
): Extension {
	const classes=(view:EditorView):string=>{
		const active=view.dom.parentElement?.matches('.markdown-source-view.mod-cm6.is-live-preview')===true&&!view.dom.closest('.cm-table-widget')&&isActive(view),options=getOptions();
		return [active&&options.tableDisplay?'paraflow-table-display-active':'',
			active&&(options.tableDisplay||options.tableEditing)?options.tableAutoWrap===false?'paraflow-table-nowrap-active':'paraflow-table-wrap-active':''].filter(Boolean).join(' ');
	};
	return [createImageSourceActivation(view => isPrimaryLivePreviewEditor(view) && isActive(view) && getOptions().images && getOptions().imageSourceReveal !== false, () => getOptions().imageCenter),
		EditorView.editorAttributes.of(view=>({class:classes(view)})),ViewPlugin.define(view => {
		const ownerWindow = view.dom.ownerDocument.defaultView!;
		const controller = new MediaTableDisplayController(view.contentDOM);
		const hints = new TableBreakHints(view);
		const processedMedia = new WeakMap<HTMLElement, string>();
		let frame: number | null = null;
		let positionFrame: number | null = null;
		let lastActive = false;
		let lastOptionsKey = '';
		let appliedActive = false;
		let appliedOptionsKey = '';
		let controllerHasWork = false;
		let mediaDomDirty = true;
		let wasWrapOwned = false;
		let observer: MutationObserver | null = null;
		let lastMeasuredHeight = view.contentHeight;
		const optionsKey = (o: MediaTableDisplayOptions): string =>
			`${o.images ? 1 : 0}${o.imageCenter ? 1 : 0}${o.tableDisplay ? 1 : 0}${o.tableEditing ? 1 : 0}${o.tableAutoWrap !== false ? 1 : 0}${o.tableBreakHints ? 1 : 0}`;
		const tableSignature = (table: HTMLTableElement, key: string): string =>
			`${key}:${table.rows.length}:${table.getElementsByTagName('td').length + table.getElementsByTagName('th').length}`;
		const imageSignature = (img: HTMLImageElement, key: string): string =>
			`${key}:${img.getAttribute('width') ?? ''}:${img.getAttribute('height') ?? ''}:${img.getAttribute('align') ?? ''}:${img.style.width}:${img.style.height}:${img.style.textAlign}:${img.style.cssFloat}`;
		const hasDomMediaOrTables = (): boolean => {
			if (view.contentDOM.getElementsByTagName('table').length > 0) return true;
			const imgs = view.contentDOM.getElementsByTagName('img');
			for (let i = 0; i < imgs.length; i++) {
				if (!imgs[i]!.classList.contains('cm-widgetBuffer')) return true;
			}
			return false;
		};
		const hasUncachedMediaOrTables = (key: string): boolean => {
			const tables = view.contentDOM.getElementsByTagName('table');
			for (let i = 0; i < tables.length; i++) {
				const t = tables[i]!;
				if (processedMedia.get(t) !== tableSignature(t, key)) return true;
			}
			const imgs = view.contentDOM.getElementsByTagName('img');
			for (let i = 0; i < imgs.length; i++) {
				const img = imgs[i]!;
				if (img.classList.contains('cm-widgetBuffer')) continue;
				if (processedMedia.get(img) !== imageSignature(img, key)) return true;
			}
			return false;
		};
		const recordProcessedMedia = (key: string): void => {
			const tables = view.contentDOM.getElementsByTagName('table');
			for (let i = 0; i < tables.length; i++) {
				const t = tables[i]!;
				processedMedia.set(t, tableSignature(t, key));
			}
			const imgs = view.contentDOM.getElementsByTagName('img');
			for (let i = 0; i < imgs.length; i++) {
				const img = imgs[i]!;
				if (!img.classList.contains('cm-widgetBuffer')) {
					processedMedia.set(img, imageSignature(img, key));
				}
			}
		};
		const isSelfBreakSpacerMutation = (r: MutationRecord): boolean => {
			const total = r.addedNodes.length + r.removedNodes.length;
			if (total === 0) return false;
			for (let i = 0; i < r.addedNodes.length; i++) {
				const n = r.addedNodes[i]!;
				if (n.nodeType !== 1 || !(n as Element).classList.contains('paraflow-table-break-spacer')) return false;
			}
			for (let i = 0; i < r.removedNodes.length; i++) {
				const n = r.removedNodes[i]!;
				if (n.nodeType !== 1 || !(n as Element).classList.contains('paraflow-table-break-spacer')) return false;
			}
			return true;
		};
		const elementTouchesMediaOrTable = (el: Element): boolean => {
			const tag = el.tagName;
			if (tag === 'TABLE' || tag === 'TR' || tag === 'TD' || tag === 'TH' || tag === 'TBODY' || tag === 'THEAD') return true;
			if (tag === 'BR') return el.closest?.('table,.cm-table-widget,.paraflow-html-table-editor') !== null;
			if (tag === 'IMG') return !el.classList.contains('cm-widgetBuffer');
			if (el.classList.contains('image-embed') || el.classList.contains('cm-table-widget') || el.classList.contains('paraflow-html-table-editor') || el.classList.contains('cm-html-embed')) return true;
			if (el.getElementsByTagName('table').length > 0) return true;
			const imgs = el.getElementsByTagName('img');
			for (let i = 0; i < imgs.length; i++) {
				if (!imgs[i]!.classList.contains('cm-widgetBuffer')) return true;
			}
			return false;
		};
		const nodeListTouchesMediaOrTable = (nodes: NodeList): boolean => {
			for (let i = 0; i < nodes.length; i++) {
				const node = nodes[i]!;
				if (node.nodeType === 1 && elementTouchesMediaOrTable(node as Element)) return true;
			}
			return false;
		};
		const hintFlags = () => {
			const active = isPrimaryLivePreviewEditor(view) && isActive(view), options = getOptions();
			return {
				enabled: active && options.tableBreakHints === true,
				layoutEnabled: active && (options.tableDisplay || options.tableEditing === true),
			};
		};
		const positionHints = () => {
			const { enabled, layoutEnabled } = hintFlags();
			hints.update(enabled, layoutEnabled);
		};
		function schedulePosition(): void {
			if (positionFrame !== null || frame !== null) return;
			if (view.contentDOM.getElementsByTagName('table').length === 0 && !controllerHasWork) return;
			const { enabled, layoutEnabled } = hintFlags();
			if (!hints.hasOverlayWork(enabled, layoutEnabled)) return;
			positionFrame = ownerWindow.requestAnimationFrame(() => {
				positionFrame = null;
				lastMeasuredHeight = view.contentHeight;
				positionHints();
			});
		}
		function ownership(): void {
			const active = view.dom.parentElement?.matches('.markdown-source-view.mod-cm6.is-live-preview') === true && !view.dom.closest('.cm-table-widget') && isActive(view);
			const options = getOptions();
			const displayActive = active && Boolean(options.tableDisplay);
			const wrapOwned = active && Boolean(options.tableDisplay || options.tableEditing);
			if (wasWrapOwned !== wrapOwned) {
				if (observer?.takeRecords().length) mediaDomDirty = true;
				controller.clearEditingState();
				wasWrapOwned = wrapOwned;
			}
			const nowrapActive = wrapOwned && options.tableAutoWrap === false;
			const wrapActive = wrapOwned && options.tableAutoWrap !== false;
			if (view.dom.classList.contains('paraflow-table-display-active') !== displayActive) view.dom.classList.toggle('paraflow-table-display-active', displayActive);
			if (view.dom.classList.contains('paraflow-table-wrap-active') !== wrapActive) view.dom.classList.toggle('paraflow-table-wrap-active', wrapActive);
			if (view.dom.classList.contains('paraflow-table-nowrap-active') !== nowrapActive) view.dom.classList.toggle('paraflow-table-nowrap-active', nowrapActive);
		}
		function schedule(): void {
			ownership();
			if (frame !== null) return;
			if (positionFrame !== null) {
				ownerWindow.cancelAnimationFrame(positionFrame);
				positionFrame = null;
			}
			frame = ownerWindow.requestAnimationFrame(() => {
				frame = null;
				const active = isPrimaryLivePreviewEditor(view) && isActive(view);
				const options = getOptions();
				const key = optionsKey(options);
				lastActive = active;
				lastOptionsKey = key;
				lastMeasuredHeight = view.contentHeight;
				if (active) {
					const hasDom = hasDomMediaOrTables();
					if (hasDom || controllerHasWork) {
						if (
							active !== appliedActive ||
							key !== appliedOptionsKey ||
							mediaDomDirty ||
							(!hasDom && controllerHasWork) ||
							hasUncachedMediaOrTables(key)
						) {
							controller.update(options);
							if (hasDom) recordProcessedMedia(key);
							appliedActive = active;
							appliedOptionsKey = key;
							mediaDomDirty = false;
						}
						controllerHasWork = hasDom;
					} else {
						appliedActive = active;
						appliedOptionsKey = key;
						mediaDomDirty = false;
					}
				} else {
					controller.clearEditingState();
					if (controllerHasWork) {
						controller.destroy();
						controllerHasWork = false;
					}
					appliedActive = false;
				}
				positionHints();
			});
		}
		const markDirtyAndSchedule = (): void => {
			mediaDomDirty = true;
			hints.invalidateStructure();
			schedule();
		};
		const syncNativeTable = (table: HTMLTableElement, cells: ReadonlySet<HTMLTableCellElement>, focusTarget?: Element): void => {
			if (!wasWrapOwned || !view.contentDOM.contains(table)) return;
			if (controller.syncNativeTableCells(table, getOptions(), cells, focusTarget)) controllerHasWork = true;
		};
		const onFocusIn = (event: FocusEvent): void => {
			const target = event.target as Node | null;
			if (target?.nodeType !== 1) return;
			const element = target as Element;
			const cell = element.closest<HTMLTableCellElement>('td, th');
			const table = cell?.closest('table');
			if (!cell || !table?.classList.contains('table-editor')) return;
			ownership();
			syncNativeTable(table, new Set([cell]), element);
		};
		const onMutation = (records: MutationRecord[]): void => {
			if (records.every(r => r.type === 'characterData') && !view.contentDOM.getElementsByTagName('table').length) return;
			if (controllerHasWork && !hasDomMediaOrTables()) {
				controller.clearEditingState();
				markDirtyAndSchedule();
				return;
			}
			let dirty = false;
			const touched = new Map<HTMLTableElement, Set<HTMLTableCellElement>>();
			const ended = new Set<Node>();
			for (const r of records) {
				const target = r.target.nodeType === 1 ? r.target as HTMLElement : r.target.parentElement;
				if (r.type === 'attributes') {
					if (!target) continue;
					if (r.attributeName === 'style' && target.matches('td, th')) {
						controller.observeCellStyle(target as HTMLTableCellElement, r.oldValue, ended);
					} else if (target.classList.contains('table-cell-wrapper')) {
						if (!isVisibleCellWrapper(target)) ended.add(target);
						dirty = true;
					} else continue;
				}
				const cell = target?.closest<HTMLTableCellElement>('td, th');
				const table = cell?.closest('table');
				const native = table && isNativeTableEditor(table);
				if (r.type === 'childList') {
					if (isSelfBreakSpacerMutation(r)) continue;
					for (const node of r.removedNodes) {
						if (node.nodeType !== 1) continue;
						ended.add(node);
						if (controllerHasWork) controller.forgetDetachedNode(node);
					}
					// Native text replacements are handled by the cell pass below.
					const textOnly = native && Array.from(r.addedNodes).every(n => n.nodeType === 3) &&
						Array.from(r.removedNodes).every(n => n.nodeType === 3);
					if (!dirty && !textOnly) {
						if (nodeListTouchesMediaOrTable(r.addedNodes) || nodeListTouchesMediaOrTable(r.removedNodes)) dirty = true;
						else if (target && target !== view.contentDOM && elementTouchesMediaOrTable(target)) dirty = true;
						else if (target?.closest('table,.image-embed,.cm-table-widget,.paraflow-html-table-editor,.cm-html-embed')) dirty = true;
					}
				}
				if (!cell || !table || !native) continue;
				let cells = touched.get(table);
				if (!cells) touched.set(table, cells = new Set());
				cells.add(cell);
			}
			if (touched.size) ownership();
			for (const [table, cells] of touched) syncNativeTable(table, cells);
			if (dirty) markDirtyAndSchedule();
		};
		view.dom.addEventListener('focusin', onFocusIn, true);
		view.dom.ownerDocument.addEventListener('scroll', schedulePosition, true);
		ownerWindow.addEventListener('resize', schedulePosition);
		const resizeObserver = ownerWindow.ResizeObserver ? new ownerWindow.ResizeObserver(schedulePosition) : null;
		resizeObserver?.observe(view.scrollDOM);
		observer = new ownerWindow.MutationObserver(onMutation);
		observer.observe(view.contentDOM, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ['style', 'hidden', 'aria-hidden'],
			attributeOldValue: true,
		});
		schedule();
		return {
			update(update) {
				ownership();
				const options = getOptions();
				const active = isPrimaryLivePreviewEditor(view) && isActive(view);
				const key = optionsKey(options);
				if (active !== lastActive || key !== lastOptionsKey || (update.transactions.some(tr => tr.reconfigured) && (hasDomMediaOrTables() || controllerHasWork))) {
					hints.invalidateStructure();
					schedule();
					return;
				}
				if (active && appliedActive && options.tableDisplay) {
					const widgets = view.contentDOM.getElementsByClassName('cm-table-widget');
					for (let i = 0; i < widgets.length; i++) {
						const w = widgets[i]!;
						if (!w.classList.contains('paraflow-display-table-widget') && !w.closest('td, th')) {
							controller.ownTableWidget(w as HTMLElement);
							controllerHasWork = true;
						}
					}
				}
				if (!active || (view.contentDOM.getElementsByTagName('table').length === 0 && !controllerHasWork)) {
					if (update.transactions.length === 0) lastMeasuredHeight = view.contentHeight;
					return;
				}
				if (update.docChanged) {
					if (touchesTableSource(update)) {
						markDirtyAndSchedule();
						return;
					}
					const linesChanged = update.startState.doc.lines !== update.state.doc.lines;
					if (linesChanged || update.viewportMoved) {
						schedulePosition();
					}
				} else if (update.viewportMoved) {
					schedulePosition();
				} else if (update.transactions.length === 0 && update.geometryChanged) {
					const nextHeight = view.contentHeight;
					if (Math.abs(nextHeight - lastMeasuredHeight) >= 0.5) {
						lastMeasuredHeight = nextHeight;
						schedulePosition();
					}
				}
			},
			destroy() {
				observer?.disconnect();
				resizeObserver?.disconnect();
				view.dom.removeEventListener('focusin', onFocusIn, true);
				view.dom.ownerDocument.removeEventListener('scroll', schedulePosition, true);
				ownerWindow.removeEventListener('resize', schedulePosition);
				hints.destroy();
				if (positionFrame !== null) ownerWindow.cancelAnimationFrame(positionFrame);
				if (frame !== null) ownerWindow.cancelAnimationFrame(frame);
				controller.destroy();
				view.dom.classList.remove('paraflow-table-display-active','paraflow-table-wrap-active','paraflow-table-nowrap-active');
			},
		};
	})];
}
