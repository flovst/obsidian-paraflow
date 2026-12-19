declare module 'css-tree/parser' {
	const parse: typeof import('css-tree').parse;
	export default parse;
}

declare module 'css-tree/generator' {
	const generate: typeof import('css-tree').generate;
	export default generate;
}

declare module 'css-tree/walker' {
	const walk: typeof import('css-tree').walk;
	export default walk;
}

declare module 'css-tree/utils' {
	export class List<TData> extends (null as unknown as typeof import('css-tree').List)<TData> {}
	export const clone: typeof import('css-tree').clone;
	export const ident: {
		decode(value: string): string;
		encode(value: string): string;
	};
}

declare module 'css-tree/tokenizer' {
	export const tokenTypes: Record<string, number>;
	export function tokenize(source: string, onToken: (type: number, start: number, end: number) => void): void;
}
