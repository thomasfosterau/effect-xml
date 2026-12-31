/**
 * The string functions of F&O 3.1 §5–§6 beyond the core ones: code points,
 * comparison and collations, substrings, normalization, case, `translate`,
 * the substring matching functions, regular expressions (`regex.ts`),
 * `contains-token`, `collation-key` and the URI escaping functions.
 *
 * Positions and lengths count characters (code points), not UTF-16 units.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { AtomicValue } from "../../atomic.ts";
import { stringValue, type Sequence } from "../../item.ts";
import { AtomicTypes } from "../../types.ts";
import { toNumber } from "../cast.ts";
import { raise, unwrap } from "../raise.ts";
import { contextItem } from "../runtime.ts";
import {
  collationArg,
  collationNamed,
  collationOf,
  type Anchor,
  type Collation,
  type Span,
} from "./collation.ts";
import type { BuiltinSpec, Call } from "./define.ts";
import { analyzeString, compileRegex, matches, replace, tokenize } from "./regex.ts";
import { arg, atomOf, atomsOf, bool, chars, int, isEmpty, str, text } from "./values.ts";

/** Whether a code point is an XML 1.0 `Char`. */
const isXmlChar = (code: bigint): boolean =>
  code === 0x9n ||
  code === 0xan ||
  code === 0xdn ||
  (code >= 0x20n && code <= 0xd7ffn) ||
  (code >= 0xe000n && code <= 0xfffdn) ||
  (code >= 0x10000n && code <= 0x10ffffn);

const codepointsToString = (args: ReadonlyArray<Sequence>, call: Call): Sequence =>
  str(
    atomsOf(arg(args, 0))
      .map((atomicValue) => {
        const value = Predicate.isBigInt(atomicValue.value) ? atomicValue.value : -1n;
        return isXmlChar(value)
          ? String.fromCodePoint(Number(value))
          : raise(
              "FOCH0001",
              `${String(atomicValue.value)} is not the code point of an XML character`,
              call.offset,
            );
      })
      .join(""),
  );

/** `fn:substring`: the characters at positions `p` with `round(start) <= p < round(start) + round(length)`. */
const substring = (source: string, start: number, length: number): string => {
  const from = Math.round(start);
  const to = from + Math.round(length);
  if (Number.isNaN(from) || Number.isNaN(to)) return "";
  return chars(source)
    .filter((_, index) => index + 1 >= from && index + 1 < to)
    .join("");
};

/** XML whitespace, as `fn:normalize-space` takes it. */
const normalizeSpace = (state: string): string =>
  state.replace(/[\t\n\r ]+/g, " ").replace(/^ | $/g, "");

const normalizeUnicode = (state: string, form: string, call: Call): string => {
  const upperCase = form.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "").toUpperCase();
  if (upperCase === "") return state;
  if (upperCase === "NFC" || upperCase === "NFD" || upperCase === "NFKC" || upperCase === "NFKD")
    return state.normalize(upperCase);
  return raise("FOCH0003", `the normalization form ${form} is not supported`, call.offset);
};

const translate = (state: string, map: string, trans: string): string => {
  const from = chars(map);
  const to = chars(trans);
  return chars(state)
    .map((char) => {
      const found = from.indexOf(char);
      return found < 0 ? char : (to[found] ?? "");
    })
    .join("");
};

/** `fn:contains` and the other substring matching functions, under a collation. */
const substringMatch = (
  name: string,
  anchor: Anchor,
  transform: (s: string, found: Option.Option<Span>) => Sequence,
): ReadonlyArray<BuiltinSpec> =>
  [2, 3].map((arity): BuiltinSpec => ({
    name,
    params: arity === 2 ? ["xs:string?", "xs:string?"] : ["xs:string?", "xs:string?", "xs:string"],
    result: name.includes("substring") ? "xs:string" : "xs:boolean",
    impl: (args, call) => {
      const textText = text(arg(args, 0));
      return transform(
        textText,
        collationArg(args, 2, call).find(textText, text(arg(args, 1)), anchor),
      );
    },
  }));

