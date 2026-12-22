import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { Component, editorEditorField, editorInfoField, editorLivePreviewField, finishRenderMath, getIcon, loadMathJax, loadMermaid, loadPrism, MarkdownRenderChild, MarkdownRenderer, MarkdownView, Notice, normalizePath, Platform, Plugin, sanitizeHTMLToDom, TFile, type Events } from 'obsidian';
import { createReadingMathRanges } from './reading/math-ranges';
import { MathPreamble } from './display/math-preamble.js';
import { createSvgMathRenderer, type NativeMathJax } from './display/math.js';
import { createMermaidThemeRenderer } from './display/mermaid-svg.js';
import { installBundledThemes } from './themes/builtin.js';
import { ThemeStore, validateRelativePath } from './themes/store.js';
import { ThemeManager } from './themes/manager.js';
import { contentTokenBridge, resolveActiveThemeUrls, resolveThemeUrls, scopeOverrides } from './themes/runtime-css.js';
import type { ConvertedTheme, ThemeManifest } from './themes/model.js';
import { createThemeArchive } from './themes/import-files.js';
import { normalizeThemeOverrides, themeOverrideCss, themePaletteCss, type ThemeOverrides } from './themes/appearance.js';
import { createBrowserClipboardSink } from './clipboard.js';
import type { EditorExtensionLifecycle } from './editor/extension-lifecycle.js';
import { createEditorComposition, type EditorComposition } from './editor/editor-composition.js';
import { createBlockMoveScopeRegistration } from './editor/block-move-obsidian.js';
import type { LineBreakKind } from './editor/paragraph/line-break-projection.js';
import { isPrimaryLivePreviewEditor, isPrimarySourceEditor } from './editor/surface.js';
import { ParaFlowSettingTab } from './settings-tab.js';
import { THEME_LIBRARY_VIEW_TYPE, ThemeLibraryView } from './settings-ui/theme-library.js';
import { normalizeMetadataGap, normalizeSettings, resetEditingSettings, type ParaFlowSettings, type SourceMaintenanceMode } from './settings.js';
import { normalizeEnhancements, type EnhancementSettings } from './enhancement-settings.js';
import { createReadingEnhancements, type ReadingEnhancements } from './reading/enhancements.js';
import { renderReadingDetails } from './reading/details.js';
import { DetailsOpenState } from './display/details-open-state.js';
import { registerDetailsOpenState } from './display/details-open-state-obsidian.js';
import { readNativePrintSource } from './reading/source.js';
import { createReadingMath } from './reading/math.js';
import { createModeScrollAlignment, type ModeScrollView } from './reading/mode-scroll.js';
import { refreshCalloutHeaderIcons, renderCalloutHeaderIcon } from './editor/callout/header-icon.js';
import { createTableEditingIntegration } from './editor/table/obsidian-adapter.js';
import { registerContentMenus } from './editor/context-menu.js';
import { createObsidianLinkNavigation } from './links/obsidian.js';
import { registerNativeLinkGuard } from './links/native-guard.js';
import { pasteFromClipboard } from './editor/clipboard-paste.js';
import { createIndentModeMaintenance } from './editor/indent-maintenance-mode.js';
import { planListIndentMaintenance } from './editor/list-indent-maintenance.js';
import { createMathMetadataIntegration } from './metadata/obsidian.js';
import { readNativeDecorationBindingStatus, type NativeDecorationBindingStatus } from './editor/runtime/native-decoration-ownership.js';

export function isParaFlowLivePreview(state: EditorState): boolean {
	return state.field(editorLivePreviewField, false) === true;
}

