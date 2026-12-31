/**
 * The HTML DOM: what `Html.parseDocument`, `parseDocumentFragment` and
 * `parseFragment` build.
 *
 * It is shaped like the WHATWG DOM rather than the XML infoset: an element's
 * namespace is one of three short names (`"html"`, `"svg"`, `"mathml"`), its
 * name is its local name, a `<template>` keeps its contents in a separate
 * {@link HtmlTemplateContent}, and a document records its quirks mode. There
 * are no CDATA sections or processing instructions: the HTML parser turns
 * those into text or comments. `Html.toXml` converts to the XML DOM, for
 * XPath, canonicalization and the XML writer.
 *
 * Nodes are `Schema` classes, like the XML DOM's: they compare and hash by
 * value, validate and encode through their schemas, and narrow by `_tag`.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Iterable from "effect/Iterable";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { sameNamespace } from "../internal/optional.ts";
import { type Children, hashTree, isEnter, preorder, sameTree } from "../internal/tree.ts";
import { MissingRootElement } from "../Xml/Node.ts";

/**
 * The namespace an element is in: HTML, SVG or MathML. `Html.NAMESPACE_URIS`
 * maps each to its URI.
 *
 * @since 0.1.0
 * @category models
 */
export const HtmlNamespace = Schema.Literals(["html", "svg", "mathml"]);

/**
 * The namespace an element is in: HTML, SVG or MathML.
 *
 * @since 0.1.0
 * @category models
 */
export type HtmlNamespace = typeof HtmlNamespace.Type;

/**
 * The namespace an adjusted foreign attribute is in (`xlink:href`,
 * `xml:lang`, `xmlns:xlink`). `Html.ATTRIBUTE_NAMESPACE_URIS` maps each to its URI.
 *
 * @since 0.1.0
 * @category models
 */
export const HtmlAttributeNamespace = Schema.Literals(["xlink", "xml", "xmlns"]);

/**
 * The namespace an adjusted foreign attribute is in.
 *
 * @since 0.1.0
 * @category models
 */
export type HtmlAttributeNamespace = typeof HtmlAttributeNamespace.Type;

/**
 * The document's mode, which the DOCTYPE decides: `"quirks"` with no DOCTYPE
 * or a legacy one, `"limited-quirks"` for the XHTML 1.0 and HTML 4.01
 * transitional and frameset ones, `"no-quirks"` otherwise.
 *
 * @since 0.1.0
 * @category models
 */
export const HtmlDocumentMode = Schema.Literals(["no-quirks", "quirks", "limited-quirks"]);

/**
 * The document's mode, which the DOCTYPE decides.
 *
 * @since 0.1.0
 * @category models
 */
export type HtmlDocumentMode = typeof HtmlDocumentMode.Type;

/**
 * An attribute on an element. Only the foreign attributes the parser adjusts
 * (`xlink:*`, `xml:lang`, `xml:space`, `xmlns`, `xmlns:xlink` on SVG and
 * MathML elements) have a `namespace`; their `name` is then the local name
 * and `prefix` the prefix (`Option.none()` for `xmlns` itself). Both are
 * encoded as `null` when absent.
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlAttribute extends Schema.Class<HtmlAttribute, { readonly brand: unique symbol }>(
  "HtmlAttribute",
)({
  name: Schema.String,
  value: Schema.String,
  namespace: Schema.OptionFromNullOr(HtmlAttributeNamespace),
  prefix: Schema.OptionFromNullOr(Schema.String),
}) {
  /** The name as written: `prefix:name` when there is a prefix, otherwise `name`. */
  get qualifiedName(): string {
    return Option.isNone(this.prefix) ? this.name : `${this.prefix.value}:${this.name}`;
  }
}

