import walk from 'css-tree/walker';

// Named colors present in bundled themes and MathJax's generated SVG stylesheet.
const palette = new Map([
	['black', '000'], ['white', 'fff'], ['blue', '00f'], ['red', 'f00'], ['yellow', 'ff0'],
]);

// Typora UI foreground tokens have color semantics in imported packages.
const typoraForegroundTokens = new Set(['--active-file-text-color', '--select-text-font-color', '--item-hover-text-color']);

const cssNamedColors = new Set((
	'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen ' +
	'transparent currentcolor canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext ' +
	'activeborder activecaption appworkspace background buttonhighlight buttonshadow captiontext inactiveborder inactivecaption inactivecaptiontext infobackground infotext menu menutext scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow window windowframe windowtext'
).split(' '));

const colorFunctions = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark']);
const gradientPattern = /^(?:-(?:webkit|moz|o)-)?(?:repeating-)?(?:linear|radial|conic)-gradient$/iu;
const lengthUnits = new Set('px em rem ex ch vw vh vmin vmax cm mm in pt pc q lh rlh cap ic svw svh lvw lvh dvw dvh svmin svmax lvmin lvmax dvmin dvmax vi vb svi svb lvi lvb dvi dvb cqw cqh cqi cqb cqmin cqmax'.split(' '));
const lineStyles = new Set('none hidden dotted dashed solid double groove ridge inset outset'.split(' '));
const lineWidthKeywords = new Set(['thin', 'medium', 'thick']);

const singleColorProperties = new Set([
	'color', 'background-color', 'caret-color', 'outline-color', 'text-decoration-color', 'column-rule-color',
	'accent-color', 'text-emphasis-color', 'flood-color', 'lighting-color', 'stop-color',
	'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
	'border-block-start-color', 'border-block-end-color', 'border-inline-start-color', 'border-inline-end-color',
]);
const multiColorProperties = new Set(['border-color', 'border-block-color', 'border-inline-color']);
const lineShorthandProperties = new Set([
	'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
	'border-block', 'border-block-start', 'border-block-end',
	'border-inline', 'border-inline-start', 'border-inline-end',
	'column-rule', 'outline',
]);
const backgroundKeywords = new Set('none repeat repeat-x repeat-y no-repeat space round scroll fixed local left center right top bottom border-box padding-box content-box text auto contain cover'.split(' '));
const cssWideKeywords = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

/** @param {import('css-tree').CssNode} node */
function containsVar(node) {
	let found = false;
	walk(node, child => {
		if (child.type === 'Function' && child.name.toLowerCase() === 'var') found = true;
	});
	return found;
}

/**
 * @param {import('css-tree').CssNode} node
 * @param {boolean} [allowNegative]
 */
function isLengthNode(node, allowNegative = true) {
	if (node.type === 'Number') return Number(node.value) === 0;
	if (node.type === 'Dimension') return lengthUnits.has(node.unit.toLowerCase()) && (allowNegative || Number(node.value) >= 0);
	if (node.type === 'Function') return ['calc', 'min', 'max', 'clamp'].includes(node.name.toLowerCase()) && !containsVar(node);
	return false;
}

/** @param {import('css-tree').CssNode} node */
export function isLineWidthNode(node) {
	if (node.type === 'Identifier') return lineWidthKeywords.has(node.name.toLowerCase());
	return isLengthNode(node, false);
}

/** @param {import('css-tree').CssNode} node */
export function isColorNode(node) {
	if (node.type === 'Hash') return /^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/iu.test(node.value);
	if (node.type === 'Identifier') return cssNamedColors.has(node.name.toLowerCase());
	if (node.type === 'Function') return colorFunctions.has(node.name.toLowerCase()) && !containsVar(node);
	return false;
}

/** @param {import('css-tree').CssNode[]} children */
function splitByComma(children) {
	/** @type {import('css-tree').CssNode[][]} */
	const groups = [[]];
	for (const child of children) {
		if (child.type === 'Operator' && child.value === ',') groups.push([]);
		else groups[groups.length - 1]?.push(child);
	}
	return groups;
}

/**
 * @param {string} property
 * @param {import('css-tree').CssNode} value
 * @returns {import('css-tree').CssNode[]}
 */
