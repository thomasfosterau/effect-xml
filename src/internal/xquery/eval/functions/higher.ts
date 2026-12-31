/**
 * Higher-order functions (F&O 3.1 §16: `function-lookup`, `function-name`,
 * `for-each`, `filter`, `fold-left`, `fold-right`, `for-each-pair`, `sort`,
 * `apply`), and the rest of the map and array functions (§17).
 *
 * Function arguments arrive already coerced to their declared function
 * types, so calling one applies the function conversion rules to what it is
 * given and returns. `fn:sort` and `array:sort` are stable.
 */
import * as Array from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { QName } from "../../../../Name.ts";
import { AtomicValue } from "../../atomic.ts";
import {
  ArrayItem,
  atomize,
  effectiveBooleanValue,
  FunctionItem,
  MapItem,
  sameKey,
  type Sequence,
} from "../../item.ts";
import { orderAtomic } from "../compare.ts";
import { gatherFilter, gatherMap } from "../gather.ts";
import { raise, unwrap } from "../raise.ts";
import { callFunction, isCallable } from "../runtime.ts";
import { collationArg, collationNamed, type Collation } from "./collation.ts";
import type { BuiltinSpec, Call } from "./define.ts";
import { arg, arrayOf, atomOf, isEmpty, mapOf, text } from "./values.ts";

const isQName = Schema.is(QName);

/** The function of a `function(…)` argument. */
const functionOf = (sequence: Sequence): FunctionItem | MapItem | ArrayItem => {
  const [item] = sequence;
  return item !== undefined && isCallable(item)
    ? item
    : raise("XPTY0004", "an argument does not have its declared function type");
};

const call1 = (
  item: FunctionItem | MapItem | ArrayItem,
  call: Call,
  ...args: ReadonlyArray<Sequence>
) => callFunction(item, args, call.offset);

/** A predicate's result, which its type makes a single `xs:boolean`. */
const truth = (sequence: Sequence, call: Call): boolean =>
  unwrap(effectiveBooleanValue(sequence), call.offset);

// -----------------------------------------------------------------------------
// Sorting
// -----------------------------------------------------------------------------

const isNaNValue = (atomicValue: AtomicValue): boolean =>
  Predicate.isNumber(atomicValue.value) && Number.isNaN(atomicValue.value);

/** Compare two sort keys item by item: NaN first, a shorter key before a longer one it starts. */
const compareKeys = (
  firstAtomicValues: ReadonlyArray<AtomicValue>,
  secondAtomicValues: ReadonlyArray<AtomicValue>,
  collation: Collation,
  call: Call,
): number => {
  const differing = Array.findFirst(
    Array.zip(firstAtomicValues, secondAtomicValues),
    ([firstAtomicValue, secondAtomicValue]) => {
      if (isNaNValue(firstAtomicValue) || isNaNValue(secondAtomicValue))
        return isNaNValue(firstAtomicValue) !== isNaNValue(secondAtomicValue);
      return (
        orderAtomic(
          firstAtomicValue,
          secondAtomicValue,
          call.ctx.dyn.implicitTimezone,
          collation.compare,
          call.offset,
        ) !== 0
      );
    },
  );
  return Option.match(differing, {
    onNone: () => firstAtomicValues.length - secondAtomicValues.length,
    onSome: ([firstAtomicValue, secondAtomicValue]) =>
      isNaNValue(firstAtomicValue)
        ? -1
        : isNaNValue(secondAtomicValue)
          ? 1
          : orderAtomic(
              firstAtomicValue,
              secondAtomicValue,
              call.ctx.dyn.implicitTimezone,
              collation.compare,
              call.offset,
            ),
  });
};

/** Items sorted by their keys (stable). */
const sortBy = (
  items: ReadonlyArray<Sequence>,
  key: (item: Sequence) => Sequence,
  collation: Collation,
  call: Call,
): ReadonlyArray<Sequence> => {
  const keyed = items.map((item) => [unwrap(atomize(key(item)), call.offset), item] as const);
  type Keyed = (typeof keyed)[number];
  return Array.sort(keyed, (left: Keyed, right: Keyed) => {
    const compareKeysValue = compareKeys(left[0], right[0], collation, call);
    return compareKeysValue < 0 ? -1 : compareKeysValue > 0 ? 1 : 0;
  }).map(([, item]) => item);
};

