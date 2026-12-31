/**
 * The functions on sequences (F&O 3.1 §14: `index-of`, `distinct-values`,
 * `insert-before`, `remove`, `unordered`, `deep-equal` with a collation,
 * `trace`), on nodes (§2, §13: `has-children`, `innermost`, `outermost`,
 * `path`, `generate-id`, `nilled`, `base-uri`, `document-uri`, `lang`), on
 * QNames and namespaces (§10: `resolve-QName`, the `*-from-QName`
 * accessors, `in-scope-prefixes`, `namespace-uri-for-prefix`), and
 * `resolve-uri` and `implicit-timezone`.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isReference, resolveReference } from "../../../uri.ts";
import { isValidNCName, QName } from "../../../../Name.ts";
import { AtomicValue } from "../../atomic.ts";
import { isNode, type Sequence } from "../../item.ts";
import type { NodeKind, XdmNode } from "../../node.ts";
import { AtomicTypes } from "../../types.ts";
import { axisNodes, documentOrder } from "../axes.ts";
import { atomicDeepEqual, deepEqual, equalityBucket } from "../compare.ts";
import { raise } from "../raise.ts";
import { collationArg, type Collation } from "./collation.ts";
import type { BuiltinSpec, Call } from "./define.ts";
import {
  arg,
  atomOf,
  atomsOf,
  bool,
  contextNode,
  int,
  isEmpty,
  optionalAtom,
  ofNode,
  optionalNode,
  str,
  text,
} from "./values.ts";
import { uriOf } from "../../../qnames.ts";

const isQName = Schema.is(QName);

// -----------------------------------------------------------------------------
// Sequences
// -----------------------------------------------------------------------------

const isNaNValue = (atomicValue: AtomicValue): boolean =>
  Predicate.isNumber(atomicValue.value) && Number.isNaN(atomicValue.value);

/** Whether two values are equal as `index-of` takes it: `eq`, with incomparable values unequal. */
const equalForIndex = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  tz: number,
  collation: Collation,
): boolean =>
  !isNaNValue(firstAtomicValue) &&
  !isNaNValue(secondAtomicValue) &&
  atomicDeepEqual(firstAtomicValue, secondAtomicValue, tz, collation.compare);

const indexOf = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  const collation = collationArg(args, 2, call);
  const target = atomOf(arg(args, 1));
  const tz = call.ctx.dyn.implicitTimezone;
  return atomsOf(arg(args, 0)).flatMap((atomicValue, index) =>
    equalForIndex(atomicValue, target, tz, collation) ? int(index + 1) : [],
  );
};

const distinctValues = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  const collation = collationArg(args, 1, call);
  const tz = call.ctx.dyn.implicitTimezone;
  const strings = collation.compare;
  const [, kept] = Array.mapAccum(
    atomsOf(arg(args, 0)),
    HashMap.empty<string, ReadonlyArray<AtomicValue>>(),
    (seen, atomicValue) => {
      const key = equalityBucket(atomicValue, collation.bucket);
      const bucket = Option.getOrElse(HashMap.get(seen, key), () => []);
      return bucket.some((other) => atomicDeepEqual(atomicValue, other, tz, strings))
        ? [seen, []]
        : [HashMap.set(seen, key, [...bucket, atomicValue]), [atomicValue]];
    },
  );
  return kept.flat();
};

const position = (sequence: Sequence): number => Number(atomOf(sequence).value);

const sequenceFunctions: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:index-of",
    params: ["xs:anyAtomicType*", "xs:anyAtomicType"],
    result: "xs:integer*",
    impl: indexOf,
  },
  {
    name: "fn:index-of",
    params: ["xs:anyAtomicType*", "xs:anyAtomicType", "xs:string"],
    result: "xs:integer*",
    impl: indexOf,
  },
  {
    name: "fn:distinct-values",
    params: ["xs:anyAtomicType*"],
    result: "xs:anyAtomicType*",
    impl: distinctValues,
  },
  {
    name: "fn:distinct-values",
    params: ["xs:anyAtomicType*", "xs:string"],
    result: "xs:anyAtomicType*",
    impl: distinctValues,
  },
  {
    name: "fn:insert-before",
    params: ["item()*", "xs:integer", "item()*"],
    result: "item()*",
    impl: (args) => {
      const sequence = arg(args, 0);
      const at = Math.min(Math.max(position(arg(args, 1)), 1), sequence.length + 1) - 1;
      return [...sequence.slice(0, at), ...arg(args, 2), ...sequence.slice(at)];
    },
  },
  {
    name: "fn:remove",
    params: ["item()*", "xs:integer"],
    result: "item()*",
    impl: (args) => {
      const at = position(arg(args, 1));
      return arg(args, 0).filter((_, index) => index + 1 !== at);
    },
  },
  {
    name: "fn:unordered",
    params: ["item()*"],
    result: "item()*",
    impl: (args) => arg(args, 0),
  },
  {
    name: "fn:deep-equal",
    params: ["item()*", "item()*", "xs:string"],
    result: "xs:boolean",
    impl: (args, call) =>
      bool(
        deepEqual(
          arg(args, 0),
          arg(args, 1),
          call.ctx.dyn.implicitTimezone,
          collationArg(args, 2, call).compare,
        ),
      ),
  },
  {
    name: "fn:trace",
    params: ["item()*"],
    result: "item()*",
    impl: (args) => arg(args, 0),
  },
  {
    name: "fn:trace",
    params: ["item()*", "xs:string"],
    result: "item()*",
    impl: (args) => arg(args, 0),
  },
];

