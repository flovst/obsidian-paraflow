import { createDetachedEl } from '../dom';
import type { BodyTabOptions } from '../editor/body-tabs.js';

interface TabRunOwner {
	users: number;
	spans: readonly HTMLSpanElement[];
	restore(): void;
}

export { READING_TAB_CSS } from './tabs-css.js';

const excluded = 'pre, code, kbd, script, style, textarea, table, .math, mjx-container, .MathJax, svg, button, input, select, [contenteditable], .markdown-embed, .footnote-ref, .footnote-backref';

/** Keep each literal Tab as selectable text in its current content font. */
export function createReadingTabDisplay(): (root: HTMLElement, options: BodyTabOptions, owns?: (element: Element) => boolean) => () => void {
	const owners = new WeakMap<Element, TabRunOwner>();
	return (root, options, owns = () => true) => {
		const acquired = new Set<TabRunOwner>();
		const walker = root.ownerDocument.createTreeWalker(root, 4);
		const nodes: Text[] = [];
		while (walker.nextNode()) {
			const current = walker.currentNode as Text;
			if (current.data.includes('\t')) nodes.push(current);
		}
		if (!nodes.length) return () => {};
		for (const node of nodes) {
			if (!owns(node.parentElement!)) continue;
			if (!node.parentElement?.closest('p, li, h1, h2, h3, h4, h5, h6') || node.parentElement.closest(excluded)) continue;
			const existing = node.parentElement.closest('.paraflow-reading-tab');
			let owner = existing ? owners.get(existing) : undefined;
			if (!owner) {
				const pieces: Array<Text | HTMLSpanElement> = [], spans: HTMLSpanElement[] = [];
				for (const text of node.data.split(/(\t)/u)) {
					if (!text) continue;
					if (text[0] !== '\t') { pieces.push(root.ownerDocument.createTextNode(text)); continue; }
					const span = createDetachedEl(root.ownerDocument, 'span');
					span.className = 'paraflow-reading-tab';
					span.textContent = text; spans.push(span); pieces.push(span);
				}
				const parent = node.parentNode!;
				node.replaceWith(...pieces);
				owner = { users: 0, spans, restore() {
					for (const span of spans) owners.delete(span);
					if (pieces.every((piece, index) => piece.parentNode === parent && (index === 0 || pieces[index - 1]!.nextSibling === piece))) {
						node.data = pieces.map(piece => piece.textContent).join('');
						pieces[0]!.replaceWith(node);
						for (const piece of pieces.slice(1)) piece.remove();
					} else {
						// A native rerender may replace or move part of the original text group.
						for (const span of spans) if (span.parentNode) span.replaceWith(...span.childNodes);
					}
				} };
				for (const span of spans) owners.set(span, owner);
			}
			const nextDisplay = options.bodyTabMode === 'fixed' ? 'inline-block' : 'inline';
			const nextTabSize = String(options.bodyTabSize);
			for (const span of owner.spans) {
				if (span.style.display !== nextDisplay) span.style.display = nextDisplay;
				if (span.style.tabSize !== nextTabSize) span.style.tabSize = nextTabSize;
			}
			if (!acquired.has(owner)) { owner.users++; acquired.add(owner); }
		}
		return () => { for (const owner of acquired) if (--owner.users === 0) owner.restore(); };
	};
}
