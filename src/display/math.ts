import type { HTMLAdaptor } from 'mathjax-full/js/adaptors/HTMLAdaptor.js';
import type { browserAdaptor } from 'mathjax-full/js/adaptors/browserAdaptor.js';
import type { HTMLHandler } from 'mathjax-full/js/handlers/html/HTMLHandler.js';
import type { InputJax } from 'mathjax-full/js/core/InputJax.js';
import type { MmlFactory } from 'mathjax-full/js/core/MmlTree/MmlFactory.js';
import type { SVG } from 'mathjax-full/js/output/svg.js';
import type { handleRetriesFor } from 'mathjax-full/js/util/Retries.js';

export interface NativeMathJax {
	readonly config: { readonly tex?: Record<string, unknown> };
	readonly startup: { readonly document: { readonly inputJax: readonly InputJax<HTMLElement, Text, Document>[]; readonly mmlFactory: MmlFactory } };
}

export interface SvgMathRendererOptions {
	readonly document: Document;
	readonly loadMathJax: () => Promise<void>;
	readonly getMathJax: () => NativeMathJax;
}

interface SvgBackend {
	readonly HTMLAdaptor: typeof HTMLAdaptor;
	readonly HTMLHandler: typeof HTMLHandler;
	readonly SVG: typeof SVG;
	readonly handleRetriesFor: typeof handleRetriesFor;
}

let cachedBackend: SvgBackend | null = null;
let backendPromise: Promise<SvgBackend> | null = null;

function loadSvgBackend(): Promise<SvgBackend> {
	if (cachedBackend) return Promise.resolve(cachedBackend);
	return backendPromise ??= Promise.all([
		import('mathjax-full/js/adaptors/HTMLAdaptor.js'),
		import('mathjax-full/js/handlers/html/HTMLHandler.js'),
		import('mathjax-full/js/output/svg.js'),
		import('mathjax-full/js/util/Retries.js'),
	]).then(([adaptor, handler, svg, retries]) => {
		cachedBackend = {
			HTMLAdaptor: adaptor.HTMLAdaptor,
			HTMLHandler: handler.HTMLHandler,
			SVG: svg.SVG,
			handleRetriesFor: retries.handleRetriesFor,
		};
		return cachedBackend;
	}).catch((error: unknown) => {
		backendPromise = null;
		throw error;
	});
}

// MathJax 4 chemistry arrows use a separate font absent from the SVG 3 font.
// Resolve their TeX commands through the host's ordinary arrow implementations.
const chemistryArrows = {
	mhchemrightarrow: '\\rightarrow', mhchemleftarrow: '\\leftarrow', mhchemleftrightarrow: '\\leftrightarrow',
	mhchemlongrightarrow: '\\longrightarrow', mhchemlongleftarrow: '\\longleftarrow', mhchemlongleftrightarrow: '\\longleftrightarrow',
	mhchemxrightarrow: '\\xrightarrow', mhchemxleftarrow: '\\xleftarrow', mhchemxleftrightarrow: '\\xleftrightarrow',
};

const completedLimit = 128;
let outputIdentity = 0;
const templatesWithIds = new WeakSet<HTMLElement>();

function cacheKey(source: string, display: boolean): string {
	return (display ? '1:' : '0:') + source;
}

/** Templates never enter a view. Clone local labels as well as nodes. */
function copyOutput(template: HTMLElement): HTMLElement {
	const result = template.cloneNode(true) as HTMLElement;
	if (!templatesWithIds.has(template)) return result;
	const prefix = `paraflow-math-${++outputIdentity}-`;
	const ids = new Map<string, string>();
	if (result.id) {
		const id = prefix + result.id;
		ids.set(result.id, id);
		result.id = id;
	}
	for (const node of result.querySelectorAll<HTMLElement>('[id]')) {
		if (!node.id) continue;
		const id = prefix + node.id;
		ids.set(node.id, id);
		node.id = id;
	}
	if (!ids.size) return result;
	const rewriteElement = (node: Element): void => {
		if (!node.hasAttributes()) return;
		const attributes = node.attributes;
		for (let index = 0; index < attributes.length; index++) {
			const attribute = attributes[index]!;
			if (attribute.name === 'aria-labelledby' || attribute.name === 'aria-describedby') {
				node.setAttribute(attribute.name, attribute.value.split(/\s+/u).map(id => ids.get(id) ?? id).join(' '));
			} else if (attribute.localName === 'href' && attribute.value.startsWith('#')) {
				const id = ids.get(attribute.value.slice(1));
				if (id) node.setAttributeNS(attribute.namespaceURI, attribute.name, '#' + id);
			}
		}
	};
	rewriteElement(result);
	for (const node of result.querySelectorAll('*')) rewriteElement(node);
	return result;
}

