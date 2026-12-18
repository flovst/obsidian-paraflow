import { ViewPlugin, type EditorView, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { geometryOnlyDecorations } from './line-layout.js';

interface IndentEntry { text: string; size: number; dirty: boolean }
export interface NativeIndent {
	view: EditorView;
	indentCache: Map<number, IndentEntry>;
	getCached(line: number, prefix: string): IndentEntry | null;
	buildDeco(view: EditorView): void;
	updateDomInternal: () => void;
	decorations?: DecorationSet;
}

function isNativeIndentCandidate(view: EditorView, value: unknown): value is NativeIndent {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Partial<NativeIndent>;
	return candidate.view === view && candidate.indentCache instanceof Map &&
		typeof candidate.getCached === 'function' && typeof candidate.buildDeco === 'function' &&
		typeof candidate.updateDomInternal === 'function';
}

function controllerWithIndex(view: EditorView): { owner: NativeIndent | null; index: number; count: number } {
	const plugins = (view as unknown as { plugins?: { value?: unknown }[] }).plugins;
	if (!plugins) return { owner: null, index: -1, count: 0 };
	let found: NativeIndent | null = null;
	let foundIndex = -1;
	for (let i = 0; i < plugins.length; i++) {
		const value = plugins[i]!.value;
		if (isNativeIndentCandidate(view, value)) {
			if (found !== null) return { owner: null, index: -1, count: plugins.length };
			found = value;
			foundIndex = i;
		}
	}
	return { owner: found, index: foundIndex, count: plugins.length };
}

export function createNativeIndentOwnership(eligible: (view: EditorView, row: HTMLElement) => boolean, origins?: (view: EditorView) => Set<number>) {
	return ViewPlugin.fromClass(class {
		owner: NativeIndent | null = null;
		ownerIndex = -1;
		pluginCount = -1;
		release: (() => void) | null = null;
		disposed = false;
		pending = false;
		constructor(readonly view: EditorView) {
			this.bind();
			queueMicrotask(() => { if (!this.disposed) this.bind(); });
		}
		update(update: ViewUpdate) {
			const plugins = (this.view as unknown as { plugins?: { value?: unknown }[] }).plugins;
			const stable = this.owner !== null && plugins !== undefined &&
				plugins.length === this.pluginCount &&
				plugins[this.ownerIndex]?.value === this.owner &&
				!update.transactions.some(tr => tr.reconfigured);
			if (stable) return;
			this.bind();
			if (this.pending) return;
			this.pending = true;
			queueMicrotask(() => { this.pending = false; if (!this.disposed) this.bind(); });
		}
		bind() {
			const { owner: next, index, count } = controllerWithIndex(this.view);
			this.ownerIndex = index;
			this.pluginCount = count;
			if (next === this.owner) return;
			this.release?.(); this.owner = next;
			if (!next) { this.release = null; return; }
			const restoreDecorations = origins && next.decorations ? ownIndentDecorations(next, () => origins(this.view)) : () => {};
			const restorePadding = ownNativePadding(next, row => eligible(this.view, row), !!origins);
			this.release = () => { restorePadding(); restoreDecorations(); };
		}
		destroy() { this.disposed = true; this.release?.(); this.release = null; this.owner = null; }
	});
}

const SINGLE_PADDING_PROPS = ['paddingInlineStart'] as const;
const ORIGIN_PADDING_PROPS = ['paddingInlineStart', 'textIndent'] as const;

/** Native measurement may change its hanging indent, but an owned row keeps its padding. */
export function ownNativePadding(native: NativeIndent, eligible: (row: HTMLElement) => boolean, origin = false): () => void {
	const original = native.updateDomInternal;
	const originalDescriptor = Object.getOwnPropertyDescriptor(native, 'updateDomInternal');
	const properties = origin ? ORIGIN_PADDING_PROPS : SINGLE_PADDING_PROPS;
	const update = function (this: NativeIndent) {
		let styles: CSSStyleDeclaration[] | null = null;
		let props: ('paddingInlineStart' | 'textIndent')[] | null = null;
		let descriptors: (PropertyDescriptor | undefined)[] | null = null;
		try {
			const children = this.view.contentDOM.children;
			for (let i = 0; i < children.length; i++) {
				const row = children[i]!;
				if (!row.instanceOf(HTMLElement)) continue;
				const classes = row.classList;
				if (!classes.contains('cm-line') && (classes.contains('cm-embed-block') ||
					classes.contains('paraflow-block-boundary-gap') ||
					classes.contains('paraflow-virtual-tail') ||
					classes.contains('paraflow-virtual-head'))) continue;
				if (!eligible(row)) continue;
				const style = row.style;
				for (let p = 0; p < properties.length; p++) {
					const property = properties[p]!;
					const descriptor = Object.getOwnPropertyDescriptor(style, property);
					const value = style[property];
					Object.defineProperty(style, property, { configurable: true, get: () => value, set: () => {} });
					(styles ??= []).push(style);
					(props ??= []).push(property);
					(descriptors ??= []).push(descriptor);
				}
			}
			original.call(this);
		} finally {
			if (styles && props && descriptors) {
				for (let i = styles.length - 1; i >= 0; i--) {
					const style = styles[i]!;
					const property = props[i]!;
					const descriptor = descriptors[i];
					// CSSStyleDeclaration exposes synthetic own descriptors. Re-defining
					// one would shadow the native CSSOM setter after the measurement.
					if (descriptor?.get || descriptor?.set) Object.defineProperty(style, property, descriptor);
					else Reflect.deleteProperty(style, property);
				}
			}
		}
	};
	native.updateDomInternal = update;
	return () => {
		if (native.updateDomInternal !== update) return;
		if (originalDescriptor) Object.defineProperty(native, 'updateDomInternal', originalDescriptor);
		else Reflect.deleteProperty(native, 'updateDomInternal');
	};
}

function sameNumberSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
	if (a === b) return true;
	if (a.size !== b.size) return false;
	for (const item of a) if (!b.has(item)) return false;
	return true;
}

function ownIndentDecorations(native: NativeIndent, origins: () => Set<number>): () => void {
	const descriptor = Object.getOwnPropertyDescriptor(native, 'decorations')!;
	let raw = geometryOnlyDecorations(native.decorations!), reading = false;
	let cache: { raw: DecorationSet; state: EditorView['state']; origins: Set<number>; value: DecorationSet } | null = null;
	const get = (): DecorationSet => {
		if (reading) return raw;
		if (cache?.raw === raw && cache.state === native.view.state) return cache.value;
		reading = true;
		try {
			const owned = origins();
			const sameOrigins = cache !== null && sameNumberSet(cache.origins, owned);
			const value = cache?.raw === raw && sameOrigins ? cache.value : geometryOnlyDecorations(raw.update({ filter: from => !owned.has(from) }));
			cache = { raw, state: native.view.state, origins: sameOrigins ? cache!.origins : owned, value };
			return value;
		} finally { reading = false; }
	};
	Object.defineProperty(native, 'decorations', { configurable: true, enumerable: descriptor.enumerable, get,
		set: (value: DecorationSet) => { raw = geometryOnlyDecorations(value); } });
	return () => {
		if (Object.getOwnPropertyDescriptor(native, 'decorations')?.get === get) Object.defineProperty(native, 'decorations', { ...descriptor, value: raw });
	};
}
