/** `Equal` and `Hash` on the DOMs' elements and documents. */
import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { Html, Xml } from "../src/index.ts";
import { QName } from "../src/Name.ts";

/** Deep enough to overflow the stack if comparing recurses. */
const DEPTH = 20_000;

const deepXml = (text: string) =>
  Array.reduce(
    Array.range(1, DEPTH),
    new Xml.XmlElement({
      name: QName.simple("a"),
      attributes: [],
      children: [new Xml.XmlText({ data: text })],
    }),
    (child) => new Xml.XmlElement({ name: child.name, attributes: [], children: [child] }),
  );

const deepHtml = (text: string) =>
  Array.reduce(
    Array.range(1, DEPTH),
    new Html.HtmlElement({
      namespace: "html",
      name: "div",
      attributes: [],
      children: [new Html.HtmlText({ data: text })],
      content: Option.none(),
    }),
    (child) =>
      new Html.HtmlElement({
        namespace: "html",
        name: "div",
        attributes: [],
        children: [child],
        content: Option.none(),
      }),
  );

describe("deeply nested elements compare by value", () => {
  it.each([
    ["XML", deepXml],
    ["HTML", deepHtml],
  ] as const)("%s", (_, deep) => {
    expect(Equal.equals(deep("x"), deep("x"))).toBe(true);
    expect(Equal.equals(deep("x"), deep("y"))).toBe(false);
    expect(Hash.hash(deep("x"))).toBe(Hash.hash(deep("x")));
    expect(Hash.hash(deep("x"))).not.toBe(Hash.hash(deep("y")));
  });
});

type Difference = readonly [what: string, left: string, right: string];

const XML: ReadonlyArray<Difference> = [
  ["an attribute", '<a k="1"/>', '<a k="2"/>'],
  ["a name", "<a><b/></a>", "<a><c/></a>"],
  ["the order of children", "<a><b/><c/></a>", "<a><c/><b/></a>"],
  ["where an element ends", "<a><b><c/></b></a>", "<a><b/><c/></a>"],
  ["the kind of a node", "<a>x</a>", "<a><![CDATA[x]]></a>"],
  ["the declaration", '<?xml version="1.0"?><a/>', "<a/>"],
];
const HTML: ReadonlyArray<Difference> = [
  ["the namespace", "<svg><a></a></svg>", "<math><a></a></math>"],
  ["what a template holds", "<template><b>x</b></template>", "<template><b>y</b></template>"],
  ["the mode", "<!DOCTYPE html><p>", "<p>"],
];

describe("documents differ by", () => {
  it.effect.each(XML)("%s in XML", ([, left, right]) =>
    Effect.gen(function* () {
      const document = yield* Xml.parse(left);
      expect(Equal.equals(yield* Xml.parse(left), document)).toBe(true);
      expect(Equal.equals(yield* Xml.parse(right), document)).toBe(false);
    }),
  );
  it.effect.each(HTML)("%s in HTML", ([, left, right]) =>
    Effect.gen(function* () {
      const document = yield* Html.parseDocument(left);
      expect(Equal.equals(yield* Html.parseDocument(left), document)).toBe(true);
      expect(Equal.equals(yield* Html.parseDocument(right), document)).toBe(false);
    }),
  );
});

const emptyXml = () =>
  new Xml.XmlDocument({ declaration: Option.none(), doctype: Option.none(), children: [] });
const emptyHtml = () =>
  new Html.HtmlDocument({ mode: "quirks", doctype: Option.none(), children: [] });

describe("documents without a root element", () => {
  it("compare instead of throwing", () => {
    expect(Equal.equals(emptyXml(), emptyXml())).toBe(true);
    expect(Equal.equals(emptyHtml(), emptyHtml())).toBe(true);
  });
});