// -----------------------------------------------------------------------------
// Nodes
// -----------------------------------------------------------------------------

/** A function of a node, also defined with no argument (the context node): the empty sequence for `()`. */
const ofPresentNode = (
  name: string,
  result: string,
  transform: (node: XdmNode, call: Call) => Sequence,
): ReadonlyArray<BuiltinSpec> =>
  ofNode(name, result, (xdmNode, call) => (xdmNode === undefined ? [] : transform(xdmNode, call)));

const nodesOf = (sequence: Sequence): Array<XdmNode> => sequence.filter(isNode);

/** The ancestors of a node, nearest first. */
const ancestors = (xdmNode: XdmNode): ReadonlyArray<XdmNode> =>
  axisNodes("ancestor", xdmNode, () => true);

const innermost = (sequence: Sequence): Sequence => {
  const nodes = documentOrder(nodesOf(sequence));
  const containing = HashSet.fromIterable(
    nodes.flatMap((node) => ancestors(node).map((ancestor) => ancestor.identity)),
  );
  return nodes.filter((node) => !HashSet.has(containing, node.identity));
};

const outermost = (sequence: Sequence): Sequence => {
  const nodes = documentOrder(nodesOf(sequence));
  const present = HashSet.fromIterable(nodes.map((node) => node.identity));
  return nodes.filter(
    (node) => !ancestors(node).some((ancestor) => HashSet.has(present, ancestor.identity)),
  );
};

const fnNamespace = "http://www.w3.org/2005/xpath-functions";

const eqName = (qName: QName): string => `Q{${uriOf(qName) ?? ""}}${qName.local}`;

/** Whether two nodes have the same kind and name, as `fn:path` counts siblings. */
const sameKindAndName = (left: XdmNode, right: XdmNode): boolean =>
  left.kind === right.kind &&
  Option.makeEquivalence(
    (qName: QName, other: QName) => uriOf(qName) === uriOf(other) && qName.local === other.local,
  )(left.name, right.name);

/** How each kind of node is written as a step of `fn:path`, given its name and its position among its like siblings. */
const pathSteps: Readonly<Record<NodeKind, (name: QName | undefined, nth: number) => string>> = {
  element: (name, nth) => `${name === undefined ? "" : eqName(name)}[${nth}]`,
  attribute: (name) =>
    name === undefined
      ? "@"
      : Option.isNone(name.namespace)
        ? `@${name.local}`
        : `@${eqName(name)}`,
  text: (_, nth) => `text()[${nth}]`,
  comment: (_, nth) => `comment()[${nth}]`,
  "processing-instruction": (name, nth) => `processing-instruction(${name?.local ?? ""})[${nth}]`,
  namespace: (name) =>
    name === undefined
      ? `namespace::*[Q{${fnNamespace}}local-name()=""]`
      : `namespace::${name.local}`,
  document: () => "",
};

/** A node's step in its `fn:path`. */
const pathStep = (xdmNode: XdmNode): string => {
  const siblings = Option.match(xdmNode.parent, {
    onNone: () => [xdmNode],
    onSome: (part) => part.children,
  });
  const here = siblings.indexOf(xdmNode);
  const nth = siblings.filter(
    (sibling, index) => index <= here && sameKindAndName(sibling, xdmNode),
  ).length;
  return pathSteps[xdmNode.kind](Option.getOrUndefined(xdmNode.name), nth);
};

/** `fn:path`: the path from the root, `Q{…}root()` first when the root is not a document. */
const path = (xdmNode: XdmNode): string => {
  const chain = ancestors(xdmNode).toReversed();
  const [root] = chain;
  const top = root ?? xdmNode;
  if (top === xdmNode) return xdmNode.kind === "document" ? "/" : `Q{${fnNamespace}}root()`;
  const steps = [...chain.slice(1), xdmNode].map(pathStep).join("/");
  return top.kind === "document" ? `/${steps}` : `Q{${fnNamespace}}root()/${steps}`;
};

