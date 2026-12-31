/**
 * The JSON functions of F&O 3.1 §17.5: `parse-json`, `json-doc`,
 * `json-to-xml` and `xml-to-json`.
 *
 * JSON text is read in one pass over its tokens (a regular expression splits
 * it), with an explicit stack of open objects and arrays, so neither long
 * nor deeply nested input uses the call stack. Numbers are `xs:double`s;
 * `null` is the empty sequence (`parse-json`) or an `fn:null` element
 * (`json-to-xml`). The `liberal` option accepts nothing beyond RFC 7159.
 */
import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { XmlAttribute, XmlElement } from "../../../../Xml/Node.ts";
import { attribute, document, element, qname, text as textNode } from "../../../nodes.ts";
import { quote } from "../../../quote.ts";
import { AtomicValue, atomicString } from "../../atomic.ts";
import { ArrayItem, atomize, isNode, MapItem, type Sequence } from "../../item.ts";
import { AtomicTypes } from "../../types.ts";
import { XdmNode } from "../../node.ts";
import { Namespaces } from "../../parser/builtins.ts";
import { castAtomic } from "../cast.ts";
import { catching, orElse, raise, raiseError, unwrap } from "../raise.ts";
import { arityOf, callFunction, fetchResource, isCallable } from "../runtime.ts";
import type { BuiltinSpec, Call } from "./define.ts";
import { arg, mapOf, optionalAtom, text } from "./values.ts";
import { maybe } from "../../../optional.ts";

// -----------------------------------------------------------------------------
// Options
// -----------------------------------------------------------------------------

interface Options {
  readonly liberal: boolean;
  readonly duplicates: "reject" | "use-first" | "use-last" | "retain";
  readonly escape: boolean;
  readonly validate: boolean;
  readonly fallback: ((s: string) => string) | undefined;
  readonly indent: boolean;
}

const badOption = (what: string, call: Call): never =>
  raise("XPTY0004", `the JSON option ${what} has the wrong type`, call.offset);

/** An option's one atomic value: the map's value atomized, as F&O 3.1 §17.4 has options converted. */
const optionAtom = (sequence: Sequence, name: string, call: Call): AtomicValue => {
  const atoms = unwrap(atomize(sequence), call.offset);
  const [atomicValue] = atoms;
  return atoms.length === 1 && atomicValue !== undefined ? atomicValue : badOption(name, call);
};

const booleanOption = (mapItem: MapItem, name: string, fallback: boolean, call: Call): boolean =>
  Option.match(mapItem.get(AtomicValue.string(name)), {
    onNone: () => fallback,
    onSome: (sequence) => {
      const { value } = optionAtom(sequence, name, call);
      return Predicate.isBoolean(value) ? value : badOption(name, call);
    },
  });

const optionsOf = (
  sequence: Sequence | undefined,
  call: Call,
  duplicates: Options["duplicates"],
  allowRetain: boolean,
): Options => {
  const empty =
    sequence === undefined || Array.isReadonlyArrayEmpty(sequence)
      ? MapItem.empty
      : mapOf(sequence);
  const dup = Option.match(empty.get(AtomicValue.string("duplicates")), {
    onNone: () => duplicates,
    onSome: (value) => {
      const atomicStringText = atomicString(optionAtom(value, "duplicates", call));
      // F&O 3.1 §17.4 and §17.5.1: `retain` is for json-to-xml, `use-last` for parse-json.
      return atomicStringText === "reject" ||
        atomicStringText === "use-first" ||
        (allowRetain && atomicStringText === "retain") ||
        (!allowRetain && atomicStringText === "use-last")
        ? atomicStringText
        : raise(
            "FOJS0005",
            `"${atomicStringText}" is not a value of the duplicates option`,
            call.offset,
          );
    },
  });
  const fallback = Option.map(empty.get(AtomicValue.string("fallback")), (value) => {
    const [item] = value;
    if (value.length !== 1 || item === undefined || !isCallable(item) || arityOf(item) !== 1)
      return badOption("fallback", call);
    return (escaped: string) =>
      text(callFunction(item, [[AtomicValue.string(escaped)]], call.offset));
  });
  const escape = booleanOption(empty, "escape", false, call);
  if (escape && Option.isSome(fallback))
    raise("FOJS0005", "the escape and fallback options cannot both be given", call.offset);
  return {
    liberal: booleanOption(empty, "liberal", false, call),
    duplicates: dup,
    escape,
    validate: booleanOption(empty, "validate", false, call),
    fallback: Option.getOrUndefined(fallback),
    indent: booleanOption(empty, "indent", false, call),
  };
};

