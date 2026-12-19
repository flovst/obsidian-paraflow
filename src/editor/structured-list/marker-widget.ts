import { createDetachedEl } from '../../dom';
import { WidgetType, type EditorView, type Rect } from '@codemirror/view';
import { dispatchTaskCheckboxToggle } from './edit-plan.js';
import type { PrefixPolicy, ProjectionListContext } from './model.js';

export type StructuredListMarkerShape = 'disc' | 'ring' | 'square';

export interface StructuredListMarker {
	readonly depth: number;
	readonly kind: 'ordered' | 'task' | 'unordered';
	readonly label: string | null;
	readonly shape: StructuredListMarkerShape;
}

const BASE_CLASS = 'paraflow-list-marker';
const LABEL_CLASS = `${BASE_CLASS}-label`;
const SHAPES: readonly StructuredListMarkerShape[] = ['disc', 'ring', 'square'];
const FORWARDED_MOUSE_EVENTS = new Set(['click', 'mousedown', 'mousemove', 'mouseup']);
function markerShape(depth: number): StructuredListMarkerShape {
	return SHAPES[Math.min(Math.max(0, depth), SHAPES.length - 1)] ?? 'disc';
}

function renderedOrderedLabel(
	context: ProjectionListContext,
	policy: PrefixPolicy,
): string | null {
	const orderedValue = context.orderedSequence?.renderedValue;
	if (orderedValue === undefined) return null;
	const rendered = policy.renderSameLevel(context.block.prefix, { orderedValue });
	return /^\S+/u.exec(rendered)?.[0] ?? null;
}

export function markerForProjection(
	context: ProjectionListContext,
	policy: PrefixPolicy,
): StructuredListMarker {
	const prefix = context.block.prefix;
	return Object.freeze({
		depth: context.depth,
		kind: prefix.kind,
		label: renderedOrderedLabel(context, policy),
		shape: markerShape(context.depth),
	});
}

function markerClasses(marker: StructuredListMarker): string {
	const orderedClass = marker.label === null ? 'unordered' : 'ordered';
	const classes = [
		BASE_CLASS,
		`${BASE_CLASS}--${marker.kind}`,
		`${BASE_CLASS}--${orderedClass}`,
	];
	if (marker.label === null) classes.push(`${BASE_CLASS}--${marker.shape}`);
	return [...new Set(classes)].join(' ');
}

function existingLabelElement(dom: HTMLElement): HTMLElement | null {
	const current = dom.firstElementChild;
	return dom.childNodes.length === 1 &&
		current?.tagName === 'BDI' &&
		current.classList.contains(LABEL_CLASS)
		? current as HTMLElement
		: null;
}

function updateMarkerLabel(dom: HTMLElement, label: string | null): void {
	if (label === null) {
		if (dom.childNodes.length > 0) dom.replaceChildren();
		return;
	}
	const existing = existingLabelElement(dom);
	if (existing) {
		if (existing.textContent !== label) existing.textContent = label;
		return;
	}
	const labelDom = createDetachedEl(dom.ownerDocument, 'bdi');
	labelDom.className = LABEL_CLASS;
	labelDom.setAttribute('dir', 'ltr');
	labelDom.textContent = label;
	dom.replaceChildren(labelDom);
}

function setAttrIfChanged(dom: HTMLElement, name: string, value: string): void {
	if (dom.getAttribute(name) !== value) dom.setAttribute(name, value);
}

function updateOwnedMarker(dom: HTMLElement, marker: StructuredListMarker): void {
	const nextClass = markerClasses(marker);
	if (dom.className !== nextClass) dom.className = nextClass;
	updateMarkerLabel(dom, marker.label);
	setAttrIfChanged(dom, 'aria-hidden', 'true');
	setAttrIfChanged(dom, 'contenteditable', 'false');
	setAttrIfChanged(dom, 'draggable', 'false');
}

function sameMarker(left: StructuredListMarker, right: StructuredListMarker): boolean {
	return left.depth === right.depth &&
		left.kind === right.kind &&
		left.label === right.label &&
		left.shape === right.shape;
}