export default class ParaFlowPlugin extends Plugin {
	settings: ParaFlowSettings = normalizeSettings(null);
	private settingsTab: ParaFlowSettingTab | undefined;
	private editorLifecycle: EditorExtensionLifecycle | null = null;
	private settingsUpdate: Promise<void> = Promise.resolve();
	private themeStore!: ThemeStore;
	private libraryLoad?: Promise<void>;
	private readonly themeManager = new ThemeManager();
	private disposed = false;
	private editorComposition!: EditorComposition;
	private readingEnhancements: ReadingEnhancements | null = null;
	private readonly detailsOpenState = new DetailsOpenState();
	private tableEditing: ReturnType<typeof createTableEditingIntegration> | null = null;
	private loadMathPreamble!: () => Promise<void>;
	private async prepareMathSettings(previous: ParaFlowSettings, next: ParaFlowSettings): Promise<boolean> {
		if (!previous.enhancements.math && next.enhancements.math) await this.loadMathPreamble();
		return !this.disposed;
	}
	private refreshMathViews(path?: string): void {
		if (this.disposed) return;
		const report = (error: unknown) => console.error('ParaFlow math view refresh failed', error);
		if (path === undefined) {
			try { this.editorComposition.refreshMath(); } catch (error) { report(error); }
		}
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			try {
				if (leaf.view instanceof MarkdownView && leaf.view.getMode() === 'preview' &&
					(path === undefined || leaf.view.file?.path === path)) leaf.view.previewMode.rerender(true);
			} catch (error) { report(error); }
		}
	}

	private refreshMathMetadata: (() => Promise<void>) | null = null;
	contentThemes: ThemeManifest[] = [];

	get contentThemeId(): string | null { return this.settings.contentThemeId; }
	get enhancements(): Readonly<EnhancementSettings> { return this.settings.enhancements; }
	readNativeDecorationBindingStatus(view: EditorView): NativeDecorationBindingStatus {
		return readNativeDecorationBindingStatus(view);
	}

	async setSourceMaintenanceMode(mode: SourceMaintenanceMode): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed) return;
			const next = { ...this.settings, enhancements: { ...this.settings.enhancements,
				maintainListIndentOnSave: mode === 'save' || mode === 'both',
				maintainListIndentOnModeChange: mode === 'mode-change' || mode === 'both' } };
			await this.saveData(next);
			if (!this.disposed) this.settings = next;
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async resetEditingSettings(): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed) return;
			const lifecycle = this.editorLifecycle;
			if (!lifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			const previous = this.settings;
			const next = resetEditingSettings(previous);
			const previousTheme = await this.prepareTheme(previous.contentThemeId);
			const theme = await this.prepareTheme(next.contentThemeId, next.themeOverrides[next.contentThemeId ?? 'paraflow-follow'] ?? {});
			const previousExtensions = [...this.editorComposition.supplementalExtensions];
			await this.saveData(next);
			if (this.disposed) return;
			this.settings = next;
			try {
				if (!await this.prepareMathSettings(previous, next)) return;
				this.editorComposition.rebuildSupplementalExtensions();
				lifecycle.setEnabled('paragraph', next.paragraphEditingEnabled);
				lifecycle.setEnabled('break-markers', next.breakMarkersEnabled);
				lifecycle.setEnabled('structured-list', next.structuredListEditingEnabled);
				this.app.workspace.updateOptions();
				this.readingEnhancements?.refresh();
				this.themeManager.setTheme(theme);
				this.refreshCalloutIcons();
				await this.refreshMathMetadata?.();
				this.refreshMathViews();
			} catch (error) {
				this.settings = previous;
				this.editorComposition.supplementalExtensions.splice(0, this.editorComposition.supplementalExtensions.length, ...previousExtensions);
				const errors: unknown[] = [error];
				for (const [feature, enabled] of [['paragraph', previous.paragraphEditingEnabled], ['break-markers', previous.breakMarkersEnabled], ['structured-list', previous.structuredListEditingEnabled]] as const) {
					try { lifecycle.setEnabled(feature, enabled); } catch (rollbackError) { errors.push(rollbackError); }
				}
				try { this.app.workspace.updateOptions(); } catch (rollbackError) { errors.push(rollbackError); }
				try { this.readingEnhancements?.refresh(); } catch (rollbackError) { errors.push(rollbackError); }
				try { this.themeManager.setTheme(previousTheme); this.refreshCalloutIcons(); } catch (rollbackError) { errors.push(rollbackError); }
				try { await this.saveData(previous); } catch (rollbackError) { errors.push(rollbackError); }
				if (errors.length > 1) throw new AggregateError(errors, 'Editing reset rollback was incomplete');
				throw error;
			}
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setEnhancement<K extends keyof EnhancementSettings>(key: K, value: EnhancementSettings[K]): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed || this.settings.enhancements[key] === value) return;
			const enhancements = normalizeEnhancements({ ...this.settings.enhancements, [key]: value });
			const next = { ...this.settings, enhancements };
			await this.saveData(next);
			if (this.disposed) return;
			const previous=this.settings;
			const previousExtensions=[...this.editorComposition.supplementalExtensions];
			this.settings = next;
			try {
				if (!await this.prepareMathSettings(previous, next)) return;
				this.editorComposition.rebuildSupplementalExtensions();
				this.app.workspace.updateOptions();
				this.readingEnhancements?.refresh();
				if (key === 'math') await this.refreshMathMetadata?.();
				if (key === 'math' || key === 'mathExtendedCommands' || key === 'mathDocumentMacros' ||
					key === 'mathNumbering' || key === 'mathReferences') this.refreshMathViews();
			} catch(error) {
				this.settings=previous;
				this.editorComposition.supplementalExtensions.splice(0,this.editorComposition.supplementalExtensions.length,...previousExtensions);
				const errors: unknown[] = [error];
				// A host refresh may have updated some views before failing.
				try { this.app.workspace.updateOptions(); } catch (rollbackError) { errors.push(rollbackError); }
				try { this.readingEnhancements?.refresh(); } catch (rollbackError) { errors.push(rollbackError); }
				try { await this.saveData(previous); } catch (rollbackError) { errors.push(rollbackError); }
				if (errors.length > 1) throw new AggregateError(errors,
					`Enhancement update failed and rollback was incomplete: ${errors.map(String).join('; ')}`);
				throw error;
			}
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	get contentThemeOverrides(): ThemeOverrides { return this.settings.themeOverrides[this.contentThemeId ?? 'paraflow-follow'] ?? {}; }
	get metadataGap(): number | null { return this.settings.metadataGap; }

	async setMetadataGap(value: number | null): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed) return;
			const metadataGap = normalizeMetadataGap(value);
			const theme = await this.prepareTheme(this.contentThemeId, this.contentThemeOverrides, metadataGap);
			const next = { ...this.settings, metadataGap };
			await this.saveData(next);
			if (this.disposed) return;
			this.settings = next;
			this.themeManager.setTheme(theme);
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	private syncThemeDocuments(): void {
		const documents = new Set([this.app.workspace.containerEl.ownerDocument]);
		this.app.workspace.iterateAllLeaves(leaf => documents.add(leaf.view.containerEl.ownerDocument));
		this.themeManager.syncDocuments(documents);
	}

	mountAccentPreview(parent: HTMLElement): () => void { return this.themeManager.mountAccentPreview(parent); }

	private refreshCalloutIcons(): void {
		const documents = new Set([this.app.workspace.containerEl.ownerDocument]);
		this.app.workspace.iterateAllLeaves(leaf => documents.add(leaf.view.containerEl.ownerDocument));
		for (const owner of documents) refreshCalloutHeaderIcons(owner);
	}

	private async prepareTheme(id: string | null, overrides = this.settings.themeOverrides[id ?? 'paraflow-follow'] ?? {}, metadataGap = this.settings.metadataGap): Promise<{ id: string; css: string } | null> {
		const themeId = id ?? 'paraflow-follow';
		const theme = id === null ? null : await this.themeStore.read(id);
		const localCss = scopeOverrides(theme?.overrides ?? '', themeId);
		const css = themePaletteCss(themeId, theme?.manifest.colorScheme ?? 'adaptive')
			+ (theme?.css ?? '') + contentTokenBridge(themeId, overrides, theme?.manifest.origin, metadataGap) + themeOverrideCss(themeId, overrides)
			+ localCss;
		const assetRoot = this.themeStore.assetRoot(themeId);
		return { id: themeId, css: await resolveActiveThemeUrls(themeId, css, path => this.app.vault.adapter.getResourcePath(assetRoot + '/' + path), assetRoot !== this.themeStore.path(themeId)) };
	}

	async setContentThemeOverrides(value: ThemeOverrides): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed) return;
			const overrides = normalizeThemeOverrides(value);
			const theme = await this.prepareTheme(this.contentThemeId, overrides);
			if (this.disposed) return;
			const nextSettings = { ...this.settings, themeOverrides: { ...this.settings.themeOverrides, [this.contentThemeId ?? 'paraflow-follow']: overrides } };
			await this.saveData(nextSettings);
			if (this.disposed) return;
			this.settings = nextSettings; this.themeManager.setTheme(theme);
			this.refreshCalloutIcons();
			this.readingEnhancements?.refresh();
		});
		this.settingsUpdate = update.catch(() => undefined); await update;
	}

	private async initializeThemes(): Promise<void> {
		this.themeStore = new ThemeStore(this.app.vault.adapter, normalizePath((this.manifest.dir ?? this.app.vault.configDir + '/plugins/' + this.manifest.id) + '/themes'));
		// Standalone themes are addressable by ID before the package catalogue is built.
		let theme;
		try {
			theme = await this.prepareTheme(this.contentThemeId);
		} catch {
			// A package member, a new installation or a damaged theme needs discovery first.
			await this.loadThemeLibrary(false);
			try {
				theme = await this.prepareTheme(this.contentThemeId);
			} catch (error) {
				if (this.disposed) return;
				new Notice('Content theme unavailable. Following Obsidian. ' + String(error));
				this.settings = { ...this.settings, contentThemeId: null };
				await this.saveData(this.settings);
				theme = await this.prepareTheme(null);
			}
		}
		if (this.disposed) return;
		this.themeManager.setTheme(theme);
		this.refreshCalloutIcons();
		this.app.workspace.onLayoutReady(() => {
			if (this.disposed || this.libraryLoad) return;
			void this.loadThemeLibrary(true).catch(error => {
				if (!this.disposed) new Notice('Content theme setup failed. ' + String(error));
			});
		});
	}

	private loadThemeLibrary(refresh: boolean): Promise<void> {
		return this.libraryLoad ??= this.discoverThemes(refresh).catch(error => {
			this.libraryLoad = undefined;
			throw error;
		});
	}

	private async discoverThemes(refresh: boolean): Promise<void> {
		const listing = await installBundledThemes(this.themeStore);
		if (this.disposed) return;
		this.contentThemes = listing.themes;
		if (listing.warnings.length) new Notice('Some ParaFlow themes could not be loaded: ' + listing.warnings.join('; '));
		if (!refresh) return;
		if (this.settingsTab?.containerEl?.isConnected) this.settingsTab.refreshThemeControls();
		for (const leaf of this.app.workspace.getLeavesOfType(THEME_LIBRARY_VIEW_TYPE)) {
			if (leaf.view instanceof ThemeLibraryView) leaf.view.refreshThemes();
		}
		if (!listing.changed.size) return;
		const update = this.settingsUpdate.then(async () => {
			const id = this.contentThemeId;
			if (this.disposed || !id || !listing.changed.has(id)) return;
			const theme = await this.prepareTheme(id);
			if (this.disposed) return;
			this.themeManager.setTheme(theme);
			this.refreshCalloutIcons();
			this.readingEnhancements?.refresh();
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setContentTheme(id: string | null, reload = false): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed) return;
			if (id === this.contentThemeId && !reload) return;
			const theme = await this.prepareTheme(id);
			if (this.disposed) return;
			const nextSettings = { ...this.settings, contentThemeId: id };
			await this.saveData(nextSettings);
			if (this.disposed) return;
			this.themeManager.setTheme(theme); this.settings = nextSettings;
			this.refreshCalloutIcons();
			this.readingEnhancements?.refresh();
			this.settingsTab?.refreshThemeControls();
		});
		this.settingsUpdate = update.catch(() => undefined); await update;
	}

	async importContentTheme(theme: ConvertedTheme, overrides?: string): Promise<void> {
		await this.loadThemeLibrary(true);
		resolveThemeUrls(theme.css + scopeOverrides(overrides ?? '', theme.manifest.id), path => {
			if (!theme.assets.has(path.slice('assets/'.length))) throw new Error(`Missing theme asset: ${path}`);
			return path;
		});
		await this.themeStore.install(theme, overrides);
		this.contentThemes = (await this.themeStore.list()).themes;
		this.settingsTab?.refreshThemeControls();
	}

	async refreshContentThemes(): Promise<void> {
		await this.loadThemeLibrary(true);
		const listing = await this.themeStore.list();
		this.contentThemes = listing.themes;
		if (listing.warnings.length) new Notice('Some ParaFlow themes could not be loaded: ' + listing.warnings.join('; '));
		await this.setContentTheme(this.contentThemeId, true);
	}

	async importContentThemePackage(files: ReadonlyMap<string, Uint8Array>): Promise<void> {
		await this.loadThemeLibrary(true);
		await this.themeStore.installPackage(files);
		this.contentThemes = (await this.themeStore.list()).themes;
		this.settingsTab?.refreshThemeControls();
	}

	contentThemeFolder(id?: string): string {
		return id ? this.themeStore.path(id) : this.themeStore.root;
	}

	async updateContentThemeMetadata(id: string, metadata: Pick<ThemeManifest, 'sourceApp' | 'sourcePackage'>): Promise<void> {
		await this.loadThemeLibrary(true);
		await this.themeStore.updateMetadata(id, metadata);
		this.contentThemes = (await this.themeStore.list()).themes;
		this.settingsTab?.refreshThemeControls();
	}

	async exportContentTheme(id = this.contentThemeId, wholePackage = false): Promise<Uint8Array> {
		if (id === null || id === 'builtin-classic') throw new Error('Select an imported theme to export');
		return createThemeArchive(await this.themeStore.exportFiles(id, wholePackage));
	}

	async contentThemeReport(id = this.contentThemeId): Promise<string> {
		if (id === null) throw new Error('Select a content theme first');
		const path = this.themeStore.path(id) + '/conversion-report.json';
		if (await this.themeStore.storage.exists(path)) return this.themeStore.storage.read(path);
		const root = this.themeStore.assetRoot(id);
		const indexPath = root + '/source/files.json';
		if (await this.themeStore.storage.exists(indexPath)) {
			const index = JSON.parse(await this.themeStore.storage.read(indexPath)) as Record<string, Record<string, string>>;
			const report = index[id]?.['conversion-report.json'];
			if (report) return this.themeStore.storage.read(root + '/' + validateRelativePath(report));
		}
		return 'This theme has no conversion report.';
	}

	get hideCaretWhileDragSelecting(): boolean {
		return this.settings.hideCaretWhileDragSelecting;
	}

	get disableSelectedTextDrag(): boolean {
		return this.settings.disableSelectedTextDrag;
	}

	get editLinksOnPlainClick(): boolean {
		return this.settings.editLinksOnPlainClick;
	}

	get paragraphEditingEnabled(): boolean {
		return this.settings.paragraphEditingEnabled;
	}

	get breakMarkersEnabled(): boolean { return this.settings.breakMarkersEnabled; }
	get htmlBreakMarkersEnabled(): boolean { return this.settings.htmlBreakMarkersEnabled; }
	get hardBreakMarkersEnabled(): boolean { return this.settings.hardBreakMarkersEnabled; }

	get structuredListEditingEnabled(): boolean {
		return this.settings.structuredListEditingEnabled;
	}

	private currentEditor(): EditorView | null {
		const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
		return (editor as typeof editor & { cm?: EditorView })?.cm ?? null;
	}

	private saveEditor(view: EditorView): Promise<void> {
		const markdown = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!markdown || this.currentEditor() !== view) throw new Error('Save target is no longer the active editor');
		return markdown.save();
	}

	async onload(): Promise<void> {
		this.registerView(THEME_LIBRARY_VIEW_TYPE, leaf => new ThemeLibraryView(leaf, this));
		registerDetailsOpenState(this, this.detailsOpenState);
		this.register(() => { this.disposed = true; this.themeManager.destroy(); });
		this.settings = normalizeSettings(await this.loadData());
		if (this.disposed) return;
		const linkNavigation = createObsidianLinkNavigation(this.app, () => this.settings.preventImplicitLinkCreation);
		registerContentMenus(this, linkNavigation);
		registerNativeLinkGuard(this, linkNavigation, {
			preventImplicitCreation: () => this.settings.preventImplicitLinkCreation,
			editorOwnsLink: view => this.settings.editLinksOnPlainClick && this.settings.enhancements.inline && isParaFlowLivePreview(view.state) && isPrimaryLivePreviewEditor(view),
			tableOwnsLink: target => this.tableEditing?.ownsLinkGesture(target) ?? false,
		});
		const modeMaintenance = createIndentModeMaintenance({
			getEnabled: () => this.settings.enhancements.maintainListIndentOnModeChange,
			plan: planListIndentMaintenance,
			getTarget: () => {
				const markdown = this.app.workspace.getActiveViewOfType(MarkdownView);
				const editor = this.currentEditor();
				if (!markdown?.file || !editor) return null;
				return { owner: markdown, file: markdown.file, editor,
					mode: markdown.getMode() === 'preview' ? 'reading' : markdown.getState().source === true ? 'source' : 'live-preview' };
			},
		});
		this.registerEvent(this.app.workspace.on('layout-change', () => modeMaintenance.layoutChanged()));
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => modeMaintenance.reset()));
		this.registerEvent(this.app.workspace.on('file-open', () => modeMaintenance.reset()));
		this.syncThemeDocuments();
		this.registerEvent(this.app.workspace.on('layout-change', () => this.syncThemeDocuments()));
		this.registerEvent(this.app.workspace.on('window-open', () => this.syncThemeDocuments()));
		this.registerEvent(this.app.workspace.on('window-close', () => this.syncThemeDocuments()));
		this.registerEvent(this.app.workspace.on('css-change', () => {
			this.refreshCalloutIcons();
			this.readingEnhancements?.refresh();
		}));
		try { await this.initializeThemes(); }
		catch (error) {
			new Notice('Content theme setup failed. Editor features remain available. ' + String(error));
			this.settings = { ...this.settings, contentThemeId: null };
			this.themeManager.setTheme(null);
			this.refreshCalloutIcons();
		}
		if (this.disposed) return;
		const clipboard = createBrowserClipboardSink();
		const metadataError = (error: unknown): void => { console.error('ParaFlow math metadata adaptation failed', error); new Notice('公式索引适配失败，请查看开发者控制台。'); };
		let metadata: Awaited<ReturnType<typeof createMathMetadataIntegration>> | null = null;
		this.refreshMathMetadata = async () => {
			if (!this.settings.enhancements.math) { metadata?.destroy(); metadata = null; return; }
			if (metadata) return;
			try {
				const current = await createMathMetadataIntegration(this.app, metadataError);
				if (this.disposed) { current.destroy(); return; }
				metadata = current;
				this.app.workspace.onLayoutReady(() => {
					if (!this.disposed && metadata === current) void current.refreshExisting().catch(metadataError);
				});
			} catch (error) { metadataError(error); }
		};
		this.register(() => { metadata?.destroy(); metadata = null; });
		await this.refreshMathMetadata();
		if (this.disposed) return;
		let mathRenderer: ReturnType<typeof createSvgMathRenderer> | null = null;
		const ensureMathRenderer = () => mathRenderer ??= createSvgMathRenderer({
			document, loadMathJax, getOptions: () => this.settings.enhancements,
			getMathJax: () => (window as unknown as { MathJax: NativeMathJax }).MathJax,
		});
		const preamble = new MathPreamble(this,
			source => this.disposed ? Promise.reject(new Error('ParaFlow unloaded')) : ensureMathRenderer().validatePreamble(source),
			source => {
				if (this.disposed) return;
				ensureMathRenderer().setPreamble(source);
				this.refreshMathViews();
			});
		let readingMath: ReturnType<typeof createReadingMath> | null = null;
		const ensureReadingMath = () => {
			if (!readingMath) {
				const renderer = ensureMathRenderer();
				readingMath = createReadingMath({
					loadMathJax, finishRenderMath,
					renderMath: renderer.renderMath, getCachedMath: renderer.getCachedMath,
					onError: error => { console.error('ParaFlow reading math rendering failed', error); },
				});
			}
			return readingMath;
		};
		this.register(() => {
			readingMath?.destroy(); readingMath = null;
			mathRenderer?.destroy(); mathRenderer = null;
		});
		this.loadMathPreamble = async () => {
			try { await preamble.load(); }
			catch (error) {
				if (this.disposed) return;
				console.error('ParaFlow preamble.sty', error);
				new Notice('ParaFlow · preamble.sty\n' + String(error));
			}
		};
		if (this.disposed) return;
		const pendingRefresh = new Set<string>();
		let frame = 0;
		const refreshReadingMath = (path: string) => {
			pendingRefresh.add(path);
			if (!frame) frame = window.requestAnimationFrame(() => {
				frame = 0;
				const paths = [...pendingRefresh];
				pendingRefresh.clear();
				for (const note of paths) this.refreshMathViews(note);
			});
		};
		this.register(() => { if (frame) window.cancelAnimationFrame(frame); });
		let readingRanges: ReturnType<typeof createReadingMathRanges> | null = null;
		const ensureReadingRanges = () => readingRanges ??= createReadingMathRanges(async (source, target, path, own) => {
			const component = new Component(); component.load(); own(() => component.unload());
			await MarkdownRenderer.render(this.app, source, target, path, component);
		}, (tex, displayMode, owner, location) => ensureMathRenderer().renderMath(tex, displayMode, owner, location), refreshReadingMath);
		this.register(() => { readingRanges?.destroy(); readingRanges = null; });
		this.registerMarkdownPostProcessor(async (element, context) => {
			const {math,bodyLayout}=this.settings.enhancements;
			if (!math && !bodyLayout) return;
			await ensureReadingRanges().render(element, context.getSectionInfo(element), context.sourcePath, (cleanup, onload) => {
				const child = new MarkdownRenderChild(element); child.onunload = cleanup;
				if (onload) child.onload = onload;
				context.addChild(child);
			}, context.docId,{math,bodyTabs:bodyLayout});
		}, -1100);
		this.registerMarkdownPostProcessor(element => { if (this.settings.enhancements.math || this.settings.enhancements.bodyLayout) readingRanges?.finish(element); }, 2100);
		this.registerMarkdownPostProcessor(element => { if (this.settings.enhancements.math) ensureReadingMath().capture(element); }, -1000);
		this.registerMarkdownPostProcessor((element, context) => {
			if (!this.settings.enhancements.math) return;
			return ensureReadingMath().render(element, (math, cleanup, onload) => {
				const child = new MarkdownRenderChild(math);
				child.onunload = cleanup;
				if (onload) child.onload = onload;
				context.addChild(child);
			});
		}, 1000);
		this.editorComposition = createEditorComposition({
			registerEditorExtension: extension => this.registerEditorExtension(extension),
			updateOptions: () => this.app.workspace.updateOptions(),
		}, {
			getSettings: () => this.settings,
			isLivePreview: isParaFlowLivePreview,
			isPrimaryLivePreviewEditor,
			isPrimarySourceEditor,
			isPrimarySourceState: state => {
				const view = state.field(editorEditorField, false);
				const owner = state.field(editorInfoField, false)?.editor;
				return !!view && (owner as typeof owner & { cm?: EditorView })?.cm === view;
			},
			currentEditor: () => this.currentEditor(),
			saveEditor: view => this.saveEditor(view),
			notify: message => { new Notice(message); },
			clipboard,
			loadPrism,
			registerBlockMoveScope: createBlockMoveScopeRegistration(this.app),
			refreshTableMath: root => { void readingMath?.refreshTable(root); },
			mathRendering: {
				renderMath: (tex, displayMode, owner, location) => ensureMathRenderer().renderMath(tex, displayMode, owner, location),
				getCachedMath: (tex, displayMode, owner, location) => mathRenderer?.getCachedMath(tex, displayMode, owner, location),
				isFocused: state => state.field(editorEditorField, false)?.hasFocus === true,
			},
			openReferenceLink: linkNavigation.openFromEditor,
			linkStatus: linkNavigation.linkStatus,
			renderInlineHtml: (source, element, view) => {
				const component = new Component(); component.load();
				let disposed = false;
				void MarkdownRenderer.render(this.app, source, element, view.state.field(editorInfoField).file?.path ?? '', component)
					.then(() => { if (!disposed) view.requestMeasure(); });
				return () => { disposed = true; component.unload(); };
			},
			sourcePath: view => view.state.field(editorInfoField).file?.path ?? '',
			detailsState: { cache: this.detailsOpenState, sourcePath: state => state.field(editorInfoField).file?.path ?? '' },
			subscribeMarkdownChanges: listener => {
				const events: Events = this.app.workspace;
				const event = events.on('post-processor-change', listener);
				return () => events.offref(event);
			},
			renderMarkdown: (source, target, view) => {
				const component = new Component(); component.load();
				return {
					ready: MarkdownRenderer.render(this.app, source, target, view.state.field(editorInfoField).file?.path ?? '', component),
					destroy: () => component.unload(),
				};
			},
			renderCalloutHeader: (source, element, view) => renderCalloutHeaderIcon(source, element, view, { getIcon, sanitizeHTMLToDom }),
			tableEditingExtension: () => this.tableEditing?.extension ?? null,
		});
		this.editorLifecycle = this.editorComposition.lifecycle;
		this.settingsTab = new ParaFlowSettingTab(this, (action, owner) => preamble.action(action, owner));
		this.addSettingTab(this.settingsTab);
		if (!this.disposed && this.settings.enhancements.math) void this.loadMathPreamble();
		const currentEditor = () => this.currentEditor();
		for (const mode of ['exact', 'smart'] as const) this.addCommand({
			id: `paste-${mode}`, name: mode === 'exact' ? '本次精确粘贴 / Paste exact text' : '本次智能粘贴 / Smart paste',
			checkCallback: checking => {
				const view = currentEditor();
				if (!this.settings.enhancements.clipboard || !view || !isPrimarySourceEditor(view) || view.state.readOnly) return false;
				if (!checking) void pasteFromClipboard(view, mode, { getView: currentEditor, notify: message => { new Notice(message); } });
				return true;
			},
		});
		this.tableEditing=createTableEditingIntegration(this.app,{
			openLink: linkNavigation.openFromEditor,
			captureLinkNavigation: (view, destination) => {
				const origin = linkNavigation.fromEditor(view);
				return intent => linkNavigation.open(destination, origin, intent);
			},
			editLinksOnPlainClick: () => this.settings.editLinksOnPlainClick,
			getBreakEditingEnabled:()=>this.settings.paragraphEditingEnabled,
			isActive:view=>!Platform.isMobile&&this.settings.enhancements.table&&this.settings.enhancements.tableEditing&&isParaFlowLivePreview(view.state)&&isPrimaryLivePreviewEditor(view),
			getView:currentEditor,
			getMergeWarning:()=>this.settings.enhancements.mergeWarning,
			getAutoWrap:()=>this.settings.enhancements.tableAutoWrap,
			setAutoWrap:enabled=>this.setEnhancement('tableAutoWrap',enabled),
			getHideAddControls:()=>this.settings.enhancements.tableHideAddControls,
			setMergeWarning:enabled=>this.setEnhancement('mergeWarning',enabled),
		});
		for(const command of this.tableEditing.commands)this.addCommand(command);
		this.register(() => this.tableEditing?.destroy());
		this.editorComposition.registerSupplementalExtensions();
		const reading = this.readingEnhancements = createReadingEnhancements(() => this.settings.enhancements,
			createMermaidThemeRenderer(loadMermaid, this.app.workspace.containerEl.ownerDocument));
		const modeScroll = createModeScrollAlignment();
		const syncModeScroll = () => modeScroll.syncViews(this.app.workspace.getLeavesOfType('markdown')
			.map(leaf => leaf.view).filter(view => view instanceof MarkdownView) as unknown as ModeScrollView[]);
		this.register(() => modeScroll.destroy());
		this.registerEvent(this.app.workspace.on('layout-change', syncModeScroll));
		syncModeScroll();
		this.register(() => { this.disposed = true; reading.destroy(); });
		this.registerMarkdownPostProcessor(async (element, context) => {
			const printSource = await readNativePrintSource(element, context.getSectionInfo(element) !== null, async () => {
				const file = this.app.vault.getAbstractFileByPath(context.sourcePath);
				return file instanceof TFile ? this.app.vault.cachedRead(file) : null;
			});
			if (this.disposed) return;
			const detailsComponent = new Component(); detailsComponent.load();
			const detailsSection = context.getSectionInfo(element);
			const releaseDetails = this.settings.enhancements.htmlBlocks && detailsSection ? await renderReadingDetails(element, detailsSection,
				(source, target) => MarkdownRenderer.render(this.app, source, target, context.sourcePath, detailsComponent),
				(root, source) => reading.register(root, () => source, () => source,
					() => ({ text: source, lineStart: 0, lineEnd: source.split('\n').length - 1, container: true })),
				{ cache: this.detailsOpenState, path: context.sourcePath }) : () => {};
			if (this.disposed) { releaseDetails(); detailsComponent.unload(); return; }
			const child = new MarkdownRenderChild(element);
			let cleanup: (() => void) | undefined;
			child.onload = () => {
				const sectionInfo = context.getSectionInfo(element);
				const releaseScroll = sectionInfo ? modeScroll.register(element, context.sourcePath, sectionInfo.lineStart, sectionInfo.lineEnd, sectionInfo.text) : () => {};
				const releaseReading = reading.register(element,
				() => context.getSectionInfo(element)?.text ?? printSource,
				() => {
					const section = context.getSectionInfo(element);
					return section ? section.text.split('\n').slice(section.lineStart, section.lineEnd + 1).join('\n') : printSource;
				}, () => context.getSectionInfo(element));
				cleanup = () => { releaseScroll(); releaseReading(); };
			};
			child.onunload = () => { cleanup?.(); releaseDetails(); detailsComponent.unload(); };
			context.addChild(child);
		});
		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
				if (leaf.view instanceof MarkdownView && leaf.view.getMode() === 'preview') leaf.view.previewMode.rerender(true);
			}
		});
	}

	async setParagraphEditingEnabled(enabled: boolean): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			const lifecycle = this.editorLifecycle;
			if (!lifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			if (enabled === this.settings.paragraphEditingEnabled) return;
			const nextSettings: ParaFlowSettings = {
				...this.settings,
				paragraphEditingEnabled: enabled,
				breakMarkersEnabled: enabled,
				enhancements: { ...this.settings.enhancements, bodyLayout: enabled },
			};
			await this.saveData(nextSettings);
			const previous = this.settings;
			this.settings = nextSettings;
			try {
				lifecycle.setEnabled('paragraph', enabled);
				lifecycle.setEnabled('break-markers', enabled);
				this.readingEnhancements?.refresh();
			} catch (error) {
				this.settings = previous;
				const errors: unknown[] = [error];
				try { lifecycle.setEnabled('paragraph', previous.paragraphEditingEnabled); } catch (rollbackError) { errors.push(rollbackError); }
				try { lifecycle.setEnabled('break-markers', previous.paragraphEditingEnabled); } catch (rollbackError) { errors.push(rollbackError); }
				try { this.app.workspace.updateOptions(); } catch (rollbackError) { errors.push(rollbackError); }
				try { this.readingEnhancements?.refresh(); } catch (rollbackError) { errors.push(rollbackError); }
				try { await this.saveData(previous); } catch (rollbackError) { errors.push(rollbackError); }
				if (errors.length > 1) throw new AggregateError(errors, 'Paragraph update rollback was incomplete');
				throw error;
			}
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setEditLinksOnPlainClick(enabled: boolean): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (!this.editorLifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			if (enabled === this.settings.editLinksOnPlainClick) return;
			const nextSettings: ParaFlowSettings = {
				...this.settings,
				editLinksOnPlainClick: enabled,
			};
			await this.saveData(nextSettings);
			this.settings = nextSettings;
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	get preventImplicitLinkCreation(): boolean { return this.settings.preventImplicitLinkCreation; }

	async setPreventImplicitLinkCreation(enabled: boolean): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (this.disposed || enabled === this.settings.preventImplicitLinkCreation) return;
			const nextSettings = { ...this.settings, preventImplicitLinkCreation: enabled };
			await this.saveData(nextSettings);
			if (!this.disposed) this.settings = nextSettings;
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setDisableSelectedTextDrag(enabled: boolean): Promise<void> {
		await this.setPointerPreference('disableSelectedTextDrag', enabled);
	}

	async setHideCaretWhileDragSelecting(enabled: boolean): Promise<void> {
		await this.setPointerPreference('hideCaretWhileDragSelecting', enabled);
	}

	private async setPointerPreference(key: 'disableSelectedTextDrag' | 'hideCaretWhileDragSelecting', enabled: boolean): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			if (!this.editorLifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			if (enabled === this.settings[key]) return;
			const nextSettings: ParaFlowSettings = { ...this.settings, [key]: enabled };
			await this.saveData(nextSettings);
			this.settings = nextSettings;
			this.app.workspace.updateOptions();
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setStructuredListEditingEnabled(enabled: boolean): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			const lifecycle = this.editorLifecycle;
			if (!lifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			if (enabled === this.settings.structuredListEditingEnabled) return;
			const nextSettings: ParaFlowSettings = {
				...this.settings,
				structuredListEditingEnabled: enabled,
			};
			await this.saveData(nextSettings);
			lifecycle.setEnabled('structured-list', enabled);
			this.settings = nextSettings;
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setBreakMarkersEnabled(enabled: boolean): Promise<void> {
		const update = this.settingsUpdate.then(async () => {
			const lifecycle = this.editorLifecycle;
			if (!lifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			if (enabled === this.settings.breakMarkersEnabled) return;
			const nextSettings = { ...this.settings, breakMarkersEnabled: enabled };
			await this.saveData(nextSettings);
			lifecycle.setEnabled('break-markers', enabled);
			this.settings = nextSettings;
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}

	async setLineBreakMarkersEnabled(kind: LineBreakKind, enabled: boolean): Promise<void> {
		const key = kind === 'html' ? 'htmlBreakMarkersEnabled' : 'hardBreakMarkersEnabled';
		const update = this.settingsUpdate.then(async () => {
			const lifecycle = this.editorLifecycle;
			if (!lifecycle) throw new Error('ParaFlow lifecycle is not initialized');
			if (enabled === this.settings[key]) return;
			const previous = this.settings;
			const nextSettings: ParaFlowSettings = {
				...previous,
				[key]: enabled,
			};
			await this.saveData(nextSettings);
			this.settings = nextSettings;
			try {
				lifecycle.refresh('break-markers');
			} catch (error) {
				this.settings = previous;
				throw error;
			}
		});
		this.settingsUpdate = update.catch(() => undefined);
		await update;
	}
}