/**
 * A run of text.
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlText extends Schema.TaggedClass<HtmlText, { readonly brand: unique symbol }>()(
  "HtmlText",
  {
    data: Schema.String,
  },
) {}

/**
 * A comment. The HTML parser also makes one of a processing instruction
 * (`<?php …?>`) and of a CDATA section outside SVG and MathML.
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlComment extends Schema.TaggedClass<
  HtmlComment,
  { readonly brand: unique symbol }
>()("HtmlComment", {
  data: Schema.String,
}) {}

// The encoded (plain data) shape of the recursive tree, spelled out for
// `Schema.suspend` because an instance (with methods) differs from it.
type HtmlAttributeEncoded = (typeof HtmlAttribute)["Encoded"];
interface HtmlTemplateContentEncoded {
  readonly _tag: "HtmlTemplateContent";
  readonly children: ReadonlyArray<HtmlNodeEncoded>;
}
interface HtmlElementEncoded {
  readonly _tag: "HtmlElement";
  readonly namespace: HtmlNamespace;
  readonly name: string;
  readonly attributes: ReadonlyArray<HtmlAttributeEncoded>;
  readonly children: ReadonlyArray<HtmlNodeEncoded>;
  readonly content: Schema.OptionFromNullOr<
    Schema.Codec<HtmlTemplateContent, HtmlTemplateContentEncoded>
  >["Encoded"];
}
type HtmlNodeEncoded =
  | HtmlElementEncoded
  | { readonly _tag: "HtmlText"; readonly data: string }
  | { readonly _tag: "HtmlComment"; readonly data: string };

const suspendedNode = Schema.suspend((): Schema.Codec<HtmlNode, HtmlNodeEncoded> => HtmlNode);

/**
 * The contents of a `<template>`: a separate list of nodes, as in the WHATWG
 * DOM (a `DocumentFragment`), not the template element's children.
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlTemplateContent extends Schema.TaggedClass<
  HtmlTemplateContent,
  { readonly brand: unique symbol }
>()("HtmlTemplateContent", { children: Schema.Array(suspendedNode) }) {}

/**
 * An element: its namespace, local name (lowercase for HTML, case-adjusted
 * for SVG and MathML, as in `foreignObject`), attributes and children. A
 * `<template>` in the HTML namespace has no children; what it contains is in
 * `content`, which is `Option.none()` on every other element (encoded as
 * `null`).
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Option from "effect/Option"
 * import { Html } from "@thomasfosterau/effect-xml"
 *
 * const [ul] = Effect.runSync(Html.parseDocumentFragment(`<ul id=a><li>1<li>2</ul>`))
 * if (ul?._tag === "HtmlElement") {
 *   console.log(Option.getOrNull(ul.attribute("id"))) // "a"
 *   console.log(ul.childElements("li").length) // 2
 *   console.log(ul.textContent) // "12"
 *   console.log(Option.getOrNull(ul.text("li"))) // "1"
 * }
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlElement extends Schema.TaggedClass<
  HtmlElement,
  { readonly brand: unique symbol }
>()("HtmlElement", {
  namespace: HtmlNamespace,
  name: Schema.String,
  attributes: Schema.Array(HtmlAttribute),
  children: Schema.Array(suspendedNode),
  content: Schema.OptionFromNullOr(HtmlTemplateContent),
}) {
  /** The value of the first attribute with this qualified name (`class`, `xlink:href`). */
  attribute(name: string): Option.Option<string> {
    return Option.map(
      Array.findFirst(this.attributes, (attribute) => attribute.qualifiedName === name),
      (htmlAttribute) => htmlAttribute.value,
    );
  }

  /** The value of the attribute with this namespace (`Option.none()` for none) and local name. */
  attributeNS(
    namespace: Option.Option<HtmlAttributeNamespace>,
    name: string,
  ): Option.Option<string> {
    return Option.map(
      Array.findFirst(
        this.attributes,
        (attribute) => attribute.name === name && sameNamespace(attribute.namespace, namespace),
      ),
      (htmlAttribute) => htmlAttribute.value,
    );
  }

  /** The child elements, in order. */
  get elements(): ReadonlyArray<HtmlElement> {
    return Array.filter(this.children, isHtmlElement);
  }

  /** The first child element with this name, in this namespace (HTML by default). */
  child(name: string, namespace: HtmlNamespace = "html"): Option.Option<HtmlElement> {
    return Array.findFirst(
      this.children,
      (child): child is HtmlElement => isHtmlElement(child) && isNamed(child, name, namespace),
    );
  }

  /** The child elements with this name, in this namespace (HTML by default), in order. */
  childElements(name: string, namespace: HtmlNamespace = "html"): ReadonlyArray<HtmlElement> {
    return this.children.filter(
      (child): child is HtmlElement => isHtmlElement(child) && isNamed(child, name, namespace),
    );
  }

  /**
   * The descendant elements with this name, in this namespace (HTML by
   * default), in document order, excluding this element. As in the DOM,
   * template contents are not descendants.
   */
  descendants(name: string, namespace: HtmlNamespace = "html"): ReadonlyArray<HtmlElement> {
    return Iterable.reduce(walk(this.children), Array.empty<HtmlElement>(), (out, step) => {
      if (isEnter(step) && isHtmlElement(step.node) && isNamed(step.node, name, namespace))
        out.push(step.node);
      return out;
    });
  }

  /** The text content of the first child element with this name (HTML by default). */
  text(name: string, namespace: HtmlNamespace = "html"): Option.Option<string> {
    return Option.map(this.child(name, namespace), textContentOf);
  }

  /** The concatenated text of every descendant text node (template contents excluded, as in the DOM). */
  get textContent(): string {
    return textContentOf(this);
  }

  /** Compares by value, at any depth. */
  [Equal.symbol](that: Equal.Equal): boolean {
    return isHtmlElementNode(that) && sameTree<HtmlTree>(this, that, childrenOf);
  }

  [Hash.symbol](): number {
    return hashTree<HtmlTree>(this, childrenOf);
  }
}