export class StructuredListMarkerWidget extends WidgetType {
	constructor(readonly marker: StructuredListMarker) {
		super();
	}

	eq(other: WidgetType): boolean {
		return other instanceof StructuredListMarkerWidget && sameMarker(this.marker, other.marker);
	}

	ignoreEvent(event: Event): boolean {
		return !FORWARDED_MOUSE_EVENTS.has(event.type);
	}

	toDOM(view: EditorView): HTMLElement {
		const dom = createDetachedEl(view.dom.ownerDocument, 'span');
		updateOwnedMarker(dom, this.marker);
		return dom;
	}

	updateDOM(dom: HTMLElement, _view: EditorView): boolean {
		if (!dom.classList.contains(BASE_CLASS)) return false;
		updateOwnedMarker(dom, this.marker);
		return true;
	}
}

/** Keep browser composition outside the fixed-width source-prefix slot. */
export class StructuredListSeparatorWidget extends WidgetType {
	eq(other: WidgetType): boolean {
		return other.constructor === this.constructor;
	}

	ignoreEvent(event: Event): boolean {
		return !FORWARDED_MOUSE_EVENTS.has(event.type);
	}

	coordsAt(dom: HTMLElement, pos: number, side: number): Rect | null {
		const range = dom.ownerDocument.createRange();
		range.selectNodeContents(dom);
		const textRect = range.getBoundingClientRect();
		if (textRect.top >= textRect.bottom) return null;
		const slot = dom.getBoundingClientRect();
		const x = pos > 0 || side > 0 ? slot.right : slot.left;
		return { bottom: textRect.bottom, left: x, right: x, top: textRect.top };
	}

	toDOM(view: EditorView): HTMLElement {
		const dom = createDetachedEl(view.dom.ownerDocument, 'span');
		dom.className = 'paraflow-list-separator';
		dom.setAttribute('contenteditable', 'false');
		dom.setAttribute('aria-hidden', 'true');
		dom.setAttribute('draggable', 'false');
		dom.textContent = ' ';
		return dom;
	}
}

export class StructuredListEmptyBodyWidget extends StructuredListSeparatorWidget {
	toDOM(view: EditorView): HTMLElement {
		const dom = super.toDOM(view);
		dom.className = 'paraflow-list-empty-body';
		dom.textContent = '\u200b';
		return dom;
	}
}

function taskCaretMetricRect(dom: HTMLElement): DOMRect | null {
	const metric = dom.querySelector<HTMLElement>('.paraflow-task-caret-metric');
	if (!metric) return null;
	const range = dom.ownerDocument.createRange();
	range.selectNodeContents(metric);
	const rect = range.getBoundingClientRect();
	return rect.top < rect.bottom ? rect : null;
}

function taskPrefixBoundaryX(dom: HTMLElement, after: boolean): number | null {
	const rects = dom.getClientRects();
	const rect = rects[after ? rects.length - 1 : 0];
	if (!rect) return null;
	return after ? rect.right : rect.left;
}

const taskWidgets = new WeakMap<HTMLElement, TaskPrefixWidget>();

export class TaskPrefixWidget extends WidgetType {
	constructor(
		readonly marker: StructuredListMarker,
		readonly markerSeparator: string,
		readonly checked: boolean,
		readonly contentSeparator: string,
		readonly taskTokenFrom: number,
	) {
		super();
	}

	eq(other: WidgetType): boolean {
		return other instanceof TaskPrefixWidget &&
			sameMarker(other.marker, this.marker) &&
			other.markerSeparator === this.markerSeparator &&
			other.checked === this.checked &&
			other.contentSeparator === this.contentSeparator &&
			other.taskTokenFrom === this.taskTokenFrom;
	}

	ignoreEvent(event: Event): boolean {
		return !FORWARDED_MOUSE_EVENTS.has(event.type);
	}