/** The key function of a `sort` call's third argument, `fn:data` without one. */
const sortKey =
  (args: ReadonlyArray<Sequence>, call: Call) =>
  (item: Sequence): Sequence =>
    args.length > 2 ? call1(functionOf(arg(args, 2)), call, item) : item;

/** The collation of a `sort` call's second argument, which may be empty. */
const sortCollation = (args: ReadonlyArray<Sequence>, call: Call): Collation =>
  args.length > 1 && !isEmpty(arg(args, 1))
    ? collationNamed(text(arg(args, 1)), call)
    : collationArg([], 0, call);

const sortFunctions = (name: string, wrap: boolean): ReadonlyArray<BuiltinSpec> => {
  const input = wrap ? "array(*)" : "item()*";
  const impl: BuiltinSpec["impl"] = (args, call) => {
    const members = wrap ? arrayOf(arg(args, 0)).members : arg(args, 0).map((item) => [item]);
    const sorted = sortBy(members, sortKey(args, call), sortCollation(args, call), call);
    return wrap ? [new ArrayItem(sorted)] : sorted.flat();
  };
  return [
    { name, params: [input], result: input, impl },
    { name, params: [input, "xs:string?"], result: input, impl },
    {
      name,
      params: [input, "xs:string?", "function(item()*) as xs:anyAtomicType*"],
      result: input,
      impl,
    },
  ];
};

// -----------------------------------------------------------------------------
// fn: higher-order functions
// -----------------------------------------------------------------------------

const foldLeft = (
  items: ReadonlyArray<Sequence>,
  zero: Sequence,
  field: FunctionItem | MapItem | ArrayItem,
  call: Call,
): Sequence => Array.reduce(items, zero, (acc, item) => call1(field, call, acc, item));

const foldRight = (
  items: ReadonlyArray<Sequence>,
  zero: Sequence,
  field: FunctionItem | MapItem | ArrayItem,
  call: Call,
): Sequence => Array.reduceRight(items, zero, (acc, item) => call1(field, call, item, acc));

/** `fn:fold-left` or `fn:fold-right`: a fold over a sequence's items, each a sequence of one. */
const sequenceFold = (name: string, type: string, fold: typeof foldLeft): BuiltinSpec => ({
  name,
  params: ["item()*", "item()*", type],
  result: "item()*",
  impl: (args, call) =>
    fold(
      arg(args, 0).map((item) => [item]),
      arg(args, 1),
      functionOf(arg(args, 2)),
      call,
    ),
});

const fnHigherOrder: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:function-lookup",
    params: ["xs:QName", "xs:integer"],
    result: "function(*)?",
    impl: (args, call) => {
      const name = atomOf(arg(args, 0)).value;
      const arity = Number(atomOf(arg(args, 1)).value);
      const lookup = call.statics.lookup;
      return lookup === undefined || !isQName(name)
        ? []
        : Array.fromOption(lookup(name, arity, call.ctx, call.offset));
    },
  },
  {
    name: "fn:function-name",
    params: ["function(*)"],
    result: "xs:QName?",
    impl: (args) => {
      const item = functionOf(arg(args, 0));
      return item instanceof FunctionItem
        ? Array.fromOption(Option.map(item.name, (qName) => AtomicValue.qname(qName)))
        : [];
    },
  },
  {
    name: "fn:for-each",
    params: ["item()*", "function(item()) as item()*"],
    result: "item()*",
    impl: (args, call) => {
      const functionOfResult = functionOf(arg(args, 1));
      return gatherMap(arg(args, 0), (item) => call1(functionOfResult, call, [item])).flat();
    },
  },
  {
    name: "fn:filter",
    params: ["item()*", "function(item()) as xs:boolean"],
    result: "item()*",
    impl: (args, call) => {
      const functionOfResult = functionOf(arg(args, 1));
      return gatherFilter(arg(args, 0), (item) =>
        truth(call1(functionOfResult, call, [item]), call),
      );
    },
  },
  sequenceFold("fn:fold-left", "function(item()*, item()) as item()*", foldLeft),
  sequenceFold("fn:fold-right", "function(item(), item()*) as item()*", foldRight),
  {
    name: "fn:for-each-pair",
    params: ["item()*", "item()*", "function(item(), item()) as item()*"],
    result: "item()*",
    impl: (args, call) => {
      const item = functionOf(arg(args, 2));
      return gatherMap(Array.zip(arg(args, 0), arg(args, 1)), ([firstItem, secondItem]) =>
        call1(item, call, [firstItem], [secondItem]),
      ).flat();
    },
  },
  ...sortFunctions("fn:sort", false),
  {
    name: "fn:apply",
    params: ["function(*)", "array(*)"],
    result: "item()*",
    impl: (args, call) => {
      const item = functionOf(arg(args, 0));
      const members = arrayOf(arg(args, 1)).members;
      const arity = item instanceof FunctionItem ? item.arity : 1;
      return arity === members.length
        ? callFunction(item, members, call.offset)
        : raise(
            "FOAP0001",
            `the function takes ${arity} arguments, and the array has ${members.length} members`,
            call.offset,
          );
    },
  },
];

