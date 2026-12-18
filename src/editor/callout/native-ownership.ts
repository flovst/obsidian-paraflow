import { type EditorState, type Extension } from '@codemirror/state';
import { type EditorView } from '@codemirror/view';
import { createNativeDecorationOwnership, nativeBlockOwnership } from '../runtime/native-decoration-ownership.js';
import { calloutCards, type CalloutCard } from './presentation-model.js';
import { hasQuoteMarker } from './projection.js';

function isNativeCallout(widget: unknown): boolean {
	if (!widget || typeof widget !== 'object') return false;
	const candidate = widget as { clazz?: string; getTypePos?: unknown; updateType?: unknown };
	return candidate.clazz === 'cm-callout' && typeof candidate.getTypePos === 'function' && typeof candidate.updateType === 'function';
}

function hasMatchingCalloutCard(cards: readonly CalloutCard[], from: number, to: number): boolean {
	let low = 0;
	let high = cards.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (cards[mid]!.from < from) low = mid + 1;
		else high = mid;
	}
	for (let i = low; i < cards.length && cards[i]!.from === from; i++) {
		if (cards[i]!.to === to) return true;
	}
	return false;
}

export function createCalloutNativeOwnership(options: {
	readonly isActive: (view: EditorView) => boolean;
	readonly isActiveState?: (state: EditorState) => boolean;
	readonly isViewSupported?: (view: EditorView) => boolean;
}): Extension {
	return [createNativeDecorationOwnership(), nativeBlockOwnership.of((state, view) => {
		if (!(options.isViewSupported?.(view) ?? options.isActive(view)) || options.isActiveState?.(state) === false) return null;
		if (!hasQuoteMarker(state.doc)) return null;
		let cards: readonly CalloutCard[] | undefined;
		return (from, to, decoration) => {
			const spec = decoration.spec as { block?: boolean; widget?: unknown };
			if (!spec.block || !isNativeCallout(spec.widget)) return false;
			if (!state.doc.lineAt(from).text.includes('>')) return false;
			cards ??= calloutCards(state);
			return cards.length > 0 && hasMatchingCalloutCard(cards, from, to);
		};
	})];
}
