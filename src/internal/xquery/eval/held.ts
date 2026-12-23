/**
 * Sequences held without their items: a range `a to b` as its bounds. A range
 * can be far longer than any array (`1 to 10000000000`), and most of what is
 * asked of one needs only its ends.
 */
import * as Arr from "effect/Array";
import * as Iterable from "effect/Iterable";
import * as Option from "effect/Option";
import { AtomicValue } from "../atomic.ts";
import type { Item, Sequence } from "../item.ts";
import { raise } from "./raise.ts";

/**
 * The most items a lazily held sequence is built into: a longer one is an
 * implementation limit (`err:XPDY0130`), not a crash. Building ten million
 * integers takes seconds and hundreds of megabytes; past 2³² − 1 items there
 * is no array to build them into at all.
 */
const MAX_ITEMS = 2_000_000;

/** `count` consecutive integers from `first`, ascending (`step` 1) or descending (`step` −1); never empty. */
export class IntRange {
  readonly first: bigint;
  readonly count: bigint;
  readonly step: bigint;

  constructor(first: bigint, count: bigint, step: bigint) {
    this.first = first;
    this.count = count;
    this.step = step;
  }

  /** The smallest integer. */
  get min(): bigint {
    return this.step > 0n ? this.first : this.first - (this.count - 1n);
  }

  /** The largest integer. */
  get max(): bigint {
    return this.step > 0n ? this.first + (this.count - 1n) : this.first;
  }
}

/** The integer at a 0-based index within a range. */
const integerAt = (r: IntRange, index: bigint): AtomicValue =>
  AtomicValue.integer(r.first + r.step * index);

/** The sum of a range's integers: the count times the mean of the ends. */
const sumOf = (r: IntRange): bigint => ((r.min + r.max) * r.count) / 2n;

/** One part of a lazily held sequence: a range, or items. */
type Part = IntRange | Sequence;

export const isRange = (part: Part): part is IntRange => part instanceof IntRange;

const isItems = (part: Part): part is Sequence => !isRange(part);

/** How many of a range's integers {@link iterate} builds at a time. */
const CHUNK = 4096;

/** `count` integers from `first` by `step`, built. */
const integers = (first: bigint, count: number, step: bigint): Array<AtomicValue> => {
  let v = first;
  return Arr.makeBy(count, () => {
    const item = AtomicValue.integer(v);
    v += step;
    return item;
  });
};

/** The integers of a range from a 0-based index, at most {@link CHUNK} of them. */
const chunkOf = (r: IntRange, start: bigint): ReadonlyArray<AtomicValue> => {
  const left = r.count - start;
  return integers(r.first + r.step * start, left < BigInt(CHUNK) ? Number(left) : CHUNK, r.step);
};

/** A range's integers in chunks, each built as it is read. */
const rangeChunks = (r: IntRange): Iterable<ReadonlyArray<AtomicValue>> =>
  Iterable.makeBy((i) => chunkOf(r, BigInt(i) * BigInt(CHUNK)), {
    length: Number((r.count + BigInt(CHUNK) - 1n) / BigInt(CHUNK)),
  });

/**
 * The integers `from` to `to` as an array (empty when `from > to`):
 * `err:XPDY0130` at `offset` past {@link MAX_ITEMS}.
 */
export const rangeArray = (from: bigint, to: bigint, offset: number): Sequence => {
  if (from > to) return [];
  const count = to - from + 1n;
  return count > BigInt(MAX_ITEMS) ? tooLarge(count, offset) : integers(from, Number(count), 1n);
};

const tooLarge = (size: bigint, offset?: number): never =>
  raise(
    "XPDY0130",
    `a sequence of ${size} items is too large to build (the limit is ${MAX_ITEMS})`,
    offset,
  );

const sizeOf = (part: Part): bigint => (isRange(part) ? part.count : BigInt(part.length));

/** The items from `lo` (inclusive) to `hi` (exclusive) of a part, `0 <= lo < hi <= size`. */
const slicePart = (part: Part, lo: bigint, hi: bigint): Part =>
  isRange(part)
    ? new IntRange(part.first + part.step * lo, hi - lo, part.step)
    : part.slice(Number(lo), Number(hi));

const reversePart = (part: Part): Part =>
  isRange(part)
    ? new IntRange(part.first + part.step * (part.count - 1n), part.count, -part.step)
    : Arr.reverse(part);

/**
 * A sequence with a range in it, held as parts in order: ranges by their
 * bounds, other items as arrays. No part is empty.
 */
class Lazy {
  readonly parts: ReadonlyArray<Part>;
  /** How many items the sequence has. */
  readonly size: bigint;
  /** The items, once something has needed them all: a variable read again doesn't build them again. */
  built: Sequence | undefined = undefined;