// -----------------------------------------------------------------------------
// map:
// -----------------------------------------------------------------------------

type Duplicates = "use-first" | "use-last" | "use-any" | "combine" | "reject";

const duplicatesOption = (options: MapItem, call: Call): Duplicates => {
  const value = options.get(AtomicValue.string("duplicates"));
  if (Option.isNone(value)) return "use-first";
  const [item] = value.value;
  const stringText = item instanceof AtomicValue ? String(item.value) : "";
  return stringText === "use-first" ||
    stringText === "use-last" ||
    stringText === "use-any" ||
    stringText === "combine" ||
    stringText === "reject"
    ? stringText
    : raise("FOJS0005", `"${stringText}" is not a value of the duplicates option`, call.offset);
};

/**
 * `map:merge`: the entries of every map, built in one pass (a map from many
 * small maps, as `map:merge(for … return map:entry(…))` builds, would cost an
 * immutable update per entry otherwise).
 */
const merge = (maps: ReadonlyArray<MapItem>, duplicates: Duplicates, call: Call): MapItem => {
  const [only] = maps;
  if (maps.length === 1 && only !== undefined) return only;
  const entries = maps.flatMap((map) => map.toEntries());
  // A later entry replaces an earlier one with the same key.
  if (duplicates === "use-last" || duplicates === "use-any") return MapItem.fromEntries(entries);
  if (duplicates === "use-first") return MapItem.fromEntries(Array.reverse(entries));
  const groups = Record.values(Array.groupBy(entries, ([key]) => sameKey(key)));
  if (duplicates === "reject" && groups.some((group) => group.length > 1))
    return raise("FOJS0003", "map:merge was given duplicate keys", call.offset);
  return MapItem.fromEntries(
    groups.map((group) => [group[0][0], group.flatMap(([, value]) => value)] as const),
  );
};

const mapsOf = (sequence: Sequence): ReadonlyArray<MapItem> =>
  sequence.filter((item): item is MapItem => item instanceof MapItem);

/** Every value of `key` in the maps anywhere inside `items`, outer ones first. */
const find = (items: Sequence, key: AtomicValue): ReadonlyArray<Sequence> =>
  items.flatMap((item): ReadonlyArray<Sequence> => {
    if (item instanceof MapItem)
      return [
        ...Array.fromOption(item.get(key)),
        ...item.toEntries().flatMap(([, value]) => find(value, key)),
      ];
    if (item instanceof ArrayItem) return item.members.flatMap((member) => find(member, key));
    return [];
  });

