/**
 * Trusted DOM constructors for the parsers.
 *
 * `new XmlElement({ ... })` (and every other `Schema` class) runs the class's
 * struct schema over its input: it checks each field, copies each array and
 * checks each array element against its own schema (every child of an element
 * against the whole node union). The parsers build a node per token from values
 * they produced themselves, so that work is pure overhead on the hot path:
 * skipping it makes `Xml.parse` almost three times as fast, and
 * `Html.parseDocument` 1.7 times.
 *
 * These build the same instance without it: an object with the class's
 * prototype and the fields assigned in the order the schema declares them
 * (`_tag` first), which is what `new` produces, so equality, hashing,
 * formatting, `Schema.is` and encoding can't tell the two apart
 * (`tests/nodes.test.ts` asserts it for every class here). Unlike `new`, the
 * arrays passed in are kept, not copied: a caller hands over arrays it never
 * mutates again.
 *
 * The HTML DOM's classes (`src/Html/Node.ts`) have constructors here too,
 * prefixed `html`.
 *
 * Public construction (`Xml.element`, `new XmlElement(...)`, `QName.fromRaw`)
 * keeps validating; only parser-internal code whose inputs are well-typed by
 * construction uses these.
 */
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import {
  HtmlAttribute,
  HtmlComment,
  HtmlDoctype,
  HtmlDocument,
  HtmlElement,
  type HtmlNode,
  HtmlTemplateContent,
  HtmlText,
} from "../Html/Node.ts";
import { QName } from "../Name.ts";
import {
  XmlAttribute,
  XmlCData,
  XmlComment,
  XmlDeclaration,
  XmlDoctype,
  XmlDocument,
  XmlElement,
  type XmlNode,
  XmlProcessingInstruction,
  XmlText,
} from "../Xml/Node.ts";

