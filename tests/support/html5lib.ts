/**
 * Support for running the official html5lib `tree-construction` test format
 * against `Html.parseDocument`.
 *
 * The `.dat` files (vendored under `tests/fixtures/html5lib/`) describe, for each
 * case, an input (`#data`), the expected parse errors (`#errors`, ignored here),
 * optional flags (`#document-fragment`, `#script-on/off`), and the expected tree
 * (`#document`) serialized in html5lib's `| `-indented notation. This module
 * parses those files and serializes our HTML DOM into the same notation so the
 * two can be string-compared, and does the same for the XML DOM `Html.toXml`
 * converts it to.
 */
import { Parser, Token } from "@thomasfosterau/effect-parse";
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type { QName } from "../../src/Name.ts";
import type {
  HtmlAttribute,
  HtmlDoctype,
  HtmlDocument,
  HtmlNamespace,
  HtmlNode,
} from "../../src/Html/Node.ts";
import type { XmlAttribute, XmlDocument, XmlDoctype, XmlNode } from "../../src/Xml/Node.ts";

export interface Html5libTest {
  readonly data: string;
  readonly document: string;
  readonly fragmentContext: Option.Option<string>;
  readonly scriptMode: "on" | "off" | "both";
}

// A `.dat` file is a sequence of tests; each test is a sequence of sections,
// and each section is a `#header` line followed by the lines up to the next
// header. A blank line separates tests and ends up at the end of the last
// section's lines.

const headers: ReadonlyArray<string> = [
  "data",
  "errors",
  "new-errors",
  "document",
  "document-fragment",
  "script-on",
  "script-off",
];

const headerLine = Parser.delimited(
  Token.literal("#"),
  Token.takeWhile([Token.range("a", "z"), "-"], { min: 1 }).pipe(
    Parser.filter((h) => Array.contains(headers, h)),
  ),
  Parser.alt(Token.literal("\n"), Parser.eof),
).pipe(Parser.expected("section header"));

/** One line without its `\n`; the last line of a file may lack one. */
const line = Parser.alt(
  Parser.terminated(Token.takeTill("\n"), Token.literal("\n")),
  Parser.terminated(Token.takeTill("\n", { min: 1 }), Parser.eof),
);

const section = Parser.seq(
  headerLine,
  Parser.repeat(Parser.preceded(Parser.not(headerLine), line)),
).pipe(Parser.map(([name, lines]) => ({ name, lines })));

const test = Parser.seq(
  section.pipe(
    Parser.filter((state) => state.name === "data"),
    Parser.expected("#data"),
  ),
  Parser.repeat(section.pipe(Parser.filter((state) => state.name !== "data"))),
).pipe(
  Parser.map(([data, rest]): Html5libTest => {
    const find = (name: string) => rest.find((state) => state.name === name);
    const scriptOn = find("script-on") !== undefined;
    const scriptOff = find("script-off") !== undefined;
    return {
      data: data.lines.join("\n"),
      document: (find("document")?.lines ?? []).join("\n").replace(/\n+$/, ""),
      fragmentContext: Option.fromNullishOr(find("document-fragment")?.lines[0]),
      scriptMode: scriptOn ? "on" : scriptOff ? "off" : "both",
    };
  }),
);

const datFile = Parser.repeat(test);

/** Parse a `.dat` file into individual test cases. */
export const parseDat = (content: string): ReadonlyArray<Html5libTest> =>
  Parser.parseSync(datFile, content.replace(/\r\n/g, "\n"));

const indent = (depth: number): string => "  ".repeat(depth);

// --- the HTML DOM ------------------------------------------------------------

const htmlNsPrefix = (ns: HtmlNamespace): string =>
  ns === "svg" ? "svg " : ns === "mathml" ? "math " : "";

// Namespaced (foreign) attributes serialize as "prefix local"; html5lib sorts
// attributes by that displayed name.
const htmlAttrName = (htmlAttribute: HtmlAttribute): string =>
  Option.match(htmlAttribute.prefix, {
    onNone: () => htmlAttribute.name,
    onSome: (prefix) => `${prefix} ${htmlAttribute.name}`,
  });

const byHtmlAttrName: Order.Order<HtmlAttribute> = Order.mapInput(Order.String, htmlAttrName);

const serializeHtmlChildren = (
  children: ReadonlyArray<HtmlNode>,
  depth: number,
): ReadonlyArray<string> => Array.flatMap(children, (child) => serializeHtmlNode(child, depth));

