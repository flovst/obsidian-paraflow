import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { createDetachedEl } from '../../dom.js';
import { compositionStateField } from '../runtime/input-state.js';

type ContentStart = (state: EditorState, position: number) => boolean;

class ListContentCaret {
	private readonly caret: HTMLElement;
	private dragging = false;
	private composing = false;
	private destroyed = false;
	private visible = false;
	private readonly onScroll = (): void => { if (this.visible || this.eligible()) this.schedule(); };
	readonly onDragEnd = (): void => {
		if (!this.dragging) return;
		this.dragging = false;
		this.schedule();
	};

	constructor(readonly view: EditorView, private readonly isActive: (view: EditorView) => boolean, private readonly isContentStart: ContentStart) {
		this.caret = createDetachedEl(view.dom.ownerDocument, 'span');
		this.caret.className = 'paraflow-task-content-caret';
		this.caret.setAttribute('aria-hidden', 'true');
		view.dom.append(this.caret);
		view.scrollDOM.addEventListener('scroll', this.onScroll);
		view.dom.ownerDocument.addEventListener('mouseup', this.onDragEnd);
		if (this.eligible()) this.schedule();
	}

	private needsRefresh(update: ViewUpdate): boolean {
		return update.transactions.length > 0 || update.focusChanged || update.viewportChanged || update.geometryChanged;
	}

	update(update: ViewUpdate): void {
		if (update.focusChanged && !this.view.hasFocus) this.dragging = false;
		if (!this.needsRefresh(update)) return;
		if (this.eligible()) this.schedule();
		else if (this.visible) this.hide();
	}

	dragStarted(): void { this.dragging = true; this.hide(); }
	compositionChanged(composing: boolean): void {
		this.composing = composing;
		if (composing) this.hide();
		else if (this.eligible()) this.schedule();
	}

	private hide(): void {
		this.visible = false;
		this.view.dom.classList.remove('paraflow-task-content-caret-active');
	}

	private interacting(): boolean {
		return this.destroyed || this.dragging || this.composing || this.view.composing ||
			this.view.compositionStarted || !!this.view.state.field(compositionStateField, false);
	}

	private eligible(): boolean {
		const { state } = this.view, selection = state.selection;
		return !this.interacting() && !state.readOnly && this.isActive(this.view) && this.view.hasFocus &&
			selection.ranges.length === 1 && selection.main.empty && this.isContentStart(state, selection.main.head);
	}

	private schedule(): void {
		this.view.requestMeasure({
			key: this,
			read: () => {
				if (!this.eligible()) return null;
				const position = this.view.coordsAtPos(this.view.state.selection.main.head);
				if (!position) return null;
				const editor = this.view.dom.getBoundingClientRect();
				return {
					height: (position.bottom - position.top) / this.view.scaleY,
					left: (position.left - editor.left) / this.view.scaleX - this.view.dom.clientLeft,
					top: (position.top - editor.top) / this.view.scaleY - this.view.dom.clientTop,
				};
			},
			write: (position) => {
				if (!position || position.height <= 0) { this.hide(); return; }
				this.caret.style.height = `${position.height}px`;
				this.caret.style.left = `${position.left}px`;
				this.caret.style.top = `${position.top}px`;
				this.visible = true;
				this.view.dom.classList.add('paraflow-task-content-caret-active');
			},
		});
	}

	destroy(): void {
		this.destroyed = true;
		this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
		this.view.dom.ownerDocument.removeEventListener('mouseup', this.onDragEnd);
		this.hide();
		this.caret.remove();
	}
}

/** The browser enlarges a native caret beside CodeMirror's widget buffer image. */
export function createListContentCaret(isActive: (view: EditorView) => boolean, isContentStart: ContentStart): Extension {
	return ViewPlugin.define(view => new ListContentCaret(view, isActive, isContentStart), {
		eventHandlers: {
			dragstart() { this.dragStarted(); },
			dragend() { this.onDragEnd(); },
			compositionstart() { this.compositionChanged(true); },
			compositionend() { this.compositionChanged(false); },
		},
	});
}
