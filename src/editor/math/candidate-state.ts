import { EditorState, StateEffect, StateField, type ChangeSet, type ChangeSpec, type Extension, type Transaction } from '@codemirror/state';
import { invertedEffects, isolateHistory } from '@codemirror/commands';
import { codeDraft } from '../code-blocks/draft-state.js';
import { acceptedMath, discoverMath, discoverParsedMath, mathFastShift, mathRangeIndex, resolveFastShift, type MathExpression } from './syntax.js';
import { scanMathRanges } from './range-scanner.js';
import { mathCandidatesActive, pendingMath, type PendingMathRange } from './candidate-ranges.js';
import { createSharedMathParser } from './shared-parser.js';
import { createRangeQuery } from './range-query.js';
export { pendingMathRanges } from './candidate-ranges.js';

interface MathCandidates { readonly active: boolean; readonly dirty: boolean; readonly ranges: readonly PendingMathRange[]; readonly accepted: readonly MathExpression[] }
const coordinateOnlyCandidates = new WeakSet<MathCandidates>();
const restorePending = StateEffect.define<Pick<MathCandidates, 'ranges' | 'accepted'>>({ map: (value, changes) => ({
    ranges: value.ranges.map(range => ({ from: changes.mapPos(range.from, 1), to: changes.mapPos(range.to, -1) })),
    accepted: value.accepted.map(math => ({ ...math, from: changes.mapPos(math.from, 1), to: changes.mapPos(math.to, -1), contentFrom: changes.mapPos(math.contentFrom, -1), contentTo: changes.mapPos(math.contentTo, 1) })),
}) });
export const confirmMath = StateEffect.define<number | null>({ map: (from, changes) => from === null ? null : changes.mapPos(from, 1) });
/** A semantic source edit retains its already proven delimiter owner. */
export const retainMathSource = StateEffect.define<MathExpression>();
function candidates(state: EditorState): readonly PendingMathRange[] { return mathRangeIndex(state).candidates; }
function independentParagraphs(state: EditorState, range: PendingMathRange): boolean {
    const first = state.doc.lineAt(range.from).number, last = state.doc.lineAt(range.to).number;
    for (let number = first + 1; number < last; number++)
        if (/^[ \t]*(?:>[ \t]*)*$/u.test(state.doc.line(number).text))
            return true;
    return false;
}
// Obsidian may restore the caret by writing the same first character back.
// Keep the editor transaction intact, but map formula ownership through actual edits only.
function sourceChanges(tr: Transaction, pending: readonly PendingMathRange[]): ChangeSet {
    if (!tr.docChanged) return tr.changes;
    const edits: ChangeSpec[] = [];
    let skipped = false;
    tr.changes.iterChanges((from, to, _fromB, _toB, insert) => {
        // A paste over an entire draft replaces its identity even with identical text.
        const replacesDraft = tr.isUserEvent('input.paste') && pending.some(range => from <= range.from && range.to <= to);
        if (!replacesDraft && to - from === insert.length && tr.startState.doc.slice(from, to).eq(insert)) skipped = true;
        else edits.push({ from, to, insert });
    }, true);
    return skipped ? tr.startState.changes(edits) : tr.changes;
}
function editedDelimiter(tr: Transaction, changes: ChangeSet, range: PendingMathRange): boolean {
    let edited = false;
    changes.iterChangedRanges((from, to, fromB, toB) => {
        const line = tr.newDoc.lineAt(fromB);
        if (toB <= line.to && fromB >= range.from && toB <= range.to && /^[ \t]*(?:>[ \t]*)*\$\$$/u.test(line.text) && tr.startState.doc.lineAt(from).number === tr.startState.doc.lineAt(to).number)
            edited = true;
    });
    return edited;
}

function dollarTokenIdentity(state: EditorState, from: number, to: number): string {
    let start = from, end = to;
    while (start > 0 && state.sliceDoc(start - 1, start) === '$') start--;
    while (end < state.doc.length && state.sliceDoc(end, end + 1) === '$') end++;
    return `${from - start}:${end - start}`;
}

