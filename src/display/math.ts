import type { MathLocation, MathOptions } from './math-location.js';
import { mathAliases } from './math-aliases.js';
import { MathSequence, type MathPosition } from './math-sequence.js';
import { MathTex } from './math-tex.js';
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
	readonly getOptions: () => MathOptions;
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
	renderMath(this: void, source: string, display: boolean, document?: Document, location?: MathLocation): Promise<HTMLElement>;
	getCachedMath(this: void, source: string, display: boolean, document?: Document, location?: MathLocation): HTMLElement | undefined;
	validatePreamble(source: string): Promise<void>;
	setPreamble(source: string): void;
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
	// Six command/numbering combinations per stable host, each with an optional physics variant.
	// Edits and note switches reuse these inputs.
	let baseHost: Context['host'] | undefined, baseFactory: Context['factory'] | undefined, baseSignature: string | undefined;
	const inputs = new Map<string, { tex: MathTex; preamble: string }>();
	let preamble = '';
	const yieldTask = () => new Promise<void>(resolve => options.document.defaultView!.setTimeout(resolve, 0));
	const serial = <T>(work: () => Promise<T>): Promise<T> => {
		const pending = queue.then(work);
		queue = pending.catch(() => undefined);
		return pending;
	};
	type Context = {
		host: InputJax<HTMLElement, Text, Document>;
		factory: new () => MmlFactory;
		signature: string;
		mode: string;
		slot: { tex: MathTex; preamble: string };
		sequence?: MathSequence;
	};
	let context: Context | null = null;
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
	const invalidate = () => {
		context = null;
		for (const owner of owners.values()) { owner.completed.clear(); owner.pending.clear(); }
	};
	const currentContext = (): Context => {
		const native = options.getMathJax();
		const host = native.startup?.document.inputJax.find(input => input.name === 'TeX');
		if (!host) throw new Error('Native TeX renderer is unavailable');
		const signature = JSON.stringify([native.config.tex, host.options], signatureReplacer);
		const factory = native.startup.document.mmlFactory.constructor as new () => MmlFactory;
		const settings = options.getOptions();
		const mode = JSON.stringify([settings.mathDocumentMacros, settings.mathExtendedCommands, settings.mathNumbering, settings.mathReferences]);
		if (context && context.host === host && context.factory === factory && context.signature === signature && context.mode === mode) return context;
		invalidate();
		if (baseHost !== host || baseFactory !== factory || baseSignature !== signature) {
			inputs.clear();
			baseHost = host; baseFactory = factory; baseSignature = signature;
		}
		const key = settings.mathNumbering + String(settings.mathExtendedCommands);
		let slot = inputs.get(key);
		if (!slot) {
			const configuration = { ...native.config.tex, ...host.options };
			const tex = new MathTex(host, new factory(), {
				...configuration, tags: settings.mathNumbering,
				macros: {
					...chemistryArrows,
					...(settings.mathExtendedCommands ? mathAliases : {}),
					...(configuration.macros as Record<string, unknown> | undefined),
				},
			}, '');
			slot = { tex, preamble: '' };
			inputs.set(key, slot);
		}
		const { tex } = slot;
		const sequence = settings.mathDocumentMacros || settings.mathReferences || settings.mathNumbering !== 'none'
			? new MathSequence(tex, { ...settings }, yieldTask) : undefined; // Match the frozen mode key.
		context = { host, factory, signature, mode, slot, sequence };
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
	const positionedKey = (source: string, display: boolean, position?: MathPosition) =>
		(position?.key ?? '') + '|' + cacheKey(source, display);
	const revisions = new WeakMap<object, number>();
	let revision = 0;
	const identity = (object: object) => {
		let id = revisions.get(object);
		if (id === undefined) revisions.set(object, id = ++revision);
		return id;
	};
	const pendingKey = (location: MathLocation, key: string) => {
		return 'doc:' + identity(location.document) + ':' + identity(location.formulas) + ':' +
			(location.version ? identity(location.version) : 0) + ':' + location.from + ':' + key;
	};
	return {
		async validatePreamble(source) {
			await ready();
			await serial(() => {
				requireAlive();
				currentContext().slot.tex.validatePreamble(source);
				return Promise.resolve();
			});
		},
		setPreamble(source) {
			requireAlive();
			preamble = source;
			invalidate();
		},
		getCachedMath(source, display, owner = options.document, location) {
			requireAlive();
			if (!loaded || location?.current?.() === false) return undefined;
			const { sequence } = currentContext();
			const position = location && sequence?.peek(location.document, location.formulas, location.from);
			if (location && sequence && !position) return undefined;
			return cached(ownerState(owner), positionedKey(source, display, position));
		},
		async renderMath(source, display, owner = options.document, location) {
			requireAlive();
			await ready();
			requireAlive();
			const valid = () => location?.current?.() !== false;
			if (!valid()) throw new Error('Obsolete math request');
			const requestContext = currentContext();
			const { sequence, slot } = requestContext;
			const { tex } = slot;
			const state = ownerState(owner);
			const known = location && sequence?.peek(location.document, location.formulas, location.from);
			if (!location || !sequence || known) {
				const completed = cached(state, positionedKey(source, display, known));
				if (completed) return completed;
			}
			// An interrupted render belongs to its original version even when
			// no semantic pass is needed. Only completed SVGs can be shared freely.
			const job = location ? pendingKey(location, cacheKey(source, display)) : cacheKey(source, display);
			const existing = state.pending.get(job);
			if (existing) return copyOutput(await existing);
			const requireCurrent = (): void => {
				requireAlive();
				if (!valid()) throw new Error('Obsolete math request');
				if (!state.alive) throw new Error('Math renderer document destroyed');
				if (context !== requestContext) throw new Error('Math renderer configuration changed');
			};
			const render = async (): Promise<HTMLElement> => {
				requireCurrent();
				// A resolved Promise only yields to microtasks. Let input and painting run
				// between isolated conversions, including when MathJax is already ready.
				// The main document owns the queue; closing a popout cannot cancel its yield.
				if (started) await yieldTask();
				started = true;
				const backend = cachedBackend ?? await loadSvgBackend();
				requireCurrent();
				if (slot.preamble !== preamble) {
					tex.loadPreamble(preamble);
					slot.preamble = preamble;
				}
				const position = location && sequence
					? await sequence.prepare(location.document, location.formulas, location.from,
						() => alive && state.alive && context === requestContext && valid())
					: undefined;
				requireCurrent();
				const key = positionedKey(source, display, position);
				const previous = state.completed.get(key);
				if (previous) return previous;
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
				let result: HTMLElement;
				try {
					result = await backend.handleRetriesFor(() => {
						requireCurrent();
						return tex.convert(position?.state ?? tex.initial, position?.references, input => {
							const output = handler.create(owner, { InputJax: input, OutputJax: svg, MmlFactory: new requestContext.factory() });
							try {
								return output.convert(source, { display }) as HTMLElement;
							} finally { output.clear(); }
						});
					}) as HTMLElement;
					requireCurrent();
				} finally {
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
				// Cross-formula references display the resolved value. A target may be
				// off-screen or mounted in several views. Never navigate into a different
				// note through MathJax's document-global equation fragments.
				for (const link of result.querySelectorAll('a[href="#"]')) {
					if (link.matches('.MathJax_ref') || link.querySelector('.MathJax_ref')) link.removeAttribute('href');
				}
				for (const link of result.querySelectorAll('a[href^="#mjx-eqn"]')) {
					const target = link.getAttribute('href')!.slice(1);
					let id = target;
					try { id = decodeURIComponent(target); } catch { /* literal percent in a user link */ }
					if (result.id === id || [...result.querySelectorAll('[id]')].some(node => node.id === id)) {
						link.setAttribute('href', '#' + id);
					} else link.removeAttribute('href');
				}
				if (result.id || result.querySelector('[id]') !== null) templatesWithIds.add(result);

				state.completed.set(key, result);
				if (state.completed.size > completedLimit) state.completed.delete(state.completed.keys().next().value!);
				return result;
			};
			const pending = serial(render);
			state.pending.set(job, pending);
			try { return copyOutput(await pending); }
			finally { if (state.pending.get(job) === pending) state.pending.delete(job); }
		},
		destroy() {
			alive = false;
			inputs.clear();
			for (const entry of [...owners.values()]) entry.cleanup();
			context = null;
		},
	};
}
