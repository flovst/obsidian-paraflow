import type { CssNode } from 'css-tree';

export function isLineWidthNode(node: CssNode): boolean;
export function isColorNode(node: CssNode): boolean;
export function normalizeNamedColors(property: string, value: CssNode): void;
export function normalizeTyporaForegroundToken(property: string, value: CssNode): void;
