const listOwner = '.markdown-source-view.mod-cm6.is-live-preview > .cm-editor:is(.paraflow-structured-list-active,.paraflow-callout-active)';
const item = ':is(.HyperMD-list-line,.paraflow-list-owned-line):not(.paraflow-list-owned-blank-line)';

/** Source body and containers consume the same list row geometry. */
export const LIST_RHYTHM_CSS = `
${listOwner}{--paraflow-live-list-content-offset:.75em}
${listOwner} .cm-content[contenteditable] .cm-line.HyperMD-list-line-nobullet.paraflow-body-paragraph{padding-block:0}
${listOwner} .paraflow-list-continuation-line{padding-block:0}
${listOwner} .cm-line.paraflow-list-owned-line.paraflow-list-continuation-line{padding-block-start:0}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content > .cm-line.paraflow-list-compact-edge:is(.paraflow-paragraph-gap-head,.paraflow-list-blank-gap-head){
 --paraflow-semantic-gap-height:calc(2 * var(--paraflow-list-row-padding,.3em));
 --paraflow-block-gap:var(--paraflow-semantic-gap-height);
}
${listOwner} .cm-line.paraflow-list-owned-line.paraflow-list-continuation-line.paraflow-list-pending-marker,
${listOwner} .cm-line.paraflow-list-compact-edge + .cm-line.paraflow-list-owned-line.paraflow-list-continuation-line{padding-block-start:calc(2 * var(--paraflow-list-row-padding,.3em))}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content > .cm-line.paraflow-list-compact-edge + .paraflow-block-boundary-gap{--paraflow-semantic-gap-height:calc(2 * var(--paraflow-list-row-padding,.3em))}
${listOwner} .paraflow-list-body-separator:not(.paraflow-list-paragraph-separator) + .cm-line.paraflow-list-empty-body-line.paraflow-list-continuation-line{padding-block-start:var(--paraflow-list-row-padding,.3em)}
${listOwner} ${item}[data-paraflow-list-rhythm~="continuation-before"][data-paraflow-list-rhythm]{padding-block-end:0}
${listOwner} .paraflow-list-continuation-line[data-paraflow-list-rhythm~="continuation-end"][data-paraflow-list-rhythm]{
 padding-block-end:var(--paraflow-list-row-padding,.25em);
}
${listOwner} ${item} + .paraflow-list-owned-blank-line[data-paraflow-list-rhythm~="blank-between"][data-paraflow-list-rhythm]{
 min-height:calc(2 * var(--paraflow-list-row-padding,.25em));
 line-height:calc(2 * var(--paraflow-list-row-padding,.25em));
}
${listOwner} ${item}[data-paraflow-list-rhythm~="blank-before"][data-paraflow-list-rhythm][data-paraflow-list-rhythm]{padding-block-end:0}
${listOwner} ${item} + .paraflow-list-owned-blank-line + ${item}{padding-block-start:0}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content[contenteditable] > .cm-line.paraflow-list-owned-line.paraflow-list-exit-body{
 line-height:var(--paraflow-list-line-height,var(--paraflow-line-height));
 padding-block:var(--paraflow-list-row-padding,.3em);
}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content[contenteditable] > .cm-line.paraflow-list-owned-line.paraflow-list-exit-body.paraflow-list-exit-gap-before{padding-block-start:0}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content[contenteditable] > .cm-line.paraflow-list-owned-line.paraflow-list-exit-body:is(.paraflow-list-exit-gap-after,[data-paraflow-list-rhythm~="base-gap-before"]){padding-block-end:0}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content[contenteditable] > .cm-line:is([data-paraflow-list-rhythm~="exit-separator"],.paraflow-list-exit-body + .paraflow-list-owned-blank-line.paraflow-list-blank-folded){
 height:0;min-height:0;line-height:0;
}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content[contenteditable] > .cm-line.paraflow-list-marker-line[data-paraflow-list-rhythm~="exit-before"]{
 padding-block-end:var(--paraflow-list-row-padding,.3em);
}
${listOwner} .cm-scroller > .cm-sizer > .cm-contentContainer > .cm-content[contenteditable] > .paraflow-list-exit-body + .paraflow-list-blank-folded + .paraflow-list-marker-line{
 padding-block-start:var(--paraflow-list-row-padding,.3em);
}
`;
