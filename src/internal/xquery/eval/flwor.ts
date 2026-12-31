/**
 * FLWOR expressions (XQuery 3.1 §3.12): `for`, `let`, `window`, `where`,
 * `group by`, `order by`, `count` and `return`.
 *
 * The clauses are compiled to a pipeline of {@link Stage}s over a stream of
 * tuples. A tuple is the values of the FLWOR's variables, which live in
 * frame slots: a stage gets each tuple with those slots set, binds its own
 * and passes the tuple on, then hears that the stream has ended. Most stages
 * are streaming; `order by` and `group by` collect the tuples (the values of
 * the slots the FLWOR has bound so far) and replay them, sorted or grouped,
 * when the stream ends. What a stage collects or counts belongs to one
 * evaluation ({@link Run}), so a FLWOR re-entered by a recursive call keeps
 * its tuples apart.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Iterable from "effect/Iterable";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { AtomicValue, atomicString } from "../atomic.ts";
import { atomize, effectiveBooleanValue, type Item, type Sequence } from "../item.ts";
import type {
  Clause as ClauseT,
  Expr as ExprT,
  ForBinding,
  OrderSpec,
  SequenceType as SequenceTypeT,
} from "../parser/ast.ts";
import { Clause } from "../parser/ast.ts";
import { codepointCollation, type StaticContext } from "../parser/context.ts";
import { collationFor, type Collation } from "./functions/collation.ts";
import { AtomicTypes } from "../types.ts";
import { atomicDeepEqual, equalityBucket, orderCompare } from "./compare.ts";
import { gatherMap, gatherRest } from "./gather.ts";
import { concat, type Held, heldSize, iterate, sliceOf, toArray } from "./held.ts";
import { asLazy, type LazyCode } from "./lazy.ts";
import { raise, suspending, unwrap } from "./raise.ts";
import type { Code, Ctx, SeqType } from "./runtime.ts";
import { bindLocal, clark, resolve, slotIn, type Scope } from "./scope.ts";
import { heldMatches, sequenceType } from "./seqtype.ts";

/** The evaluator's expression compiler, passed in to avoid an import cycle. */
type CompileExpr = (e: ExprT, scope: Scope) => Code;

const empty: Sequence = [];

const ebv = (sequence: Sequence, offset: number): boolean =>
  unwrap(effectiveBooleanValue(sequence), offset);

const integerValue = (count: number): Sequence => [AtomicValue.integer(BigInt(count))];

const seqTypeOf = (target: SequenceTypeT, scope: Scope): SeqType =>
  sequenceType(target, (eqName, nameKind) => resolve(scope, eqName, nameKind));

const optionalType = (option: Option.Option<SequenceTypeT>, scope: Scope): SeqType | undefined =>
  Option.getOrUndefined(Option.map(option, (item) => seqTypeOf(item, scope)));

/** A value checked against a variable's declared type: `err:XPTY0004` if it doesn't match. */
export const checkType = <S extends Held>(
  seqType: SeqType | undefined,
  value: S,
  offset: number,
): S =>
  seqType === undefined || heldMatches(seqType, value)
    ? value
    : raise("XPTY0004", `a value does not match ${seqType.text}`, offset);

/** A binding of `for`, `some` or `every`: its sequence's code, its slot and its declared type. */
export interface Bound {
  /** The sequence, held lazily: a range is iterated one item at a time instead of built (`for $i in 1 to 100000000`). */
  readonly items: LazyCode;
  readonly slot: number;
  readonly position: number | undefined;
  readonly type: SeqType | undefined;
  readonly allowingEmpty: boolean;
}

/** Compile a `for`, `some` or `every` binding, and bind its variables. */
export const bindFor = (
  forBinding: ForBinding,
  scope: Scope,
  compileExpr: CompileExpr,
): readonly [Scope, Bound] => {
  const items = asLazy(compileExpr(forBinding.in, scope));
  const type = optionalType(forBinding.type, scope);
  const [s1, slot] = bindLocal(scope, forBinding.name);
  const [s2, position] = Option.match(forBinding.position, {
    onNone: (): readonly [Scope, number | undefined] => [s1, undefined],
    onSome: (eqName) => bindLocal(s1, eqName),
  });
  return [s2, { items, slot, position, type, allowingEmpty: forBinding.allowingEmpty }];
};

