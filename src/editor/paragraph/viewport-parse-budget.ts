import { Language, syntaxTreeAvailable } from '@codemirror/language';
import {
	StateEffect,
	type EditorState,
	type Extension,
	type StateEffectType,
	type Transaction,
} from '@codemirror/state';
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import { compositionEnded, compositionStarted, requireCompositionState } from '../runtime/input-state.js';
import { isNumberingIntentEffect } from '../structured-list/numbering-intent.js';
import { confirmedSyntaxEnd } from './syntax.js';

export const VIEWPORT_PARSE_MARGIN = 1024;
export const viewportParseCatchUpEffect = StateEffect.define<number>();

const languageSetState = Reflect.get(Language, 'setState') as StateEffectType<unknown>;
const stateViewRefs = new WeakMap<EditorState, WeakRef<EditorView>>();
const partialConfirmedWatermark = new WeakMap<EditorState, number>();

export function recordPartialConfirmedTo(state: EditorState, confirmedTo: number): void {
	const prev = partialConfirmedWatermark.get(state);
	if (prev === undefined || confirmedTo < prev) {
		partialConfirmedWatermark.set(state, confirmedTo);
	}
}

export function isBenignBgParseTransaction(transaction: Transaction): boolean {
	if (transaction.reconfigured) return false;
	return transaction.effects.every(effect =>
		effect.is(languageSetState) ||
		effect.is(compositionStarted) ||
		effect.is(compositionEnded) ||
		isNumberingIntentEffect(effect));
}

export function resolveTransactionViewportTo(transaction: Transaction): number | undefined {
	const ref = stateViewRefs.get(transaction.state) ?? stateViewRefs.get(transaction.startState);
	if (!ref) return undefined;
	stateViewRefs.set(transaction.state, ref);
	return ref.deref()?.viewport.to;
}

function shouldDeferWithViewport(
	viewportTo: number | undefined,
	composing: boolean,
	selTo: number,
	oldConfirmedTo: number,
	newConfirmedTo: number,
): boolean {
	if (viewportTo !== undefined) {
		const target = Math.min(newConfirmedTo, Math.max(viewportTo, selTo) + VIEWPORT_PARSE_MARGIN);
		return oldConfirmedTo >= target;
	}
	if (composing) {
		const target = Math.min(newConfirmedTo, selTo + VIEWPORT_PARSE_MARGIN);
		return oldConfirmedTo >= target;
	}
	return false;
}

export function shouldDeferViewportBackgroundTick(
	transaction: Transaction,
	oldConfirmedTo: number,
	newConfirmedTo: number,
): boolean {
	if (oldConfirmedTo < 4096 || newConfirmedTo < 4096) return false;
	if (syntaxTreeAvailable(transaction.state, transaction.state.doc.length)) return false;
	if (!isBenignBgParseTransaction(transaction)) return false;
	return shouldDeferWithViewport(
		resolveTransactionViewportTo(transaction),
		Boolean(requireCompositionState(transaction.state)),
		transaction.state.selection.main.to,
		oldConfirmedTo,
		newConfirmedTo,
	);
}

function needsViewportParseCatchUp(view: EditorView): boolean {
	const state = view.state;
	const watermark = partialConfirmedWatermark.get(state);
	if (watermark === undefined) return false;
	const availableEnd = confirmedSyntaxEnd(state);
	if (availableEnd <= watermark) return false;
	const requiredEnd = Math.min(
		availableEnd,
		Math.max(view.viewport.to, state.selection.main.to) + VIEWPORT_PARSE_MARGIN,
	);
	return watermark < requiredEnd;
}

export const viewportParseBudgetExtension: Extension = ViewPlugin.fromClass(class {
	private readonly viewRef: WeakRef<EditorView>;
	private destroyed = false;
	private catchUpPending = false;

	constructor(private readonly view: EditorView) {
		this.viewRef = new WeakRef(view);
		stateViewRefs.set(view.state, this.viewRef);
		this.maybeScheduleCatchUp();
	}

	update(update: ViewUpdate): void {
		stateViewRefs.set(update.state, this.viewRef);
		if (update.viewportChanged || update.selectionSet) {
			this.maybeScheduleCatchUp();
		}
	}

	private maybeScheduleCatchUp(): void {
		if (this.catchUpPending || !needsViewportParseCatchUp(this.view)) return;
		this.catchUpPending = true;
		queueMicrotask(() => {
			this.catchUpPending = false;
			if (!this.destroyed && needsViewportParseCatchUp(this.view)) {
				this.view.dispatch({ effects: viewportParseCatchUpEffect.of(this.view.viewport.to) });
			}
		});
	}

	destroy(): void {
		this.destroyed = true;
	}
});
