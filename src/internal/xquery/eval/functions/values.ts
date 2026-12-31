/**
 * Small helpers the libraries of built-in functions share: building result
 * sequences and reading arguments that the function conversion rules have
 * already converted to their declared types.
 */
import * as Array from "effect/Array";
import { isValidNCName } from "../../../../Name.ts";
import { AtomicValue } from "../../atomic.ts";
import { ArrayItem, isNode, MapItem, stringValue, type Item, type Sequence } from "../../item.ts";
import type { XdmNode } from "../../node.ts";
import { raise, unwrap } from "../raise.ts";
import { contextItem } from "../runtime.ts";
import type { BuiltinSpec, Call } from "./define.ts";

/** A single `xs:boolean`. */
export const bool = (flag: boolean): Sequence => [AtomicValue.boolean(flag)];

/** A single `xs:integer`. */
export const int = (count: number | bigint): Sequence => [AtomicValue.integer(BigInt(count))];

/** A single `xs:string`. */
export const str = (state: string): Sequence => [AtomicValue.string(state)];

/** The `i`th argument (the empty sequence past the last). */
export const arg = (args: ReadonlyArray<Sequence>, index: number): Sequence => args[index] ?? [];

/** Whether an argument is the empty sequence. */
export const isEmpty = (sequence: Sequence): boolean => Array.isReadonlyArrayEmpty(sequence);

/** The string an optional `xs:string?` argument stands for: `""` when it is empty. */
export const text = (sequence: Sequence | undefined): string => {
  const [first] = sequence ?? [];
  return first === undefined ? "" : unwrap(stringValue(first));
};

/** The characters (code points, not UTF-16 units) of a string. */
export const chars = (state: string): ReadonlyArray<string> => Array.fromIterable(state);

/** The one item of a converted argument, as its declared type guarantees it is. */
const only = <A>(sequence: Sequence, guard: (item: Item) => item is Item & A): A => {
  const [item] = sequence;
  return item !== undefined && guard(item)
    ? item
    : raise("XPTY0004", "an argument does not have its declared type");
};

/** The map of a `map(*)` argument. */
export const mapOf = (sequence: Sequence): MapItem =>
  only(sequence, (item): item is MapItem => item instanceof MapItem);

/** The array of an `array(*)` argument. */
export const arrayOf = (sequence: Sequence): ArrayItem =>
  only(sequence, (item): item is ArrayItem => item instanceof ArrayItem);

/** The atomic value of a single atomic argument. */
export const atomOf = (sequence: Sequence): AtomicValue =>
  only(sequence, (item): item is AtomicValue => item instanceof AtomicValue);

/** The atomic value of an optional atomic argument. */
export const optionalAtom = (sequence: Sequence): AtomicValue | undefined => {
  const [item] = sequence;
  return item instanceof AtomicValue ? item : undefined;
};

/** The atomic values of an atomic sequence argument. */
export const atomsOf = (sequence: Sequence): ReadonlyArray<AtomicValue> =>
  sequence.filter((item): item is AtomicValue => item instanceof AtomicValue);

/** The context item, which must be a node: `err:XPTY0004` otherwise. */
export const contextNode = (call: Call): XdmNode => {
  const item = contextItem(call.ctx, call.offset);
  return isNode(item) ? item : raise("XPTY0004", "the context item is not a node", call.offset);
};

/** The node of an optional `node()?` argument. */
export const optionalNode = (sequence: Sequence): XdmNode | undefined => {
  const [item] = sequence;
  return item !== undefined && isNode(item) ? item : undefined;
};

/**
 * The Clark name (`{uri}local`) an EQName string stands for: `local` (in no
 * namespace), `prefix:local` with the prefix statically known, or
 * `Q{uri}local`, after trimming whitespace; `undefined` when it is none of
 * these or its prefix is unbound.
 */
export const clarkOfEQName = (state: string, call: Call): string | undefined => {
  const trimmed = state.trim();
  const braced = /^Q\{([^{}]*)\}(.*)$/.exec(trimmed);
  if (braced !== null) {
    const [, uri = "", local = ""] = braced;
    return isValidNCName(local) ? `{${uri.trim()}}${local}` : undefined;
  }
  const colon = trimmed.indexOf(":");
  const local = trimmed.slice(colon + 1);
  if (!isValidNCName(local)) return undefined;
  if (colon < 0) return `{}${local}`;
  const prefix = trimmed.slice(0, colon);
  const uri = isValidNCName(prefix) ? call.statics.namespace(prefix) : undefined;
  return uri === undefined ? undefined : `{${uri}}${local}`;
};

/**
 * A function of an optional node, also defined with no argument (the
 * context node, `err:XPTY0004` when it is not a node): `fn:name`,
 * `fn:root`, `fn:path` and the like.
 */
export const ofNode = (
  name: string,
  result: string,
  transform: (node: XdmNode | undefined, call: Call) => Sequence,
): ReadonlyArray<BuiltinSpec> => [
  { name, params: [], result, focus: true, impl: (_, call) => transform(contextNode(call), call) },
  {
    name,
    params: ["node()?"],
    result,
    impl: (args, call) => transform(optionalNode(arg(args, 0)), call),
  },
];