/**
 * Is this node an element?
 *
 * @since 0.1.0
 * @category guards
 */
export const isHtmlElement = (node: HtmlNode): node is HtmlElement =>
  Predicate.isTagged(node, "HtmlElement");

/**
 * Is this node text?
 *
 * @since 0.1.0
 * @category guards
 */
export const isHtmlText = (node: HtmlNode): node is HtmlText =>
  Predicate.isTagged(node, "HtmlText");

/**
 * Is this a document (rather than a node)?
 *
 * @since 0.1.0
 * @category guards
 */
export const isHtmlDocument = (input: HtmlDocument | HtmlNode): input is HtmlDocument =>
  Predicate.isTagged(input, "HtmlDocument");

const isNamed = (el: HtmlElement, name: string, namespace: HtmlNamespace): boolean =>
  el.name === name && el.namespace === namespace;

/** The concatenated data of the text nodes under `el`, in document order. */
const textContentOf = (el: HtmlElement): string =>
  Array.join(
    Iterable.filterMap(walk(el.children), (step) =>
      isEnter(step) && isHtmlText(step.node) ? Result.succeed(step.node.data) : Result.failVoid,
    ),
    "",
  );

/** Every node under `nodes`, in document order, without recursion (any depth is fine). */
const walk = (nodes: ReadonlyArray<HtmlNode>) =>
  preorder(nodes, (node) => (isHtmlElement(node) ? node.children : undefined));

/**
 * A node that can be a child: an element, text or a comment.
 *
 * @since 0.1.0
 * @category models
 */
export type HtmlNode = HtmlElement | HtmlText | HtmlComment;

/**
 * Schema for the {@link HtmlNode} union.
 *
 * @since 0.1.0
 * @category models
 */
export const HtmlNode = Schema.Union([HtmlElement, HtmlText, HtmlComment]);

/**
 * A `<!DOCTYPE>`: its name (lowercased) and identifiers, `""` when absent, as
 * in the DOM.
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlDoctype extends Schema.Class<HtmlDoctype, { readonly brand: unique symbol }>(
  "HtmlDoctype",
)({
  name: Schema.String,
  publicId: Schema.String,
  systemId: Schema.String,
}) {}

/**
 * A whole HTML document: its mode, its DOCTYPE (if it had one) and its
 * top-level nodes (comments around the `html` element).
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Html } from "@thomasfosterau/effect-xml"
 *
 * const doc = Effect.runSync(Html.parseDocument("<!DOCTYPE html><title>Hi</title>"))
 * console.log(doc.mode) // "no-quirks"
 * console.log(doc.documentElement.elements.map((e) => e.name)) // ["head", "body"]
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export class HtmlDocument extends Schema.TaggedClass<
  HtmlDocument,
  { readonly brand: unique symbol }
>()("HtmlDocument", {
  mode: HtmlDocumentMode,
  /** The DOCTYPE, if the document had one (encoded as `null` when absent). */
  doctype: Schema.OptionFromNullOr(HtmlDoctype),
  children: Schema.Array(HtmlNode),
}) {
  /**
   * The document's element (`<html>`). The parsers always build one; a
   * hand-built document without one throws {@link MissingRootElement} (see
   * {@link HtmlDocument.documentElementOption}).
   */
  get documentElement(): HtmlElement {
    const el = this.children.find(isHtmlElement);
    if (el === undefined) throw new MissingRootElement();
    return el;
  }

  /**
   * The document's element, or `None` for a hand-built document without one:
   * the total form of {@link HtmlDocument.documentElement}.
   *
   * @since 0.5.0
   */
  get documentElementOption(): Option.Option<HtmlElement> {
    return Array.findFirst(this.children, isHtmlElement);
  }

  /** Compares by value, at any depth. */
  [Equal.symbol](that: Equal.Equal): boolean {
    return isHtmlDocumentNode(that) && sameTree<HtmlTree>(this, that, childrenOf);
  }

  [Hash.symbol](): number {
    return hashTree<HtmlTree>(this, childrenOf);
  }
}

// An `instanceof` check: neither validates the node's fields.
const isHtmlElementNode = Schema.is(HtmlElement);
const isHtmlDocumentNode = Schema.is(HtmlDocument);

/** What {@link sameTree} and {@link hashTree} walk. */
type HtmlTree = HtmlDocument | HtmlTemplateContent | HtmlNode;

/** A template's content counts as a child, which its tag tells from the others. */
const childrenOf: Children<HtmlTree> = (node) => {
  if (!("children" in node)) return undefined;
  return "content" in node && Option.isSome(node.content)
    ? [...node.children, node.content.value]
    : node.children;
};