// -----------------------------------------------------------------------------
// Stages
// -----------------------------------------------------------------------------

/** A tuple an `order by` or `group by` has collected: the FLWOR's slots' values, and its keys. */
interface Collected {
  readonly values: ReadonlyArray<Held>;
  readonly keys: ReadonlyArray<AtomicValue | undefined>;
}

/** One evaluation of a FLWOR: its results, and the state of its stages. */
interface Run {
  readonly out: Array<Item>;
  /** Tuples collected by each `order by` / `group by`, by its index. */
  readonly collected: Array<Array<Collected>>;
  /** How many tuples each `count` clause has numbered, by its index. */
  readonly counts: Array<number>;
}

/** The rest of a FLWOR from some clause on. */
interface Stage {
  /** Take a tuple (the FLWOR's slots set in `ctx.frame`). */
  readonly tuple: (ctx: Ctx, run: Run) => void;
  /** The tuple stream has ended. */
  readonly end: (ctx: Ctx, run: Run) => void;
}

/** What compiling the clauses from one on needs: the variables bound so far, and stage indices. */
interface Compiling {
  readonly clauses: ReadonlyArray<ClauseT>;
  readonly ret: ExprT;
  readonly compileExpr: CompileExpr;
  /** How many stages have state in a {@link Run}. */
  readonly indices: { collected: number; counts: number };
}

type Rest = (scope: Scope, slots: ReadonlyArray<number>) => Stage;

/** Run `step` for each item of a sequence, gathering what every step needs. */
const gatherItems = (items: Held, step: (item: Item, index: number) => void): void => {
  let at = 0;
  suspending(
    () => {
      iterate(items, (item, index) => {
        at = index;
        step(item, index);
        return true;
      });
    },
    (suspended) =>
      gatherRest(suspended, at, (run) =>
        iterate(sliceOf(items, BigInt(at + 1), heldSize(items)), (item, index) =>
          run(() => step(item, at + 1 + index)),
        ),
      ),
  );
};

/** A stage that passes each tuple on unchanged but for `each`. */
const streaming = (next: Stage, each: (ctx: Ctx, run: Run) => void): Stage => ({
  tuple: each,
  end: next.end,
});

const forStage = (
  forBinding: ForBinding,
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  compiling: Compiling,
  offset: number,
): Stage => {
  const [inner, bound] = bindFor(forBinding, scope, compiling.compileExpr);
  const next = rest(inner, [
    ...slots,
    bound.slot,
    ...(bound.position === undefined ? [] : [bound.position]),
  ]);
  // `allowing empty` over an empty sequence: one tuple, with the variable empty.
  const emptyTuple = (ctx: Ctx, run: Run): void => {
    ctx.frame[bound.slot] = checkType(bound.type, empty, offset);
    if (bound.position !== undefined) ctx.frame[bound.position] = integerValue(0);
    next.tuple(ctx, run);
  };
  const bind = (ctx: Ctx, run: Run, item: Item, index: number): void => {
    ctx.frame[bound.slot] = checkType(bound.type, [item], offset);
    if (bound.position !== undefined) ctx.frame[bound.position] = integerValue(index + 1);
    next.tuple(ctx, run);
  };
  return streaming(next, (ctx, run) => {
    const items = bound.items(ctx);
    if (bound.allowingEmpty && heldSize(items) === 0n) {
      emptyTuple(ctx, run);
      return;
    }
    gatherItems(items, (item, index) => bind(ctx, run, item, index));
  });
};

const letStage = (
  second: {
    readonly name: ForBinding["name"];
    readonly type: Option.Option<SequenceTypeT>;
    readonly value: ExprT;
  },
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  compiling: Compiling,
  offset: number,
): Stage => {
  const code = asLazy(compiling.compileExpr(second.value, scope));
  const type = optionalType(second.type, scope);
  const [inner, slot] = bindLocal(scope, second.name);
  const next = rest(inner, [...slots, slot]);
  return streaming(next, (ctx, run) => {
    ctx.frame[slot] = checkType(type, code(ctx), offset);
    next.tuple(ctx, run);
  });
};

