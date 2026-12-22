import type { ThemeManifest, ThemePackageManifest, ThemeSourceMetadata } from './model.js';
import type { ThemeStore } from './store.js';
import { readPackagedTheme, readThemePackage } from './packaged-theme.js';
import { resolveThemeUrls } from './runtime-css.js';
import catalogue from '../../themes/bundled.json';
import { inflateSync } from 'fflate';
import { bundleRevision, readBundleState, updateBundledTheme } from './bundled-update.js';

export interface BundledThemeEntry {
	manifest: ThemeManifest | ThemePackageManifest;
	themes: ThemeManifest[];
	files: Array<[string, string]>;
	slices?: Array<[string, number, number]>;
	archive?: string;
	deflated?: number;
	uncompressed?: number;
	revision?: string;
	compressed?: boolean;
}
declare const __PARAFLOW_CLASSIC_CSS__: string;
declare const __PARAFLOW_BUNDLED_THEMES__: BundledThemeEntry[];
export const classicManifest: ThemeManifest = {
	schemaVersion: 1, id: 'builtin-classic', name: 'ParaFlow Classic', origin: 'builtin', colorScheme: 'adaptive',
	sourceApp: 'ParaFlow', sourcePackage: 'ParaFlow bundled themes',
};
export function classicCss(): string { return __PARAFLOW_CLASSIC_CSS__; }

let provenance: Map<string, ThemeSourceMetadata> | null = null;
export function bundledThemeMetadata(id: string): ThemeSourceMetadata | undefined {
	if (id === 'builtin-classic') return { sourceApp: classicManifest.sourceApp, sourcePackage: classicManifest.sourcePackage };
	if (!provenance) {
		provenance = new Map(catalogue.flatMap(entry => entry.themeIds.map(themeId => [themeId, {
			sourceApp: entry.sourceApp, sourcePackage: entry.sourcePackage, packageId: entry.packageId,
		}] as const)));
	}
	return provenance.get(id);
}

function decodeBase91(encoded: string): Uint8Array {
	const table = new Int16Array(128).fill(-1);
	let index = 0;
	for (let code = 33; code <= 126; code++) {
		if (code !== 34 && code !== 39 && code !== 92) table[code] = index++;
	}
	let pending = -1;
	let bitBuffer = 0;
	let bitCount = 0;
	let position = 0;
	const output = new Uint8Array(Math.ceil(encoded.length * 14 / 16) + 4);
	for (let cursor = 0; cursor < encoded.length; cursor++) {
		const code = encoded.charCodeAt(cursor);
		const digit = code < 128 ? (table[code] ?? -1) : -1;
		if (digit < 0) continue;
		if (pending < 0) {
			pending = digit;
		} else {
			pending += digit * 91;
			bitBuffer |= pending << bitCount;
			bitCount += (pending & 8191) > 88 ? 13 : 14;
			do {
				output[position++] = bitBuffer & 255;
				bitBuffer >>= 8;
				bitCount -= 8;
			} while (bitCount > 7);
			pending = -1;
		}
	}
	if (pending >= 0) output[position++] = (bitBuffer | (pending << bitCount)) & 255;
	return output.subarray(0, position);
}

function decodeBase64(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

export async function installBundledThemes(store: ThemeStore) {
	const listing = await store.list();
	const changed = new Set<string>();
	if (await store.ensureBuiltin(classicManifest, classicCss())) changed.add(classicManifest.id);
	const installed = new Set(['builtin-classic', ...listing.themes.map(theme => theme.id)]);
	const bundles = __PARAFLOW_BUNDLED_THEMES__;
	let archiveSource = bundles[0]?.archive;
	const archiveDeflated = bundles[0]?.deflated ?? 0;
	const archiveUncompressed = bundles[0]?.uncompressed ?? 0;
	let solidText: Uint8Array | null = null;
	let solidBinary: Uint8Array | null = null;
	let textDecoder: TextDecoder | null = null;
	const decodeText = (bytes: Uint8Array | undefined) => bytes ? (textDecoder ??= new TextDecoder()).decode(bytes) : '';

	const unpackBundleFiles = (bundle: BundledThemeEntry): Map<string, Uint8Array> => {
		if (bundle.slices) {
			if (!solidText || !solidBinary) {
				if (!archiveSource) throw new Error('Missing bundled theme archive payload');
				const decoded = decodeBase91(archiveSource);
				archiveSource = undefined;
				solidText = inflateSync(decoded.subarray(0, archiveDeflated));
				solidBinary = decoded.subarray(archiveDeflated);
			}
			const files = new Map<string, Uint8Array>();
			for (const [path, offset, length] of bundle.slices) {
				const slice = offset < archiveUncompressed
					? solidText.subarray(offset, offset + length)
					: solidBinary.subarray(offset - archiveUncompressed, offset - archiveUncompressed + length);
				files.set(path, slice);
			}
			return files;
		}
		return new Map(bundle.files.map(([path, base64]) => {
			const bytes = decodeBase64(base64);
			return [path, bundle.compressed ? inflateSync(bytes) : bytes];
		}));
	};

	for (const bundle of bundles) {
		const missing = bundle.themes.filter(theme => !installed.has(theme.id));
		const revision = bundle.revision ?? await bundleRevision(bundle.files);
		const states = new Map(await Promise.all(bundle.themes.map(async theme => [theme.id, await readBundleState(store, theme.id)] as const)));
		if (!missing.length && bundle.themes.every(theme => states.get(theme.id)?.revision === revision)) continue;
		const files = unpackBundleFiles(bundle);
		if (missing.length && 'type' in bundle.manifest && bundle.manifest.type === 'package') {
			if (missing.length === bundle.themes.length && !await store.storage.exists(store.root + '/' + bundle.manifest.id)) {
				await store.installPackage(files);
			} else {
				// Keep existing user directories; only add missing members on upgrade.
				for (const [index, theme] of readThemePackage(files).themes.entries()) if (!installed.has(theme.manifest.id)) {
					const path = bundle.manifest.themes[index]! + '/overrides.css';
					const overrides = decodeText(files.get(path));
					await store.install(theme, resolveThemeUrls(overrides, String, true));
				}
			}
		} else if (missing.length) {
			const theme = readPackagedTheme(files);
			const sources = new Map(theme.sources);
			for (const [path, bytes] of files) if (!path.includes('/') && /notice|license/iu.test(path)) sources.set(path, bytes);
			await store.install({ ...theme, sources }, decodeText(files.get('overrides.css')));
		}
		for (const theme of missing) {
			installed.add(theme.id);
			changed.add(theme.id);
		}
		const packaged = 'type' in bundle.manifest && bundle.manifest.type === 'package' ? readThemePackage(files).themes : [readPackagedTheme(files)];
		for (const [index, theme] of packaged.entries()) {
			if (states.get(theme.manifest.id)?.revision === revision) continue;
			const prefix = 'type' in bundle.manifest && bundle.manifest.type === 'package' ? bundle.manifest.themes[index]! + '/' : '';
			const overrides = decodeText(files.get(prefix + 'overrides.css'));
			await updateBundledTheme(store, theme, prefix ? resolveThemeUrls(overrides, String, true) : overrides, revision, states.get(theme.manifest.id) ?? null);
			changed.add(theme.manifest.id);
		}
	}
	return { ...(changed.size ? await store.list() : listing), changed };
}