	coordsAt(dom: HTMLElement, pos: number, side: number): Rect | null {
		const after = pos > 0 || side > 0;
		const metricRect = taskCaretMetricRect(dom);
		const x = taskPrefixBoundaryX(dom, after);
		if (!metricRect || x === null) return null;
		return { bottom: metricRect.bottom, left: x, right: x, top: metricRect.top };
	}

	toDOM(view: EditorView): HTMLElement {
		const prefix = createDetachedEl(view.dom.ownerDocument, 'span');
		prefix.className = `paraflow-task-prefix paraflow-task-prefix--${this.marker.label === null ? 'unordered' : 'ordered'}`;
		prefix.setAttribute('contenteditable', 'false');
		const marker = createDetachedEl(view.dom.ownerDocument, 'span');
		updateOwnedMarker(marker, this.marker);
		const markerSeparator = createDetachedEl(view.dom.ownerDocument, 'span');
		markerSeparator.className = 'paraflow-task-marker-separator';
		markerSeparator.setAttribute('aria-hidden', 'true');
		markerSeparator.textContent = this.markerSeparator;
		const checkbox = createDetachedEl(view.dom.ownerDocument, 'input');
		checkbox.className = 'task-list-item-checkbox paraflow-task-checkbox';
		checkbox.type = 'checkbox';
		checkbox.checked = this.checked;
		checkbox.tabIndex = -1;
		checkbox.dataset.task = this.checked ? 'x' : '';
		// Checkbox gestures do not start an editor selection/reveal transaction.
		checkbox.addEventListener('mousedown', event => {
			event.preventDefault();
			event.stopPropagation();
		});
		checkbox.addEventListener('click', (event) => {
			event.stopPropagation();
			dispatchTaskCheckboxToggle(view, taskWidgets.get(prefix)!.taskTokenFrom);
			// Native checkbox activation runs before click; keep the source projection
			// authoritative without cancelling activation and rolling it back afterward.
			checkbox.checked = taskWidgets.get(prefix)!.checked;
		});
		const separator = createDetachedEl(view.dom.ownerDocument, 'span');
		separator.className = 'paraflow-task-content-separator';
		separator.setAttribute('aria-hidden', 'true');
		separator.textContent = this.contentSeparator;
		const caretMetric = createDetachedEl(view.dom.ownerDocument, 'span');
		caretMetric.className = 'paraflow-task-caret-metric';
		caretMetric.setAttribute('aria-hidden', 'true');
		caretMetric.textContent = '\u200b';
		prefix.append(marker, markerSeparator, checkbox, separator, caretMetric);
		taskWidgets.set(prefix, this);
		return prefix;
	}

	private syncTaskMarkerAndCheckbox(dom: HTMLElement, prev: TaskPrefixWidget): void {
		if (!sameMarker(prev.marker, this.marker)) {
			const nextClass = `paraflow-task-prefix paraflow-task-prefix--${this.marker.label === null ? 'unordered' : 'ordered'}`;
			if (dom.className !== nextClass) dom.className = nextClass;
			updateOwnedMarker(dom.querySelector<HTMLElement>('.paraflow-list-marker')!, this.marker);
		}
		if (prev.checked !== this.checked) {
			const checkbox = dom.querySelector<HTMLInputElement>('.paraflow-task-checkbox')!;
			checkbox.checked = this.checked;
			checkbox.dataset.task = this.checked ? 'x' : '';
		}
	}

	updateDOM(dom: HTMLElement): boolean {
		const prev = taskWidgets.get(dom);
		if (!prev) return false;
		taskWidgets.set(dom, this);
		this.syncTaskMarkerAndCheckbox(dom, prev);
		if (prev.markerSeparator !== this.markerSeparator) {
			dom.querySelector<HTMLElement>('.paraflow-task-marker-separator')!.textContent = this.markerSeparator;
		}
		if (prev.contentSeparator !== this.contentSeparator) {
			dom.querySelector<HTMLElement>('.paraflow-task-content-separator')!.textContent = this.contentSeparator;
		}
		return true;
	}
}
