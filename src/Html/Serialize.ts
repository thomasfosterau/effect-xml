/**
 * HTML serialization, following the WHATWG "serializing HTML fragments"
 * algorithm: void elements have no end tag, the text of raw-text elements
 * (`<script>`, `<style>`…) is written as it is, and names of foreign
 * (SVG/MathML) elements and namespaced attributes take their HTML forms. A
 * `<template>` is written with its template contents.
 *
 * As the algorithm specifies, no extra newline is written at the start of a
 * `<pre>`, `<textarea>` or `<listing>`. The parser drops one leading newline
 * there, so text that really starts with a newline loses it on a round trip.
 */
import * as Iterable from "effect/Iterable";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { isIn, tagSet } from "../internal/tagSet.ts";
import { isEnter, preorder, type Children } from "../internal/tree.ts";
import {
  type HtmlAttribute,
  type HtmlDocument,
  type HtmlElement,
  type HtmlNode,
  isHtmlDocument,
  isHtmlElement,
} from "./Node.ts";

const VOID = tagSet(
  "area",
  "base",
  "basefont",
  "bgsound",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
);

/** Elements whose text children are written without escaping (scripting is off, so not `noscript`). */
const RAW = tagSet("style", "script", "xmp", "iframe", "noembed", "noframes", "plaintext");

const escapeText = (text: string): string =>
  text.replace(/[&\u00A0<>]/g, (character) =>
    character === "&"
      ? "&amp;"
      : character === "<"
        ? "&lt;"
        : character === ">"
          ? "&gt;"
          : "&nbsp;",
  );

const escapeAttribute = (text: string): string =>
  text.replace(/[&\u00A0"<>]/g, (character) =>
    character === "&"
      ? "&amp;"
      : character === '"'
        ? "&quot;"
        : character === "<"
          ? "&lt;"
          : character === ">"
            ? "&gt;"
            : "&nbsp;",
  );

/** An attribute's serialized name: the namespaced ones take their prefixed forms. */
const attributeName = (htmlAttribute: HtmlAttribute): string =>
  Option.match(htmlAttribute.namespace, {
    onNone: () => htmlAttribute.name,
    onSome: (namespace) =>
      namespace === "xmlns" && htmlAttribute.name === "xmlns"
        ? "xmlns"
        : `${namespace}:${htmlAttribute.name}`,
  });

const isVoid = (el: HtmlElement): boolean => el.namespace === "html" && isIn(VOID, el.name);

/**
 * The children a serialization descends into: a template's contents, none for
 * a void HTML element (it has no end tag).
 */
const contentOf: Children<HtmlNode> = (node) => {
  if (!isHtmlElement(node) || isVoid(node)) return undefined;
  return Option.match(node.content, {
    onNone: () => node.children,
    onSome: (content) => content.children,
  });
};

/**
 * Serialize nodes in order (an element's `innerHTML` is its children, serialized).
 *
 * Follows the WHATWG algorithm exactly, so a leading newline in the text of a
 * `<pre>`, `<textarea>` or `<listing>` is not doubled and does not survive
 * being parsed again.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Html } from "@thomasfosterau/effect-xml"
 *
 * const nodes = Effect.runSync(Html.parseDocumentFragment(`<p title="a&b">1 < 2<br>`))
 * console.log(Html.serializeFragment(nodes)) // <p title="a&amp;b">1 &lt; 2<br></p>
 * ```
 *
 * @since 0.1.0
 * @category serialization
 */
export const serializeFragment = (nodes: ReadonlyArray<HtmlNode>): string => {
  // For each open element, whether its text children are written raw.
  const raw: Array<boolean> = [];
  return Iterable.reduce(preorder(nodes, contentOf), "", (out, step) => {
    if (isEnter(step)) return out + open(step.node, raw);
    raw.pop();
    return isHtmlElement(step.node) ? out + `</${step.node.name}>` : out;
  });
};

/** A node's own markup: all of a leaf, the start tag of an element. */
const open = (node: HtmlNode, raw: Array<boolean>): string =>
  Match.valueTags(node, {
    HtmlText: (htmlText) => (raw.at(-1) === true ? htmlText.data : escapeText(htmlText.data)),
    HtmlComment: (htmlComment) => `<!--${htmlComment.data}-->`,
    HtmlElement: (htmlElement) => {
      if (contentOf(htmlElement) !== undefined)
        raw.push(htmlElement.namespace === "html" && isIn(RAW, htmlElement.name));
      const attributes = htmlElement.attributes
        .map((attribute) => ` ${attributeName(attribute)}="${escapeAttribute(attribute.value)}"`)
        .join("");
      return `<${htmlElement.name}${attributes}>`;
    },
  });

/**
 * Serialize a node (an element's `outerHTML`), or a document with its DOCTYPE.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Html } from "@thomasfosterau/effect-xml"
 *
 * const doc = Effect.runSync(Html.parseDocument("<!doctype html><p>Hi"))
 * console.log(Html.serialize(doc))
 * // <!DOCTYPE html><html><head></head><body><p>Hi</p></body></html>
 * ```
 *
 * @since 0.1.0
 * @category serialization
 */
export const serialize = (node: HtmlNode | HtmlDocument): string => {
  if (!isHtmlDocument(node)) return serializeFragment([node]);
  return (
    Option.match(node.doctype, {
      onNone: () => "",
      onSome: (doctype) => `<!DOCTYPE ${doctype.name}>`,
    }) + serializeFragment(node.children)
  );
};
