/**
 * Codes that can give their value without building its items.
 *
 * Every {@link Code} returns its value as an array, which is what nearly every
 * consumer wants. The code of `a to b` also has a lazy form, a
 * {@link LazyCode} that gives the sequence as a {@link Held}: the range by its
 * bounds. Codes that pass a sequence through unchanged in shape (a variable, a
 * sequence expression, `fn:tail`, `fn:reverse`, `fn:subsequence`, a filter
 * that keeps all or nothing) have a lazy form too.
 *
 * The lazy form is found at compile time ({@link lazyOf}), so the consumers
 * that can work without the items (`fn:count`, `fn:empty`, `fn:exists`,
 * `fn:head`, positional predicates, `fn:sum` and `fn:avg` over ranges, general
 * comparisons, `for` clauses and quantified expressions, which iterate, and
 * what binds a variable: `let`, a global, a declared function's parameter)
 * choose their specialised code once. Anything else calls the code, which
 * builds the items, up to a limit: a longer sequence is an implementation
 * limit (`err:XPDY0130`).
 */
import * as BigDecimal from "effect/BigDecimal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { AtomicValue } from "../atomic.ts";
import { atomize, type Sequence } from "../item.ts";
import { AtomicTypes } from "../types.ts";
import { castAtomic } from "./cast.ts";
import type { ValueOp } from "./compare.ts";
import { type Held, type IntRange, isRange, partsOf, toArray } from "./held.ts";
import { unwrap } from "./raise.ts";
import type { Code, Ctx } from "./runtime.ts";

/** Compiled code that gives its value lazily. */
export type LazyCode = (ctx: Ctx) => Held;

/** The lazy forms of the codes that have one, found while compiling. */
const lazyForms = /*#__PURE__*/ new WeakMap<Code, LazyCode>();

/** `code`, recorded as having the lazy form `lazy`, which must give the same items. */
export const withLazy = (code: Code, lazy: LazyCode): Code => {
  lazyForms.set(code, lazy);
  return code;
};

/** The code that builds a lazy form's items (`err:XPDY0130` at `offset` past {@link MAX_ITEMS}), with that lazy form. */
export const lazyCode = (lazy: LazyCode, offset: number): Code =>
  withLazy((ctx) => toArray(lazy(ctx), offset), lazy);

/** A code's lazy form, if it has one. */
export const lazyOf = (code: Code): Option.Option<LazyCode> =>
  Option.fromUndefinedOr(lazyForms.get(code));

/** A code's value held lazily where it can be: its lazy form, or else the code itself. */
export const asLazy = (code: Code): LazyCode => Option.getOrElse(lazyOf(code), () => code);

/**
 * The 0-based index a 1-based position bound of `fn:subsequence` (already
 * rounded, possibly infinite) denotes in a sequence of `size` items, clamped
 * to `0 .. size`.
 */
export const boundIndex = (position: number, size: bigint): bigint => {
  if (position <= 1) return 0n;
  if (!Number.isFinite(position)) return size;
  const difference = BigInt(position) - 1n;
  return difference < size ? difference : size;
};

// -----------------------------------------------------------------------------
// General comparisons against ranges
// -----------------------------------------------------------------------------

/** A general comparison of two sequences of items, with the dynamic context and the collation fixed. */
type GeneralCompare = (op: ValueOp, left: Sequence, right: Sequence) => boolean;

/** Whether an atomic value is a whole number once promoted for a comparison with an integer. */
const isWhole = (atomicValue: AtomicValue): boolean => {
  const value = (
    atomicValue.type === AtomicTypes.untypedAtomic
      ? castAtomic(atomicValue, AtomicTypes.double)
      : atomicValue
  ).value;
  return (
    Predicate.isBigInt(value) ||
    (Predicate.isNumber(value) && Number.isInteger(value)) ||
    (BigDecimal.isBigDecimal(value) && BigDecimal.isInteger(value))
  );
};

/**
 * Whether `x op i` holds for some integer `i` of a range (`i op x` when the
 * range is the left operand). Promotion to a common type preserves order, so
 * an ordering comparison holds for some `i` exactly when it holds for an end
 * of the range, and `x` equals some `i` exactly when it is a whole number
 * between the ends. Comparing with the ends raises what comparing with any
 * item would (`err:XPTY0004` for a string, say).
 */
const againstRange = (
  op: ValueOp,
  atomicValue: AtomicValue,
  intRange: IntRange,
  rangeLeft: boolean,
  compare: GeneralCompare,
): boolean => {
  const lo: Sequence = [AtomicValue.integer(intRange.min)];
  const hi: Sequence = [AtomicValue.integer(intRange.max)];
  const one: Sequence = [atomicValue];
  if (op === "eq") return compare("ge", one, lo) && compare("le", one, hi) && isWhole(atomicValue);
  if (op === "ne") return !(compare("eq", one, lo) && compare("eq", one, hi));
  const end = (op === "lt" || op === "le") !== rangeLeft ? hi : lo;
  return rangeLeft ? compare(op, end, one) : compare(op, one, end);
};

/** Whether `i op j` holds for some `i` of one range and `j` of another. */
const rangeAgainstRange: Readonly<Record<ValueOp, (a: IntRange, b: IntRange) => boolean>> = {
  eq: (left, right) => left.min <= right.max && right.min <= left.max,
  ne: (left, right) => !(left.count === 1n && right.count === 1n && left.first === right.first),
  lt: (left, right) => left.min < right.max,
  le: (left, right) => left.min <= right.max,
  gt: (left, right) => left.max > right.min,
  ge: (left, right) => left.max >= right.min,
};

/**
 * A general comparison of two lazily held sequences (XPath 3.1 §3.7.2), part
 * against part: items against items as usual, and a range by its ends, so
 * neither range is built.
 */
export const compareLazy = (
  op: ValueOp,
  left: Held,
  right: Held,
  compare: GeneralCompare,
  offset: number,
): boolean =>
  partsOf(left).some((part) =>
    partsOf(right).some((other) => {
      if (isRange(part))
        return isRange(other)
          ? rangeAgainstRange[op](part, other)
          : unwrap(atomize(other), offset).some((atomicValue) =>
              againstRange(op, atomicValue, part, true, compare),
            );
      if (isRange(other))
        return unwrap(atomize(part), offset).some((atomicValue) =>
          againstRange(op, atomicValue, other, false, compare),
        );
      return compare(op, part, other);
    }),
  );