interface SchemaClass {
  readonly prototype: object;
  readonly fields: Schema.Struct.Fields;
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * An instance of `Class` with no fields yet, which the caller assigns in the
 * schema's declaration order (`_tag` first). Assigning each field directly,
 * rather than `Object.assign`ing an argument object onto it, skips that object
 * and the generic copy per node: it was a twentieth of `Html.parseFragment`.
 */
const blank = <C extends SchemaClass>(Class: C): Writable<C["prototype"]> =>
  // SAFETY: the caller assigns every field of the schema, with values already
  // of the schema's types (they came from the lexer and tree builder, or from
  // nodes built here), before the instance escapes, so it ends up exactly as
  // `new` would build it; `new` adds nothing else to the instance.
  Object.create(Class.prototype);

/** A {@link QName} from its parts, `null` for an absent prefix or namespace. */
export const qname = (prefix: string | null, local: string, namespace: string | null): QName =>
  qnameOf(Option.fromNullOr(prefix), local, Option.fromNullOr(namespace));

/** A {@link QName} from its parts, as the public `Option`s. */
export const qnameOf = (
  prefix: QName["prefix"],
  local: string,
  namespace: QName["namespace"],
): QName => {
  const node = blank(QName);
  node.prefix = prefix;
  node.local = local;
  node.namespace = namespace;
  return node;
};

/** A {@link QName} split from a raw `prefix:local` name, in no namespace, as `QName.fromRaw` does. */
export const qnameFromRaw = (raw: string): QName => {
  const idx = raw.indexOf(":");
  return idx <= 0 || idx === raw.length - 1
    ? qname(null, raw, null)
    : qname(raw.slice(0, idx), raw.slice(idx + 1), null);
};

/** An {@link XmlAttribute}. */
export const attribute = (name: QName, value: string): XmlAttribute => {
  const node = blank(XmlAttribute);
  node.name = name;
  node.value = value;
  return node;
};

/** An {@link XmlText}. */
export const text = (data: string): XmlText => {
  const node = blank(XmlText);
  node._tag = "XmlText";
  node.data = data;
  return node;
};

/** An {@link XmlCData}. */
export const cdata = (data: string): XmlCData => {
  const node = blank(XmlCData);
  node._tag = "XmlCData";
  node.data = data;
  return node;
};

/** An {@link XmlComment}. */
export const comment = (data: string): XmlComment => {
  const node = blank(XmlComment);
  node._tag = "XmlComment";
  node.data = data;
  return node;
};

/** An {@link XmlProcessingInstruction}. */
export const processingInstruction = (target: string, data: string): XmlProcessingInstruction => {
  const node = blank(XmlProcessingInstruction);
  node._tag = "XmlProcessingInstruction";
  node.target = target;
  node.data = data;
  return node;
};

/** An {@link XmlElement}, keeping `attributes` and `children` (never mutated afterwards). */
export const element = (
  name: QName,
  attributes: ReadonlyArray<XmlAttribute>,
  children: ReadonlyArray<XmlNode>,
): XmlElement => {
  const node = blank(XmlElement);
  node._tag = "XmlElement";
  node.name = name;
  node.attributes = attributes;
  node.children = children;
  return node;
};

/** An {@link XmlDeclaration}. */
export const declaration = (
  version: string,
  encoding: XmlDeclaration["encoding"],
  standalone: XmlDeclaration["standalone"],
): XmlDeclaration => {
  const node = blank(XmlDeclaration);
  node.version = version;
  node.encoding = encoding;
  node.standalone = standalone;
  return node;
};

/** An {@link XmlDoctype}. */
export const doctype = (
  name: string,
  publicId: XmlDoctype["publicId"],
  systemId: XmlDoctype["systemId"],
  internalSubset: XmlDoctype["internalSubset"],
): XmlDoctype => {
  const node = blank(XmlDoctype);
  node.name = name;
  node.publicId = publicId;
  node.systemId = systemId;
  node.internalSubset = internalSubset;
  return node;
};

/** An {@link XmlDocument}, keeping `children` (never mutated afterwards). */
export const document = (
  xmlDeclaration: XmlDocument["declaration"],
  xmlDoctype: XmlDocument["doctype"],
  children: ReadonlyArray<XmlNode>,
): XmlDocument => {
  const node = blank(XmlDocument);
  node.declaration = xmlDeclaration;
  node.doctype = xmlDoctype;
  node.children = children;
  return node;
};

/** An {@link HtmlAttribute}, `null` for an absent namespace or prefix. */
export const htmlAttribute = (
  name: string,
  value: string,
  namespace: Option.Option.Value<HtmlAttribute["namespace"]> | null,
  prefix: string | null,
): HtmlAttribute => {
  const node = blank(HtmlAttribute);
  node.name = name;
  node.value = value;
  node.namespace = Option.fromNullOr(namespace);
  node.prefix = Option.fromNullOr(prefix);
  return node;
};

/** An {@link HtmlText}. */
export const htmlText = (data: string): HtmlText => {
  const node = blank(HtmlText);
  node._tag = "HtmlText";
  node.data = data;
  return node;
};

/**
 * Whether a node is text: a tag check, once per text token (`instanceof`
 * would walk the whole prototype chain of every node that is not text).
 */
const isHtmlTextNode = (node: { readonly _tag: string }): node is HtmlText =>
  Predicate.isTagged(node, "HtmlText");

/**
 * Append text to a list of nodes as the HTML parsers do, merging it into the
 * last node when that is text (a text node is replaced, never mutated), so no
 * two text nodes are ever adjacent.
 */
export const appendHtmlText = (nodes: Array<{ readonly _tag: string }>, data: string): void => {
  const last = nodes.length - 1;
  const prev = nodes[last];
  if (prev !== undefined && isHtmlTextNode(prev)) nodes[last] = htmlText(prev.data + data);
  else nodes.push(htmlText(data));
};

/** An {@link HtmlComment}. */
export const htmlComment = (data: string): HtmlComment => {
  const node = blank(HtmlComment);
  node._tag = "HtmlComment";
  node.data = data;
  return node;
};

/** An {@link HtmlTemplateContent}, keeping `children` (never mutated afterwards). */
export const htmlTemplateContent = (children: ReadonlyArray<HtmlNode>): HtmlTemplateContent => {
  const node = blank(HtmlTemplateContent);
  node._tag = "HtmlTemplateContent";
  node.children = children;
  return node;
};

/** An {@link HtmlElement}, keeping `attributes` and `children` (never mutated afterwards). */
export const htmlElement = (
  namespace: HtmlElement["namespace"],
  name: string,
  attributes: ReadonlyArray<HtmlAttribute>,
  children: ReadonlyArray<HtmlNode>,
  content: HtmlElement["content"],
): HtmlElement => {
  const node = blank(HtmlElement);
  node._tag = "HtmlElement";
  node.namespace = namespace;
  node.name = name;
  node.attributes = attributes;
  node.children = children;
  node.content = content;
  return node;
};

/** An {@link HtmlDoctype}. */
export const htmlDoctype = (name: string, publicId: string, systemId: string): HtmlDoctype => {
  const node = blank(HtmlDoctype);
  node.name = name;
  node.publicId = publicId;
  node.systemId = systemId;
  return node;
};

/** An {@link HtmlDocument}, keeping `children` (never mutated afterwards). */
export const htmlDocument = (
  mode: HtmlDocument["mode"],
  documentType: HtmlDocument["doctype"],
  children: ReadonlyArray<HtmlNode>,
): HtmlDocument => {
  const node = blank(HtmlDocument);
  node._tag = "HtmlDocument";
  node.mode = mode;
  node.doctype = documentType;
  node.children = children;
  return node;
};
