/**
 * Typed, immutable XML DOM.
 *
 * Nodes are `Schema` classes, which means they are simultaneously:
 *   - ordinary classes with value equality (`Equal.equals`) and hashing,
 *   - runtime-validatable / serializable via `Schema.decode` / `Schema.encode`,
 *   - exhaustively narrowable through their `_tag`.
 *
 * The recursive `children` relationship is expressed with `Schema.suspend`, the
 * idiomatic way to build self-referential schemas.
 */
import * as Array from "effect/Array";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Iterable from "effect/Iterable";
import * as Schema from "effect/Schema";
import { type Children, hashTree, isEnter, preorder, sameTree } from "../internal/tree.ts";
import { sameNamespace } from "../internal/optional.ts";
import { Namespaces, QName } from "../Name.ts";

/**
 * A name to look elements and attributes up by: a namespace URI
 * (`Option.none()` for none) and a local name. A {@link QName} is one; so is what an `Ns` handle
 * returns. Matching ignores prefixes, which producers are free to choose.
 *
 * @since 0.1.0
 * @category names
 */
export interface NameLike {
  readonly namespace: Option.Option<string>;
  readonly local: string;
}

/**
 * The arguments of the lookup methods: a {@link NameLike}, or a namespace and a local name.
 *
 * @since 0.1.0
 * @category names
 */
export type NameArgs =
  | readonly [name: NameLike]
  | readonly [namespace: Option.Option<string>, local: string];

/** @internal */
export const nameOf = (args: NameArgs): NameLike =>
  args.length === 1 ? args[0] : { namespace: args[0], local: args[1] };

/** @internal Whether a resolved name is `name`. */
export const isNamed = (qname: QName, name: NameLike): boolean =>
  qname.local === name.local && sameNamespace(qname.namespace, name.namespace);