const serializeHtmlNode = (node: HtmlNode, depth: number): ReadonlyArray<string> =>
  Match.valueTags(node, {
    HtmlElement: (el): ReadonlyArray<string> => [
      `| ${indent(depth)}<${htmlNsPrefix(el.namespace)}${el.name}>`,
      ...Array.map(
        Array.sort(el.attributes, byHtmlAttrName),
        (attribute) => `| ${indent(depth + 1)}${htmlAttrName(attribute)}="${attribute.value}"`,
      ),
      ...serializeHtmlChildren(el.children, depth + 1),
      // A template's contents are a separate fragment, which html5lib writes
      // as a "content" child.
      ...Option.match(el.content, {
        onNone: () => [],
        onSome: (content) => [
          `| ${indent(depth + 1)}content`,
          ...serializeHtmlChildren(content.children, depth + 2),
        ],
      }),
    ],
    HtmlText: (htmlText) => [`| ${indent(depth)}"${htmlText.data}"`],
    HtmlComment: (htmlComment) => [`| ${indent(depth)}<!-- ${htmlComment.data} -->`],
  });

const serializeHtmlDoctype = (htmlDoctype: HtmlDoctype): string =>
  `| <!DOCTYPE ${htmlDoctype.name}` +
  (htmlDoctype.publicId !== "" || htmlDoctype.systemId !== ""
    ? ` "${htmlDoctype.publicId}" "${htmlDoctype.systemId}"`
    : "") +
  ">";

/** Serialize a parsed fragment (the context element's children) into html5lib's notation. */
export const serializeFragment = (nodes: ReadonlyArray<HtmlNode>): string =>
  serializeHtmlChildren(nodes, 0).join("\n");

/** Serialize a parsed document into html5lib's `#document` notation. */
export const serializeTree = (doc: HtmlDocument): string =>
  [
    ...Option.toArray(Option.map(doc.doctype, serializeHtmlDoctype)),
    ...serializeHtmlChildren(doc.children, 0),
  ].join("\n");

// --- the XML DOM (what `Html.toXml` converts to) -----------------------------

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";
const MATHML_NS = "http://www.w3.org/1998/Math/MathML";

const nsPrefix = (uri: QName["namespace"]): string =>
  Option.contains(uri, SVG_NS) ? "svg " : Option.contains(uri, MATHML_NS) ? "math " : "";

const attrName = (xmlAttribute: XmlAttribute): string =>
  Option.match(xmlAttribute.name.prefix, {
    onNone: () => xmlAttribute.name.local,
    onSome: (prefix) => `${prefix} ${xmlAttribute.name.local}`,
  });

const byAttrName: Order.Order<XmlAttribute> = Order.mapInput(Order.String, attrName);

const serializeChildren = (
  children: ReadonlyArray<XmlNode>,
  depth: number,
): ReadonlyArray<string> => Array.flatMap(children, (child) => serializeNode(child, depth));

const serializeNode = (node: XmlNode, depth: number): ReadonlyArray<string> =>
  Match.valueTags(node, {
    XmlElement: (el): ReadonlyArray<string> => [
      `| ${indent(depth)}<${nsPrefix(el.name.namespace)}${el.name.local}>`,
      ...Array.map(
        Array.sort(el.attributes, byAttrName),
        (attribute) => `| ${indent(depth + 1)}${attrName(attribute)}="${attribute.value}"`,
      ),
      // `Html.toXml` makes a template's contents its children.
      ...(el.name.local === "template" && Option.contains(el.name.namespace, HTML_NS)
        ? [`| ${indent(depth + 1)}content`, ...serializeChildren(el.children, depth + 2)]
        : serializeChildren(el.children, depth + 1)),
    ],
    XmlText: (xmlText) => [`| ${indent(depth)}"${xmlText.data}"`],
    XmlCData: (xmlCData) => [`| ${indent(depth)}"${xmlCData.data}"`],
    XmlComment: (xmlComment) => [`| ${indent(depth)}<!-- ${xmlComment.data} -->`],
    XmlProcessingInstruction: (pi) => [
      `| ${indent(depth)}<?${pi.target}${pi.data ? " " + pi.data : ""}>`,
    ],
  });

const serializeDoctype = (xmlDoctype: XmlDoctype): string =>
  `| <!DOCTYPE ${xmlDoctype.name}` +
  (Option.isSome(xmlDoctype.publicId) || Option.isSome(xmlDoctype.systemId)
    ? ` "${Option.getOrElse(xmlDoctype.publicId, () => "")}" "${Option.getOrElse(xmlDoctype.systemId, () => "")}"`
    : "") +
  ">";

/** Serialize XML nodes converted from a parsed fragment into html5lib's notation. */
export const serializeXmlFragment = (nodes: ReadonlyArray<XmlNode>): string =>
  serializeChildren(nodes, 0).join("\n");

/** Serialize an XML document converted from a parsed document into html5lib's notation. */
export const serializeXmlTree = (doc: XmlDocument): string =>
  [
    ...Option.toArray(Option.map(doc.doctype, serializeDoctype)),
    ...serializeChildren(doc.children, 0),
  ].join("\n");