// -----------------------------------------------------------------------------
// Strings
// -----------------------------------------------------------------------------

const isXmlCode = (code: number): boolean =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);

const hex4 = (code: number): string => `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;

/** The characters of JSON's two-character escapes, by the letter after the backslash. */
const shortEscapes: HashMap.HashMap<string, string> = /*#__PURE__*/ HashMap.make(
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
);

/** The two-character escape of a control character JSON has one for (`\n`, …). */
const controlEscape = (ch: string): string | undefined =>
  ch === "\b"
    ? "\\b"
    : ch === "\f"
      ? "\\f"
      : ch === "\n"
        ? "\\n"
        : ch === "\r"
          ? "\\r"
          : ch === "\t"
            ? "\\t"
            : undefined;

/** The decoded code units of a JSON string's body, `err:FOJS0001` for a bad escape or a raw control character. */
const decodeUnits = (body: string, call: Call): ReadonlyArray<number | string> =>
  Array.fromIterable(body.matchAll(/\\u([0-9a-fA-F]{4})|\\(.)|\\$|[^\\]+/gsu)).flatMap(
    (match): ReadonlyArray<number | string> => {
      const [whole, code, short] = match;
      if (code !== undefined) return [Number.parseInt(code, 16)];
      if (short !== undefined) {
        return Option.match(HashMap.get(shortEscapes, short), {
          onNone: () => raise("FOJS0001", `\\${short} is not a JSON escape`, call.offset),
          onSome: (character) => [character],
        });
      }
      if (whole === "\\")
        return raise("FOJS0001", "a JSON string ends in a backslash", call.offset);
      return Array.fromIterable(whole).some((character) => (character.codePointAt(0) ?? 0) < 0x20)
        ? raise("FOJS0001", "a JSON string has an unescaped control character", call.offset)
        : [whole];
    },
  );

/**
 * A JSON string's value: escapes decoded, and characters XML doesn't allow
 * (unpaired surrogates too) replaced by U+FFFD or by the fallback function;
 * with `escape`, special characters are kept as JSON escapes instead.
 */
const jsonString = (body: string, options: Options, call: Call): string => {
  const units = decodeUnits(body, call);
  // Join the \uXXXX units first, so escaped surrogate pairs become one character.
  const joined = units
    .map((unit) => (Predicate.isNumber(unit) ? String.fromCharCode(unit) : unit))
    .join("");
  return Array.fromIterable(joined)
    .map((ch) => {
      const codePoint = ch.codePointAt(0) ?? 0;
      const bad = !isXmlCode(codePoint);
      if (options.escape) {
        if (ch === "\\") return "\\\\";
        if (bad || codePoint < 0x20 || codePoint === 0x7f) {
          return controlEscape(ch) ?? hex4(codePoint);
        }
        return ch;
      }
      if (!bad) return ch;
      return options.fallback === undefined ? "�" : options.fallback(hex4(codePoint));
    })
    .join("");
};

/** The options when none are given. */
const defaults: Options = {
  liberal: false,
  duplicates: "use-first",
  escape: false,
  validate: false,
  fallback: undefined,
  indent: false,
};

// -----------------------------------------------------------------------------
// Parsing
// -----------------------------------------------------------------------------

/** A parsed JSON value, before it becomes XDM. */
type Json = Data.TaggedEnum<{
  JString: { readonly value: string };
  JNumber: { readonly value: string };
  JBoolean: { readonly value: boolean };
  JNull: { readonly value: "null" };
  JArray: { readonly members: ReadonlyArray<Json> };
  JObject: { readonly entries: ReadonlyArray<readonly [key: string, raw: string, value: Json]> };
}>;

const Json = Data.taggedEnum<Json>();

const jsonNull: Json = Json.JNull({ value: "null" });

/** An object or array being read, and what it expects next. */
interface Frame {
  readonly kind: "array" | "object";
  readonly items: Array<Json>;
  readonly keys: Array<readonly [string, string]>;
  /** `value`, `key`, `colon`, `comma` (or the end). */
  expect: "value" | "key" | "colon" | "comma" | "first";
}

const tokens =
  /[ \t\n\r]+|"((?:[^"\\]|\\[^])*)"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\]:,]|[^]/gu;

/** The state of a read: the open objects and arrays, innermost last, and the finished top-level value. */
interface Reader {
  readonly stack: Array<Frame>;
  readonly done: Array<Json>;
  readonly syntax: (what: string) => never;
}

/** Whether the innermost open container (or the top level) takes a value next. */
const takesValue = (reader: Reader): boolean => {
  const top = reader.stack.at(-1);
  if (top === undefined) return Array.isArrayEmpty(reader.done);
  return top.expect === "value" || (top.kind === "array" && top.expect === "first");
};

/** A finished value, put where the reader is. */
const put = (reader: Reader, value: Json): void => {
  if (!takesValue(reader)) reader.syntax("a value where none is allowed");
  const top = reader.stack.at(-1);
  if (top === undefined) {
    reader.done.push(value);
    return;
  }
  top.items.push(value);
  top.expect = "comma";
};

/** `}` or `]`: the innermost container, finished. */
const close = (reader: Reader, token: string): void => {
  const want = token === "}" ? "object" : "array";
  const top = reader.stack.pop();
  if (top === undefined || top.kind !== want || (top.expect !== "comma" && top.expect !== "first"))
    reader.syntax(`an unexpected ${token}`);
  put(
    reader,
    want === "array"
      ? Json.JArray({ members: top.items })
      : Json.JObject({
          entries: top.keys.map(
            ([key, raw], index) => [key, raw, top.items[index] ?? jsonNull] as const,
          ),
        }),
  );
};

/** `:` or `,`: what the innermost container expects next. */
const separator = (reader: Reader, token: string): void => {
  const top = reader.stack.at(-1);
  if (top === undefined) reader.syntax(`an unexpected ${token}`);
  if (token === ":" && top.kind === "object" && top.expect === "colon") top.expect = "value";
  else if (token === "," && top.expect === "comma")
    top.expect = top.kind === "object" ? "key" : "value";
  else reader.syntax(`an unexpected ${token}`);
};

/** A string token: a key in an object that expects one, a value otherwise. */
const stringToken = (reader: Reader, body: string, options: Options, call: Call): void => {
  const top = reader.stack.at(-1);
  if (top?.kind === "object" && (top.expect === "key" || top.expect === "first")) {
    top.keys.push([jsonString(body, options, call), body]);
    top.expect = "colon";
    return;
  }
  put(reader, Json.JString({ value: jsonString(body, options, call) }));
};

/** A literal or number token, as its value. */
const scalar = (reader: Reader, token: string): Json => {
  if (token === "true" || token === "false") return Json.JBoolean({ value: token === "true" });
  if (token === "null") return jsonNull;
  return /^-?\d/.test(token)
    ? Json.JNumber({ value: token })
    : reader.syntax(`unexpected ${quote(token)}`);
};

/** Read one token. */
const step = (
  reader: Reader,
  token: string,
  body: string | undefined,
  options: Options,
  call: Call,
) => {
  if (/^[ \t\n\r]/.test(token)) return;
  if (body !== undefined) return stringToken(reader, body, options, call);
  if (token === "{" || token === "[") {
    if (!takesValue(reader)) reader.syntax(`an unexpected ${token}`);
    reader.stack.push({
      kind: token === "{" ? "object" : "array",
      items: [],
      keys: [],
      expect: "first",
    });
    return;
  }
  if (token === "}" || token === "]") return close(reader, token);
  if (token === ":" || token === ",") return separator(reader, token);
  return put(reader, scalar(reader, token));
};

/** Read JSON text into its value: `err:FOJS0001` when it is not JSON. */
const readJson = (input: string, options: Options, call: Call): Json => {
  const reader: Reader = {
    stack: [],
    done: [],
    syntax: (what) => raise("FOJS0001", `invalid JSON: ${what}`, call.offset),
  };
  Array.fromIterable(input.matchAll(tokens)).forEach(([token, body]) =>
    step(reader, token, body, options, call),
  );
  if (Array.isArrayNonEmpty(reader.stack))
    return reader.syntax("the input ends inside an object or array");
  return reader.done[0] ?? reader.syntax("there is no value");
};

/** An object's entries with duplicate keys resolved as the option says: `err:FOJS0003` to reject them. */
const deduplicate = (
  entries: ReadonlyArray<readonly [string, string, Json]>,
  options: Options,
  call: Call,
): ReadonlyArray<readonly [string, string, Json]> => {
  if (options.duplicates === "retain") return entries;
  // A `HashMap`, not a record: `__proto__` is a key like any other.
  const kept = HashMap.fromIterable(
    (options.duplicates === "use-last" ? entries : Array.reverse(entries)).map(
      (entry) => [entry[0], entry] as const,
    ),
  );
  if (options.duplicates === "reject" && HashMap.size(kept) < entries.length)
    return raise("FOJS0003", "a JSON object has duplicate keys", call.offset);
  // By identity: `Option.contains` would also keep an equal duplicate.
  return entries.filter((entry) => Option.getOrUndefined(HashMap.get(kept, entry[0])) === entry);
};

const toXdm = (json: Json, options: Options, call: Call): Sequence =>
  Json.$match(json, {
    JString: ({ value }) => [AtomicValue.string(value)],
    JNumber: ({ value }) => [AtomicValue.double(Number(value))],
    JBoolean: ({ value }) => [AtomicValue.boolean(value)],
    JNull: () => [],
    JArray: ({ members }) => [new ArrayItem(members.map((member) => toXdm(member, options, call)))],
    JObject: ({ entries }) => [
      MapItem.fromEntries(
        deduplicate(entries, options, call).map(
          ([key, , value]) => [AtomicValue.string(key), toXdm(value, options, call)] as const,
        ),
      ),
    ],
  });

const parseJson = (input: Sequence, options: Options, call: Call): Sequence => {
  const atomicValue = optionalAtom(input);
  return atomicValue === undefined
    ? []
    : toXdm(readJson(atomicString(atomicValue), options, call), options, call);
};

/** The text of a JSON document, fetched as `fn:unparsed-text` fetches it. */
const fetchJson = (href: string, call: Call): string => {
  const base = Option.getOrUndefined(call.statics.baseUri);
  const uri =
    URL.parse(href, base)?.href ?? raise("FOUT1170", `${href} cannot be resolved`, call.offset);
  // F&O 3.1 §17.5.4: no encoding is asked for, so bytes that don't decode are
  // err:FOUT1200 (the encoding cannot be determined), not unparsed-text's FOUT1190.
  const got = catching(
    () => fetchResource(call.ctx.dyn, { kind: "text", uri, encoding: undefined }, call.offset),
    (error) =>
      error.code.local === "FOUT1190"
        ? raise("FOUT1200", error.description, call.offset)
        : raiseError(error, call.offset),
  );
  return Predicate.isString(got)
    ? got.replace(/^﻿/, "")
    : raise("FOUT1170", `${href} is not a text`, call.offset);
};

// -----------------------------------------------------------------------------
// json-to-xml
// -----------------------------------------------------------------------------

const fn = (local: string) => qname(null, local, Namespaces.fn);

/** Whether a string's escaped form (with `escape`) has any escape in it. */
const hasEscape = (state: string): boolean => state.includes("\\");

const jsonElement = (
  json: Json,
  key: readonly [string, string] | undefined,
  options: Options,
  call: Call,
): XmlElement => {
  const keyAttributes: ReadonlyArray<XmlAttribute> =
    key === undefined
      ? []
      : [
          attribute(qname(null, "key", null), key[0]),
          ...(options.escape && hasEscape(key[0])
            ? [attribute(qname(null, "escaped-key", null), "true")]
            : []),
        ];
  return Json.$match(json, {
    JString: ({ value }) =>
      element(
        fn("string"),
        [
          ...keyAttributes,
          ...(options.escape && hasEscape(value)
            ? [attribute(qname(null, "escaped", null), "true")]
            : []),
        ],
        value === "" ? [] : [textNode(value)],
      ),
    JNumber: ({ value }) => element(fn("number"), keyAttributes, [textNode(value)]),
    JBoolean: ({ value }) => element(fn("boolean"), keyAttributes, [textNode(String(value))]),
    JNull: () => element(fn("null"), keyAttributes, []),
    JArray: ({ members }) =>
      element(
        fn("array"),
        keyAttributes,
        members.map((member) => jsonElement(member, undefined, options, call)),
      ),
    JObject: ({ entries }) =>
      element(
        fn("map"),
        keyAttributes,
        deduplicate(entries, options, call).map(([value, raw, innerValue]) =>
          jsonElement(innerValue, [value, raw], options, call),
        ),
      ),
  });
};

const jsonToXml = (input: Sequence, options: Options, call: Call): Sequence => {
  const atomicValue = optionalAtom(input);
  if (atomicValue === undefined) return [];
  if (options.validate)
    return raise(
      "FOJS0004",
      "json-to-xml cannot validate: schema validation is not supported",
      call.offset,
    );
  const root = jsonElement(
    readJson(atomicString(atomicValue), options, call),
    undefined,
    options,
    call,
  );
  const withNamespace = element(
    root.name,
    [attribute(qname(null, "xmlns", null), Namespaces.fn), ...root.attributes],
    root.children,
  );
  return [
    XdmNode.fromDocument(
      document(Option.none(), Option.none(), [withNamespace]),
      maybe("baseUri", Option.getOrUndefined(call.statics.baseUri)),
    ),
  ];
};

// -----------------------------------------------------------------------------
// xml-to-json
// -----------------------------------------------------------------------------

const invalidXml = (what: string, call: Call): never =>
  raise("FOJS0006", `the XML is not a JSON representation: ${what}`, call.offset);

const isFn = (xdmNode: XdmNode): boolean =>
  Option.exists(xdmNode.name, (qName) => Option.contains(qName.namespace, Namespaces.fn));

const localName = (xdmNode: XdmNode): string =>
  Option.match(xdmNode.name, { onNone: () => "", onSome: (qName) => qName.local });

/** A string as JSON writes it: `"` and `\` escaped, control characters as escapes, `/` as `\/`. */
const writeString = (state: string): string =>
  `"${Array.fromIterable(state)
    .map((ch) => {
      const codePoint = ch.codePointAt(0) ?? 0;
      if (ch === '"') return '\\"';
      if (ch === "\\") return "\\\\";
      if (ch === "/") return "\\/";
      if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
        return controlEscape(ch) ?? hex4(codePoint);
      }
      return ch;
    })
    .join("")}"`;