/** Reuse the host TeX implementation/configuration, never its mutable parser state. */
export function createSvgMathRenderer(options: SvgMathRendererOptions): {
	renderMath(this: void, source: string, display: boolean, document?: Document): Promise<HTMLElement>;
	getCachedMath(this: void, source: string, display: boolean, document?: Document): HTMLElement | undefined;
	destroy(): void;
} {
	let readiness: Promise<void> | null = null;
	let queue: Promise<unknown> = Promise.resolve();
	let started = false;
	type OwnerPipeline = {
		adaptor: ReturnType<typeof browserAdaptor>;
		handler: HTMLHandler<HTMLElement, Text, Document>;
		svg: SVG<HTMLElement, Text, Document>;
	};
	type Owner = {
		completed: Map<string, HTMLElement>;
		pending: Map<string, Promise<HTMLElement>>;
		pipeline: OwnerPipeline | null;
		cleanup: () => void;
		alive: boolean;
	};
	const owners = new Map<Document, Owner>();
	const closed = new WeakSet<Document>();
	const references = new WeakMap<object, number>();
	let referenceCount = 0;
	let loaded = false;
	let context: { native: NativeMathJax; host: InputJax<HTMLElement, Text, Document>; factory: object; configuration: Record<string, unknown>; signature: string } | null = null;
	let alive = true;
	const requireAlive = (): void => { if (!alive) throw new Error('Math renderer destroyed'); };
	const ready = (): Promise<void> => readiness ??= options.loadMathJax().then(() => { loaded = true; }).catch((error: unknown) => {
		readiness = null;
		throw error;
	});
	// Functions in the host configuration affect TeX; JSON alone would omit them.
	const signatureReplacer = (_key: string, value: unknown): unknown => {
		if (typeof value !== 'function') return value;
		let id = references.get(value);
		if (id === undefined) {
			id = ++referenceCount;
			references.set(value, id);
		}
		return { paraflowFunction: id };
	};
	const currentContext = () => {
		const native = options.getMathJax();
		const host = native.startup?.document.inputJax.find(input => input.name === 'TeX');
		if (!host) throw new Error('Native TeX renderer is unavailable');
		const signature = JSON.stringify([native.config.tex, host.options], signatureReplacer);
		const factory = native.startup.document.mmlFactory.constructor;
		if (!context || context.host !== host || context.factory !== factory || context.signature !== signature) {
			const configuration = { ...native.config.tex, ...host.options };
			context = { native, host, factory, configuration, signature };
			for (const owner of owners.values()) { owner.completed.clear(); owner.pending.clear(); }
		}
		return context;
	};
	const ownerState = (document: Document): Owner => {
		if (closed.has(document) || !document.defaultView) throw new Error('Math renderer document destroyed');
		const existing = owners.get(document);
		if (existing) return existing;
		for (const [candidate, entry] of owners) {
			if (!candidate.defaultView || candidate.defaultView.closed) entry.cleanup();
		}
		const state: Owner = {
			completed: new Map(),
			pending: new Map(),
			pipeline: null,
			alive: true,
			cleanup() {
				state.alive = false;
				state.completed.clear();
				state.pending.clear();
				state.pipeline = null;
				owners.delete(document);
				closed.add(document);
				document.defaultView?.removeEventListener('unload', state.cleanup);
			},
		};
		document.defaultView.addEventListener('unload', state.cleanup, { once: true });
		owners.set(document, state);
		return state;
	};
	const cached = (state: Owner, key: string): HTMLElement | undefined => {
		const template = state.completed.get(key);
		if (!template) return undefined;
		state.completed.delete(key);
		state.completed.set(key, template);
		return copyOutput(template);
	};
	return {
		getCachedMath(source, display, owner = options.document) {
			requireAlive();
			if (!loaded) return undefined;
			currentContext();
			return cached(ownerState(owner), cacheKey(source, display));
		},
		async renderMath(source, display, owner = options.document) {
			requireAlive();
			await ready();
			requireAlive();
			const requestContext = currentContext();
			const state = ownerState(owner);
			const key = cacheKey(source, display);
			const completed = cached(state, key);
			if (completed) return completed;
			const existing = state.pending.get(key);
			if (existing) return copyOutput(await existing);
			const requireCurrent = (): void => {
				requireAlive();
				if (!state.alive) throw new Error('Math renderer document destroyed');
				if (context !== requestContext) throw new Error('Math renderer configuration changed');
			};
			const render = async (): Promise<HTMLElement> => {
				requireCurrent();
				// A resolved Promise only yields to microtasks. Let input and painting run
				// between isolated conversions, including when MathJax is already ready.
				// The main document owns the queue; closing a popout cannot cancel its yield.
				if (started) await new Promise<void>(resolve => options.document.defaultView!.setTimeout(resolve, 0));
				started = true;
				const backend = cachedBackend ?? await loadSvgBackend();
				requireCurrent();
				const { native, host, configuration } = requestContext;
				const TeX = host.constructor as new (configuration: Record<string, unknown>) => InputJax<HTMLElement, Text, Document>;
				// Each preview has independent labels/counters/macros. In particular, never
				// call the host texReset or copy its already-mutated parseOptions options.
				const input = new TeX({
					...configuration,
					macros: {
						...chemistryArrows,
						...(configuration.macros as Record<string, unknown> | undefined),
					},
				});
				let pipeline = state.pipeline;
				if (!pipeline) {
					// MathJax 3's minimal DOM declarations predate nullable DOM nodeValue.
					const OwnerAdaptor = backend.HTMLAdaptor as unknown as new (window: Window) => ReturnType<typeof browserAdaptor>;
					const adaptor = new OwnerAdaptor(owner.defaultView!);
					const handler = new backend.HTMLHandler(adaptor);
					const svg = new backend.SVG<HTMLElement, Text, Document>({ fontCache: 'none' });
					state.pipeline = pipeline = { adaptor, handler, svg };
				}
				const { handler, svg } = pipeline;
				// TeX extensions register node kinds in their own MathJax module realm.
				// A factory from the output-only bundle lacks those input node classes.
				const Factory = native.startup.document.mmlFactory.constructor as new () => MmlFactory;
				const output = handler.create(owner, { InputJax: input, OutputJax: svg, MmlFactory: new Factory() });
				let result: HTMLElement;
				try {
					result = await backend.handleRetriesFor(() => {
						requireCurrent();
						return output.convert(source, { display }) as HTMLElement;
					}) as HTMLElement;
					requireCurrent();
				} finally {
					output.clear();
					const transient = svg as unknown as { document: unknown; math: unknown; container: unknown; nodeMap: unknown };
					transient.document = null;
					transient.math = null;
					transient.container = null;
					transient.nodeMap = null;
				}
				const error = result.querySelector('[data-mjx-error]');
				if (error) throw new Error(error.getAttribute('data-mjx-error')!);
				result.classList.add('paraflow-svg-math', 'paraflow-math-output');
				// MathJax creates math-tooltip nodes during conversion and later moves them
				// between its hidden SVG holder and the output root.
				for (const tool of result.querySelectorAll('mjx-tool')) tool.classList.add('paraflow-math-tool');
				for (const tip of result.querySelectorAll('mjx-tip')) tip.classList.add('paraflow-math-tip');
				if (result.id || result.querySelector('[id]') !== null) templatesWithIds.add(result);

				state.completed.set(key, result);
				if (state.completed.size > completedLimit) state.completed.delete(state.completed.keys().next().value!);
				return result;
			};
			const pending = queue.then(render);
			state.pending.set(key, pending);
			queue = pending.catch(() => {});
			try { return copyOutput(await pending); }
			finally { if (state.pending.get(key) === pending) state.pending.delete(key); }
		},
		destroy() {
			alive = false;
			for (const entry of [...owners.values()]) entry.cleanup();
			context = null;
		},
	};
}
