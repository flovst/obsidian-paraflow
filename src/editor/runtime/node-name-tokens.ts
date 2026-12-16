const names = new Map<string, readonly string[]>();

/** HyperMD joins token classes with spaces or underscores. Bound dynamic host names. */
export function nodeNameTokens(name: string): readonly string[] {
	const known = names.get(name);
	if (known) return known;
	const tokens = name.split(/[\s_]+/u);
	if (names.size >= 1024) names.clear();
	names.set(name, tokens);
	return tokens;
}