const mapFunctions: ReadonlyArray<BuiltinSpec> = [
  {
    name: "map:merge",
    params: ["map(*)*"],
    result: "map(*)",
    impl: (args, call) => [merge(mapsOf(arg(args, 0)), "use-first", call)],
  },
  {
    name: "map:merge",
    params: ["map(*)*", "map(*)"],
    result: "map(*)",
    impl: (args, call) => [
      merge(mapsOf(arg(args, 0)), duplicatesOption(mapOf(arg(args, 1)), call), call),
    ],
  },
  {
    name: "map:find",
    params: ["item()*", "xs:anyAtomicType"],
    result: "array(*)",
    impl: (args) => [new ArrayItem(find(arg(args, 0), atomOf(arg(args, 1))))],
  },
  {
    name: "map:put",
    params: ["map(*)", "xs:anyAtomicType", "item()*"],
    result: "map(*)",
    impl: (args) => [mapOf(arg(args, 0)).set(atomOf(arg(args, 1)), arg(args, 2))],
  },
  {
    name: "map:remove",
    params: ["map(*)", "xs:anyAtomicType*"],
    result: "map(*)",
    impl: (args) => [
      Array.reduce(arg(args, 1), mapOf(arg(args, 0)), (accumulated, item) =>
        item instanceof AtomicValue ? accumulated.remove(item) : accumulated,
      ),
    ],
  },
  {
    name: "map:for-each",
    params: ["map(*)", "function(xs:anyAtomicType, item()*) as item()*"],
    result: "item()*",
    impl: (args, call) => {
      const item = functionOf(arg(args, 1));
      return gatherMap(mapOf(arg(args, 0)).toEntries(), ([key, value]) =>
        call1(item, call, [key], value),
      ).flat();
    },
  },
];

// -----------------------------------------------------------------------------
// array:
// -----------------------------------------------------------------------------

const outOfBounds = (position: bigint | number, size: number, call: Call): never =>
  raise("FOAY0001", `the array has no member ${position} (its size is ${size})`, call.offset);

/** A 1-based position argument, checked to be within `1` to `max`. */
const positionIn = (sequence: Sequence, max: number, size: number, call: Call): number => {
  const value = atomOf(sequence).value;
  const count = Predicate.isBigInt(value) ? value : 0n;
  return count >= 1n && count <= BigInt(max) ? Number(count) : outOfBounds(count, size, call);
};

const subarray = (array: ArrayItem, start: Sequence, length: Sequence | undefined, call: Call) => {
  const size = array.size;
  const from = positionIn(start, size + 1, size, call);
  const len = length === undefined ? size - from + 1 : Number(atomOf(length).value);
  if (len < 0) return raise("FOAY0002", `the length ${len} is negative`, call.offset);
  if (from + len - 1 > size) return outOfBounds(from + len - 1, size, call);
  return [new ArrayItem(array.members.slice(from - 1, from - 1 + len))];
};

/** The members of items, arrays flattened at every depth. */
const flatten = (items: Sequence): Sequence =>
  items.flatMap((item): Sequence =>
    item instanceof ArrayItem ? item.members.flatMap((member) => flatten(member)) : [item],
  );

