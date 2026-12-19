import type { MathLocation } from '../display/math-location.js';
import { tableMathLocation } from '../editor/math/table.js';
import { readingCursor } from './reading-math-position.js';

export interface ReadingMathOptions {
	readonly loadMathJax: () => Promise<void>;
	readonly finishRenderMath: () => Promise<void>;
	readonly renderMath: (source: string, display: boolean, owner: Document, location?: MathLocation) => Promise<HTMLElement>;
	readonly getCachedMath?: (source: string, display: boolean, owner: Document, location?: MathLocation) => HTMLElement | undefined;
	readonly tableLocation?: (element: HTMLElement, source: string, display: boolean) => MathLocation | undefined;
	readonly onError: (error: unknown) => void;
}

type Own = (element: HTMLElement, cleanup: () => void, onload?: () => void) => void;
export interface ReadingMath {
	capture(root: HTMLElement): void;
	render(root: HTMLElement, own: Own): Promise<void>;
	refreshTable(root: HTMLElement): Promise<void>;
	destroy(): void;
}

interface MathSource {
	readonly source: string;
	readonly display: boolean;
	readonly location?: MathLocation;
	readonly table: boolean;
}
interface MathOwner {
	readonly element: HTMLElement;
	source: MathSource;
	readonly cleanup: () => void;
	readonly refresh: () => Promise<void>;
	ownedDocument: Document;
	ready: Promise<void>;
}

function mathElements(root: HTMLElement): HTMLElement[] {
	return [...(root.matches('.math') ? [root] : []), ...root.querySelectorAll<HTMLElement>('.math')];
}

function samePosition(previous: MathLocation | undefined, next: MathLocation): boolean {
	return previous?.document === next.document && previous.from === next.from &&
		(previous.version ?? previous.formulas) === (next.version ?? next.formulas);
}