const anyURI = (option: Option.Option<string>): Sequence =>
  Array.fromOption(Option.map(option, (url) => AtomicValue.anyURI(url)));

const lang = (testlang: string, xdmNode: XdmNode): Sequence =>
  bool(
    Option.exists(xdmNode.lang, (line) => {
      const [firstText, secondText] = [line.toLowerCase(), testlang.toLowerCase()];
      return firstText === secondText || firstText.startsWith(`${secondText}-`);
    }),
  );

const nodeFunctions: ReadonlyArray<BuiltinSpec> = [
  ...ofPresentNode("fn:has-children", "xs:boolean", (xdmNode) =>
    bool(Array.isReadonlyArrayNonEmpty(xdmNode.children)),
  ),
  {
    name: "fn:innermost",
    params: ["node()*"],
    result: "node()*",
    impl: (args) => innermost(arg(args, 0)),
  },
  {
    name: "fn:outermost",
    params: ["node()*"],
    result: "node()*",
    impl: (args) => outermost(arg(args, 0)),
  },
  ...ofPresentNode("fn:path", "xs:string?", (xdmNode) => str(path(xdmNode))),
  ...ofPresentNode("fn:generate-id", "xs:string", (xdmNode) => str(xdmNode.identity)),
  ...ofPresentNode("fn:nilled", "xs:boolean?", (xdmNode) =>
    xdmNode.kind === "element" ? bool(false) : [],
  ),
  ...ofPresentNode("fn:base-uri", "xs:anyURI?", (xdmNode) => anyURI(xdmNode.baseUri)),
  ...ofPresentNode("fn:document-uri", "xs:anyURI?", (xdmNode) => anyURI(xdmNode.documentUri)),
  {
    name: "fn:lang",
    params: ["xs:string?"],
    result: "xs:boolean",
    focus: true,
    impl: (args, call) => lang(text(arg(args, 0)), contextNode(call)),
  },
  {
    name: "fn:lang",
    params: ["xs:string?", "node()"],
    result: "xs:boolean",
    impl: (args) => {
      const xdmNode = optionalNode(arg(args, 1));
      return xdmNode === undefined ? bool(false) : lang(text(arg(args, 0)), xdmNode);
    },
  },
];

// The `(): Sequence` for `fn:generate-id` and `fn:path` on an empty argument is
// `""` and `()`; `ofNode` returns `()` for both, so generate-id is redefined.
const generateIdEmpty: BuiltinSpec = {
  name: "fn:generate-id",
  params: ["node()?"],
  result: "xs:string",
  impl: (args) => {
    const xdmNode = optionalNode(arg(args, 0));
    return str(xdmNode === undefined ? "" : xdmNode.identity);
  },
};

// -----------------------------------------------------------------------------
// QNames and namespaces
// -----------------------------------------------------------------------------

const qnameArg = (sequence: Sequence): QName | undefined => {
  const atomicValue = optionalAtom(sequence);
  return atomicValue !== undefined && isQName(atomicValue.value) ? atomicValue.value : undefined;
};

/** The namespace bindings in scope on an element, by prefix (`""` for the default namespace). */
const inScope = (element: XdmNode): ReadonlyArray<readonly [string, string]> =>
  element.namespaces.map((ns) => [
    Option.match(ns.name, { onNone: () => "", onSome: (qName) => qName.local }),
    ns.stringValue,
  ]);

const resolveQName = (lexical: string, element: XdmNode, call: Call): Sequence => {
  const colon = lexical.indexOf(":");
  const prefix = colon < 0 ? "" : lexical.slice(0, colon);
  const local = lexical.slice(colon + 1);
  if (!isValidNCName(local) || (colon >= 0 && !isValidNCName(prefix)))
    return raise("FOCA0002", `${lexical} is not a lexical QName`, call.offset);
  const uri = inScope(element).find(([part]) => part === prefix)?.[1];
  if (uri === undefined && prefix !== "")
    return raise("FONS0004", `the prefix ${prefix} is not in scope`, call.offset);
  return [
    AtomicValue.qname(
      new QName({
        prefix: prefix === "" ? Option.none() : Option.some(prefix),
        local,
        namespace: uri === undefined || uri === "" ? Option.none() : Option.some(uri),
      }),
    ),
  ];
};