  constructor(parts: ReadonlyArray<Part>) {
    this.parts = parts;
    this.size = parts.reduce((n, p) => n + sizeOf(p), 0n);
  }
}

/**
 * A sequence as a variable holds it: its items, or, when it has a range in
 * it, a {@link Lazy}. The operations on it ({@link itemAt}, {@link sliceOf},
 * {@link iterate}, …) take and give 0-based `bigint` indices, since a range
 * may be longer than any `number` counts exactly.
 */
export type Held = Sequence | Lazy;

/** Whether a sequence has a range in it, held by its bounds. */
export const isLazy = (s: Held): s is Lazy => !Array.isArray(s);

/** The parts of a sequence, in order. */
export const partsOf = (s: Held): ReadonlyArray<Part> => (isLazy(s) ? s.parts : [s]);

/** The sequence of these parts, in order. */
const heldOf = (parts: ReadonlyArray<Part>): Held => {
  const items = parts.filter(isItems);
  if (items.length === parts.length) return items.length === 1 ? (items[0] ?? []) : items.flat();
  return new Lazy(parts.filter((p) => sizeOf(p) > 0n));
};

/** The sequence of these sequences' items, in order. */
export const concat = (seqs: ReadonlyArray<Held>): Held => heldOf(seqs.flatMap(partsOf));

/** The integers `from` to `to`, empty when `from > to`. */
export const rangeOf = (from: bigint, to: bigint): Held =>
  from > to ? [] : new Lazy([new IntRange(from, to - from + 1n, 1n)]);

/** How many items a sequence has. */
export const heldSize = (s: Held): bigint => (isLazy(s) ? s.size : BigInt(s.length));

/** The item at a 0-based index. */
export const itemAt = (s: Held, index: bigint): Option.Option<Item> => {
  if (index < 0n) return Option.none();
  if (!isLazy(s)) return Option.fromUndefinedOr(s[Number(index)]);
  let i = index;
  return Arr.findFirst(s.parts, (part) => {
    const n = sizeOf(part);
    if (i < n) return Option.fromUndefinedOr(isRange(part) ? integerAt(part, i) : part[Number(i)]);
    i -= n;
    return Option.none();
  });
};

/** The items from `lo` (inclusive) to `hi` (exclusive), each clamped to the sequence. */
export const sliceOf = (s: Held, lo: bigint, hi: bigint): Held => {
  if (!isLazy(s)) return s.slice(Number(lo), Number(hi));
  let start = 0n;
  return heldOf(
    s.parts.flatMap((part) => {
      const n = sizeOf(part);
      const a = lo > start ? lo - start : 0n;
      const b = hi - start < n ? hi - start : n;
      start += n;
      if (a >= b) return [];
      return [a === 0n && b === n ? part : slicePart(part, a, b)];
    }),
  );
};

/** The items in reverse order. */
export const reversedOf = (s: Held): Held =>
  isLazy(s) ? heldOf(Arr.reverse(s.parts.map(reversePart))) : Arr.reverse(s);

/** The sum of a sequence of ranges, in closed form; `None` for one with other items. */
export const rangeSum = (s: Held): Option.Option<bigint> => {
  if (!isLazy(s)) return Option.none();
  const ranges = s.parts.filter(isRange);
  return ranges.length === s.parts.length
    ? Option.some(ranges.reduce((n, r) => n + sumOf(r), 0n))
    : Option.none();
};

/**
 * Visit the items in order with their 0-based indices, building one at a
 * time, until `f` returns false; whether every item was visited.
 */
export const iterate = (s: Held, f: (item: Item, index: number) => boolean): boolean => {
  if (!isLazy(s)) return s.every(f);
  let index = 0;
  const stop = (item: Item): boolean => !f(item, index++);
  return !s.parts.some((part) =>
    isRange(part) ? Iterable.some(rangeChunks(part), (chunk) => chunk.some(stop)) : part.some(stop),
  );
};

/** The items as an array: `err:XPDY0130` at `offset` past {@link MAX_ITEMS}. */
export const toArray = (s: Held, offset?: number): Sequence => {
  if (!isLazy(s)) return s;
  if (s.size > BigInt(MAX_ITEMS)) return tooLarge(s.size, offset);
  s.built ??= s.parts.flatMap((part) =>
    isRange(part) ? integers(part.first, Number(part.count), part.step) : part,
  );
  return s.built;
};

/** One item of each kind a sequence has: all of an array's, and the first of each range, whose items are alike in type. */
export const samples = (s: Lazy): Sequence =>
  s.parts.flatMap((part) => (isRange(part) ? [integerAt(part, 0n)] : part));