/** Several bindings of one clause, each a clause of its own. */
const chainBindings = <B>(
  bindings: ReadonlyArray<B>,
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  one: (b: B, s: Scope, slots: ReadonlyArray<number>, r: Rest) => Stage,
): Stage => {
  const go = (index: number, state: Scope, bound: ReadonlyArray<number>): Stage => {
    const binding = bindings[index];
    return binding === undefined
      ? rest(state, bound)
      : one(binding, state, bound, (next, more) => go(index + 1, next, more));
  };
  return go(0, scope, slots);
};

const countStage = (
  name: ForBinding["name"],
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  compiling: Compiling,
): Stage => {
  const [inner, slot] = bindLocal(scope, name);
  const index = compiling.indices.counts;
  compiling.indices.counts += 1;
  const next = rest(inner, [...slots, slot]);
  return streaming(next, (ctx, run) => {
    const sum = (run.counts[index] ?? 0) + 1;
    run.counts[index] = sum;
    ctx.frame[slot] = integerValue(sum);
    next.tuple(ctx, run);
  });
};

// ---- window -------------------------------------------------------------------

type WindowT = Extract<ClauseT, { readonly _tag: "Window" }>;
type ConditionT = WindowT["start"];

/** A window condition's variables' slots, and its `when` compiled where they are bound. */
interface Condition {
  readonly current: number | undefined;
  readonly position: number | undefined;
  readonly previous: number | undefined;
  readonly next: number | undefined;
  readonly when: Code;
}

const bindOptional = (
  scope: Scope,
  name: Option.Option<ForBinding["name"]>,
): readonly [Scope, number | undefined] =>
  Option.match(name, {
    onNone: (): readonly [Scope, number | undefined] => [scope, undefined],
    onSome: (eqName) => bindLocal(scope, eqName),
  });

const condition = (
  cond: ConditionT,
  scope: Scope,
  compiling: Compiling,
): readonly [Scope, Condition] => {
  const [s1, current] = bindOptional(scope, cond.vars.current);
  const [s2, position] = bindOptional(s1, cond.vars.position);
  const [s3, previous] = bindOptional(s2, cond.vars.previous);
  const [s4, next] = bindOptional(s3, cond.vars.next);
  return [s4, { current, position, previous, next, when: compiling.compileExpr(cond.when, s4) }];
};

const conditionSlots = (cond: Condition): ReadonlyArray<number> =>
  [cond.current, cond.position, cond.previous, cond.next].filter((start) => start !== undefined);

/** Bind a condition's variables for the item at index `index`. */
const setCondition = (ctx: Ctx, cond: Condition, items: Sequence, index: number): void => {
  const at = (innerIndex: number): Sequence => {
    const item = items[innerIndex];
    return item === undefined ? empty : [item];
  };
  if (cond.current !== undefined) ctx.frame[cond.current] = at(index);
  if (cond.position !== undefined) ctx.frame[cond.position] = integerValue(index + 1);
  if (cond.previous !== undefined) ctx.frame[cond.previous] = at(index - 1);
  if (cond.next !== undefined) ctx.frame[cond.next] = at(index + 1);
};

const windowStage = (
  window: WindowT,
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  compiling: Compiling,
): Stage => {
  const code = compiling.compileExpr(window.in, scope);
  const type = optionalType(window.type, scope);
  const [afterStart, start] = condition(window.start, scope, compiling);
  const [afterEnd, end] = Option.match(window.end, {
    onNone: (): readonly [Scope, Condition | undefined] => [afterStart, undefined],
    onSome: (windowCondition) => condition(windowCondition, afterStart, compiling),
  });
  const [inner, slot] = bindLocal(afterEnd, window.name);
  const next = rest(inner, [
    ...slots,
    ...conditionSlots(start),
    ...(end === undefined ? [] : conditionSlots(end)),
    slot,
  ]);
  return streaming(next, (ctx, run) => {
    const items = code(ctx);
    const last = items.length - 1;
    const startsAt = (index: number): boolean => {
      setCondition(ctx, start, items, index);
      return ebv(start.when(ctx), window.offset);
    };
    const endsAt = (value: number, amount: number): boolean => {
      if (end === undefined) return false;
      setCondition(ctx, start, items, value);
      setCondition(ctx, end, items, amount);
      return ebv(end.when(ctx), window.offset);
    };
    const emit = (value: number, amount: number): void => {
      setCondition(ctx, start, items, value);
      if (end !== undefined) setCondition(ctx, end, items, amount);
      ctx.frame[slot] = checkType(type, items.slice(value, amount + 1), window.offset);
      next.tuple(ctx, run);
    };
    /** The window starting at `s`: up to where its end condition first holds, or to the last item. */
    const fromStart = (value: number): number => {
      const found = Iterable.findFirst(Iterable.range(value, last), (innerIndex) =>
        endsAt(value, innerIndex),
      );
      const orElse = Option.getOrElse(found, () => -1);
      if (orElse >= 0) emit(value, orElse);
      else if (!window.onlyEnd) emit(value, last);
      return orElse >= 0 ? orElse + 1 : items.length;
    };
    if (window.sliding) {
      items.forEach((_, index) => {
        if (startsAt(index)) fromStart(index);
      });
      return;
    }
    if (end !== undefined) {
      // A tumbling window: the next one may start only after this one ends.
      items.reduce(
        (free, _, index) => (index >= free && startsAt(index) ? fromStart(index) : free),
        0,
      );
      return;
    }
    // Without an end condition, a tumbling window ends where the next one starts.
    const starts = Array.filter(
      Array.makeBy(items.length, (index) => index),
      startsAt,
    );
    gatherMap(starts, (value, position) => emit(value, (starts[position + 1] ?? items.length) - 1));
  });
};