/** `%XX` for each UTF-8 byte of a character. */
const percentEncode = (character: string): string =>
  Array.fromIterable(new TextEncoder().encode(character))
    .map((bound) => `%${bound.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");

const escapeUri = (state: string, keep: (c: string) => boolean): string =>
  chars(state)
    .map((char) => (keep(char) ? char : percentEncode(char)))
    .join("");

/** Printable ASCII, U+0020 to U+007E. */
const printable = (character: string): boolean => character >= " " && character <= "~";

const regexArgs = (args: ReadonlyArray<Sequence>, index: number, call: Call) =>
  compileRegex(
    text(arg(args, index)),
    args.length > index + 1 ? text(arg(args, index + 1)) : "",
    call.offset,
  );

/** A regex function at its two arities, with and without flags. */
const withFlags = (
  name: string,
  params: ReadonlyArray<string>,
  result: string,
  impl: BuiltinSpec["impl"],
): ReadonlyArray<BuiltinSpec> => [
  { name, params, result, impl },
  { name, params: [...params, "xs:string"], result, impl },
];

const regexFunctions: ReadonlyArray<BuiltinSpec> = [
  ...withFlags("fn:matches", ["xs:string?", "xs:string"], "xs:boolean", (args, call) =>
    bool(matches(text(arg(args, 0)), regexArgs(args, 1, call))),
  ),
  ...withFlags(
    "fn:replace",
    ["xs:string?", "xs:string", "xs:string"],
    "xs:string",
    (args, call) => {
      const regex = compileRegex(
        text(arg(args, 1)),
        args.length > 3 ? text(arg(args, 3)) : "",
        call.offset,
      );
      return str(replace(text(arg(args, 0)), regex, text(arg(args, 2)), call.offset));
    },
  ),
  {
    name: "fn:tokenize",
    params: ["xs:string?"],
    result: "xs:string*",
    impl: (args) => {
      const space = normalizeSpace(text(arg(args, 0)));
      return space === "" ? [] : space.split(" ").map((part) => AtomicValue.string(part));
    },
  },
  ...withFlags("fn:tokenize", ["xs:string?", "xs:string"], "xs:string*", (args, call) =>
    tokenize(text(arg(args, 0)), regexArgs(args, 1, call), call.offset).map((target) =>
      AtomicValue.string(target),
    ),
  ),
  ...withFlags("fn:analyze-string", ["xs:string?", "xs:string"], "element()", (args, call) => [
    analyzeString(text(arg(args, 0)), regexArgs(args, 1, call), call.offset),
  ]),
];

const containsToken = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  const collation = collationArg(args, 2, call);
  const token = text(arg(args, 1)).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
  return bool(
    token !== "" &&
      atomsOf(arg(args, 0)).some((atomicValue) =>
        unwrap(stringValue(atomicValue))
          .split(/[\t\n\r ]+/)
          .some((part) => collation.compare(part, token) === 0),
      ),
  );
};

/**
 * A collation key: three bytes per code point of the string as the collation
 * folds it, so keys order as the strings do. A collation that is only a
 * comparison (UCA, over `Intl.Collator`, which gives no sort keys) has none:
 * `err:FOCH0004`, as F&O allows.
 */
const collationKey = (state: string, collation: Collation, call: Call): Sequence => [
  new AtomicValue(
    AtomicTypes.base64Binary,
    new Uint8Array(
      chars(
        Option.match(collation.key, {
          onNone: () =>
            raise(
              "FOCH0004",
              `the collation ${collation.uri} cannot produce collation keys`,
              call.offset,
            ),
          onSome: (key) => key(state),
        }),
      ).flatMap((ch) => {
        const codePoint = ch.codePointAt(0) ?? 0;
        return [(codePoint >> 16) & 0xff, (codePoint >> 8) & 0xff, codePoint & 0xff];
      }),
    ),
  ),
];

const compareStrings = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  if (isEmpty(arg(args, 0)) || isEmpty(arg(args, 1))) return [];
  return int(
    Math.sign(collationArg(args, 2, call).compare(text(arg(args, 0)), text(arg(args, 1)))),
  );
};

/** The string functions. */
export const strings: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:codepoints-to-string",
    params: ["xs:integer*"],
    result: "xs:string",
    impl: codepointsToString,
  },
  {
    name: "fn:string-to-codepoints",
    params: ["xs:string?"],
    result: "xs:integer*",
    impl: (args) => chars(text(arg(args, 0))).flatMap((char) => int(char.codePointAt(0) ?? 0)),
  },
  {
    name: "fn:compare",
    params: ["xs:string?", "xs:string?"],
    result: "xs:integer?",
    impl: compareStrings,
  },
  {
    name: "fn:compare",
    params: ["xs:string?", "xs:string?", "xs:string"],
    result: "xs:integer?",
    impl: compareStrings,
  },
  {
    name: "fn:codepoint-equal",
    params: ["xs:string?", "xs:string?"],
    result: "xs:boolean?",
    impl: (args) =>
      isEmpty(arg(args, 0)) || isEmpty(arg(args, 1))
        ? []
        : bool(text(arg(args, 0)) === text(arg(args, 1))),
  },
  {
    name: "fn:substring",
    params: ["xs:string?", "xs:double"],
    result: "xs:string",
    impl: (args) => str(substring(text(arg(args, 0)), toNumber(atomOf(arg(args, 1))), Infinity)),
  },
  {
    name: "fn:substring",
    params: ["xs:string?", "xs:double", "xs:double"],
    result: "xs:string",
    impl: (args) =>
      str(
        substring(
          text(arg(args, 0)),
          toNumber(atomOf(arg(args, 1))),
          toNumber(atomOf(arg(args, 2))),
        ),
      ),
  },
  {
    name: "fn:normalize-space",
    params: [],
    result: "xs:string",
    focus: true,
    impl: (_, call) =>
      str(normalizeSpace(unwrap(stringValue(contextItem(call.ctx, call.offset)), call.offset))),
  },
  {
    name: "fn:normalize-space",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args) => str(normalizeSpace(text(arg(args, 0)))),
  },
  {
    name: "fn:normalize-unicode",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args, call) => str(normalizeUnicode(text(arg(args, 0)), "NFC", call)),
  },
  {
    name: "fn:normalize-unicode",
    params: ["xs:string?", "xs:string"],
    result: "xs:string",
    impl: (args, call) => str(normalizeUnicode(text(arg(args, 0)), text(arg(args, 1)), call)),
  },
  {
    name: "fn:upper-case",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args) => str(text(arg(args, 0)).toUpperCase()),
  },
  {
    name: "fn:lower-case",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args) => str(text(arg(args, 0)).toLowerCase()),
  },
  {
    name: "fn:translate",
    params: ["xs:string?", "xs:string", "xs:string"],
    result: "xs:string",
    impl: (args) => str(translate(text(arg(args, 0)), text(arg(args, 1)), text(arg(args, 2)))),
  },
  ...substringMatch("fn:contains", "first", (_, found) => bool(Option.isSome(found))),
  ...substringMatch("fn:starts-with", "start", (_, found) => bool(Option.isSome(found))),
  ...substringMatch("fn:ends-with", "end", (_, found) => bool(Option.isSome(found))),
  ...substringMatch("fn:substring-before", "first", (state, found) =>
    str(Option.match(found, { onNone: () => "", onSome: (span) => state.slice(0, span.start) })),
  ),
  ...substringMatch("fn:substring-after", "first", (state, found) =>
    str(Option.match(found, { onNone: () => "", onSome: (span) => state.slice(span.end) })),
  ),
  ...regexFunctions,
  {
    name: "fn:contains-token",
    params: ["xs:string*", "xs:string"],
    result: "xs:boolean",
    impl: containsToken,
  },
  {
    name: "fn:contains-token",
    params: ["xs:string*", "xs:string", "xs:string"],
    result: "xs:boolean",
    impl: containsToken,
  },
  {
    name: "fn:collation-key",
    params: ["xs:string"],
    result: "xs:base64Binary",
    impl: (args, call) => collationKey(text(arg(args, 0)), collationOf(undefined, call), call),
  },
  {
    name: "fn:collation-key",
    params: ["xs:string", "xs:string"],
    result: "xs:base64Binary",
    impl: (args, call) =>
      collationKey(text(arg(args, 0)), collationNamed(text(arg(args, 1)), call), call),
  },
  {
    name: "fn:default-collation",
    params: [],
    result: "xs:string",
    impl: (_, call) => str(call.statics.defaultCollation),
  },
  {
    name: "fn:encode-for-uri",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args) =>
      str(escapeUri(text(arg(args, 0)), (character) => /^[A-Za-z0-9\-_.~]$/.test(character))),
  },
  {
    name: "fn:iri-to-uri",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args) =>
      str(
        escapeUri(
          text(arg(args, 0)),
          (character) => printable(character) && !/^[ <>"{}|\\^`]$/.test(character),
        ),
      ),
  },
  {
    name: "fn:escape-html-uri",
    params: ["xs:string?"],
    result: "xs:string",
    impl: (args) => str(escapeUri(text(arg(args, 0)), printable)),
  },
];
