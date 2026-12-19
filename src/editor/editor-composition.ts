import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { mathDocument, refreshMathContext } from './math/document.js';
import { refreshCellEditor, watchMathTables } from './math/table.js';
import type { ParaFlowSettings } from '../settings.js';
import { createEditorExtensionLifecycle, type EditorExtensionLifecycleHost } from './extension-lifecycle.js';
import { createEditorRuntimeExtension } from './runtime/navigation-core.js';
import { createEditorPointerExtension } from './runtime/pointer.js';
import { createVirtualTailExtension } from './runtime/virtual-tail.js';
import { createParagraphExtension, type ParagraphExtensionOptions } from './paragraph/extension.js';
import { createLineBreakProjection } from './paragraph/line-break-projection.js';
import { createStructuredListExtension, createStructuredListRuntimeServiceFactory } from './structured-list/extension.js';
import { listSiblingGapProjection } from './structured-list/sibling-gaps.js';
import { createListLineLayout, ownedLineOrigins } from './structured-list/line-layout.js';
import { LIST_LAYOUT_ROW_SELECTOR } from './structured-list/layout-css.js';
import { createNativeIndentOwnership } from './runtime/native-indent-ownership.js';
import { renderedDOMOwnership } from './runtime/rendered-dom-ownership.js';
import { createCalloutExtension } from './callout/extension.js';
import { createCalloutPresentation, type CalloutPresentationOptions } from './callout/presentation.js';
import { createRenderedBlockEditing, type RenderedBlockEditingOptions } from './rendered-blocks/extension.js';
import { createDetailsEditing, type DetailsEditingState } from './rendered-blocks/details-extension.js';
import { createMarkdownPairingPolicy } from './markdown-pairing.js';
import { mathSourcePaletteExtension } from '../themes/math-palette.js';
import { codeSourcePaletteExtension } from '../themes/code-palette.js';
import { createSourceViewExtension } from './source-view.js';
import { createIndentMaintenanceSaveExtension } from './indent-maintenance-save.js';
import { planManualSaveMaintenance } from './manual-save-maintenance.js';
import { createClipboardPasteExtension } from './clipboard-paste.js';
import { createCommentExtension } from './comments.js';
import { createShorthandExtension } from './shorthand/extension.js';
import { createBodyLayoutExtension } from './body-layout.js';
import type { MediaTableDisplayOptions } from '../display/media-table.js';
import { createMediaTableDisplayExtension } from './media-table.js';
import { createCodeBlockExtension } from './code-blocks/index.js';
import { createHeadingEditing } from './paragraph/heading-editing.js';
import { createInlineSelectionProjection } from './paragraph/inline-selection-projection.js';
import { createLinkInteraction } from './paragraph/link-interaction.js';
import type { LinkStatus } from './paragraph/link-target.js';
import { createMathEditingExtension, createMathTabExtension } from './math/extension.js';
import { mathSemanticParseCache } from './math/semantic-tree.js';
import { createFootnoteExtension } from './footnotes/extension.js';
import { sourceBlockScroll } from '../reading/source-scroll.js';
import { createBlockMoveExtension } from './block-move.js';
import type { RegisterBlockMoveScope } from './block-move-scope.js';

/** Host services only: core extension construction and ordering stay here. */
export interface EditorCompositionDependencies {
	getSettings: () => ParaFlowSettings;
	isLivePreview: (state: EditorState) => boolean;
	isPrimaryLivePreviewEditor: (view: EditorView) => boolean;
	isPrimarySourceEditor: (view: EditorView) => boolean;
	isPrimarySourceState: (state: EditorState) => boolean;
	currentEditor: () => EditorView | null;
	saveEditor: (view: EditorView) => Promise<void>;
	notify: (message: string) => void;
	clipboard: Parameters<typeof createStructuredListRuntimeServiceFactory>[0]['clipboard'];
	mathRendering: ParagraphExtensionOptions['mathRendering'];
	refreshTableMath?: (root: HTMLElement) => void;
	renderInlineHtml: ParagraphExtensionOptions['renderInlineHtml'];
	openReferenceLink: ParagraphExtensionOptions['openReferenceLink'];
	linkStatus?: LinkStatus;
	renderMarkdown: RenderedBlockEditingOptions['renderMarkdown'];
	subscribeMarkdownChanges?: RenderedBlockEditingOptions['subscribeMarkdownChanges'];
	sourcePath: (view: EditorView) => string;
	detailsState?: DetailsEditingState;
	renderCalloutHeader: CalloutPresentationOptions['renderHeader'];
	loadPrism?: Parameters<typeof createCodeBlockExtension>[0]['loadPrism'];
	registerBlockMoveScope?: RegisterBlockMoveScope;
	tableEditingExtension: () => Extension | null;
}

