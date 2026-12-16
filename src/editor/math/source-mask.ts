export function maskMathSource(source: string, masks: readonly { readonly from: number; readonly to: number }[], fill: 'x' | ' ' = 'x'): string {
	let result = '', from = 0;
	for (const mask of masks) {
		const body = source.slice(mask.from, mask.to);
		result += source.slice(from, mask.from);
		if (!/[\r\n]/u.test(body)) result += fill.repeat(body.length);
		else result += body.split('\n').map((line, index) => {
			const prefix = index ? /^[ \t]*(?:>[ \t]*)*/u.exec(line)![0] : '';
			return prefix + line.slice(prefix.length).replace(/[^\r]/g, fill);
		}).join('\n');
		from = mask.to;
	}
	return result + source.slice(from);
}