function exactMath(expressions: readonly MathExpression[]): ReadonlyMap<string, MathExpression> {
    const result = new Map<string, MathExpression>();
    for (const math of expressions) {
        const key = `${math.from}:${math.to}`;
        if (!result.has(key)) result.set(key, math);
    }
    return result;
}
/** Retained edge whitespace never grants ownership across other Markdown boundaries. */
function validRetainedInline(state: EditorState, math: MathExpression): boolean {
    if (/\d/u.test(state.sliceDoc(math.to, math.to + 1))) return false;
    let escapes = 0;
    for (let at = math.from - 1; at >= 0 && state.sliceDoc(at, at + 1) === '\\'; at--) escapes++;
    if (escapes % 2) return false;
    escapes = 0;
    for (const char of state.sliceDoc(math.contentFrom, math.contentTo)) {
        if (char === '\n' || char === '$' && escapes % 2 === 0) return false;
        escapes = char === '\\' ? escapes + 1 : 0;
    }
    if (escapes % 2) return false;
    return !mathRangeIndex(state).opaque.some(range => range.from <= math.from && math.from < range.to);
}
function mappedAccepted(value: MathCandidates, tr: Transaction, changes: ChangeSet, closed: ReadonlyMap<string, MathExpression>): readonly MathExpression[] {
    return value.accepted.flatMap(math => {
        let touched = false;
        changes.iterChangedRanges((from, to) => {
            if (from < math.contentFrom && to > math.from || from < math.to && to > math.contentTo ||
                from === to && (math.from < from && from < math.contentFrom || math.contentTo < from && from < math.to)) touched = true;
        });
        if (touched) return [];
        const next = { ...math, from: changes.mapPos(math.from, 1), to: changes.mapPos(math.to, -1),
            contentFrom: changes.mapPos(math.contentFrom, -1), contentTo: changes.mapPos(math.contentTo, 1) };
        const parsed = closed.get(`${next.from}:${next.to}`);
        if (parsed) next.display = parsed.display;
        const opening = tr.startState.sliceDoc(math.from, math.contentFrom), closing = tr.startState.sliceDoc(math.contentTo, math.to);
        if (next.from >= next.to || tr.state.sliceDoc(next.from, next.contentFrom) !== opening || tr.state.sliceDoc(next.contentTo, next.to) !== closing) return [];
        if (!math.display && opening.length === 1 && !validRetainedInline(tr.state, next)) return [];
        if (!math.display && opening.length === 2 && !parsed) {
            const from = tr.state.doc.lineAt(next.from).from, to = tr.state.doc.lineAt(next.to).to;
            if (!scanMathRanges(tr.state.sliceDoc(from, to)).expressions.some(item =>
                item.from === next.from - from && item.to === next.to - from)) return [];
        }
        // A preserved delimiter slice must still occupy the same complete dollar run.
        // This also retains legal adjacent close/open pairs inside a four-dollar run.
        return dollarTokenIdentity(tr.startState, math.from, math.contentFrom) === dollarTokenIdentity(tr.state, next.from, next.contentFrom) &&
            dollarTokenIdentity(tr.startState, math.contentTo, math.to) === dollarTokenIdentity(tr.state, next.contentTo, next.to) ? [next] : [];
    });
}
/** Typora-inspired conversion cleanup: change this rule here, never trim on save/body edits. */
export function mathConversionChanges(state: EditorState, expressions: readonly MathExpression[]): readonly ChangeSpec[] {
    const changes: ChangeSpec[] = [];
    for (const math of expressions) {
        const first = state.doc.lineAt(math.from), last = state.doc.lineAt(math.to);
        if (!math.display || first.number === last.number || state.sliceDoc(math.contentFrom, first.to).trim() || state.sliceDoc(last.from, math.contentTo).replace(/^[ \t]*(?:>[ \t]*)*/u, '').trim())
            continue;
        const prefix = state.sliceDoc(first.from, math.from);
        const depth = (prefix.match(/>/gu) ?? []).length;
        const body = Array.from({ length: last.number - first.number - 1 }, (_, i) => state.doc.line(first.number + i + 1));
        const nonblank = body.filter(line => {
            let text = line.text;
            for (let quote = 0; quote < depth; quote++) text = text.replace(/^[ \t]*>[ \t]?/u, '');
            return text.trim();
        });
        if (!nonblank.length) {
            const insert = prefix + '\n';
            if (state.sliceDoc(first.to + 1, last.from) !== insert)
                changes.push({ from: first.to + 1, to: last.from, insert });
            continue;
        }
        const begin = nonblank[0]!.from, end = nonblank.at(-1)!.to + 1;
        if (begin > first.to + 1)
            changes.push({ from: first.to + 1, to: begin, insert: '' });
        if (end < last.from)
            changes.push({ from: end, to: last.from, insert: '' });
    }
    return changes;
}
export function createMathCandidateExtension(isActive: (state: EditorState) => boolean): Extension {
    // Typora parses LP paragraph nodes locally; only Enter or a dirty Source return commits independent $$ paragraphs.
    const field = StateField.define<MathCandidates>({
        create(state) {
            const ranges = candidates(state), closed = discoverParsedMath(state), paired = exactMath(closed);
            return { active: isActive(state), dirty: false, accepted: closed.filter(math => math.display), ranges: ranges.filter(range => !paired.has(`${range.from}:${range.to}`)) };
        },
        update(value, tr) {
            const changes = sourceChanges(tr, value.ranges);
            const active = isActive(tr.state), dirty = !active && (value.dirty || !changes.empty);
            const hasControlEffect = tr.effects.some(effect => effect.is(confirmMath) || effect.is(restorePending) || effect.is(retainMathSource));
            if (changes.empty && active === value.active && !hasControlEffect)
                return value;
            if (active === value.active && dirty === value.dirty && !hasControlEffect &&
                !tr.isUserEvent('input.paste') && !tr.isUserEvent('input.math-create')) {
                const shift = tr.state.field(mathFastShift, false) ??
                    (!tr.startState.facet(codeDraft) ? resolveFastShift(tr.startState.doc, tr.newDoc, changes) : null);
                if (shift && shift.before === tr.startState.doc &&
                    !value.accepted.some(m => m.from <= shift.to && m.to >= shift.from) &&
                    !value.ranges.some(r => r.from <= shift.to && r.to >= shift.from)) {
                    const anyAcceptedShifted = shift.delta !== 0 && value.accepted.length > 0 &&
                        value.accepted[value.accepted.length - 1]!.from >= shift.from;
                    const anyRangesShifted = shift.delta !== 0 && value.ranges.length > 0 &&
                        value.ranges[value.ranges.length - 1]!.from >= shift.from;
                    if (!anyAcceptedShifted && !anyRangesShifted) {
                        coordinateOnlyCandidates.add(value);
                        return value;
                    }
                    const accepted = !anyAcceptedShifted
                        ? value.accepted
                        : value.accepted.map(m => m.from < shift.from ? m : {
                            from: m.from + shift.delta,
                            to: m.to + shift.delta,
                            contentFrom: m.contentFrom + shift.delta,
                            contentTo: m.contentTo + shift.delta,
                            display: m.display,
                        });
                    const ranges = !anyRangesShifted
                        ? value.ranges
                        : value.ranges.map(r => r.from < shift.from ? r : {
                            from: r.from + shift.delta,
                            to: r.to + shift.delta,
                        });
                    const next: MathCandidates = { active, dirty, ranges, accepted };
                    coordinateOnlyCandidates.add(next);
                    return next;
                }
            }
            const found = candidates(tr.state), closed = discoverParsedMath(tr.state), paired = exactMath(closed);
            const restored = tr.effects.find(effect => effect.is(restorePending));
            const mapped = (restored?.value.ranges ?? value.ranges.map(range => ({ from: changes.mapPos(range.from, 1), to: changes.mapPos(range.to, -1) })));
            const confirmed = tr.effects.find(effect => effect.is(confirmMath));
            const confirmAll = confirmed?.value === null || active && !value.active && value.dirty;
            const retained = tr.effects.find(effect => effect.is(retainMathSource));
            // A newly typed opener cannot borrow a delimiter from an existing inline formula.
            const openers = found.filter(range => editedDelimiter(tr, changes, range));
            const displaced = openers.length ? discoverMath(tr.startState).filter(math => {
                if (math.display || value.accepted.some(item => item.from === math.from && item.to === math.to)) return false;
                const from = changes.mapPos(math.from, 1), to = changes.mapPos(math.to, -1);
                return !paired.has(`${from}:${to}`) && openers.some(range => range.from < from && from < range.to);
            }) : [];
            const sourceOwners = { ...value, accepted: [...value.accepted, ...displaced,
                ...(retained && !value.accepted.some(math => math.from === retained.value.from && math.to === retained.value.to) ? [retained.value] : [])] };
            const preserved = restored?.value.accepted ?? mappedAccepted(sourceOwners, tr, changes, paired);
            const preservedPairs = exactMath(preserved), preservedOwners = createRangeQuery(preserved);
            const mappedStarts = new Set(mapped.map(range => range.from));
            const previousDisplayStarts = new Set(discoverParsedMath(tr.startState).filter(math => math.display).map(math => math.from));
            const pairedPendingStarts = new Set(value.ranges.filter(range => previousDisplayStarts.has(range.from)).map(range => changes.mapPos(range.from, 1)));
            const appended: MathExpression[] = [], confirmedRanges: PendingMathRange[] = [];
            const pendingRanges = found.filter(range => {
                const formula = paired.get(`${range.from}:${range.to}`);
                if (!formula)
                    return true;
                let created = false;
                const paste = tr.isUserEvent('input.paste');
                if (paste || tr.isUserEvent('input.math-create')) changes.iterChangedRanges((_from, _to, from, to) => {
                    if (paste ? from <= range.from && range.to <= to : range.from <= from && to <= range.to) created = true;
                });
                if (confirmAll || confirmed?.value === range.from || created) {
                    confirmedRanges.push(range);
                    appended.push(formula);
                    return false;
                }
                if (restored)
                    return mappedStarts.has(range.from);
                if (!active)
                    return mappedStarts.has(range.from);
                const wasPairedPending = pairedPendingStarts.has(range.from);
                if (mappedStarts.has(range.from) && (independentParagraphs(tr.state, range) || wasPairedPending))
                    return true;
                const wasConfirmed = preservedPairs.has(`${range.from}:${range.to}`);
                const overlapsAccepted = preservedOwners.overlaps(range.from, range.to);
                const pending = !wasConfirmed && (overlapsAccepted || openers.includes(range) &&
                    (independentParagraphs(tr.state, range) || !tr.isUserEvent('input.type') || tr.isUserEvent('input.type.compose')));
                if (!pending && !wasConfirmed) appended.push(formula);
                return pending;
            });
            // Closed scanner formulas are disjoint: only preserved owners can be removed
            // by later confirmations. Stage those removals before indexing the final order.
            const confirmedOwners = createRangeQuery(confirmedRanges);
            const accepted = [...preserved.filter(math => !confirmedOwners.overlaps(math.from, math.to)), ...appended];
            const acceptedOwners = createRangeQuery(accepted);
            const ranges = pendingRanges.flatMap(range => {
                if (acceptedOwners.containsPoint(range.from)) return [];
                const next = acceptedOwners.firstStartingBetween(range.from, range.to);
                return [{ from: range.from, to: next ? Math.max(range.from + 2, tr.state.doc.lineAt(next.from).from - 1) : range.to }];
            });
            const finalAccepted = confirmAll ? closed.filter(math => math.display) : accepted;
            return { active, dirty, ranges, accepted: finalAccepted };
        },
        provide: field => [pendingMath.from(field, value => value.active ? value.ranges : []), acceptedMath.from(field, value => value.active ? value.accepted : []), mathCandidatesActive.from(field, value => value.active)],
    });
    return [field, createSharedMathParser(), invertedEffects.of(tr => {
        const hasControlEffect = tr.effects.some(effect => effect.is(confirmMath) || effect.is(restorePending));
        if (!tr.docChanged && !hasControlEffect) return [];
        const before = tr.startState.field(field), after = tr.state.field(field);
        if (before === after || (!hasControlEffect && coordinateOnlyCandidates.has(after))) return [];
        // Coordinate-only mapping needs no history snapshot. In particular, cancelling an
        // edge composition must remove its empty history event rather than retain this effect.
        const ranges = before.ranges.map(range => ({from: tr.changes.mapPos(range.from, 1), to: tr.changes.mapPos(range.to, -1)}));
        const accepted = before.accepted.map(math => ({...math, from: tr.changes.mapPos(math.from, 1), to: tr.changes.mapPos(math.to, -1),
            contentFrom: tr.changes.mapPos(math.contentFrom, -1), contentTo: tr.changes.mapPos(math.contentTo, 1)}));
        const sameRanges = ranges.length === after.ranges.length && ranges.every((range, index) => range.from === after.ranges[index]!.from && range.to === after.ranges[index]!.to);
        const sameAccepted = accepted.length === after.accepted.length && accepted.every((math, index) => {
            const item = after.accepted[index]!;
            return math.from === item.from && math.to === item.to && math.contentFrom === item.contentFrom && math.contentTo === item.contentTo && math.display === item.display;
        });
        return sameRanges && sameAccepted ? [] : [restorePending.of(before)];
    }),
        EditorState.transactionFilter.of(tr => {
            const before = tr.startState.field(field);
            if (before.active || !before.dirty) return tr;
            if (!isActive(tr.state) || tr.state.readOnly)
                return tr;
            const changes = mathConversionChanges(tr.state, discoverParsedMath(tr.state));
            return [tr, { changes, effects: confirmMath.of(null), annotations: isolateHistory.of('full'), sequential: true }];
        })];
}
