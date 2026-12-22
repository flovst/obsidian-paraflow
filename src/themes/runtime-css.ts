import * as css from './css-ast.js';
import { validateRelativePath, validateThemeId } from './store.js';
import { themeRoots } from './appearance.js';
import type { ThemeOverrides } from './appearance.js';
import type { ThemeManifest } from './model.js';
import { explicitListGap, semanticBlockRhythmCss, listSiblingRhythmCss, readingBlockRhythmCss } from '../editor/paragraph/rhythm-css.js';
import { projectHeadingThemeSelectors } from './heading-selectors.js';
import { projectSourceThemeTokens } from './width-selectors.js';
import { isolateDiagramParagraphs, projectContentThemeSelectors, projectLinkAccentOverride, projectLinkThemeTokens } from './content-selectors.js';
import { projectQuoteThemeTokens } from './quote-selectors.js';
import { themeResource } from './resource-policy.js';
import { bundledProjection, type ThemeProjection } from './startup-css.js';

const resolvedUrlCache = new Map<string, ThemeProjection>();
const bridgeCache = new Map<string, string>();
const scopedOverridesCache = new Map<string, string>();

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
	const value = cache.get(key);
	if (value === undefined) return undefined;
	cache.delete(key);
	cache.set(key, value);
	return value;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, limit: number): V {
	cache.set(key, value);
	if (cache.size > limit) cache.delete(cache.keys().next().value!);
	return value;
}

