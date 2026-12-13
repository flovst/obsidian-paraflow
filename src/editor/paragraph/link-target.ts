import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { mathSyntaxTree } from '../math/semantic-tree.js';
import type { InlineSemanticConstruct } from './inline-selection-projection.js';

export interface LinkStatus {
	isMissing: (destination: string, sourcePath: string) => boolean;
	subscribe: (refresh: () => void) => () => void;
}

/** Both link paint and navigation use the URL tokens of the same syntax owner. */
export function linkDestination(state: EditorState, item: InlineSemanticConstruct): string {
	if (item.kind === 'wikilink') return state.sliceDoc(item.editFrom + 2, item.editTo - 2).split('|')[0]!;
	const range = item.sourceRanges.find(range => range.kind === 'link-destination');
	let destination = '';
	if (range) mathSyntaxTree(state).iterate({ from: range.from, to: range.to, enter(ref) {
		if (ref.from < range.from || ref.to > range.to) return;
		if (ref.name === 'URL' || ref.name.toLowerCase().split('_').some(token => token === 'url')) {
			destination += state.sliceDoc(ref.from, ref.to);
			return false;
		}
		return undefined;
	} });
	if (destination.startsWith('<') && destination.endsWith('>')) destination = destination.slice(1, -1);
	return destination;
}

export function destinationText(source: string, view: EditorView): string {
	return source.replace(/\\([!-/:-@[-`{-~])|&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][a-zA-Z\d]+);/gu, (token, escaped: string | undefined) =>
		escaped ?? new view.dom.ownerDocument.defaultView!.DOMParser().parseFromString(token, 'text/html').body.textContent);
}