/**
 * An attribute on an element.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlAttribute extends Schema.Class<XmlAttribute, { readonly brand: unique symbol }>(
  "XmlAttribute",
)({
  name: QName,
  value: Schema.String,
}) {}

/**
 * A run of character data.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlText extends Schema.TaggedClass<XmlText, { readonly brand: unique symbol }>()(
  "XmlText",
  {
    data: Schema.String,
  },
) {}

/**
 * A CDATA section. Distinct from {@link XmlText} so round-tripping is faithful.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlCData extends Schema.TaggedClass<XmlCData, { readonly brand: unique symbol }>()(
  "XmlCData",
  {
    data: Schema.String,
  },
) {}

/**
 * A comment node.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlComment extends Schema.TaggedClass<XmlComment, { readonly brand: unique symbol }>()(
  "XmlComment",
  {
    data: Schema.String,
  },
) {}

/**
 * A processing instruction.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlProcessingInstruction extends Schema.TaggedClass<
  XmlProcessingInstruction,
  { readonly brand: unique symbol }
>()("XmlProcessingInstruction", { target: Schema.String, data: Schema.String }) {}

// The "Encoded" (plain data) shape of the recursive node tree. `Schema.suspend`
// for self-referential classes needs both the decoded and encoded types spelled
// out, because a class instance (with methods) differs from its plain encoding.
type QNameEncoded = (typeof QName)["Encoded"];
type XmlAttributeEncoded = (typeof XmlAttribute)["Encoded"];
interface XmlElementEncoded {
  readonly _tag: "XmlElement";
  readonly name: QNameEncoded;
  readonly attributes: ReadonlyArray<XmlAttributeEncoded>;
  readonly children: ReadonlyArray<XmlNodeEncoded>;
}
type XmlNodeEncoded =
  | XmlElementEncoded
  | { readonly _tag: "XmlText"; readonly data: string }
  | { readonly _tag: "XmlCData"; readonly data: string }
  | { readonly _tag: "XmlComment"; readonly data: string }
  | { readonly _tag: "XmlProcessingInstruction"; readonly target: string; readonly data: string };

/**
 * An element with attributes and children. Recursive via `Schema.suspend`.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlElement extends Schema.TaggedClass<XmlElement, { readonly brand: unique symbol }>()(
  "XmlElement",
  {
    name: QName,
    attributes: Schema.Array(XmlAttribute),
    children: Schema.Array(Schema.suspend((): Schema.Codec<XmlNode, XmlNodeEncoded> => XmlNode)),
  },
) {
  /** The value of the first attribute matching `name` (by qualified name). */
  attribute(name: string): Option.Option<string> {
    return Option.map(
      Array.findFirst(this.attributes, (attribute) => attribute.name.qualified === name),
      (xmlAttribute) => xmlAttribute.value,
    );
  }

  /** Direct child elements. */
  get elements(): ReadonlyArray<XmlElement> {
    return Array.filter(this.children, isElement);
  }

  /**
   * The value of the attribute with this namespace and local name. Attributes
   * without a prefix are in no namespace (`Option.none()`), whatever the
   * default namespace is.
   */
  attributeNS(...args: NameArgs): Option.Option<string> {
    const name = nameOf(args);
    const found = this.attributes.find(
      (attribute) =>
        isNamed(attribute.name, name) ||
        // `xml:` attributes in a document parsed without namespace resolution.
        (Option.contains(name.namespace, Namespaces.xml) &&
          Option.contains(attribute.name.prefix, "xml") &&
          attribute.name.local === name.local),
    );
    return found === undefined ? Option.none() : Option.some(found.value);
  }

  /** The first child element with this name. */
  child(...args: NameArgs): Option.Option<XmlElement> {
    const name = nameOf(args);
    return Array.findFirst(
      this.children,
      (child): child is XmlElement => isElement(child) && isNamed(child.name, name),
    );
  }

  /** The child elements with this name, in document order. */
  childElements(...args: NameArgs): ReadonlyArray<XmlElement> {
    const name = nameOf(args);
    return this.children.filter(
      (child): child is XmlElement => isElement(child) && isNamed(child.name, name),
    );
  }

  /** The descendant elements with this name (not this element), in document order. */
  descendants(...args: NameArgs): ReadonlyArray<XmlElement> {
    const name = nameOf(args);
    return Iterable.reduce(walk(this.children), Array.empty<XmlElement>(), (out, step) => {
      if (isEnter(step) && isElement(step.node) && isNamed(step.node.name, name))
        out.push(step.node);
      return out;
    });
  }

  /** The text content of the first child element with this name. */
  text(...args: NameArgs): Option.Option<string> {
    return Option.map(this.child(...args), (xmlElement) => xmlElement.textContent);
  }

  /** Concatenated text of all descendant text / CDATA nodes. */
  get textContent(): string {
    return Iterable.reduce(walk(this.children), "", (out, step) =>
      isEnter(step) && (isText(step.node) || isCData(step.node)) ? out + step.node.data : out,
    );
  }

  /** Compares by value, at any depth. */
  [Equal.symbol](that: Equal.Equal): boolean {
    return isXmlElementNode(that) && sameTree<XmlTree>(this, that, childrenOf);
  }

  [Hash.symbol](): number {
    return hashTree<XmlTree>(this, childrenOf);
  }
}

/** Is this node an element? */
const isElement = (node: XmlNode): node is XmlElement => Predicate.isTagged(node, "XmlElement");
const isText = (node: XmlNode): node is XmlText => Predicate.isTagged(node, "XmlText");
const isCData = (node: XmlNode): node is XmlCData => Predicate.isTagged(node, "XmlCData");

/** Every node under `nodes`, in document order, without recursion (any depth is fine). */
const walk = (nodes: ReadonlyArray<XmlNode>) =>
  preorder(nodes, (node) => (isElement(node) ? node.children : undefined));

/**
 * Any node that can appear as a child.
 *
 * @since 0.1.0
 * @category models
 */
export type XmlNode = XmlElement | XmlText | XmlCData | XmlComment | XmlProcessingInstruction;

/**
 * Schema for the {@link XmlNode} union.
 *
 * @since 0.1.0
 * @category models
 */
export const XmlNode = Schema.Union([
  XmlElement,
  XmlText,
  XmlCData,
  XmlComment,
  XmlProcessingInstruction,
]);

/**
 * The XML declaration (`<?xml ... ?>`).
 *
 * @since 0.1.0
 * @category models
 */