// ---- order by -------------------------------------------------------------------

/** The collation of an `order by` / `group by` spec: the one it names, else the default collation. */
const collationOfSpec = (
  written: Option.Option<string>,
  context: StaticContext,
  offset: number,
): Collation =>
  collationFor(
    Option.getOrElse(written, () => context.defaultCollation),
    context.baseUri,
    offset,
  );

/** A key of `order by` or `group by`: at most one atomic value, `xs:untypedAtomic` as `xs:string`. */
const keyOf = (value: Sequence, what: string, offset: number): AtomicValue | undefined => {
  const atoms = unwrap(atomize(value), offset);
  const [atomicValue] = atoms;
  if (atoms.length > 1)
    return raise("XPTY0004", `${what} must be at most one atomic value`, offset);
  if (atomicValue === undefined) return undefined;
  return atomicValue.type === AtomicTypes.untypedAtomic
    ? AtomicValue.string(atomicString(atomicValue))
    : atomicValue;
};

const isNaNKey = (atomicValue: AtomicValue): boolean =>
  Predicate.isNumber(atomicValue.value) && Number.isNaN(atomicValue.value);

interface OrderKey {
  readonly code: Code;
  readonly descending: boolean;
  readonly emptyGreatest: boolean;
  readonly collation: Collation;
}

/** Where a key sorts by kind: the empty sequence first or last, NaN next to it. */
const rank = (atomicValue: AtomicValue | undefined, emptyGreatest: boolean): number => {
  if (atomicValue === undefined) return emptyGreatest ? 3 : 0;
  if (isNaNKey(atomicValue)) return emptyGreatest ? 2 : 1;
  return emptyGreatest ? 1 : 2;
};

const compareKeys = (
  keys: ReadonlyArray<OrderKey>,
  firstCollected: Collected,
  secondCollected: Collected,
  tz: number,
  offset: number,
): number =>
  keys.reduce((total, key, index) => {
    if (total !== 0) return total;
    const firstKey = firstCollected.keys[index];
    const secondKey = secondCollected.keys[index];
    const ra = rank(firstKey, key.emptyGreatest);
    const rb = rank(secondKey, key.emptyGreatest);
    const difference =
      ra !== rb ||
      firstKey === undefined ||
      secondKey === undefined ||
      isNaNKey(firstKey) ||
      isNaNKey(secondKey)
        ? ra - rb
        : orderCompare(firstKey, secondKey, tz, offset, key.collation.compare);
    return key.descending ? -difference : difference;
  }, 0);