/** An escaped string (`escaped="true"`) as JSON: its escapes kept, checked, and other characters written as `writeString` would. */
const writeEscaped = (state: string, call: Call): string => {
  // Escapes are consumed whole, so `\\` is one escape and the backslash after it starts the next.
  if (state.replace(/\\(?:[bfnrt"\\/]|u[0-9a-fA-F]{4})/g, "").includes("\\"))
    return raise("FOJS0007", `"${state}" has an invalid JSON escape`, call.offset);
  return `"${Array.fromIterable(state.matchAll(/\\(?:u[0-9a-fA-F]{4}|.)|[^\\]+/gsu))
    .map(([part]) => (part.startsWith("\\") ? part : writeString(part).slice(1, -1)))
    .join("")}"`;
};

const attributeValue = (xdmNode: XdmNode, local: string): string | undefined =>
  xdmNode.attributes.find((value) =>
    Option.exists(value.name, (qName) => qName.local === local && Option.isNone(qName.namespace)),
  )?.stringValue;

const isTrue = (state: string | undefined, call: Call): boolean => {
  if (state === undefined) return false;
  const trimText = state.trim();
  if (trimText === "true" || trimText === "1") return true;
  if (trimText === "false" || trimText === "0") return false;
  return invalidXml(`"${state}" is not a boolean`, call);
};

/** The element children of a map or array, checking that there is only whitespace text besides. */
const memberElements = (xdmNode: XdmNode, call: Call): ReadonlyArray<XdmNode> =>
  xdmNode.children.flatMap((child) => {
    if (child.kind === "element") return [child];
    if (child.kind === "text" && child.stringValue.trim() !== "")
      return invalidXml(`${localName(xdmNode)} has text content`, call);
    return [];
  });

const writeJson = (xdmNode: XdmNode, call: Call, inMap: boolean): string => {
  if (xdmNode.kind === "document") {
    const [root] = memberElements(xdmNode, call);
    return root === undefined
      ? invalidXml("there is no element", call)
      : writeJson(root, call, false);
  }
  if (xdmNode.kind !== "element" || !isFn(xdmNode))
    return invalidXml("an element not in the fn namespace", call);
  const kind = localName(xdmNode);
  const foreign = xdmNode.attributes.some((value) =>
    Option.exists(
      value.name,
      // F&O 3.1 §17.5.3: attributes in no namespace other than these are errors,
      // as are any in the fn namespace; the three are accepted (and ignored)
      // wherever they don't apply.
      (qName) =>
        Option.contains(qName.namespace, Namespaces.fn) ||
        (Option.isNone(qName.namespace) &&
          !["key", "escaped-key", "escaped"].includes(qName.local)),
    ),
  );
  if (foreign) return invalidXml(`an attribute on ${kind} is not allowed`, call);
  if (inMap && attributeValue(xdmNode, "key") === undefined)
    return invalidXml("a map member has no key", call);
  const write = writers[kind];
  return write === undefined
    ? invalidXml(`fn:${kind} is not a JSON element`, call)
    : write(xdmNode, call);
};

/** A map member's key, compared by `value` and written as `json`. */
interface JsonKey {
  readonly value: string;
  readonly json: string;
}

/** A map member's key: its string value (for comparing keys) and as JSON, an escaped key (`escaped-key`) keeping its escapes. */
const keyOf = (xdmNode: XdmNode, call: Call): JsonKey => {
  const key = attributeValue(xdmNode, "key") ?? "";
  if (!isTrue(attributeValue(xdmNode, "escaped-key"), call))
    return { value: key, json: writeString(key) };
  const json = writeEscaped(key, call);
  return { value: jsonString(json.slice(1, -1), defaults, call), json };
};

/** How each element of the JSON vocabulary is written as JSON. */
/** The JSON writer of each element of the vocabulary, by local name. */
interface Writers {
  readonly [local: string]: (n: XdmNode, call: Call) => string;
}

const writers: Writers = {
  null: (xdmNode, call) =>
    Array.isReadonlyArrayEmpty(
      xdmNode.children.filter(
        (child) => child.kind !== "comment" && child.kind !== "processing-instruction",
      ),
    )
      ? "null"
      : invalidXml("null has content", call),
  boolean: (xdmNode, call) => (isTrue(xdmNode.stringValue, call) ? "true" : "false"),
  number: (xdmNode, call) => {
    const atomicData = orElse(
      () => castAtomic(AtomicValue.string(xdmNode.stringValue), AtomicTypes.double).value,
      Number.NaN,
    );
    const naN = Predicate.isNumber(atomicData) ? atomicData : Number.NaN;
    return Number.isFinite(naN)
      ? atomicString(AtomicValue.double(naN))
      : invalidXml(`"${xdmNode.stringValue}" is not a JSON number`, call);
  },
  string: (xdmNode, call) => {
    if (xdmNode.children.some((child) => child.kind === "element"))
      return invalidXml("string has element content", call);
    return isTrue(attributeValue(xdmNode, "escaped"), call)
      ? writeEscaped(xdmNode.stringValue, call)
      : writeString(xdmNode.stringValue);
  },
  array: (xdmNode, call) =>
    `[${memberElements(xdmNode, call)
      .map((memberElement) => writeJson(memberElement, call, false))
      .join(",")}]`,
  map: (xdmNode, call) => {
    const members = memberElements(xdmNode, call);
    const keys = members.map((member) => keyOf(member, call));
    if (Array.dedupe(keys.map((key) => key.value)).length !== keys.length)
      return invalidXml("a map has duplicate keys", call);
    return `{${members.map((member, index) => `${keys[index]?.json ?? '""'}:${writeJson(member, call, true)}`).join(",")}}`;
  },
};

const opens = (token: string | undefined): boolean => token === "{" || token === "[";
const closes = (token: string | undefined): boolean => token === "}" || token === "]";
const line = (depth: number): string => `\n${"  ".repeat(depth)}`;

/**
 * Compact JSON laid out over lines, two spaces to a level (`indent`): F&O
 * 3.1 §17.5.3 leaves the layout to the implementation. Strings are copied
 * whole, so their punctuation is never taken for structure.
 */
const indentJson = (compact: string): string => {
  const pieces = Array.map(
    Array.fromIterable(compact.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^"{}[\]:,]+/gsu)),
    ([token]) => token,
  );
  const [, laidOut] = Array.mapAccum(pieces, 0, (depth, token, index) => {
    // An empty map or array stays `{}` / `[]`.
    if (opens(token))
      return closes(pieces[index + 1])
        ? ([depth, token] as const)
        : ([depth + 1, token + line(depth + 1)] as const);
    if (closes(token))
      return opens(pieces[index - 1])
        ? ([depth, token] as const)
        : ([depth - 1, line(depth - 1) + token] as const);
    if (token === ",") return [depth, token + line(depth)] as const;
    return [depth, token === ":" ? ": " : token] as const;
  });
  return laidOut.join("");
};

const xmlToJson = (input: Sequence, options: Options, call: Call): Sequence => {
  const [item] = input;
  if (item === undefined) return [];
  if (!isNode(item)) return invalidXml("not a node", call);
  const compact = writeJson(item, call, false);
  return [AtomicValue.string(options.indent ? indentJson(compact) : compact)];
};

/** `fn:json-doc`, with or without its options. */
const jsonDoc = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  const href = optionalAtom(arg(args, 0));
  return href === undefined
    ? []
    : parseJson(
        [AtomicValue.string(fetchJson(atomicString(href), call))],
        optionsOf(args[1], call, "use-first", false),
        call,
      );
};

/** The JSON functions. */
export const json: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:parse-json",
    params: ["xs:string?"],
    result: "item()?",
    impl: (args, call) =>
      parseJson(arg(args, 0), optionsOf(undefined, call, "use-first", false), call),
  },
  {
    name: "fn:parse-json",
    params: ["xs:string?", "map(*)"],
    result: "item()?",
    impl: (args, call) =>
      parseJson(arg(args, 0), optionsOf(arg(args, 1), call, "use-first", false), call),
  },
  {
    name: "fn:json-doc",
    params: ["xs:string?"],
    result: "item()?",
    impl: jsonDoc,
  },
  {
    name: "fn:json-doc",
    params: ["xs:string?", "map(*)"],
    result: "item()?",
    impl: jsonDoc,
  },
  {
    name: "fn:json-to-xml",
    params: ["xs:string?"],
    result: "document-node()?",
    impl: (args, call) =>
      jsonToXml(arg(args, 0), optionsOf(undefined, call, "use-first", true), call),
  },
  {
    name: "fn:json-to-xml",
    params: ["xs:string?", "map(*)"],
    result: "document-node()?",
    impl: (args, call) =>
      jsonToXml(arg(args, 0), optionsOf(arg(args, 1), call, "use-first", true), call),
  },
  {
    name: "fn:xml-to-json",
    params: ["node()?"],
    result: "xs:string?",
    impl: (args, call) =>
      xmlToJson(arg(args, 0), optionsOf(undefined, call, "use-first", false), call),
  },
  {
    name: "fn:xml-to-json",
    params: ["node()?", "map(*)"],
    result: "xs:string?",
    impl: (args, call) =>
      xmlToJson(arg(args, 0), optionsOf(arg(args, 1), call, "use-first", false), call),
  },
];
