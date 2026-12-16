import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';

export const MATH_SOURCE_PALETTES = {
	'one-light': 'One Light 精简（A）',
	solarized: 'Solarized 青绿（B）',
	'light-plus': 'Light+ 清晰蓝（C）',
	obsidian: '跟随 Obsidian 主题色',
	typora: 'Typora',
} as const;

export type MathSourcePalette = keyof typeof MATH_SOURCE_PALETTES;
export function isMathSourcePalette(value: unknown): value is MathSourcePalette {
	return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MATH_SOURCE_PALETTES, value);
}

// Resolve the foreground on the editor surface, including fixed-scheme themes.
// Dark text colors follow One Dark, Solarized base0, Dark+ and Typora Night.
const palettes: Record<MathSourcePalette, readonly [body: string, command: string, punctuation: string]> = {
	'one-light': ['light-dark(#383a42, #abb2bf)', '#4078f2', '#777c88'],
	solarized: ['light-dark(#657b83, #839496)', '#2aa198', '#839496'],
	'light-plus': ['light-dark(#000000, #d4d4d4)', '#0000ff', '#777777'],
	obsidian: ['var(--text-normal)', 'var(--text-accent)', 'var(--text-muted)'],
	typora: ['light-dark(#333333, #b8bfc6)', '#117700', '#999999'],
};

export function mathSourcePaletteExtension(palette: MathSourcePalette): Extension {
	const [body, command, punctuation] = palettes[palette];
	return EditorView.theme({ '&': {
		'--paraflow-math-body-color': body,
		'--paraflow-math-command-color': command,
		'--paraflow-math-punctuation-color': punctuation,
		'--paraflow-math-number-color': body,
	} });
}