const qnameFunctions: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:resolve-QName",
    params: ["xs:string?", "element()"],
    result: "xs:QName?",
    impl: (args, call) => {
      const element = optionalNode(arg(args, 1));
      return isEmpty(arg(args, 0)) || element === undefined
        ? []
        : resolveQName(text(arg(args, 0)), element, call);
    },
  },
  {
    name: "fn:prefix-from-QName",
    params: ["xs:QName?"],
    result: "xs:NCName?",
    impl: (args) => {
      const qName = qnameArg(arg(args, 0));
      return qName === undefined || Option.isNone(qName.prefix)
        ? []
        : [new AtomicValue(AtomicTypes.NCName, qName.prefix.value)];
    },
  },
  {
    name: "fn:local-name-from-QName",
    params: ["xs:QName?"],
    result: "xs:NCName?",
    impl: (args) => {
      const qName = qnameArg(arg(args, 0));
      return qName === undefined ? [] : [new AtomicValue(AtomicTypes.NCName, qName.local)];
    },
  },
  {
    name: "fn:namespace-uri-from-QName",
    params: ["xs:QName?"],
    result: "xs:anyURI?",
    impl: (args) => {
      const qName = qnameArg(arg(args, 0));
      return qName === undefined ? [] : [AtomicValue.anyURI(uriOf(qName) ?? "")];
    },
  },
  {
    name: "fn:in-scope-prefixes",
    params: ["element()"],
    result: "xs:string*",
    impl: (args) => {
      const element = optionalNode(arg(args, 0));
      return element === undefined
        ? []
        : inScope(element).map(([part]) => AtomicValue.string(part));
    },
  },
  {
    name: "fn:namespace-uri-for-prefix",
    params: ["xs:string?", "element()"],
    result: "xs:anyURI?",
    impl: (args) => {
      const element = optionalNode(arg(args, 1));
      const prefix = text(arg(args, 0));
      const uri =
        element === undefined ? undefined : inScope(element).find(([part]) => part === prefix)?.[1];
      return uri === undefined || uri === "" ? [] : [AtomicValue.anyURI(uri)];
    },
  },
];

// -----------------------------------------------------------------------------
// URIs and the implicit timezone
// -----------------------------------------------------------------------------

/** Whether a string is an absolute URI: it has a scheme. */
const isAbsolute = (uri: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(uri);

const resolveUri = (relative: string, base: string | undefined, call: Call): Sequence => {
  if (/[\s<>"{}|\\^`]/.test(relative.trim()) || relative.includes("%%"))
    return raise("FORG0002", `${relative} is not a valid URI reference`, call.offset);
  if (!isReference(relative.trim()))
    return raise("FORG0002", `${relative} is not a valid URI reference`, call.offset);
  if (isAbsolute(relative)) return [AtomicValue.anyURI(relative)];
  if (base === undefined)
    return raise("FONS0005", "there is no base URI to resolve against", call.offset);
  if (!isAbsolute(base) || base.includes("#"))
    return raise("FORG0002", `${base} is not an absolute URI`, call.offset);
  return Option.match(resolveReference(relative.trim(), base), {
    onNone: () => raise("FORG0002", `${relative} cannot be resolved against ${base}`, call.offset),
    onSome: (resolved) => [AtomicValue.anyURI(resolved)],
  });
};

const uriFunctions: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:resolve-uri",
    params: ["xs:string?"],
    result: "xs:anyURI?",
    impl: (args, call) =>
      isEmpty(arg(args, 0))
        ? []
        : resolveUri(text(arg(args, 0)), Option.getOrUndefined(call.statics.baseUri), call),
  },
  {
    name: "fn:resolve-uri",
    params: ["xs:string?", "xs:string"],
    result: "xs:anyURI?",
    impl: (args, call) =>
      isEmpty(arg(args, 0)) ? [] : resolveUri(text(arg(args, 0)), text(arg(args, 1)), call),
  },
  {
    name: "fn:implicit-timezone",
    params: [],
    result: "xs:dayTimeDuration",
    impl: (_, call) => {
      const minutes = call.ctx.dyn.implicitTimezone;
      const abs = Math.abs(minutes);
      const whole = Math.floor(abs / 60);
      const remainder = abs % 60;
      const lexical = `${minutes < 0 ? "-" : ""}PT${whole}H${remainder}M`;
      return [new AtomicValue(AtomicTypes.dayTimeDuration, lexical)];
    },
  },
];

/** The default language of the dynamic context (F&O 3.1 §16.2.5). */
const defaultLanguage: BuiltinSpec = {
  name: "fn:default-language",
  params: [],
  result: "xs:language",
  impl: (_, call) => [new AtomicValue(AtomicTypes.language, call.ctx.dyn.defaultLanguage)],
};

/** The sequence, node, QName and URI functions. */
export const sequences: ReadonlyArray<BuiltinSpec> = [
  ...sequenceFunctions,
  ...nodeFunctions.filter(
    (nodeFunction) => !(nodeFunction.name === "fn:generate-id" && nodeFunction.params.length === 1),
  ),
  generateIdEmpty,
  defaultLanguage,
  ...qnameFunctions,
  ...uriFunctions,
];
