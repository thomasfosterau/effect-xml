/**
 * The parsers build DOM nodes without running the `Schema` class constructors
 * (`src/internal/nodes.ts`), so every node they produce must be exactly what
 * `new` would have produced from the same fields. If an `effect` upgrade
 * changes what a `Schema` class instance holds, this fails.
 */
import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Html, Sax, Xml } from "../src/index.ts";
import {
  HtmlAttribute,
  HtmlComment,
  HtmlDoctype,
  HtmlDocument,
  HtmlElement,
  HtmlTemplateContent,
  HtmlText,
} from "../src/Html/Node.ts";
import { QName } from "../src/Name.ts";
import {
  XmlAttribute,
  XmlCData,
  XmlComment,
  XmlDeclaration,
  XmlDoctype,
  XmlDocument,
  XmlElement,
  XmlProcessingInstruction,
  XmlText,
} from "../src/Xml/Node.ts";

/** Every class the parsers build. */
type Instance =
  | QName
  | XmlAttribute
  | XmlText
  | XmlCData
  | XmlComment
  | XmlProcessingInstruction
  | XmlElement
  | XmlDeclaration
  | XmlDoctype
  | XmlDocument
  | HtmlAttribute
  | HtmlText
  | HtmlComment
  | HtmlTemplateContent
  | HtmlElement
  | HtmlDoctype
  | HtmlDocument;

/** A class the parsers build, constructed (and validated) from its own fields. */
type InstanceClass = new (fields: Instance) => Instance;

const isInstanceClass = (current: unknown): current is InstanceClass =>
  Predicate.isFunction(current);

/** The same instance built with `new` (and so by the class's own schema). */
const rebuild = (node: Instance): Instance => {
  // Each instance's constructor is its Schema class, which takes the instance as its fields.
  const Class = node.constructor;
  assert(isInstanceClass(Class), "an instance's constructor is its class");
  return new Class(node);
};

/** The classes that are their own schema; the others encode through their node union. */
const ownSchemas = [
  QName,
  XmlAttribute,
  XmlDeclaration,
  XmlDoctype,
  XmlDocument,
  HtmlAttribute,
  HtmlTemplateContent,
  HtmlDoctype,
  HtmlDocument,
] as const;

/** Each own schema with its type guard, built once. */
const ownSchemaGuards = Array.map(ownSchemas, (Class) => ({ Class, is: Schema.is(Class) }));

/** The schema that encodes `node`. */
const schemaOf = (node: Instance): Schema.Codec<unknown, unknown> =>
  Option.getOrElse(
    Option.map(
      Array.findFirst(ownSchemaGuards, ({ is }): boolean => is(node)),
      ({ Class }) => Class,
    ),
    (): Schema.Codec<unknown, unknown> =>
      node.constructor.name.startsWith("Html") ? Html.HtmlNode : Xml.XmlNode,
  );

/** The present one of an optional part. */
const optional = <A>(part: Option.Option<A>): ReadonlyArray<A> => Option.toArray(part);

/** The nodes directly inside `node`: names, attributes, children, declarations. */
const parts: (node: Instance) => ReadonlyArray<Instance> = Match.type<Instance>().pipe(
  Match.when(Match.instanceOf(XmlAttribute), (xmlAttribute) => [xmlAttribute.name]),
  Match.when(Match.instanceOf(XmlElement), (xmlElement) => [
    xmlElement.name,
    ...xmlElement.attributes,
    ...xmlElement.children,
  ]),
  Match.when(Match.instanceOf(XmlDocument), (xmlDocument) => [
    ...optional(xmlDocument.declaration),
    ...optional(xmlDocument.doctype),
    ...xmlDocument.children,
  ]),
  Match.when(Match.instanceOf(HtmlElement), (htmlElement) => [
    ...htmlElement.attributes,
    ...htmlElement.children,
    ...optional(htmlElement.content),
  ]),
  Match.when(
    Match.instanceOf(HtmlTemplateContent),
    (htmlTemplateContent) => htmlTemplateContent.children,
  ),
  Match.when(Match.instanceOf(HtmlDocument), (htmlDocument) => [
    ...optional(htmlDocument.doctype),
    ...htmlDocument.children,
  ]),
  Match.orElse((): ReadonlyArray<Instance> => []),
);

/** Every node in these trees, without recursion. */
const everyNode = (roots: ReadonlyArray<Instance>): Array<Instance> =>
  Array.unfold(roots, (pending) =>
    Array.match(pending, {
      onEmpty: () => Option.none(),
      onNonEmpty: ([node, ...rest]) => Option.some([node, [...parts(node), ...rest]] as const),
    }),
  );

/** An instance's own properties, in order, with their descriptors. */
/** A node's `toString()`: each class declares its own (Effect's `Inspectable`). */
const textOf = (value: { toString(): string }): string => value.toString();

const own = (value: Instance) =>
  Reflect.ownKeys(value).map((key) => [key, Object.getOwnPropertyDescriptor(value, key)]);