function collectColorTargets(property, value) {
	if (value.type !== 'Value') return [];
	const prop = property.toLowerCase();
	const items = value.children.toArray();
	if (!items.length) return [];
	const first = items[0];
	if (items.length === 1 && first?.type === 'Identifier' && cssWideKeywords.has(first.name.toLowerCase())) return [];

	if (singleColorProperties.has(prop)) {
		return items.length === 1 && first && isColorNode(first) ? [first] : [];
	}
	if (prop === 'scrollbar-color') {
		return items.length === 2 && items.every(isColorNode) ? items : [];
	}
	if (multiColorProperties.has(prop)) {
		return items.length >= 1 && items.length <= 4 && items.every(isColorNode) ? items : [];
	}
	if (prop === 'fill' || prop === 'stroke') {
		const second = items[1];
		if (items.length === 1 && first && isColorNode(first)) return [first];
		if (items.length === 2 && first?.type === 'Url' && second && isColorNode(second)) return [second];
		return [];
	}
	if (lineShorthandProperties.has(prop)) {
		if (items.length > 3) return [];
		let hasWidth = false;
		let hasStyle = false;
		/** @type {import('css-tree').CssNode | null} */
		let colorNode = null;
		for (const item of items) {
			if (!hasWidth && isLineWidthNode(item)) { hasWidth = true; continue; }
			const styleName = item.type === 'Identifier' ? item.name.toLowerCase() : '';
			if (!hasStyle && (lineStyles.has(styleName) || (prop === 'outline' && styleName === 'auto'))) { hasStyle = true; continue; }
			if (!colorNode && isColorNode(item)) { colorNode = item; continue; }
			return [];
		}
		return colorNode ? [colorNode] : [];
	}
	if (prop === 'text-decoration') {
		const lines = new Set(['none', 'underline', 'overline', 'line-through', 'blink']);
		const styles = new Set(['solid', 'double', 'dotted', 'dashed', 'wavy']);
		let hasStyle = false;
		let hasThickness = false;
		/** @type {import('css-tree').CssNode | null} */
		let colorNode = null;
		for (const item of items) {
			const id = item.type === 'Identifier' ? item.name.toLowerCase() : '';
			if (id && lines.has(id)) continue;
			if (!hasStyle && id && styles.has(id)) { hasStyle = true; continue; }
			if (!hasThickness && (id === 'auto' || id === 'from-font' || isLengthNode(item) || item.type === 'Percentage')) { hasThickness = true; continue; }
			if (!colorNode && isColorNode(item)) { colorNode = item; continue; }
			return [];
		}
		return colorNode ? [colorNode] : [];
	}
	if (prop === 'box-shadow' || prop === 'text-shadow') {
		if (items.length === 1 && first?.type === 'Identifier' && first.name.toLowerCase() === 'none') return [];
		/** @type {import('css-tree').CssNode[]} */
		const targets = [];
		for (const layer of splitByComma(items)) {
			if (!layer.length) return [];
			let lengths = 0;
			let inset = false;
			/** @type {import('css-tree').CssNode | null} */
			let colorNode = null;
			for (const item of layer) {
				if (prop === 'box-shadow' && !inset && item.type === 'Identifier' && item.name.toLowerCase() === 'inset') { inset = true; continue; }
				if (lengths < (prop === 'box-shadow' ? 4 : 3) && isLengthNode(item)) { lengths++; continue; }
				if (!colorNode && isColorNode(item)) { colorNode = item; continue; }
				return [];
			}
			if (lengths < 2) return [];
			if (colorNode) targets.push(colorNode);
		}
		return targets;
	}
	if (prop === 'background' || prop === 'background-image') {
		const layers = splitByComma(items);
		/** @type {import('css-tree').CssNode[]} */
		const targets = [];
		for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
			const layer = layers[layerIndex] ?? [];
			if (!layer.length) return [];
			const isFinal = layerIndex === layers.length - 1;
			/** @type {import('css-tree').CssNode | null} */
			let layerColor = null;
			for (const item of layer) {
				if (item.type === 'Function' && gradientPattern.test(item.name)) {
					targets.push(item);
					continue;
				}
				if (prop === 'background-image') {
					if (item.type === 'Url' || (item.type === 'Identifier' && item.name.toLowerCase() === 'none')) continue;
					return [];
				}
				if (item.type === 'Url' || item.type === 'Percentage' || isLengthNode(item) || (item.type === 'Operator' && item.value === '/')) continue;
				if (item.type === 'Identifier' && backgroundKeywords.has(item.name.toLowerCase())) continue;
				if (isFinal && !layerColor && isColorNode(item)) { layerColor = item; continue; }
				return [];
			}
			if (layerColor) targets.push(layerColor);
		}
		return targets;
	}
	return [];
}

/** @param {import('css-tree').CssNode} target */
function replacePaletteInTarget(target) {
	if (target.type === 'Identifier') {
		const hex = palette.get(target.name.toLowerCase());
		if (hex) {
			const mutable = /** @type {{ type: string; value?: string; name?: string }} */ (target);
			mutable.type = 'Hash';
			mutable.value = hex;
			delete mutable.name;
		}
		return;
	}
	if (target.type === 'Function') {
		const fn = target.name.toLowerCase();
		if (fn === 'var' || fn === 'url') return;
		if (gradientPattern.test(fn) || fn === 'color-mix' || fn === 'light-dark') {
			for (const child of target.children) {
				if (child.type === 'Identifier' && isColorNode(child)) replacePaletteInTarget(child);
				else if (child.type === 'Function') replacePaletteInTarget(child);
			}
		}
	}
}

/** @param {string} property @param {import('css-tree').CssNode} value */
export function normalizeTyporaForegroundToken(property, value) {
	if (typoraForegroundTokens.has(property)) normalizeNamedColors('color', value);
}

/**
 * Canonicalize proven color tokens; custom properties retain their untyped token stream.
 * @param {string} property
 * @param {import('css-tree').CssNode} value
 */
export function normalizeNamedColors(property, value) {
	if (property.startsWith('--') || value.type !== 'Value') return;
	let hasCandidate = false;
	walk(value, node => {
		if (node.type === 'Identifier' && palette.has(node.name.toLowerCase())) hasCandidate = true;
	});
	if (!hasCandidate) return;
	for (const target of collectColorTargets(property, value)) replacePaletteInTarget(target);
}
