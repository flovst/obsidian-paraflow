/** MathJax configmacros. Keep aliases separate from changes in the user's preamble. */
export const mathAliases: Readonly<Record<string, string | [string, number]>> = {
	empty: '\\emptyset', O: '\\emptyset',
	N: '\\mathbb{N}', natnums: '\\mathbb{N}', Z: '\\mathbb{Z}', Q: '\\mathbb{Q}',
	R: '\\mathbb{R}', reals: '\\mathbb{R}', Reals: '\\mathbb{R}',
	C: '\\mathbb{C}', cnums: '\\mathbb{C}', Complex: '\\mathbb{C}', H: '\\mathbb{H}',
	alef: '\\aleph', alefsym: '\\aleph',
	isin: '\\in', sub: '\\subset', sube: '\\subseteq', supe: '\\supseteq',
	and: '\\land', or: '\\lor', exist: '\\exists',

	bold: '\\mathbf', infin: '\\infty', part: '\\partial', plusmn: '\\pm',
	sdot: '\\cdot', real: '\\Re', image: '\\Im', weierp: '\\wp',
	ang: '\\angle', lang: '\\langle', rang: '\\rangle', vline: '\\smash{\\large\\lvert}',

	larr: '\\leftarrow', Larr: '\\Leftarrow', lArr: '\\Leftarrow',
	rarr: '\\rightarrow', Rarr: '\\Rightarrow', rArr: '\\Rightarrow',
	uarr: '\\uparrow', Uarr: '\\Uparrow', uArr: '\\Uparrow',
	darr: '\\downarrow', Darr: '\\Downarrow', dArr: '\\Downarrow',
	harr: '\\leftrightarrow', lrarr: '\\leftrightarrow', hAar: '\\Leftrightarrow',
	Harr: '\\Leftrightarrow', Lrarr: '\\Leftrightarrow', lrArr: '\\Leftrightarrow',

	Alpha: '\\mathrm{A}', Beta: '\\mathrm{B}', Chi: '\\mathrm{X}', Epsilon: '\\mathrm{E}',
	Eta: '\\mathrm{H}', Iota: '\\mathrm{I}', Kappa: '\\mathrm{K}', Mu: '\\mathrm{M}',
	Nu: '\\mathrm{N}', Omicron: '\\mathrm{O}', Rho: '\\mathrm{P}', Tau: '\\mathrm{T}',
	Zeta: '\\mathrm{Z}', thetasym: '\\vartheta',
	coppa: 'ϙ', Coppa: 'Ϙ', varcoppa: 'ϙ', koppa: 'ϟ', Koppa: 'Ϟ',
	sampi: 'ϡ', Sampi: 'Ϡ', stigma: 'ϛ', varstigma: 'ϛ', Stigma: 'Ϛ', Digamma: 'Ϝ',

	bull: '\\bullet', Dagger: '\\ddagger', sect: '\\S', P: '¶',
	clubs: '\\clubsuit', spades: '\\spadesuit', hearts: '\\heartsuit', diamonds: '\\diamondsuit',
	// MathJax 3 does not have TeX character ranges for U+20AC or U+2423.
	euro: '\\unicode{x20AC}', geneuro: '\\unicode{x20AC}',
	geneuronarrow: '\\unicode{x20AC}', geneurowide: '\\unicode{x20AC}', officialeuro: '\\unicode{x20AC}',
	textvisiblespace: '\\unicode{x2423}', pagecolor: ['', 1],

	unicodeInt: ['\\mathop{\\vcenter{\\mathchoice{\\huge\\unicode{#1}\\,}{\\unicode{#1}}{\\unicode{#1}}{\\unicode{#1}}}\\,}\\nolimits', 1],
	dashint: '\\unicodeInt{x2A0D}', ddashint: '\\unicodeInt{x2A0E}',
	ointctrclockwise: '\\unicodeInt{x2233}', varointclockwise: '\\unicodeInt{x2232}',
};