/** Assert every node in `roots` is indistinguishable from the same node built with `new`; the class names seen. */
const expectAsConstructed = (roots: ReadonlyArray<Instance>): Array<string> => {
  const nodes = everyNode(roots);
  Array.forEach(nodes, (actual) => {
    const expected = rebuild(actual);
    expect(Object.getPrototypeOf(actual)).toBe(Object.getPrototypeOf(expected));
    expect(own(actual)).toEqual(own(expected));
    expect(Object.isFrozen(actual)).toBe(Object.isFrozen(expected));
    expect(Object.isExtensible(actual)).toBe(Object.isExtensible(expected));
    expect(Equal.equals(actual, expected)).toBe(true);
    expect(Equal.equals(expected, actual)).toBe(true);
    expect(Hash.hash(actual)).toBe(Hash.hash(expected));
    expect(textOf(actual)).toBe(textOf(expected));
    const schema = schemaOf(actual);
    expect(Schema.is(schema)(actual)).toBe(true);
    expect(Schema.encodeSync(schema)(actual)).toStrictEqual(Schema.encodeSync(schema)(expected));
  });
  return Array.dedupe(Array.map(nodes, (node) => node.constructor.name));
};

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE r SYSTEM "r.dtd">
<?top level?>
<r xmlns="urn:d" xmlns:p="urn:p" p:a="1" b="2" xml:lang="en">
  text<![CDATA[cdata]]><!-- comment --><?pi data?>
  <p:e/><e><f>deep</f></e>
</r>
<!-- after -->`;

const allClasses = [
  "QName",
  "XmlAttribute",
  "XmlText",
  "XmlCData",
  "XmlComment",
  "XmlProcessingInstruction",
  "XmlElement",
  "XmlDeclaration",
  "XmlDoctype",
  "XmlDocument",
];

describe("parsed nodes are indistinguishable from constructed ones", () => {
  it.effect("Xml.parse", () =>
    Effect.gen(function* () {
      const doc = yield* Xml.parse(xml);
      expect(Array.sort(expectAsConstructed([doc]), Order.String)).toEqual(
        Array.sort(allClasses, Order.String),
      );
    }),
  );

  it.effect("Xml.parse without namespaces, and recovering", () =>
    Effect.gen(function* () {
      const plain = yield* Xml.parse(xml, { namespaces: false });
      const recovered = yield* Xml.parse(`<r q:x="1" a="1" a="2"><open>text<x:y/></r>`, {
        recover: true,
      });
      expectAsConstructed([plain, recovered]);
    }),
  );

  it.effect("Sax.select", () =>
    Effect.gen(function* () {
      const selected = yield* Stream.make(xml).pipe(
        Sax.tokenize(),
        Sax.select("//d:e", { namespaces: { d: "urn:d" } }),
        Stream.runCollect,
      );
      expect(selected.length).toBe(1);
      expectAsConstructed(selected);
    }),
  );

  const htmlInput =
    `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">` +
    `<title>t</title><p class=x>a<b>b<i>c</b>d</i><!-- c --><table>x<tr><td>y</table>` +
    `<template><td>in<template>nested</template></td></template>` +
    `<svg viewBox="0 0 1 1"><rect xlink:href="#a" xmlns:xlink="${Html.XLINK_NS}"/></svg>` +
    `<math definitionurl=u><mi>x</mi></math><select><option selected>o</select><selectedcontent>`;

  const htmlClasses = [
    "HtmlAttribute",
    "HtmlText",
    "HtmlComment",
    "HtmlTemplateContent",
    "HtmlElement",
    "HtmlDoctype",
    "HtmlDocument",
  ];

  it.effect("Html.parseDocument", () =>
    Effect.gen(function* () {
      const doc = yield* Html.parseDocument(htmlInput);
      expect(Array.sort(expectAsConstructed([doc]), Order.String)).toEqual(
        Array.sort(htmlClasses, Order.String),
      );
    }),
  );

  it.effect("Html.parseDocumentFragment", () =>
    Effect.gen(function* () {
      const nodes = yield* Html.parseDocumentFragment(
        `<td>a<template><b>t</b></template><svg><g xml:lang=en/></svg>`,
        {
          context: "tr",
        },
      );
      expectAsConstructed(nodes);
    }),
  );

  it.effect("Html.parseFragment", () =>
    Effect.gen(function* () {
      const nodes = yield* Html.parseFragment(
        `<P Class=x>a<br><b>b<![CDATA[c]]><!-- c --><?pi d?></p>tail`,
      );
      expectAsConstructed(nodes);
    }),
  );

  it.effect("Html.toXml", () =>
    Effect.gen(function* () {
      const doc = yield* Html.parseDocument(htmlInput);
      expect(Array.sort(expectAsConstructed([Html.toXml(doc)]), Order.String)).toEqual(
        Array.sort(
          [
            "QName",
            "XmlAttribute",
            "XmlText",
            "XmlComment",
            "XmlElement",
            "XmlDoctype",
            "XmlDocument",
          ],
          Order.String,
        ),
      );
    }),
  );
});
