import { Annotation, StateEffect, type Transaction } from '@codemirror/state';

export interface ExpectedNumber {
	readonly from: number;
	readonly before: string;
	readonly number: string;
	readonly after: string;
}

type NumberingIntent = readonly ExpectedNumber[] | ((filtered?: Transaction) => readonly ExpectedNumber[]);

export const numberingIntent = StateEffect.define<NumberingIntent>({
	map: (intent, changes) => {
		if (changes.empty) return intent;
		// The first intervening document edit needs the original prefixes. Subsequent
		// filters only map the already captured positions through their own changes.
		const numbers = typeof intent === 'function' ? intent() : intent;
		return numbers.map(number => ({ ...number, from: changes.mapPos(number.from, 1) }));
	},
});

/** Validated opaque-block replacements cannot introduce list markers. */
export const preservesListOwnership = Annotation.define<{ readonly from: number; readonly to: number; readonly insert: string }>();

export function isNumberingIntentEffect(effect: StateEffect<unknown>): boolean {
	return effect.is(numberingIntent);
}