const orderStage = (
  orderBy: Extract<ClauseT, { readonly _tag: "OrderBy" }>,
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  compiling: Compiling,
): Stage => {
  const context = scope.statics.context;
  const keys = orderBy.specs.map((spec: OrderSpec): OrderKey => ({
    code: compiling.compileExpr(spec.expr, scope),
    descending: spec.descending,
    emptyGreatest: Option.getOrElse(spec.emptyGreatest, () => context.emptyOrder === "greatest"),
    collation: collationOfSpec(spec.collation, context, orderBy.offset),
  }));
  const index = compiling.indices.collected;
  compiling.indices.collected += 1;
  const next = rest(scope, slots);
  return {
    tuple: (ctx, run) => {
      const collected = (run.collected[index] ??= []);
      collected.push({
        values: slots.map((slot) => ctx.frame[slot] ?? empty),
        keys: keys.map((key) => keyOf(key.code(ctx), "an order by key", orderBy.offset)),
      });
    },
    end: (ctx, run) => {
      const collected = run.collected[index] ?? [];
      run.collected[index] = [];
      const tz = ctx.dyn.implicitTimezone;
      // `Array.prototype.sort` is stable, so `stable order by` needs nothing more.
      gatherMap(
        collected.toSorted((left, right) => compareKeys(keys, left, right, tz, orderBy.offset)),
        (target) => {
          slots.forEach((slot, position) => {
            ctx.frame[slot] = target.values[position] ?? empty;
          });
          next.tuple(ctx, run);
        },
      );
      next.end(ctx, run);
    },
  };
};

// ---- group by -------------------------------------------------------------------

/**
 * A grouping key's bucket: keys equal under `fn:deep-equal` (XQuery 3.1
 * §3.12.4: `eq`, NaN equal to NaN, the implicit timezone for values without
 * one) always share one, so only keys in the same bucket are compared.
 */
const groupingBucket = (atomicValue: AtomicValue | undefined, collation: Collation): string =>
  atomicValue === undefined ? "()" : equalityBucket(atomicValue, collation.bucket);

/** Whether two grouping keys, each at most one atomic value, are equal for grouping. */
const sameGroupingKey = (
  firstAtomicValue: AtomicValue | undefined,
  secondAtomicValue: AtomicValue | undefined,
  implicitTimezone: number,
  collation: Collation,
): boolean =>
  firstAtomicValue === undefined || secondAtomicValue === undefined
    ? firstAtomicValue === secondAtomicValue
    : atomicDeepEqual(firstAtomicValue, secondAtomicValue, implicitTimezone, collation.compare);

/** A group: the tuples whose grouping keys are equal, and the first one's keys. */
interface Group {
  readonly keys: ReadonlyArray<AtomicValue | undefined>;
  readonly members: Array<Collected>;
}

/** A `$k := expr` grouping spec's binding, computed before the grouping. */
interface GroupingLet {
  readonly slot: number;
  readonly value: Code;
}

interface GroupingVar {
  readonly slot: number;
  readonly type: SeqType | undefined;
  readonly collation: Collation;
}

