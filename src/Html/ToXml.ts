/**
 * Conversion from the HTML DOM to the XML DOM, so XPath, canonicalization,
 * the XML writer and cursors work on parsed HTML.
 */
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Iterable from "effect/Iterable";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Nodes from "../internal/nodes.ts";
import { isEnter, preorder, type Children } from "../internal/tree.ts";
import type { XmlAttribute, XmlDocument, XmlElement, XmlNode } from "../Xml/Node.ts";
import { ATTRIBUTE_NAMESPACE_URIS, NAMESPACE_URIS } from "./Namespaces.ts";
import {
  type HtmlAttribute,
  type HtmlDocument,
  type HtmlElement,
  type HtmlNode,
  isHtmlDocument,
  isHtmlElement,
} from "./Node.ts";

/** The children an element converts with: a template's contents stand in for its (empty) children. */
const childrenOf = (el: HtmlElement): ReadonlyArray<HtmlNode> =>
  Option.match(el.content, {
    onNone: () => el.children,
    onSome: (content) => content.children,
  });

/** Each namespace URI as an `Option`, shared by every name in it. */
const ELEMENT_NAMESPACES = Record.map(NAMESPACE_URIS, (uri) => Option.some(uri));
const ATTRIBUTE_NAMESPACES = Record.map(ATTRIBUTE_NAMESPACE_URIS, (uri) => Option.some(uri));

/** A DOCTYPE identifier in the XML DOM: absent when the HTML DOM has `""`. */
const identifier = (id: string): Option.Option<string> =>
  id === "" ? Option.none() : Option.some(id);

/** Converts nodes. */
class Converter {
  private attribute(htmlAttribute: HtmlAttribute): XmlAttribute {
    const ns = Option.flatMap(htmlAttribute.namespace, (name) => ATTRIBUTE_NAMESPACES[name]);
    return Nodes.attribute(
      Nodes.qnameOf(htmlAttribute.prefix, htmlAttribute.name, ns),
      htmlAttribute.value,
    );
  }

  private element(el: HtmlElement, children: ReadonlyArray<XmlNode>): XmlElement {
    return Nodes.element(
      Nodes.qnameOf(Option.none(), el.name, ELEMENT_NAMESPACES[el.namespace]),
      Array.map(el.attributes, (attribute) => this.attribute(attribute)),
      children,
    );
  }

  /**
   * Convert a node without recursion (any depth is fine): a pre-order walk
   * keeps the converted children of each open element on a stack, and builds
   * the element when the walk leaves it.
   */
  node(root: HtmlNode): XmlNode {
    if (!isHtmlElement(root)) return leaf(root);
    const open: Array<Array<XmlNode>> = [];
    let converted = Option.none<XmlElement>();
    Iterable.forEach(preorder([root], contentOf), (step) => {
      const node = step.node;
      if (!isHtmlElement(node)) open.at(-1)?.push(leaf(node));
      else if (isEnter(step)) open.push([]);
      else {
        const el = this.element(node, open.pop() ?? []);
        const parent = open.at(-1);
        if (parent === undefined) converted = Option.some(el);
        else parent.push(el);
      }
    });
    // The walk leaves `root` last, so `converted` is always set.
    return Option.getOrElse(converted, () => this.element(root, []));
  }
}

/** The children a conversion descends into: an element's (a template's contents), none for a leaf. */
const contentOf: Children<HtmlNode> = (node) =>
  isHtmlElement(node) ? childrenOf(node) : undefined;

const isNodeList = (
  input: HtmlDocument | HtmlNode | ReadonlyArray<HtmlNode>,
): input is ReadonlyArray<HtmlNode> => globalThis.Array.isArray(input);

const leaf = (node: Exclude<HtmlNode, HtmlElement>): XmlNode =>
  Match.valueTags(node, {
    HtmlText: (htmlText) => Nodes.text(htmlText.data),
    HtmlComment: (htmlComment) => Nodes.comment(htmlComment.data),
  });

/**
 * Convert HTML nodes or a document to the XML DOM, the shape `Html.parse*`
 * returned before it had a DOM of its own. Element names become
 * `QName`s in their namespace URIs (`Html.NAMESPACE_URIS`) with no
 * prefix; an adjusted foreign attribute keeps its prefix (`xlink:href`) in
 * its namespace URI (`Html.ATTRIBUTE_NAMESPACE_URIS`); a `<template>`'s
 * contents become its children. A document has no XML declaration, and a
 * DOCTYPE's absent (`""`) identifiers become `Option.none()`.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Option from "effect/Option"
 * import { Html, Xml } from "@thomasfosterau/effect-xml"
 *
 * const doc = Effect.runSync(Html.parseDocument("<ul><li>a<li>b</ul>"))
 * const xml = Html.toXml(doc)
 * console.log(Option.getOrNull(xml.root.name.namespace)) // "http://www.w3.org/1999/xhtml"
 * console.log(Xml.serialize(xml.root))
 * // <html><head/><body><ul><li>a</li><li>b</li></ul></body></html>
 * ```
 *
 * @since 0.1.0
 * @category conversion
 */
export function toXml(document: HtmlDocument): XmlDocument;
export function toXml(element: HtmlElement): XmlElement;
export function toXml(node: HtmlNode): XmlNode;
export function toXml(nodes: ReadonlyArray<HtmlNode>): ReadonlyArray<XmlNode>;
export function toXml(
  input: HtmlDocument | HtmlNode | ReadonlyArray<HtmlNode>,
): XmlDocument | XmlNode | ReadonlyArray<XmlNode> {
  const converter = new Converter();
  if (isNodeList(input)) return Array.map(input, (node) => converter.node(node));
  if (!isHtmlDocument(input)) return converter.node(input);
  const doctype = Option.map(input.doctype, (htmlDoctype) =>
    Nodes.doctype(
      htmlDoctype.name,
      identifier(htmlDoctype.publicId),
      identifier(htmlDoctype.systemId),
      Option.none(),
    ),
  );
  return Nodes.document(
    Option.none(),
    doctype,
    Array.map(input.children, (node) => converter.node(node)),
  );
}
