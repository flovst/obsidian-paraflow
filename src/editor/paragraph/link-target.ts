import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { isExternalLink } from '../../links/intent.js';
import { mathSyntaxTree } from '../math/semantic-tree.js';
import type { InlineSemanticConstruct } from './inline-selection-projection.js';
import type { EditableLink } from './link-interaction.js';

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

export function destinationText(link: Pick<EditableLink, 'kind' | 'destination'>, view: EditorView): string {
	const target = link.destination.replace(/\\([!-/:-@[-`{-~])|&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][a-zA-Z\d]+);/gu, (token, escaped: string | undefined) =>
		escaped ?? new view.dom.ownerDocument.defaultView!.DOMParser().parseFromString(token, 'text/html').body.textContent);
	// Match Obsidian's Markdown decoding before lookup. Wiki targets and host links are already literal.
	if ((link.kind !== 'link' && link.kind !== 'reference') || !target.includes('%') || isExternalLink(target)) return target;
	try {
		const decoded = decodeURI(target);
		// Decoding must never turn a vault path into an external URL.
		return isExternalLink(decoded) ? target : decoded;
	} catch {
		return target;
	}
}
