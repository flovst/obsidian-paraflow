import { inflateSync } from 'fflate';

export interface ThemeProjection {
	template: string;
	urls: Array<{ placeholder: string; path: string; suffix: string }>;
}

interface StartupProjection {
	gapOffset: number;
	digest: string;
	compressed: string;
}

declare const __PARAFLOW_STARTUP_CSS__: Record<string, StartupProjection>;

/** Only the metadata margin is variable. Normalize line endings just as the theme packager does. */
export async function bundledProjection(id: string, source: string): Promise<ThemeProjection | null> {
	if (typeof __PARAFLOW_STARTUP_CSS__ === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return null;
	if (!Object.hasOwn(__PARAFLOW_STARTUP_CSS__, id)) return null;
	const entry = __PARAFLOW_STARTUP_CSS__[id]!;
	const { gapOffset, digest, compressed } = entry;
	source = source.replaceAll('\r\n', '\n');
	const gap = source.slice(gapOffset, source.indexOf('px;', gapOffset));
	if (!Number.isFinite(Number(gap)) || String(Number(gap)) !== gap) return null;
	const fixed = source.slice(0, gapOffset) + source.slice(gapOffset + gap.length);
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fixed));
	if (btoa(String.fromCharCode(...new Uint8Array(hash))) !== digest) return null;
	const bytes = Uint8Array.from(atob(compressed), byte => byte.charCodeAt(0));
	const result = JSON.parse(new TextDecoder().decode(inflateSync(bytes))) as ThemeProjection;
	result.template = result.template.replace('__PARAFLOW_GAP_PX__', gap);
	return result;
}