export function createReadingMath(options: ReadingMathOptions): ReadingMath {
	const sources = new WeakMap<HTMLElement, MathSource>();
	const owners = new WeakMap<HTMLElement, MathOwner>();
	const active = new Set<MathOwner>();
	const pending = new Map<Window, { frame: number; items: Set<MathOwner> }>();
	let alive = true;
	const resolveTable = options.tableLocation ?? tableMathLocation;
	const tableLocation = (element: HTMLElement, source: string, display: boolean) => {
		if (!element.closest('.cm-table-widget')) return;
		try { return resolveTable(element, source, display); }
		catch (error) { options.onError(error); return undefined; }
	};
	// Obsidian processes .table-cell-wrapper while detached. Do not block the
	// MarkdownRenderer promise waiting for its own insertion into the editor.
	const schedule = (owner: MathOwner) => {
		if (!alive || owners.get(owner.element) !== owner) return;
		const view = owner.ownedDocument.defaultView ?? window;
		const queued = pending.get(view);
		if (queued) { queued.items.add(owner); return; }
		const items = new Set([owner]);
		const frame = view.requestAnimationFrame(() => {
			pending.delete(view);
			for (const item of items) void item.refresh();
		});
		pending.set(view, { frame, items });
	};

	const attach = (element: HTMLElement, source: MathSource, own: Own): Promise<void> => {
		const previous = owners.get(element);
		if (previous?.source === source && previous.ownedDocument === element.ownerDocument) return previous.ready;
		previous?.cleanup();
		let current = true;
		let started = false;
		let rendered: HTMLElement | null = null;
		let nativeNodes: ChildNode[] | null = null;
		let addedClass = false;
		const isOutput = () => !!rendered && element.childNodes.length === 1 && element.firstChild === rendered;
		const restore = () => {
			if (isOutput()) element.replaceChildren(...nativeNodes!);
			if (addedClass) element.classList.remove('paraflow-math-rendered');
			rendered = null; nativeNodes = null; addedClass = false;
		};
		const registration: MathOwner = {
			element, source, ownedDocument: element.ownerDocument, ready: Promise.resolve(),
			cleanup() {
				if (!current) return;
				current = false;
				restore();
				if (owners.get(element) === registration) owners.delete(element);
				active.delete(registration);
				const view = registration.ownedDocument.defaultView ?? window;
				const job = pending.get(view);
				if (job?.items.delete(registration) && !job.items.size) {
					view.cancelAnimationFrame(job.frame); pending.delete(view);
				}
			},
			refresh() {
				if (!alive || !current || sources.get(element) !== registration.source) return Promise.resolve();
				const old = registration.source;
				const location = tableLocation(element, old.source, old.display);
				if (old.table && !location) {
					if (!old.location) return registration.ready;
					registration.source = { ...old, location: undefined };
					sources.set(element, registration.source);
					restore();
					return registration.ready = Promise.resolve();
				}
				if (delayed && !location && !element.closest('.cm-editor')) return registration.ready;
				if (location && !samePosition(old.location, location)) {
					registration.source = { ...old, location, table: true };
					sources.set(element, registration.source);
				} else if (started) return registration.ready;
				started = true;
				return registration.ready = paint(registration.source);
			},
		};
		const paint = async (request: MathSource) => {
			const valid = () => alive && current && sources.get(element) === request && (request.location?.current?.() ?? true);
			try {
				// Loaded native siblings are independent of the host's global pending queue.
				const cached = element.classList.contains('is-loaded')
					? options.getCachedMath?.(request.source, request.display, element.ownerDocument, request.location) : undefined;
				if (!cached) {
					await options.loadMathJax();
					if (!valid()) return;
					await options.finishRenderMath();
					if (!valid()) return;
				}
				if (!element.classList.contains('is-loaded')) { registration.cleanup(); return; }
				const before = [...element.childNodes];
				const ownerDocument = element.ownerDocument;
				registration.ownedDocument = ownerDocument;
				const result = cached ?? await options.renderMath(request.source, request.display, ownerDocument, request.location);
				if (!valid()) return;
				// A native refresh or document adoption during compilation supersedes this output.
				if (element.ownerDocument !== ownerDocument || element.childNodes.length !== before.length ||
					before.some((node, index) => element.childNodes[index] !== node)) {
					registration.cleanup(); return;
				}
				// Keep the previous SVG visible until its successor is ready, but always
				// restore the original native nodes on failure or host unload.
				if (!isOutput()) nativeNodes = before;
				rendered = result;
				addedClass ||= !element.classList.contains('paraflow-math-rendered');
				result.classList.add('paraflow-math-output');
				element.replaceChildren(result);
				element.classList.add('paraflow-math-rendered');
			} catch (error) {
				if (!valid()) return;
				options.onError(error);
				if (element.closest('.cm-table-widget')) restore();
				else registration.cleanup();
			} finally {
				// Table owners survive version changes, including an obsolete first
				// render completing before the editor's next refresh callback.
				if (registration.source === request && !valid() && !element.closest('.cm-table-widget')) registration.cleanup();
			}
		};
		owners.set(element, registration); active.add(registration);
		const delayed = !!element.closest('.table-cell-wrapper') && !source.location && !element.closest('.cm-editor');
		own(element, registration.cleanup, delayed ? () => schedule(registration) : undefined);
		if (delayed) { schedule(registration); return registration.ready; }
		return registration.refresh();
	};
	return {
		capture(root) {
			if (!alive) return;
			const locate = readingCursor(element => element.classList.contains('is-loaded')
				? sources.get(element)?.source : element.textContent);
			const embed = root.closest('.internal-embed, .markdown-embed');
			for (const element of mathElements(root)) {
				if (element.closest('.internal-embed, .markdown-embed') !== embed) continue;
				const loaded = element.classList.contains('is-loaded');
				const previous = sources.get(element);
				if (loaded && !previous) continue;
				const source = loaded ? previous!.source : element.textContent;
				const display = element.classList.contains('math-block');
				const table = tableLocation(element, source, display);
				const formula = table ? undefined : locate(element);
				const location = table ?? formula?.location;
				if (loaded && (!location || samePosition(previous?.location, location))) continue;
				sources.set(element, { source: formula?.source ?? source, display, location, table: !!table });
			}
		},
		async render(root, own) {
			if (!alive) return;
			const embed = root.closest('.internal-embed, .markdown-embed');
			await Promise.all(mathElements(root).flatMap(element => {
				if (element.closest('.internal-embed, .markdown-embed') !== embed) return [];
				const source = sources.get(element);
				return source ? [attach(element, source, own)] : [];
			}));
		},
		async refreshTable(root) {
			if (!alive) return;
			const jobs: Promise<void>[] = [];
			for (const element of root.querySelectorAll<HTMLElement>('.cm-table-widget .math')) {
				const owner = owners.get(element);
				if (owner) jobs.push(owner.refresh());
			}
			await Promise.all(jobs);
		},
		destroy() {
			alive = false;
			for (const [view, job] of pending) view.cancelAnimationFrame(job.frame);
			pending.clear();
			for (const registration of [...active]) registration.cleanup();
		},
	};
}
