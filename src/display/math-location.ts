export interface MathFormula {
	readonly from: number;
	readonly source: string;
	readonly display: boolean;
}

export interface MathLocation {
	/** Stable editor or note identity, not the browser Document. */
	readonly document: object;
	/** Explicit editor refreshes can invalidate pending jobs without changing the source index. */
	readonly version?: object;
	readonly formulas: readonly MathFormula[];
	readonly from: number;
	/** False if a later edit or settings change superseded this semantic snapshot. */
	readonly current?: () => boolean;
}

export interface MathOptions {
	readonly mathDocumentMacros: boolean;
	readonly mathNumbering: 'none' | 'ams' | 'all';
	readonly mathReferences: boolean;
	readonly mathExtendedCommands: boolean;
}
