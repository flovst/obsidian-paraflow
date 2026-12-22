import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { deflateSync } from 'fflate';

/** Precompute the same projection used for imported themes, without device-specific URLs. */
export async function startupCss() {
	const bundled = await build({
		stdin: { contents: "export * from './src/themes/runtime-css.ts'; export * from './src/themes/appearance.ts';", resolveDir: process.cwd() },
		bundle: true, platform: 'node', format: 'esm', write: false,
	});
	// eslint-disable-next-line no-unsanitized/method -- Only the local theme compiler entry above is imported.
	const runtime = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
	const result = {};
	for (const id of ['paraflow-follow', 'builtin-classic', 'typora-github']) {
		const read = name => readFileSync(`themes/${id}/${name}`, 'utf8').replaceAll('\r\n', '\n');
		const follow = id === 'paraflow-follow', classic = id === 'builtin-classic';
		const manifest = classic || follow ? { origin: classic ? 'builtin' : undefined } : JSON.parse(read('theme.json'));
		const marker = '-123456789';
		const source = runtime.themePaletteCss(id, manifest.colorScheme ?? 'adaptive')
			+ (follow ? '' : read('theme.css'))
			+ runtime.contentTokenBridge(id, {}, manifest.origin, Number(marker))
			+ runtime.themeOverrideCss(id, {}) + runtime.scopeOverrides(classic || follow ? '' : read('overrides.css'), id);
		const projection = runtime.projectThemeCss(source);
		if (source.split(marker).length !== 2 || projection.template.split(marker).length !== 2) {
			throw new Error(`Unexpected metadata gap in ${id}`);
		}
		projection.template = projection.template.replace(marker, '__PARAFLOW_GAP_PX__');
		result[id] = {
			gapOffset: source.indexOf(marker),
			digest: createHash('sha256').update(source.replace(marker, '')).digest('base64'),
			compressed: Buffer.from(deflateSync(Buffer.from(JSON.stringify(projection)), { level: 9 })).toString('base64'),
		};
	}
	return result;
}