export function projectThemeCss(source: string, sharedAssets = false): ThemeProjection {
	const ast = css.parse(source, { parseCustomProperty: true, onParseError(error) { throw error; } });
	let tokenPrefix = '__paraflow_url_';
	while (source.includes(tokenPrefix)) tokenPrefix += 'x_';
	const urls: Array<{ placeholder: string; path: string; suffix: string }> = [];
	css.walk(ast, node => {
		const resource = themeResource(node);
		if (resource && 'kind' in resource) {
			if (resource.kind === 'import') throw new Error('Theme CSS must contain no runtime imports');
			throw new Error(`Unsupported theme resource function: ${resource.name}`);
		}
		if (!resource || resource.value.startsWith('data:')) return;
		const match = /^([^?#]*)(.*)$/u.exec(resource.value)!;
		const decoded = decodeURIComponent(match[1]!);
		const path = validateRelativePath(sharedAssets && decoded.startsWith('../assets/') ? decoded.slice(3) : decoded);
		if (!path.startsWith('assets/')) throw new Error(`Theme URL must be inside assets/: ${path}`);
		const token = `${tokenPrefix}${urls.length}__`;
		resource.value = token;
		urls.push({ placeholder: css.generate({ type: 'Url', value: token }), path, suffix: match[2]! });
	});
	projectHeadingThemeSelectors(ast);
	projectContentThemeSelectors(ast);
	projectLinkThemeTokens(ast);
	projectQuoteThemeTokens(ast);
	projectSourceThemeTokens(ast);
	isolateDiagramParagraphs(ast);
	projectLinkAccentOverride(ast);
	return { template: css.generate(ast), urls };
}

export async function resolveActiveThemeUrls(id: string, source: string, resourcePath: (path: string) => string, sharedAssets = false): Promise<string> {
	if (!sharedAssets && !resolvedUrlCache.has('0:' + source)) {
		const bundled = await bundledProjection(id, source);
		if (bundled) lruSet(resolvedUrlCache, '0:' + source, bundled, 24);
	}
	return resolveThemeUrls(source, resourcePath, sharedAssets);
}

export function resolveThemeUrls(source: string, resourcePath: (path: string) => string, sharedAssets = false): string {
	const key = (sharedAssets ? '1:' : '0:') + source;
	const entry = lruGet(resolvedUrlCache, key) ?? lruSet(resolvedUrlCache, key, projectThemeCss(source, sharedAssets), 24);
	if (!entry.urls.length) return entry.template;
	let output = entry.template;
	for (const item of entry.urls) {
		const resolved = css.generate({ type: 'Url', value: resourcePath(item.path) + item.suffix });
		output = output.replaceAll(item.placeholder, resolved);
	}
	return output;
}

export function contentTokenBridge(id: string, overrides: ThemeOverrides = {}, origin?: ThemeManifest['origin'], metadataGap: number | null = -6): string {
 const {body,live,source,reading,roots,widthRoots} = themeRoots(id);
 const bridgeKey = `${id}\0${overrides.metadataLayout ?? ''}\0${overrides.metadataPadding ?? ''}\0${origin ?? ''}\0${metadataGap ?? -6}`;
 const cachedBridge = lruGet(bridgeCache, bridgeKey);
 if (cachedBridge !== undefined) return cachedBridge;
 const exclude = ':not(:is(.callout,.callout *,.markdown-embed,.markdown-embed *))';
 const linkRoots = [live, reading, source];
 const links = ':is(a:not(.tag),.cm-link,.cm-url,.cm-hmd-internal-link,.paraflow-footnote-reference,.paraflow-footnote-backlink)';
 const linkExclude = ':not(:is(.markdown-embed,.markdown-embed *,.paraflow-code-line *,.paraflow-rendered-source-line *,.paraflow-literal-reference *,.paraflow-inline-source-active *,.paraflow-literal-inline-marker *))';
 return lruSet(bridgeCache, bridgeKey, `
${body}{
 --paraflow-host-font:var(--font-text); --paraflow-host-size:var(--font-text-size); --paraflow-host-weight:var(--font-weight);
 --paraflow-host-width:var(--file-line-width); --paraflow-host-line-height:var(--line-height-normal);
 --paraflow-host-accent:var(--interactive-accent);
}
${widthRoots}{
 --paraflow-text-width:calc(var(--paraflow-content-width,var(--paraflow-host-content-width)) - var(--paraflow-page-padding-left,0px) - var(--paraflow-page-padding-right,0px));
 --paraflow-host-content-width:none;
}
${source}{--paraflow-width-font-size:var(--paraflow-host-size)}
${roots},${source}{
 ${origin === 'imported' ? '--paraflow-default-strong-weight:700;--paraflow-default-footnote-size:calc(.9 * var(--paraflow-root-font-size,var(--font-text-size)));' : ''}
 --paraflow-line-height:var(--paraflow-paragraph-line-height,var(--paraflow-content-line-height,var(--paraflow-host-line-height)));
}
${roots},${source}{
 --font-text:var(--paraflow-paragraph-font,var(--paraflow-content-font,var(--paraflow-host-font)));
 --font-text-size:var(--paraflow-paragraph-size,var(--paraflow-content-font-size,var(--paraflow-host-size)));
 --link-color:var(--paraflow-link-color,var(--paraflow-host-accent));
 --link-color-hover:var(--paraflow-link-override,var(--paraflow-link-hover-color,var(--link-color)));
 --link-external-color:var(--link-color);
 --link-external-color-hover:var(--link-color-hover);
 --link-unresolved-color:#a0a0a0;--link-unresolved-opacity:1;
 --paraflow-accent-color:var(--link-color);
 --interactive-accent:var(--paraflow-accent-color);--interactive-accent-hover:var(--paraflow-accent-color);
 --text-accent:var(--paraflow-accent-color);--text-accent-hover:var(--paraflow-accent-color);
 --checkbox-color:var(--paraflow-accent-color);--checkbox-color-hover:var(--paraflow-accent-color);
 --checkbox-border-color-hover:var(--paraflow-accent-color);--checkbox-marker-color:#fff;
 --text-selection:color-mix(in srgb,var(--paraflow-accent-color) 22%,transparent);
 --table-selection:color-mix(in srgb,var(--paraflow-accent-color) 15%,transparent);
 --table-selection-border-color:var(--paraflow-accent-color);
 --tag-color:var(--link-color);--tag-color-hover:var(--link-color);
 --tag-background:color-mix(in oklch,var(--link-color) 10%,transparent);
 --tag-background-hover:color-mix(in oklch,var(--link-color) 20%,transparent);
 --tag-border-color:color-mix(in oklch,var(--link-color) 15%,transparent);
 --tag-border-color-hover:color-mix(in oklch,var(--link-color) 30%,transparent);
 --table-header-color:var(--paraflow-content-color,var(--text-normal));
 font-family:var(--font-text); font-size:var(--font-text-size);
 color:var(--paraflow-content-color,var(--text-normal));
 background-color:var(--paraflow-content-background,var(--background-primary));
 caret-color:var(--paraflow-content-color,var(--text-normal));
}
${source}{--paraflow-source-font:var(--font-text)}
${live}.is-readable-line-width,${source}.is-readable-line-width,${reading}:has(>.markdown-preview-view.is-readable-line-width){--paraflow-host-content-width:var(--paraflow-host-width)}
${source}>.cm-editor>.cm-scroller>.cm-sizer{max-width:none;width:100%}
${source}>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content{
 max-width:var(--paraflow-text-width);margin-inline:auto;
}
/* The content owner sets the width once for text, widgets and selection paint. */
${live}>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content>.cm-line,
${source}>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content>.cm-line{max-width:var(--paraflow-line-max-width,none)}
${reading}>.markdown-preview-view,${live}>.cm-editor>.cm-scroller,${source}>.cm-editor>.cm-scroller{
 font-family:var(--font-text);font-size:var(--font-text-size);
 color:var(--paraflow-content-color,var(--text-normal));
}
${reading}>.markdown-preview-view{background-color:var(--paraflow-content-background,var(--background-primary))}
${live}>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content{
 font-family:var(--font-text);font-size:var(--font-text-size);
 font-weight:var(--paraflow-paragraph-weight,var(--paraflow-content-weight,400));
 line-height:var(--paraflow-line-height);
 max-width:var(--paraflow-text-width);margin-inline:auto;
}
${source}>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content{
 font-family:var(--font-text);font-size:var(--font-text-size);
 font-weight:var(--paraflow-paragraph-weight,var(--paraflow-content-weight,400));
 line-height:var(--paraflow-line-height);
 color:var(--paraflow-content-color,var(--text-normal));
}
${reading}>.markdown-preview-view>.markdown-preview-sizer{
 font-weight:var(--paraflow-paragraph-weight,var(--paraflow-content-weight,400));
 max-width:var(--paraflow-text-width);margin-inline:auto;
}
/* The outside input row participates in the page's single terminal-clearance budget. */
${live}:not(.markdown-embed *)>.cm-editor>.cm-scroller,
${reading}:not(.markdown-embed *):not(.cm-table-widget *)>.markdown-preview-view{
 padding-bottom:0!important;
}
${live}:not(.markdown-embed *)>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content{
 padding-bottom:120px!important;
}
${reading}:not(.markdown-embed *):not(.cm-table-widget *)>.markdown-preview-view>.markdown-preview-sizer{
 padding-bottom:var(--paraflow-reading-end-spacing,120px)!important;
}
${live}:not(.markdown-embed *)>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content{
 /* Match the Reading renderer's stable fractional pusher origin. */
 padding-top:.1px!important;
}
${live}:not(.markdown-embed *)>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content:has(>.paraflow-virtual-tail){
 padding-bottom:0!important;
}
${live}:not(.markdown-embed *)>.cm-editor>.cm-scroller>.cm-sizer>.cm-contentContainer>.cm-content>.paraflow-virtual-tail{
 min-height:120px!important;
}
${reading} p${exclude}{
 font-family:var(--font-text);font-size:var(--font-text-size);
 font-weight:var(--paraflow-paragraph-weight,var(--paraflow-content-weight,400));
 line-height:var(--paraflow-line-height);
}
${reading} blockquote.paraflow-display-quote > *:not(.markdown-embed){margin-block:0}
${reading} blockquote.paraflow-display-quote > * + *:not(.markdown-embed,.paraflow-reading-blank-paragraphs){margin-block-start:var(--paraflow-callout-gap,calc(.8 * var(--font-text-size,1rem)))}
${reading} :is(ul,ol)>li:not(.markdown-embed *)>p:has(+p){margin-block-end:0}
${reading} :is(ul,ol)>li:not(.markdown-embed *)>p+p{margin-block-start:${explicitListGap}}
${reading} :is(ul,ol)>li:has(+li):not(.markdown-embed *)>p:last-child{
 margin-block-end:${explicitListGap};
}
${reading} .paraflow-code-display-frame > pre.paraflow-code-display{margin-inline:0}
${live} :where(a),${reading} :where(a){font-weight:inherit}
${live} :where(table),${reading} :where(table){font-weight:var(--paraflow-content-weight,400)}
${(['left','center','right'] as const).map(alignment => `${live} table :is(th,td)[align="${alignment}"],${reading} table :is(th,td)[align="${alignment}"]{text-align:${alignment}}`).join('\n')}
${origin ? `/* Host cell-size variables resolve at body, before a content theme's table size. */
${live} :where(table) :where(td,th),${reading} :where(table) :where(td,th){font-size:inherit}
${live} .paraflow-rendered-block-html .paraflow-rendered-block-content p{
 margin-block-start:var(--paraflow-p-margin-top,var(--paraflow-block-gap,1em));
 margin-block-end:var(--paraflow-p-margin-bottom,var(--paraflow-block-gap,1em));
}` : ''}
${reading} li${exclude},${reading} :is(ul,ol):has(>li)${exclude},${live} .HyperMD-list-line:not(.paraflow-code-line)${exclude}{
 font-family:var(--paraflow-list-font,var(--font-text));font-size:var(--paraflow-list-size,var(--font-text-size));
 font-weight:var(--paraflow-list-weight,var(--paraflow-paragraph-weight,var(--paraflow-content-weight,400)));
}
${reading} li${exclude},${reading} :is(ul,ol):has(>li)${exclude},${live} .HyperMD-list-line:not(.paraflow-code-line):not(:where(.paraflow-list-blank-gap-head,.paraflow-list-blank-editable,.paraflow-list-blank-folded))${exclude}{
 line-height:var(--paraflow-list-line-height,var(--paraflow-line-height));
}
${linkRoots.map(root => `${root} ${links}${linkExclude}`).join(',')}{
 --paraflow-link-paint:var(--paraflow-link-override,var(--link-color));color:var(--paraflow-link-paint);
}
${linkRoots.map(root => `${root} ${links}:hover${linkExclude}`).join(',')}{
 --paraflow-link-paint:var(--link-color-hover);color:var(--paraflow-link-paint);
}
${linkRoots.map(root => `${root} :is(.cm-link,.cm-url,.cm-hmd-internal-link) .cm-underline${linkExclude}`).join(',')}{color:var(--paraflow-link-paint,var(--link-color))}
/* A highlight inside a link retains its background and uses the link's text paint. */
${linkRoots.map(root => `${root} ${links} :is(mark,.cm-highlight,.paraflow-inline-body--highlight)${linkExclude}`).join(',')}{color:var(--paraflow-link-paint,var(--link-color))!important}
${source} .cm-footref:not(.HyperMD-footnote *)${linkExclude}{color:var(--link-color)}
${source} .cm-footref:not(.HyperMD-footnote *):hover${linkExclude}{color:var(--link-color-hover)}
${linkRoots.flatMap(root => [
 `${root} ${links}:is(.is-unresolved,[data-footnote-status="missing"])${linkExclude}`,
 `${root} .is-unresolved${linkExclude}`,
 `${root} .is-unresolved ${links}${linkExclude}`,
 `${root} ${links} .is-unresolved${linkExclude}`,
 `${root} .is-unresolved .cm-underline${linkExclude}`,
 `${root} .cm-underline.is-unresolved${linkExclude}`,
]).join(',')}{
 --paraflow-link-paint:var(--link-unresolved-color);color:var(--paraflow-link-paint);opacity:1;
}
${live} a.tag${exclude},${reading} a.tag${exclude}{color:var(--tag-color)}
${live} .cm-hashtag${exclude}{line-height:1}
${live} .paraflow-quote-line.HyperMD-task-line:is([data-task="x"],[data-task="X"])${exclude}{color:var(--checklist-done-color)}
${live} .paraflow-display-table a.tag${exclude},${reading} .paraflow-display-table a.tag${exclude}{color:var(--tag-color)}
${reading} :is(strong,b)${exclude},${live} :is(strong,b,.cm-strong)${exclude}{font-weight:var(--paraflow-strong-weight,var(--paraflow-default-strong-weight,var(--bold-weight,700)))}
${reading} .callout.paraflow-display-callout :is(strong,b):not(.markdown-embed *),${live} .callout.paraflow-display-callout :is(strong,b,.cm-strong):not(.markdown-embed *){font-weight:var(--paraflow-strong-weight,var(--paraflow-default-strong-weight,var(--bold-weight,700)))}
${live} .cm-cursor,${source} .cm-cursor{border-left-color:var(--paraflow-content-color,var(--text-normal))}
${live} .cm-content,${source} .cm-content{caret-color:var(--paraflow-content-color,var(--text-normal))}
${live} .metadata-container,${reading} .metadata-container{
 --metadata-label-font:var(--paraflow-metadata-font,var(--font-monospace));
 --metadata-input-font:var(--metadata-label-font);
 font-size:var(--paraflow-metadata-size,var(--paraflow-host-size));
 ${overrides.metadataLayout === 'native' ? '' : 'box-sizing:border-box;width:100%;max-width:var(--paraflow-text-width);margin-inline:auto;'}
 ${overrides.metadataPadding === undefined ? '' : `padding-inline:${overrides.metadataPadding}px;`}
 margin-block-end:${metadataGap ?? -6}px;
}
${semanticBlockRhythmCss(live)}
${listSiblingRhythmCss(live)}
${readingBlockRhythmCss(reading)}
${live} :is(.metadata-property-key,.metadata-property-value,.metadata-property-key-input,.metadata-input-longtext),
${reading} :is(.metadata-property-key,.metadata-property-value,.metadata-property-key-input,.metadata-input-longtext){
 font-family:var(--metadata-label-font);font-size:inherit;
 font-weight:var(--paraflow-metadata-weight,400);
}
${live} .metadata-property-value :is(input,textarea,.multi-select-pill-content):not([type="checkbox"]),
${reading} .metadata-property-value :is(input,textarea,.multi-select-pill-content):not([type="checkbox"]){
 font-family:inherit;font-size:inherit;font-weight:inherit;line-height:normal;
}
${live} .metadata-property,${reading} .metadata-property{align-items:center}
${live} .HyperMD-codeblock:not(:is(.paraflow-code-draft,.paraflow-rendered-source-line))${exclude}{
 color:var(--paraflow-block-code-color,var(--code-normal));
 font-family:var(--paraflow-block-code-font,var(--font-monospace));
 font-size:var(--paraflow-block-code-size,.9em);
 line-height:var(--paraflow-block-code-line-height,var(--code-line-height,1.6));
}
${live} .HyperMD-codeblock:not(:is(.paraflow-code-draft,.paraflow-rendered-source-line,.paraflow-callout-line))${exclude}{
 background:var(--paraflow-block-code-background,var(--code-background));
 border-left:var(--paraflow-block-code-border,1px solid var(--paraflow-border-color,var(--background-modifier-border)));border-right:var(--paraflow-block-code-border,1px solid var(--paraflow-border-color,var(--background-modifier-border)));
 border-top:0;border-bottom:0;border-radius:0;
}
${live} .HyperMD-codeblock-begin:not(:is(.paraflow-code-line,.paraflow-code-draft))${exclude}{border-top:var(--paraflow-block-code-border,1px solid var(--paraflow-border-color,var(--background-modifier-border)));border-radius:var(--paraflow-block-code-radius,3px) var(--paraflow-block-code-radius,3px) 0 0}
${live} .HyperMD-codeblock-end:not(:is(.paraflow-code-line,.paraflow-code-draft))${exclude}{border-bottom:var(--paraflow-block-code-border,1px solid var(--paraflow-border-color,var(--background-modifier-border)));border-radius:0 0 var(--paraflow-block-code-radius,3px) var(--paraflow-block-code-radius,3px)}
${reading} pre${exclude}{
 background:var(--paraflow-block-code-background,var(--code-background));color:var(--paraflow-block-code-color,var(--code-normal));
 font-family:var(--paraflow-block-code-font,var(--font-monospace));font-size:var(--paraflow-block-code-size,.9em);
 line-height:var(--paraflow-block-code-line-height,var(--code-line-height,1.6));
}
${reading} pre code${exclude}{font:inherit;color:inherit;background:transparent;border:0;padding:0}
${reading} :not(pre)>code${exclude},${live} .cm-inline-code:not(:is(.paraflow-inline-owner--inline-code *, .paraflow-inline-source-active *, .paraflow-literal-inline-marker *)):not(:where(.paraflow-literal-inline-marker,.paraflow-inline-source-active,.paraflow-inline-source-active *,.paraflow-code-line *,.paraflow-rendered-source-line *))${exclude}{
 color:var(--paraflow-inline-code-color,var(--code-normal));
 background:var(--paraflow-inline-code-background,var(--code-background));
 font-family:var(--paraflow-inline-code-font,var(--font-monospace));font-size:var(--paraflow-inline-code-size,.9em);
 border:var(--paraflow-inline-code-border,1px solid var(--paraflow-border-color,var(--background-modifier-border)));
 border-radius:var(--paraflow-inline-code-radius,3px);padding:var(--paraflow-inline-code-padding, var(--paraflow-inline-code-padding-top, 0) var(--paraflow-inline-code-padding-right, .2em) var(--paraflow-inline-code-padding-bottom, 0) var(--paraflow-inline-code-padding-left, .2em));
}
`, 24);
}

/** Local overrides use content selectors (h1, .cm-header-1, etc.). */
export function scopeOverrides(source: string, id: string): string {
	validateThemeId(id);
	const cacheKey = `${id}\0${source}`;
	const cached = lruGet(scopedOverridesCache, cacheKey);
	if (cached !== undefined) return cached;
	const roots = [`body[data-paraflow-theme="${id}"] .markdown-reading-view`,
		`body[data-paraflow-theme="${id}"] .markdown-source-view.mod-cm6.is-live-preview:not(.cm-table-widget *)`];
	const ast = css.parse(source, { parseCustomProperty: true, onParseError(error) { throw error; } });
	css.walk(ast, (node) => {
		if (node.type === 'Atrule' && !['media', 'supports'].includes(node.name.toLowerCase())) {
			throw new Error(`Unsupported override at-rule: @${node.name}`);
		}
		if (node.type !== 'Rule' || node.prelude.type !== 'SelectorList') return;
		const branches: string[] = [];
		for (const selector of node.prelude.children) {
			const text = css.generate(selector);
			if (/^(?:html|body|:root|#write)$/u.test(text)) branches.push(...roots);
			else {
				const children = selector.type === 'Selector' ? selector.children.toArray() : [];
				const pseudo = children.findIndex(child => child.type === 'PseudoElementSelector');
				const prefix = pseudo < 0 ? text : children.slice(0, pseudo).map(child => css.generate(child)).join('');
				const suffix = pseudo < 0 ? '' : children.slice(pseudo).map(child => css.generate(child)).join('');
				branches.push(...roots.map(root => `${root} ${prefix}:not(.callout):not(.callout *):not(.markdown-embed):not(.markdown-embed *)${suffix}`));
			}
		}
		node.prelude = css.parse(branches.join(','), { context: 'selectorList' }) as css.SelectorList;
	});
	return lruSet(scopedOverridesCache, cacheKey, css.generate(ast), 32);
}