const EMPTY_LINE_ORIGINS = new Set<number>();
const INLINE_ACTIVE_ATTRS = { class: 'paraflow-inline-active' };
const INLINE_INACTIVE_ATTRS = { class: '' };

export function createEditorComposition(host: EditorExtensionLifecycleHost, dependencies: EditorCompositionDependencies) {
	const { getSettings, isLivePreview, isPrimaryLivePreviewEditor, isPrimarySourceEditor } = dependencies;
	const isActive = (view: EditorView) => isLivePreview(view.state) && isPrimaryLivePreviewEditor(view);
	const isCurrentSourceEditor = (view: EditorView) => isPrimarySourceEditor(view) && dependencies.currentEditor() === view;
	const navigationCore = createEditorRuntimeExtension({ isSelectionPresentationActive: isPrimaryLivePreviewEditor, isSelectionPresentationStateActive: isLivePreview });
	// Host registration and removal must keep every owner together with its shared runtime.
	const extensionRoot: Extension[] = [mathSemanticParseCache, navigationCore, sourceBlockScroll,
		createListLineLayout(isActive, () => getSettings().structuredListEditingEnabled, () => getSettings().enhancements.callout),
		createNativeIndentOwnership((view, row) => isActive(view) &&
			(row.matches(LIST_LAYOUT_ROW_SELECTOR) || row.matches('.cm-line.paraflow-code-line, .cm-editor.paraflow-math-active .cm-line.paraflow-math-source-block')),
			view => isActive(view) ? ownedLineOrigins(view, getSettings().structuredListEditingEnabled, getSettings().enhancements.callout) : EMPTY_LINE_ORIGINS)];
	const moduleHost: EditorExtensionLifecycleHost = { registerEditorExtension: extension => { extensionRoot.push(extension); }, updateOptions: () => host.updateOptions() };
	const services = createStructuredListRuntimeServiceFactory({ clipboard: dependencies.clipboard });
	moduleHost.registerEditorExtension(createMathTabExtension(view =>
		getSettings().enhancements.math && !!dependencies.mathRendering && isActive(view)));
	// An inner quote edits its projected body before the outer list can consume the key.
	moduleHost.registerEditorExtension(createCalloutExtension(view => getSettings().enhancements.callout && isActive(view), {
		listEditing: () => getSettings().structuredListEditingEnabled,
		headingEditing: () => getSettings().enhancements.headings,
		paragraphEditing: () => getSettings().paragraphEditingEnabled,
	}));
	moduleHost.registerEditorExtension(createEditorPointerExtension({
		disableSelectedTextDrag: () => getSettings().disableSelectedTextDrag,
		hideCaretWhileDragSelecting: () => getSettings().hideCaretWhileDragSelecting,
		isActive: isPrimarySourceEditor, isLivePreview,
	}));
	let virtualTailOptions = { keyboard: false, pointer: false };
	moduleHost.registerEditorExtension(createVirtualTailExtension({ isActive, getOptions: () => {
		const { virtualLineKeyboard: keyboard, virtualLinePointer: pointer } = getSettings().enhancements;
		if (virtualTailOptions.keyboard !== keyboard || virtualTailOptions.pointer !== pointer) {
			virtualTailOptions = { keyboard, pointer };
		}
		return virtualTailOptions;
	} }));
	const settings = getSettings();
	const lifecycle = createEditorExtensionLifecycle(moduleHost, {
		navigationCore: () => [],
		paragraph: () => [createParagraphExtension({ isLivePreview, isSurface: isPrimaryLivePreviewEditor,
			isSurfaceState: dependencies.isPrimarySourceState,
			includeHeadings: false, includeInline: false }), createBodyLayoutExtension(isActive, () => getSettings().enhancements)],
		structuredList: () => createStructuredListExtension({ isLivePreview, isSurface: isPrimaryLivePreviewEditor, services }),
		breakMarkers: () => createLineBreakProjection(isActive,
			kind => kind === 'html' ? getSettings().htmlBreakMarkersEnabled : getSettings().hardBreakMarkersEnabled),
	}, {
		breakMarkers: settings.paragraphEditingEnabled,
		paragraph: settings.paragraphEditingEnabled,
		structuredList: settings.structuredListEditingEnabled,
	});
	let sourceViewOptions: ReturnType<Parameters<typeof createSourceViewExtension>[0]['getOptions']> | null = null;
	const getSourceViewOptions = () => {
		const current = getSettings().enhancements;
		if (
			!sourceViewOptions
			|| sourceViewOptions.enabled !== current.sourceView
			|| sourceViewOptions.activeLine !== current.sourceActiveLine
			|| sourceViewOptions.whitespace !== current.sourceWhitespace
			|| sourceViewOptions.indentGuides !== current.sourceIndentGuides
			|| sourceViewOptions.lineNumbers !== current.sourceLineNumbers
			|| sourceViewOptions.lineNumberStyle !== current.sourceLineNumberStyle
			|| sourceViewOptions.lineNumberPosition !== current.sourceLineNumberPosition
			|| sourceViewOptions.newlineMarkers !== current.sourceNewlineMarkers
			|| sourceViewOptions.tabSize !== current.sourceTabSize
			|| sourceViewOptions.scrollLimit !== current.sourceScrollLimit
		) {
			sourceViewOptions = {
				enabled: current.sourceView, activeLine: current.sourceActiveLine,
				whitespace: current.sourceWhitespace, indentGuides: current.sourceIndentGuides,
				lineNumbers: current.sourceLineNumbers, lineNumberStyle: current.sourceLineNumberStyle,
				lineNumberPosition: current.sourceLineNumberPosition,
				newlineMarkers: current.sourceNewlineMarkers, tabSize: current.sourceTabSize,
				scrollLimit: current.sourceScrollLimit,
			};
		}
		return sourceViewOptions;
	};
	let mediaTableOptions: MediaTableDisplayOptions | null = null;
	const getMediaTableOptions = (): MediaTableDisplayOptions => {
		const rootSettings = getSettings();
		const current = rootSettings.enhancements;
		const tableDisplay = current.table && current.tableDisplay;
		const tableEditing = current.table && current.tableEditing;
		const tableBreakHints = (tableDisplay || tableEditing) && rootSettings.paragraphEditingEnabled && rootSettings.htmlBreakMarkersEnabled;
		if (
			!mediaTableOptions
			|| mediaTableOptions.images !== current.images
			|| mediaTableOptions.imageCenter !== current.imageCenter
			|| mediaTableOptions.imageSourceReveal !== current.imageSourceReveal
			|| mediaTableOptions.tableDisplay !== tableDisplay
			|| mediaTableOptions.tableEditing !== tableEditing
			|| mediaTableOptions.tableAutoWrap !== current.tableAutoWrap
			|| mediaTableOptions.tableBreakHints !== tableBreakHints
		) {
			mediaTableOptions = {
				images: current.images,
				imageCenter: current.imageCenter,
				imageSourceReveal: current.imageSourceReveal,
				tableDisplay,
				tableEditing,
				tableAutoWrap: current.tableAutoWrap,
				tableBreakHints,
			};
		}
		return mediaTableOptions;
	};
	let baseSupplemental: Extension[] | null = null;
	let renderedBlocks: Extension | null = null;
	let headingEditing: Extension | null = null;
	let detailsEditing: Extension | null = null;
	let mathEditing: Extension | null = null;
	const mathViews = new Set<EditorView>();
	const registerMathView = ViewPlugin.define(view => {
		mathViews.add(view);
		let queued = false;
		const refresh = (root: HTMLElement) => {
			for (const child of mathViews) {
				if (child !== view && root.contains(child.dom) && child.dom.closest('.cm-table-widget'))
					refreshCellEditor(child, view);
			}
			if (!root.matches('.cm-editor')) dependencies.refreshTableMath?.(root);
		};
		const watcher = watchMathTables(view, refresh);
		const schedule = () => {
			if (queued) return;
			queued = true;
			// Native cells attach after CM has committed the table widget.
			queueMicrotask(() => {
				queued = false;
				if (!mathViews.has(view)) return;
				if (!isActive(view)) { watcher.destroy(); return; }
				watcher.sync();
				if (view.contentDOM.getElementsByClassName('cm-table-widget').length) refresh(view.contentDOM);
			});
		};
		schedule();
		return {
			update(update) {
				const changed = update.startState.field(mathDocument, false)?.version !== update.state.field(mathDocument).version;
				if (changed || update.viewportChanged && !update.docChanged) schedule();
			},
			docViewUpdate() {
				if (queued) return;
				if (!isActive(view)) { watcher.destroy(); return; }
				// Replacing a complete widget can preserve both viewport and source.
				if (watcher.sync()) schedule();
			},
			destroy() { watcher.destroy(); mathViews.delete(view); },
		};
	});
	let mathPaletteCache: { palette: string; extension: Extension } | null = null;
	let inlineExtensions: Extension[] | null = null;
	let mediaTableDisplay: Extension | null = null;
	let codeBlock: Extension | null = null;
	let codePaletteCache: { palette: string; extension: Extension } | null = null;
	let footnote: Extension | null = null;
	let calloutPresentation: Extension | null = null;
	const supplementalExtensions: Extension[] = [];
	function rebuildSupplementalExtensions(): void {
		const rootSettings = getSettings();
		const enhancements = rootSettings.enhancements;
		baseSupplemental ??= [
			createBlockMoveExtension(isActive, dependencies.registerBlockMoveScope),
			createMarkdownPairingPolicy(isPrimarySourceEditor),
			createSourceViewExtension({
				isSourceView: view => isPrimarySourceEditor(view) && !isLivePreview(view.state),
				getOptions: getSourceViewOptions,
			}),
			createIndentMaintenanceSaveExtension({
				getEnabled: () => getSettings().enhancements.maintainListIndentOnSave,
				isPrimaryEditor: isCurrentSourceEditor, plan: planManualSaveMaintenance,
				save: dependencies.saveEditor,
				onError: error => dependencies.notify(`正文边界、列表缩进整理或保存失败：${String(error)}`),
			}),
			renderedDOMOwnership,
		];
		// Fresh clipboard paste plugin instance intentionally rotates pasteTargets so in-flight async clipboard reads cancel on supplemental reconfigure.
		const extensions: Extension[] = [
			...baseSupplemental,
			createClipboardPasteExtension({
				isActive: view => getSettings().enhancements.clipboard && isCurrentSourceEditor(view), enabled: () => getSettings().enhancements.pasteCloseCodeFences,
				getMode: view => isLivePreview(view.state) ? getSettings().enhancements.livePreviewPasteMode : getSettings().enhancements.sourcePasteMode,
				notify: dependencies.notify,
			}),
		];
		if (rootSettings.paragraphEditingEnabled || rootSettings.structuredListEditingEnabled || enhancements.callout) extensions.push(listSiblingGapProjection);
		if (enhancements.headings) extensions.push(headingEditing ??= createHeadingEditing(isActive, isLivePreview));
		if (enhancements.htmlBlocks || enhancements.mermaid) extensions.push(renderedBlocks ??= createRenderedBlockEditing({
			isStateActive: isLivePreview, isActive, isViewSupported: isPrimarySourceEditor,
			isKindEnabled: kind => kind === 'html' ? getSettings().enhancements.htmlBlocks : getSettings().enhancements.mermaid,
			getCodeLanguagePosition: () => getSettings().enhancements.codeLanguagePosition,
			sourcePath: dependencies.sourcePath, renderMarkdown: dependencies.renderMarkdown, subscribeMarkdownChanges: dependencies.subscribeMarkdownChanges,
		}));
		if (enhancements.htmlBlocks) extensions.push(detailsEditing ??= createDetailsEditing(isLivePreview, () => getSettings().enhancements.detailsHoverBackground, dependencies.detailsState));
		if (enhancements.math) {
			if (mathPaletteCache?.palette !== enhancements.mathSourcePalette) {
				mathPaletteCache = { palette: enhancements.mathSourcePalette, extension: mathSourcePaletteExtension(enhancements.mathSourcePalette) };
			}
			extensions.push(
				mathPaletteCache.extension,
				dependencies.mathRendering ? (mathEditing ??= [
					createMathEditingExtension({ ...dependencies.mathRendering, isStateActive: isLivePreview }),
					registerMathView,
				]) : [],
			);
		}
		if (enhancements.inline) {
			inlineExtensions ??= [
				EditorView.editorAttributes.of(view => isActive(view) ? INLINE_ACTIVE_ATTRS : INLINE_INACTIVE_ATTRS),
				createInlineSelectionProjection(isLivePreview, isActive, dependencies.renderInlineHtml, () => getSettings().editLinksOnPlainClick,
					dependencies.linkStatus && { ...dependencies.linkStatus, sourcePath: dependencies.sourcePath }),
				createLinkInteraction({ isActive, editLinksOnPlainClick: () => getSettings().editLinksOnPlainClick, openReferenceLink: dependencies.openReferenceLink }),
				createCommentExtension({ isActive, getMode: () => getSettings().enhancements.commentDisplay }),
				createShorthandExtension({ isActive, getSettings: () => getSettings().enhancements }),
			];
			extensions.push(...inlineExtensions);
		}
		if (enhancements.images || (enhancements.table && (enhancements.tableDisplay || enhancements.tableEditing))) {
			extensions.push(mediaTableDisplay ??= createMediaTableDisplayExtension(view => isLivePreview(view.state), getMediaTableOptions));
		}
		if (enhancements.code) {
			if (codePaletteCache?.palette !== enhancements.codeSourcePalette) {
				codePaletteCache = { palette: enhancements.codeSourcePalette, extension: codeSourcePaletteExtension(enhancements.codeSourcePalette) };
			}
			extensions.push(
				codePaletteCache.extension,
				codeBlock ??= createCodeBlockExtension({ isActive, getOptions: () => getSettings().enhancements, loadPrism: dependencies.loadPrism }),
			);
		}
		if (enhancements.footnotes) extensions.push(footnote ??= createFootnoteExtension({ isActive,
			hideDefinitionMarkers: () => getSettings().enhancements.footnoteHideDefinitionMarkers, notify: dependencies.notify }));
		if (enhancements.callout) extensions.push(calloutPresentation ??= createCalloutPresentation({ isActive,
			getStyle: () => getSettings().enhancements.calloutStyle,
			isViewSupported: isPrimarySourceEditor, isActiveState: isLivePreview, renderHeader: dependencies.renderCalloutHeader }));
		const tableEditing = dependencies.tableEditingExtension();
		if (enhancements.table && enhancements.tableEditing && tableEditing) extensions.push(tableEditing);
		supplementalExtensions.splice(0, supplementalExtensions.length, ...extensions);
	}
	return {
		lifecycle,
		extensionRoot,
		supplementalExtensions,
		rebuildSupplementalExtensions,
		refreshMath() {
			for (const view of mathViews) {
				if (view.state.field(mathDocument, false)?.formulas.length)
					view.dispatch({ effects: refreshMathContext.of(null) });
			}
		},
		// Table integration is initialized after the stable editor modules in the host.
		registerSupplementalExtensions() {
			rebuildSupplementalExtensions();
			extensionRoot.push(supplementalExtensions);
			host.registerEditorExtension(extensionRoot);
		},
	};
}

export type EditorComposition = ReturnType<typeof createEditorComposition>;
