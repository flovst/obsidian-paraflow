import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { deflateSync } from 'fflate';

let base91Alphabet = '';
for (let code = 33; code <= 126; code++) {
	if (code !== 34 && code !== 39 && code !== 92) base91Alphabet += String.fromCharCode(code);
}

/**
 * Encode binary bytes into quote-free printable ASCII with ~22.5% overhead (vs 33.3% Base64).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeBase91(bytes) {
	let bitBuffer = 0;
	let bitCount = 0;
	let output = '';
	for (let index = 0; index < bytes.length; index++) {
		bitBuffer |= (bytes[index] ?? 0) << bitCount;
		bitCount += 8;
		if (bitCount > 13) {
			let value = bitBuffer & 8191;
			if (value > 88) { bitBuffer >>= 13; bitCount -= 13; }
			else { value = bitBuffer & 16383; bitBuffer >>= 14; bitCount -= 14; }
			output += base91Alphabet[value % 91] + base91Alphabet[(value / 91) | 0];
		}
	}
	if (bitCount > 0) {
		output += base91Alphabet[bitBuffer % 91];
		if (bitCount > 7 || bitBuffer > 90) output += base91Alphabet[(bitBuffer / 91) | 0];
	}
	return output;
}

/**
 * Keep text identical across Windows checkouts and Linux release builds.
 * @param {string} path
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
export function themeRuntimeBytes(path, bytes) {
	return !/(^|\/)assets\//u.test(path) && /\.(?:css|json|md|txt)$/iu.test(path)
		? Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n')) : bytes;
}

/**
 * Group like files together so a single 32 KiB DEFLATE window exploits cross-theme redundancy.
 * @param {string} path
 * @returns {number}
 */
function compressionOrder(path) {
	if (path.endsWith('theme.css')) return 0;
	if (path.endsWith('overrides.css')) return 1;
	if (path.endsWith('conversion-report.json')) return 2;
	if (path.endsWith('theme.json')) return 3;
	return 4;
}

/**
 * Bundle runtime files once per entry, including package-shared assets.
 * When `compress` is true, packs all theme text files into one solid DEFLATE stream
 * and appends already-compressed WOFF/WOFF2 binaries without double-compression.
 * @param {string} [root]
 * @param {boolean} [compress]
 */