export class XmlDeclaration extends Schema.Class<XmlDeclaration, { readonly brand: unique symbol }>(
  "XmlDeclaration",
)({
  version: Schema.String,
  /** The declared encoding, if any (encoded as `null` when absent). */
  encoding: Schema.OptionFromNullOr(Schema.String),
  /** The declared standalone flag, if any (encoded as `null` when absent). */
  standalone: Schema.OptionFromNullOr(Schema.Boolean),
}) {}

/**
 * A `<!DOCTYPE ...>` declaration.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlDoctype extends Schema.Class<XmlDoctype, { readonly brand: unique symbol }>(
  "XmlDoctype",
)({
  name: Schema.String,
  /** The public identifier, if any (encoded as `null` when absent). */
  publicId: Schema.OptionFromNullOr(Schema.String),
  /** The system identifier, if any (encoded as `null` when absent). */
  systemId: Schema.OptionFromNullOr(Schema.String),
  /** The internal subset's text, if any (encoded as `null` when absent). */
  internalSubset: Schema.OptionFromNullOr(Schema.String),
}) {}

/**
 * A whole parsed document.
 *
 * @since 0.1.0
 * @category models
 */
export class XmlDocument extends Schema.Class<XmlDocument, { readonly brand: unique symbol }>(
  "XmlDocument",
)({
  /** The XML declaration, if any (encoded as `null` when absent). */
  declaration: Schema.OptionFromNullOr(XmlDeclaration),
  /** The document type declaration, if any (encoded as `null` when absent). */
  doctype: Schema.OptionFromNullOr(XmlDoctype),
  /** Top-level nodes in order (comments / PIs around the root element). */
  children: Schema.Array(XmlNode),
}) {
  /**
   * The single root element of the document. A parsed document always has
   * one; a hand-built document without one throws {@link MissingRootElement}
   * (see {@link XmlDocument.rootOption}).
   */
  get root(): XmlElement {
    const el = this.children.find(isElement);
    if (el === undefined) throw new MissingRootElement();
    return el;
  }

  /**
   * The root element, or `None` for a hand-built document without one: the
   * total form of {@link XmlDocument.root}, for documents you didn't parse.
   *
   * @since 0.5.0
   */
  get rootOption(): Option.Option<XmlElement> {
    return Array.findFirst(this.children, isElement);
  }

  /** Compares by value, at any depth. */
  [Equal.symbol](that: Equal.Equal): boolean {
    return isXmlDocumentNode(that) && sameTree<XmlTree>(this, that, childrenOf);
  }

  [Hash.symbol](): number {
    return hashTree<XmlTree>(this, childrenOf);
  }
}

// An `instanceof` check: neither validates the node's fields.
const isXmlElementNode = Schema.is(XmlElement);
const isXmlDocumentNode = Schema.is(XmlDocument);

/** What {@link sameTree} and {@link hashTree} walk. */
type XmlTree = XmlDocument | XmlNode;

const childrenOf: Children<XmlTree> = (node) => ("children" in node ? node.children : undefined);

/**
 * Thrown by {@link XmlDocument.root} for a document with no element child. The
 * parsers never produce one; only a hand-built `XmlDocument` can lack a root.
 *
 * @since 0.1.0
 * @category errors
 */
export class MissingRootElement extends Schema.TaggedError<
  MissingRootElement,
  { readonly brand: unique symbol }
>()("MissingRootElement", {}) {
  override get message(): string {
    return "document has no root element";
  }
}

// -----------------------------------------------------------------------------
// Construction helpers (ergonomic, branding-free for trusted callers)
// -----------------------------------------------------------------------------

/**
 * Build an element from a plain name and children.
 *
 * @since 0.1.0
 * @category constructors
 */
export const element = (
  name: string | QName,
  attributes: ReadonlyArray<XmlAttribute> = [],
  children: ReadonlyArray<XmlNode> = [],
): XmlElement =>
  new XmlElement({
    name: Predicate.isString(name) ? QName.fromRaw(name) : name,
    attributes,
    children,
  });

/**
 * Build a text node.
 *
 * @since 0.1.0
 * @category constructors
 */
export const text = (data: string): XmlText => new XmlText({ data });

/**
 * Build an attribute.
 *
 * @since 0.1.0
 * @category constructors
 */
export const attr = (name: string | QName, value: string): XmlAttribute =>
  new XmlAttribute({
    name: Predicate.isString(name) ? QName.fromRaw(name) : name,
    value,
  });
