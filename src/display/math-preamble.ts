import { FileSystemAdapter, normalizePath, Notice, type DataAdapter, type Plugin } from 'obsidian';
import { createDetachedEl } from '../dom.js';
import { translate as t } from '../settings-ui/i18n.js';

declare const require: (id: 'electron') => { shell: {
	showItemInFolder(path: string): void;
} };

export type MathPreambleAction = 'reveal' | 'import' | 'export' | 'refresh';

function decode(bytes: ArrayBuffer): string {
	let text: string;
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
	catch { throw new Error(t('mathPreambleInvalid')); }
	if (text.includes('\0')) throw new Error(t('mathPreambleInvalid'));
	return text;
}

function pickPreamble(owner: Document): Promise<File | undefined> {
	const input = createDetachedEl(owner, 'input');
	input.type = 'file';
	input.accept = '.sty';
	return new Promise(resolve => {
		input.addEventListener('change', () => resolve(input.files?.[0]), { once: true });
		input.addEventListener('cancel', () => resolve(undefined), { once: true });
		input.click();
	});
}

/** Only user-authored definitions live on disk. Validation must not change the active renderer. */
export class MathPreamble {
	private readonly adapter: DataAdapter;
	private readonly directory: string;
	private readonly path: string;
	private busy = false;
	private generation = 0;
	private hasDefinitions = false;

	constructor(
		plugin: Plugin,
		private readonly validate: (source: string) => Promise<void>,
		private readonly apply: (source: string) => void,
	) {
		const { manifest, app: { vault } } = plugin;
		this.adapter = vault.adapter;
		this.directory = normalizePath(manifest.dir ?? vault.configDir + '/plugins/' + manifest.id);
		this.path = this.directory + '/preamble.sty';
	}

	/** Startup is read-only and leaves MathJax lazy until definitions are present. */
	async load(): Promise<void> {
		const generation = ++this.generation;
		let source: string;
		try {
			source = await this.adapter.exists(this.path) ? await this.readValidated(true) : '';
		} catch (error) {
			if (generation !== this.generation) return;
			throw error;
		}
		if (generation === this.generation && (source || this.hasDefinitions)) this.publish(source);
	}

	private async readValidated(startup = false): Promise<string> {
		const source = decode(await this.adapter.readBinary(this.path));
		if (startup && !source.trim()) return '';
		await this.validate(source);
		return source;
	}

	private publish(source: string): void {
		this.apply(source);
		this.hasDefinitions = !!source.trim();
	}

	// Only a successful manual change supersedes a pending startup read.
	private publishManual(source: string): void {
		this.generation++;
		this.publish(source);
	}

	async action(action: MathPreambleAction, owner: Document = activeDocument): Promise<void> {
		if (this.busy) throw new Error(t('mathPreambleBusy'));
		this.busy = true;
		const generation = this.generation;
		try {
			if (action === 'reveal') return await this.reveal();
			if (action === 'import') {
				const file = await pickPreamble(owner);
				if (file) await this.importFile(file);
				return;
			}
			if (!await this.adapter.exists(this.path)) throw new Error(t('mathPreambleMissing'));
			if (action === 'export') return await this.download(owner);
			const source = await this.readValidated();
			if (generation !== this.generation) return;
			this.publishManual(source);
			new Notice(t('mathPreambleLoaded'));
		} finally {
			this.busy = false;
		}
	}

	private async reveal(): Promise<void> {
		const adapter = this.adapter;
		if (!(adapter instanceof FileSystemAdapter)) throw new Error(t('desktopOnly'));
		if (!await adapter.exists(this.path)) await adapter.write(this.path, '');
		const { shell } = require('electron');
		shell.showItemInFolder(adapter.getFullPath(this.path));
	}

	private async importFile(file: File): Promise<void> {
		if (!/\.sty$/iu.test(file.name)) throw new Error(t('mathPreambleInvalid'));
		const source = decode(await file.arrayBuffer());
		const { adapter, path } = this;
		const previous = await adapter.exists(path) ? await adapter.read(path) : null;
		await this.validate(source);
		let backup: string | undefined;
		if (previous === null) {
			if (await adapter.exists(path)) throw new Error(t('mathPreambleChanged'));
			await adapter.write(path, source);
		} else if (previous !== source) {
			backup = this.directory + '/preamble-' + Date.now() + '.sty';
			await adapter.copy(path, backup);
			// Reject edits from another app between the initial read and the atomic write.
			await adapter.process(path, current => {
				if (current !== previous) throw new Error(t('mathPreambleChanged'));
				return source;
			});
		} else if (await adapter.read(path) !== previous) {
			// No write takes place, so process() cannot detect an edit during validation.
			throw new Error(t('mathPreambleChanged'));
		}
		this.publishManual(source);
		const message = t('mathPreambleImported');
		new Notice(backup ? message + '\n' + t('mathPreambleBackup').replace('{path}', backup) : message);
	}

	private async download(owner: Document): Promise<void> {
		const bytes = await this.adapter.readBinary(this.path);
		const link = createDetachedEl(owner, 'a');
		link.download = 'preamble.sty';
		const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
		try {
			link.href = url;
			link.click();
		} finally {
			window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		}
	}
}