export function loadThemeBundles(root = '.', compress = false) {
	/** @type {Array<{ directory: string; themeIds: string[] }>} */
	const catalogue = JSON.parse(readFileSync(join(root, 'themes/bundled.json'), 'utf8'));
	const rawEntries = catalogue.map(entry => {
		if (!/^[a-z0-9-]+$/u.test(entry.directory)) throw new Error('Invalid bundled theme directory');
		const directory = join(root, 'themes', entry.directory);
		/** @type {Array<[string, Buffer]>} */
		const rawFiles = [];
		/** @param {string} [relative] */
		function visit(relative = '') {
			for (const item of readdirSync(join(directory, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
				if (relative === '' && item.name === 'source') continue;
				const path = relative + item.name;
				if (item.isDirectory()) visit(path + '/');
				else if (item.isFile()) rawFiles.push([path, themeRuntimeBytes(path, readFileSync(join(directory, path)))]);
				else throw new Error(`Unsupported theme resource: ${path}`);
			}
		}
		visit();
		/** @type {{ id: string; type?: string; themes?: string[] }} */
		const manifest = JSON.parse(readFileSync(join(directory, 'theme.json'), 'utf8'));
		const themes = manifest.type === 'package' && Array.isArray(manifest.themes)
			? manifest.themes.map(child => JSON.parse(readFileSync(join(directory, child, 'theme.json'), 'utf8'))) : [manifest];
		if (JSON.stringify(themes.map(theme => theme.id)) !== JSON.stringify(entry.themeIds)) {
			throw new Error(`Bundled theme IDs differ: ${entry.directory}`);
		}
		/** @type {Array<[string, string]>} */
		const files = rawFiles.map(([path, bytes]) => [path, bytes.toString('base64')]);
		// Installation revisions identify the original files, independent of packaging.
		const revision = createHash('sha256').update(JSON.stringify(files)).digest('hex');
		return { manifest, themes, rawFiles, files, revision };
	});
	if (!compress) {
		return rawEntries.map(({ manifest, themes, files, revision }) => ({
			manifest, themes, files, revision, compressed: false,
		}));
	}
	/** @type {Array<{ bundleIndex: number; path: string; bytes: Buffer }>} */
	const compressible = [];
	/** @type {Array<{ bundleIndex: number; path: string; bytes: Buffer }>} */
	const precompressed = [];
	rawEntries.forEach((entry, bundleIndex) => {
		for (const [path, bytes] of entry.rawFiles) {
			if (/\.woff2?$/iu.test(path)) precompressed.push({ bundleIndex, path, bytes });
			else compressible.push({ bundleIndex, path, bytes });
		}
	});
	compressible.sort((a, b) => compressionOrder(a.path) - compressionOrder(b.path) || a.path.localeCompare(b.path));
	/** @type {Array<Map<string, [number, number]>>} */
	const sliceMaps = rawEntries.map(() => new Map());
	let offset = 0;
	for (const item of compressible) {
		sliceMaps[item.bundleIndex]?.set(item.path, [offset, item.bytes.length]);
		offset += item.bytes.length;
	}
	const uncompressedLength = offset;
	for (const item of precompressed) {
		sliceMaps[item.bundleIndex]?.set(item.path, [offset, item.bytes.length]);
		offset += item.bytes.length;
	}
	const deflatedText = Buffer.from(deflateSync(Buffer.concat(compressible.map(item => item.bytes)), { level: 9 }));
	const archivePayload = Buffer.concat([deflatedText, ...precompressed.map(item => item.bytes)]);
	const archive = encodeBase91(archivePayload);
	return rawEntries.map(({ manifest, themes, rawFiles, revision }, index) => {
		const map = sliceMaps[index];
		/** @type {Array<[string, number, number]>} */
		const slices = rawFiles.map(([path]) => {
			const range = map?.get(path);
			if (!range) throw new Error(`Missing solid archive slice: ${path}`);
			return [path, range[0], range[1]];
		});
		return {
			manifest,
			themes,
			files: /** @type {Array<[string, string]>} */ ([]),
			slices,
			revision,
			compressed: true,
			...(index === 0 ? { archive, deflated: deflatedText.length, uncompressed: uncompressedLength } : {}),
		};
	});
}

/** @type {Record<string, number[]>} */
const SVG_CMD_AXES = { M: [1, 2], L: [1, 2], Q: [1, 2, 1, 2], T: [1, 2], C: [1, 2, 1, 2, 1, 2], S: [1, 2, 1, 2], H: [1], V: [2], Z: [] };

/**
 * @param {number[]} out
 * @param {number} value
 */
function pushSignedVarint(out, value) {
	let zigzag = (value << 1) ^ (value >> 31);
	while (zigzag >= 128) {
		out.push((zigzag & 127) | 128);
		zigzag >>>= 7;
	}
	out.push(zigzag);
}

/**
 * Optional esbuild plugin that packs MathJax's 1.06 MB TeX SVG glyph tables into a lazy
 * 291 KB delta-varint + DEFLATE archive hydrated on the first formula render.
 * @returns {import('esbuild').Plugin}
 */
export function mathJaxFontPlugin() {
	let cachedModule = '';
	return {
		name: 'mathjax-lazy-font',
		setup(build) {
			build.onLoad({ filter: /mathjax-full[\\/]js[\\/]output[\\/]svg[\\/]fonts[\\/]tex\.js$/ }, (args) => {
				if (!cachedModule) {
					const require = createRequire(import.meta.url);
					/** @type {{ TeXFont: { defaultChars: Record<string, Record<string, unknown[]>>; defaultDelimiters: unknown; variantCacheIds: Record<string, string> } }} */
					const { TeXFont } = require(args.path);
					/** @type {Map<string, number>} */
					const uniquePaths = new Map();
					/** @type {number[]} */
					const cmdStream = [];
					/** @type {number[]} */
					const coordStream = [];
					for (const table of Object.values(TeXFont.defaultChars)) {
						for (const entry of Object.values(table)) {
							const opts = /** @type {{ p?: string } | undefined} */ (entry[3]);
							const path = opts?.p;
							if (!path || uniquePaths.has(path)) continue;
							uniquePaths.set(path, uniquePaths.size);
							const tokens = path.match(/[A-Za-z]|-?\d+/gu) ?? [];
							let x = 0;
							let y = 0;
							let index = 0;
							let mode = 'M';
							let first = true;
							while (index < tokens.length) {
								const token = tokens[index] ?? '';
								if (/[A-Za-z]/u.test(token)) {
									mode = token;
									cmdStream.push(mode.charCodeAt(0));
									index++;
									first = false;
									if (mode === 'Z') continue;
								} else if (first) {
									cmdStream.push(1);
									first = false;
								} else {
									cmdStream.push(32);
								}
								for (const axis of SVG_CMD_AXES[mode] ?? []) {
									const coord = Number.parseInt(tokens[index++] ?? '0', 10);
									if (axis === 1) { pushSignedVarint(coordStream, coord - x); x = coord; }
									else { pushSignedVarint(coordStream, coord - y); y = coord; }
								}
							}
							cmdStream.push(0);
						}
					}
					/** @type {Record<string, Record<string, unknown[]>>} */
					const metaVariants = {};
					for (const [variant, table] of Object.entries(TeXFont.defaultChars)) {
						/** @type {Record<string, unknown[]>} */
						const compactTable = {};
						for (const [cp, entry] of Object.entries(table)) {
							const opts = /** @type {Record<string, unknown> | undefined} */ (entry[3]);
							if (opts && typeof opts.p === 'string' && opts.p.length > 0) {
								const { p, ...rest } = opts;
								const pathId = uniquePaths.get(p);
								compactTable[cp] = Object.keys(rest).length > 0
									? [entry[0], entry[1], entry[2], pathId, rest]
									: [entry[0], entry[1], entry[2], pathId];
							} else {
								compactTable[cp] = entry;
							}
						}
						metaVariants[variant] = compactTable;
					}
					const metaBytes = Buffer.from(JSON.stringify({
						v: metaVariants,
						d: TeXFont.defaultDelimiters,
						c: TeXFont.variantCacheIds,
					}));
					const cmdBytes = Buffer.from(cmdStream);
					const coordBytes = Buffer.from(coordStream);
					const header = Buffer.alloc(12);
					header.writeUInt32LE(metaBytes.length, 0);
					header.writeUInt32LE(cmdBytes.length, 4);
					header.writeUInt32LE(uniquePaths.size, 8);
					const compressed = deflateSync(Buffer.concat([header, metaBytes, cmdBytes, coordBytes]), { level: 9 });
					const encoded = encodeBase91(compressed);
					cachedModule = `import { SVGFontData } from "../FontData.js";
import { CommonTeXFontMixin } from "../../common/fonts/tex.js";
import { inflateSync, strFromU8 } from "fflate";
var ARCHIVE = ${JSON.stringify(encoded)};
var AXES = { 77:[1,2], 76:[1,2], 81:[1,2,1,2], 84:[1,2], 67:[1,2,1,2,1,2], 83:[1,2,1,2], 72:[1], 86:[2], 90:[] };
var Base = CommonTeXFontMixin(SVGFontData);
var hydrated = false;
function hydrate() {
	if (hydrated) return;
	hydrated = true;
	var alpha = ${JSON.stringify(base91Alphabet)};
	var dec = new Int16Array(128).fill(-1);
	for (var i = 0; i < 91; i++) dec[alpha.charCodeAt(i)] = i;
	var v = -1, b = 0, n = 0, pos = 0;
	var raw = new Uint8Array(Math.ceil(ARCHIVE.length * 14 / 16) + 4);
	for (var i = 0; i < ARCHIVE.length; i++) {
		var c = dec[ARCHIVE.charCodeAt(i)];
		if (c < 0) continue;
		if (v < 0) v = c;
		else {
			v += c * 91; b |= v << n;
			n += (v & 8191) > 88 ? 13 : 14;
			do { raw[pos++] = b & 255; b >>= 8; n -= 8; } while (n > 7);
			v = -1;
		}
	}
	if (v >= 0) raw[pos++] = (b | (v << n)) & 255;
	var buf = inflateSync(raw.subarray(0, pos));
	ARCHIVE = "";
	var view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	var metaLen = view.getUint32(0, true);
	var cmdLen = view.getUint32(4, true);
	var pathCount = view.getUint32(8, true);
	var meta = JSON.parse(strFromU8(buf.subarray(12, 12 + metaLen)));
	var cmdPos = 12 + metaLen;
	var coordPos = cmdPos + cmdLen;
	var paths = new Array(pathCount);
	for (var p = 0; p < pathCount; p++) {
		var x = 0, y = 0, mode = 77, out = "";
		while (true) {
			var cmd = buf[cmdPos++];
			if (cmd === 0) break;
			if (cmd === 1) { mode = 77; }
			else if (cmd === 32) { out += " "; }
			else { mode = cmd; out += String.fromCharCode(cmd); if (cmd === 90) continue; }
			var axes = AXES[mode];
			for (var a = 0; a < axes.length; a++) {
				var shift = 0, zz = 0, byte;
				do { byte = buf[coordPos++]; zz |= (byte & 127) << shift; shift += 7; } while (byte & 128);
				var delta = (zz >>> 1) ^ -(zz & 1);
				if (a > 0) out += " ";
				if (axes[a] === 1) { x += delta; out += x; } else { y += delta; out += y; }
			}
		}
		paths[p] = out;
	}
	for (var variant in meta.v) {
		var table = meta.v[variant];
		for (var cp in table) {
			var e = table[cp];
			if (typeof e[3] === "number") {
				var o = e[4] ? Object.assign({}, e[4], { p: paths[e[3]] }) : { p: paths[e[3]] };
				table[cp] = [e[0], e[1], e[2], o];
			}
		}
	}
	TeXFont.defaultDelimiters = meta.d;
	TeXFont.defaultChars = meta.v;
	TeXFont.variantCacheIds = meta.c;
}
export class TeXFont extends Base {
	constructor(options = null) {
		hydrate();
		super(options);
		var CLASS = this.constructor;
		for (var variant of Object.keys(CLASS.variantCacheIds)) {
			this.variant[variant].cacheID = "TEX-" + CLASS.variantCacheIds[variant];
		}
	}
}
TeXFont.defaultDelimiters = {};
TeXFont.defaultChars = {};
TeXFont.variantCacheIds = {};
`;
				}
				return { contents: cachedModule, loader: 'js' };
			});
		},
	};
}

/**
 * Omit css-tree's unused SourceMapGenerator hook so esbuild tree-shakes `source-map-js` (~12.7 KB).
 * @returns {import('esbuild').Plugin}
 */
export function cssTreeLeanPlugin() {
	return {
		name: 'csstree-lean',
		setup(build) {
			build.onLoad({ filter: /css-tree[\\/]lib[\\/]generator[\\/]sourceMap\.js$/ }, () => ({
				contents: 'export function generateSourceMap(handlers) { return handlers; }\n',
				loader: 'js',
			}));
		},
	};
}