const arrayFunctions: ReadonlyArray<BuiltinSpec> = [
  {
    name: "array:put",
    params: ["array(*)", "xs:integer", "item()*"],
    result: "array(*)",
    impl: (args, call) => {
      const array = arrayOf(arg(args, 0));
      const at = positionIn(arg(args, 1), array.size, array.size, call);
      return [
        new ArrayItem(
          array.members.map((member, index) => (index + 1 === at ? arg(args, 2) : member)),
        ),
      ];
    },
  },
  {
    name: "array:append",
    params: ["array(*)", "item()*"],
    result: "array(*)",
    impl: (args) => [new ArrayItem([...arrayOf(arg(args, 0)).members, arg(args, 1)])],
  },
  {
    name: "array:subarray",
    params: ["array(*)", "xs:integer"],
    result: "array(*)",
    impl: (args, call) => subarray(arrayOf(arg(args, 0)), arg(args, 1), undefined, call),
  },
  {
    name: "array:subarray",
    params: ["array(*)", "xs:integer", "xs:integer"],
    result: "array(*)",
    impl: (args, call) => subarray(arrayOf(arg(args, 0)), arg(args, 1), arg(args, 2), call),
  },
  {
    name: "array:remove",
    params: ["array(*)", "xs:integer*"],
    result: "array(*)",
    impl: (args, call) => {
      const array = arrayOf(arg(args, 0));
      const positions = HashSet.fromIterable(
        arg(args, 1).map((item) => positionIn([item], array.size, array.size, call)),
      );
      return [
        new ArrayItem(array.members.filter((_, index) => !HashSet.has(positions, index + 1))),
      ];
    },
  },
  {
    name: "array:insert-before",
    params: ["array(*)", "xs:integer", "item()*"],
    result: "array(*)",
    impl: (args, call) => {
      const array = arrayOf(arg(args, 0));
      const at = positionIn(arg(args, 1), array.size + 1, array.size, call) - 1;
      const members = array.members;
      return [new ArrayItem([...members.slice(0, at), arg(args, 2), ...members.slice(at)])];
    },
  },
  {
    name: "array:head",
    params: ["array(*)"],
    result: "item()*",
    impl: (args, call) => {
      const array = arrayOf(arg(args, 0));
      return array.members[0] ?? outOfBounds(1, 0, call);
    },
  },
  {
    name: "array:tail",
    params: ["array(*)"],
    result: "array(*)",
    impl: (args, call) => {
      const array = arrayOf(arg(args, 0));
      return array.size === 0 ? outOfBounds(1, 0, call) : [new ArrayItem(array.members.slice(1))];
    },
  },
  {
    name: "array:reverse",
    params: ["array(*)"],
    result: "array(*)",
    impl: (args) => [new ArrayItem(Array.reverse(arrayOf(arg(args, 0)).members))],
  },
  {
    name: "array:join",
    params: ["array(*)*"],
    result: "array(*)",
    impl: (args) => [
      new ArrayItem(
        arg(args, 0).flatMap((item) => (item instanceof ArrayItem ? item.members : [])),
      ),
    ],
  },
  {
    name: "array:for-each",
    params: ["array(*)", "function(item()*) as item()*"],
    result: "array(*)",
    impl: (args, call) => {
      const item = functionOf(arg(args, 1));
      return [
        new ArrayItem(
          gatherMap(arrayOf(arg(args, 0)).members, (sequence) => call1(item, call, sequence)),
        ),
      ];
    },
  },
  {
    name: "array:filter",
    params: ["array(*)", "function(item()*) as xs:boolean"],
    result: "array(*)",
    impl: (args, call) => {
      const item = functionOf(arg(args, 1));
      return [
        new ArrayItem(
          gatherFilter(arrayOf(arg(args, 0)).members, (sequence) =>
            truth(call1(item, call, sequence), call),
          ),
        ),
      ];
    },
  },
  {
    name: "array:fold-left",
    params: ["array(*)", "item()*", "function(item()*, item()*) as item()*"],
    result: "item()*",
    impl: (args, call) =>
      foldLeft(arrayOf(arg(args, 0)).members, arg(args, 1), functionOf(arg(args, 2)), call),
  },
  {
    name: "array:fold-right",
    params: ["array(*)", "item()*", "function(item()*, item()*) as item()*"],
    result: "item()*",
    impl: (args, call) =>
      foldRight(arrayOf(arg(args, 0)).members, arg(args, 1), functionOf(arg(args, 2)), call),
  },
  {
    name: "array:for-each-pair",
    params: ["array(*)", "array(*)", "function(item()*, item()*) as item()*"],
    result: "array(*)",
    impl: (args, call) => {
      const item = functionOf(arg(args, 2));
      return [
        new ArrayItem(
          gatherMap(
            Array.zip(arrayOf(arg(args, 0)).members, arrayOf(arg(args, 1)).members),
            ([firstSequence, secondSequence]) => call1(item, call, firstSequence, secondSequence),
          ),
        ),
      ];
    },
  },
  ...sortFunctions("array:sort", true),
  {
    name: "array:flatten",
    params: ["item()*"],
    result: "item()*",
    impl: (args) => flatten(arg(args, 0)),
  },
];

/** The array and map functions beyond the core accessors, and the higher-order functions. */
export const higherOrder: ReadonlyArray<BuiltinSpec> = [
  ...fnHigherOrder,
  ...mapFunctions,
  ...arrayFunctions,
];