const groupStage = (
  groupBy: Extract<ClauseT, { readonly _tag: "GroupBy" }>,
  scope: Scope,
  slots: ReadonlyArray<number>,
  rest: Rest,
  compiling: Compiling,
): Stage => {
  const context = scope.statics.context;
  // `group by $k := e` is `let $k := e` before the grouping: every value first, then the names.
  const [inner, lets] = groupBy.specs.reduce<readonly [Scope, ReadonlyArray<GroupingLet>]>(
    ([sc, acc], spec) =>
      Option.match(spec.value, {
        onNone: () => [sc, acc],
        onSome: (innerValue) => {
          const value = compiling.compileExpr(innerValue, sc);
          const [next, slot] = bindLocal(sc, spec.name);
          return [next, [...acc, { slot, value }]];
        },
      }),
    [scope, []],
  );
  const vars = groupBy.specs.map((spec): GroupingVar => {
    const bound = HashMap.get(inner.vars, clark(resolve(inner, spec.name, "variable")));
    const slot =
      Option.isSome(bound) && bound.value.kind === "local"
        ? slotIn(inner.layout, bound.value.binding)
        : raise("XQST0094", "a grouping variable is not bound by the FLWOR", spec.name.offset);
    return {
      slot,
      type: optionalType(spec.type, inner),
      collation: collationOfSpec(spec.collation, context, groupBy.offset),
    };
  });
  const all = Array.dedupe([
    ...slots,
    ...lets.map((groupingLet) => groupingLet.slot),
    ...vars.map((groupingVar) => groupingVar.slot),
  ]);
  const grouping = vars.map((groupingVar) => groupingVar.slot);
  const index = compiling.indices.collected;
  compiling.indices.collected += 1;
  const next = rest(inner, all);
  return {
    tuple: (ctx, run) => {
      lets.forEach((groupingLet) => {
        ctx.frame[groupingLet.slot] = groupingLet.value(ctx);
      });
      const keys = vars.map((groupingVar) => {
        const atoms = unwrap(
          atomize(toArray(ctx.frame[groupingVar.slot] ?? empty, groupBy.offset)),
          groupBy.offset,
        );
        checkType(groupingVar.type, atoms, groupBy.offset);
        return keyOf(atoms, "a grouping key", groupBy.offset);
      });
      (run.collected[index] ??= []).push({
        values: all.map((start) => ctx.frame[start] ?? empty),
        keys,
      });
    },
    end: (ctx, run) => {
      const collected = run.collected[index] ?? [];
      run.collected[index] = [];
      const timezone = ctx.dyn.implicitTimezone;
      const plain = collationFor(codepointCollation, Option.none(), groupBy.offset);
      const collationAt = (position: number): Collation => vars[position]?.collation ?? plain;
      const groups = collected.reduce(
        (acc, target) => {
          const keys = target.keys;
          const id = keys
            .map((key, position) => groupingBucket(key, collationAt(position)))
            .join("\u0000");
          const candidates = Option.getOrElse(HashMap.get(acc.byBucket, id), () => []);
          const known = candidates.find((group) =>
            keys.every((key, position) =>
              sameGroupingKey(key, group.keys[position], timezone, collationAt(position)),
            ),
          );
          if (known !== undefined) known.members.push(target);
          else {
            const group: Group = { keys, members: [target] };
            acc.order.push(group);
            acc.byBucket = HashMap.set(acc.byBucket, id, [...candidates, group]);
          }
          return acc;
        },
        {
          order: Array.empty<Group>(),
          byBucket: HashMap.empty<string, ReadonlyArray<Group>>(),
        },
      ).order;
      gatherMap(groups, ({ members }) => {
        const [first] = members;
        all.forEach((start, position) => {
          const found = grouping.indexOf(start);
          const key = found >= 0 ? first?.keys[found] : undefined;
          ctx.frame[start] =
            found >= 0
              ? key === undefined
                ? empty
                : [key]
              : concat(members.map((member) => member.values[position] ?? empty));
        });
        next.tuple(ctx, run);
      });
      next.end(ctx, run);
    },
  };
};

// -----------------------------------------------------------------------------
// The pipeline
// -----------------------------------------------------------------------------

const stageAt = (
  index: number,
  scope: Scope,
  slots: ReadonlyArray<number>,
  compiling: Compiling,
): Stage => {
  const clause = compiling.clauses[index];
  if (clause === undefined) {
    const code = compiling.compileExpr(compiling.ret, scope);
    return {
      tuple: (ctx, run) => {
        run.out.push(...code(ctx));
      },
      end: () => {},
    };
  }
  const rest: Rest = (state, more) => stageAt(index + 1, state, more, compiling);
  return Clause.$match(clause, {
    For: ({ bindings, offset }) =>
      chainBindings(bindings, scope, slots, rest, (forBinding, state, bound, result) =>
        forStage(forBinding, state, bound, result, compiling, offset),
      ),
    Let: ({ bindings, offset }) =>
      chainBindings(bindings, scope, slots, rest, (letBinding, state, bound, result) =>
        letStage(letBinding, state, bound, result, compiling, offset),
      ),
    Where: ({ condition: cond, offset }) => {
      const test = compiling.compileExpr(cond, scope);
      const next = rest(scope, slots);
      return streaming(next, (ctx, run) => {
        if (ebv(test(ctx), offset)) next.tuple(ctx, run);
      });
    },
    Count: ({ name }) => countStage(name, scope, slots, rest, compiling),
    Window: (window) => windowStage(window, scope, slots, rest, compiling),
    GroupBy: (groupBy) => groupStage(groupBy, scope, slots, rest, compiling),
    OrderBy: (orderBy) => orderStage(orderBy, scope, slots, rest, compiling),
  });
};

/** Compile a FLWOR expression. */
export const flwor = (
  entry: Extract<ExprT, { readonly _tag: "Flwor" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const compiling: Compiling = {
    clauses: entry.clauses,
    ret: entry.return,
    compileExpr,
    indices: { collected: 0, counts: 0 },
  };
  const first = stageAt(0, scope, [], compiling);
  return (ctx) => {
    const run: Run = { out: [], collected: [], counts: [] };
    first.tuple(ctx, run);
    first.end(ctx, run);
    return run.out;
  };
};
