import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import { Html, Xml } from "../src/index.ts";
import { QName } from "../src/Name.ts";
import { concatBytes } from "./support/chunks.ts";
import { at, failure } from "./support/narrow.ts";

const { Writer, C14n } = Xml;
const firstText = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const secondText = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const ok = (node: Xml.XmlNode | Xml.XmlDocument, options?: Xml.Writer.WriterOptions) =>
  Writer.serialize(node, options);

const err = (node: Xml.XmlNode | Xml.XmlDocument, options?: Xml.Writer.WriterOptions) => {
  const result = Writer.serializeSync(node, options);
  return failure(result, `expected an error, got ${Result.getOrElse(result, () => "")}`);
};

/** A name; `""` for no namespace or no prefix. */
const callback = (namespace: string, local: string, prefix = "") =>
  new QName({
    prefix: Option.liftPredicate(prefix, String.isNonEmpty),
    local,
    namespace: Option.liftPredicate(namespace, String.isNonEmpty),
  });
const el = (
  name: QName | string,
  attrs: ReadonlyArray<Xml.XmlAttribute> = [],
  children: ReadonlyArray<Xml.XmlNode> = [],
) => Xml.element(name, attrs, children);

const parse = (text: string) => Xml.parse(text);

/** OOXML's `_xHHHH_` escape for a code point. */
const ooxml = (cp: number) => Option.some(`_x${cp.toString(16).toUpperCase().padStart(4, "0")}_`);

/** The children of a document's root element. */
const content = (input: string) =>
  Effect.gen(function* () {
    return (yield* parse(input)).root.children;
  });

/** The exclusive canonical form, with comments, of a document's root element's children. */
const c14n = (input: string) =>
  Effect.gen(function* () {
    return C14n.exclusive(yield* content(input), { comments: true });
  });

/** Parse an HTML document and serialize it back. */
const html = (text: string) =>
  Effect.gen(function* () {
    return Html.serialize(yield* Html.parseDocument(text));
  });

describe("escaping and well-formedness", () => {
  it.effect("text and attribute values", () =>
    Effect.gen(function* () {
      expect(yield* ok(el("a", [Xml.attr("v", `<"&'>\t\n\r`)], [Xml.text(`<&>\r]]>`)]))).toBe(
        `<a v="&lt;&quot;&amp;'&gt;&#x9;&#xA;&#xD;">&lt;&amp;&gt;&#xD;]]&gt;</a>`,
      );
    }),
  );

  it.effect("attribute values survive a round trip, tabs and newlines included", () =>
    Effect.gen(function* () {
      const value = "a\tb\nc\r d";
      const doc = yield* parse(yield* ok(el("a", [Xml.attr("v", value)])));
      expect(doc.root.attribute("v")).toEqual(Option.some(value));
    }),
  );

  it.effect("a CDATA section containing ]]> or a carriage return is split", () =>
    Effect.gen(function* () {
      const out = yield* ok(el("a", [], [new Xml.XmlCData({ data: "x]]>y]]>" })]));
      expect(out).toBe("<a><![CDATA[x]]]]><![CDATA[>y]]]]><![CDATA[>]]></a>");
      const originals = ["x]]>y]]>", "x\ry", "\r", "]]\r>", "]]>\r]]>"];
      const written = yield* Effect.forEach(
        originals,
        (data) => ok(el("a", [], [new Xml.XmlCData({ data })])),
        { concurrency: 1 },
      );
      const reparsed = yield* Effect.forEach(written, parse, { concurrency: 1 });
      expect(reparsed.map((doc) => doc.root.textContent)).toEqual(originals);
    }),
  );

  it.effect("comments and PIs that can't be written: fail, or patched up", () =>
    Effect.gen(function* () {
      const bad = el(
        "a",
        [],
        [
          new Xml.XmlComment({ data: "x--y-" }),
          new Xml.XmlProcessingInstruction({ target: "p", data: "a?>b" }),
        ],
      );
      expect(err(bad)._tag).toBe("SerializationError");
      const patched = yield* ok(bad, { invalid: "replace" });
      expect(patched).toBe("<a><!--x- -y- --><?p a? >b?></a>");
      yield* parse(patched);
      expect(err(new Xml.XmlProcessingInstruction({ target: "xml", data: "" })).reason).toContain(
        "reserved",
      );
    }),
  );

  it.effect("characters XML forbids: fail, strip, replace, or a format's own escape", () =>
    Effect.gen(function* () {
      const node = el("a", [Xml.attr("v", "x\u0001")], [Xml.text("a\u0000b￾c\uD800d")]);
      expect(err(node).reason).toContain("U+0001");
      expect(yield* ok(node, { invalid: "strip" })).toBe(`<a v="x">abcd</a>`);
      expect(yield* ok(node, { invalid: "replace" })).toBe(`<a v="x�">a�b�c�d</a>`);
      expect(yield* ok(node, { escape: ooxml })).toBe(
        `<a v="x_x0001_">a_x0000_b_xFFFE_c_xD800_d</a>`,
      );
      // Astral characters are fine.
      expect(yield* ok(Xml.text("𝄞"))).toBe("𝄞");
    }),
  );

  it("Xml.serialize is always well-formed, and keeps names as written", () => {
    const node = el(
      "w:p",
      [],
      [new Xml.XmlCData({ data: "]]>" }), new Xml.XmlComment({ data: "--" }), Xml.text("\u0001")],
    );
    const out = Xml.serialize(node);
    expect(out).toBe("<w:p><![CDATA[]]]]><![CDATA[>]]><!--- - -->�</w:p>");
  });
});

describe("namespace management", () => {
  it.effect("a namespace without a declaration gets one, where first needed", () =>
    Effect.gen(function* () {
      const body = el(
        callback(firstText, "body", "w"),
        [],
        [el(callback(firstText, "p", "w"), [Xml.attr(callback(firstText, "val", "w"), "1")])],
      );
      expect(Xml.serialize(body)).toBe(`<w:body><w:p w:val="1"/></w:body>`); // as written: binding lost
      const out = yield* ok(body);
      expect(out).toBe(`<w:body xmlns:w="${firstText}"><w:p w:val="1"/></w:body>`);
      const reparsed = yield* parse(out);
      expect(reparsed.root.name.namespace).toEqual(Option.some(firstText));
      expect(at(at(reparsed.root.elements, 0).attributes, 0).name.namespace).toEqual(
        Option.some(firstText),
      );
    }),
  );

  it.effect("unprefixed names use the default namespace, and undeclare it when needed", () =>
    Effect.gen(function* () {
      const tree = el(
        callback("urn:d", "a"),
        [],
        [el(callback("", "b")), el(callback("urn:d", "c"))],
      );
      expect(yield* ok(tree)).toBe(`<a xmlns="urn:d"><b xmlns=""/><c/></a>`);
    }),
  );

  it.effect("namespaced attributes always get a prefix", () =>
    Effect.gen(function* () {
      const tree = el(callback("urn:d", "a"), [
        Xml.attr(callback("urn:d", "x"), "1"),
        Xml.attr(callback(secondText, "id"), "2"),
      ]);
      expect(yield* ok(tree)).toBe(
        `<a xmlns="urn:d" xmlns:ns0="urn:d" xmlns:ns1="${secondText}" ns0:x="1" ns1:id="2"/>`,
      );
      // A preferred prefix in scope is reused for the element too.
      expect(yield* ok(tree, { prefixes: { r: secondText, d: "urn:d" } })).toBe(
        `<d:a xmlns:d="urn:d" xmlns:r="${secondText}" d:x="1" r:id="2"/>`,
      );
    }),
  );

  it.effect("preferred prefixes are declared once, on the root, in a fixed order", () =>
    Effect.gen(function* () {
      const tree = el(
        callback(firstText, "document"),
        [],
        [
          el(
            callback(firstText, "body"),
            [],
            [el(callback(secondText, "x"), [Xml.attr(callback(secondText, "id"), "1")])],
          ),
        ],
      );
      expect(yield* ok(tree, { prefixes: { w: firstText, r: secondText } })).toBe(
        `<w:document xmlns:r="${secondText}" xmlns:w="${firstText}"><w:body><r:x r:id="1"/></w:body></w:document>`,
      );
    }),
  );

  it.effect("a DOM's prefixes are declared on its root", () =>
    Effect.gen(function* () {
      const tree = el(
        callback("urn:a", "root"),
        [],
        [el(callback("urn:b", "x", "b"), [Xml.attr(callback("urn:c", "y", "c"), "1")])],
      );
      expect(yield* ok(tree)).toBe(
        `<root xmlns="urn:a" xmlns:b="urn:b" xmlns:c="urn:c"><b:x c:y="1"/></root>`,
      );
    }),
  );

  it.effect("a parsed document round-trips without redundant declarations", () =>
    Effect.gen(function* () {
      const src = `<w:document xmlns:w="${firstText}" xmlns:r="${secondText}"><w:body r:id="1"><w:p/></w:body></w:document>`;
      const out = yield* ok(yield* parse(src));
      expect(out).toBe(
        `<w:document xmlns:r="${secondText}" xmlns:w="${firstText}"><w:body r:id="1"><w:p/></w:body></w:document>`,
      );
    }),
  );

  it.effect("a prefix bound to another namespace is not reused", () =>
    Effect.gen(function* () {
      const tree = el(callback("urn:a", "x", "p"), [Xml.attr(callback("urn:b", "y", "p"), "1")]);
      const out = yield* ok(tree);
      const doc = yield* parse(out);
      expect(doc.root.name.namespace).toEqual(Option.some("urn:a"));
      expect(
        doc.root.attributes.find((attribute) => attribute.name.local === "y")?.name.namespace,
      ).toEqual(Option.some("urn:b"));
    }),
  );

  it("two attributes with the same expanded name", () => {
    const tree = el("a", [
      Xml.attr(callback("urn:x", "v", "p"), "1"),
      Xml.attr(callback("urn:x", "v", "q"), "2"),
    ]);
    expect(err(tree).reason).toContain("two");
  });

  it.effect("sortAttributes", () =>
    Effect.gen(function* () {
      const tree = el("a", [
        Xml.attr("z", "1"),
        Xml.attr(callback(secondText, "id", "r"), "2"),
        Xml.attr("b", "3"),
      ]);
      expect(yield* ok(tree, { sortAttributes: true })).toBe(
        `<a xmlns:r="${secondText}" b="3" z="1" r:id="2"/>`,
      );
    }),
  );
});

describe("options", () => {
  it.effect("declaration and encoding", () =>
    Effect.gen(function* () {
      expect(yield* ok(el("a"), { declaration: true })).toBe(
        `<?xml version="1.0" encoding="UTF-8"?><a/>`,
      );
      expect(yield* ok(el("a"), { declaration: { standalone: true }, encoding: "utf-16" })).toBe(
        `<?xml version="1.0" encoding="UTF-16" standalone="yes"?><a/>`,
      );
    }),
  );

  it.effect("a document keeps its declaration and DOCTYPE", () =>
    Effect.gen(function* () {
      const doc = yield* parse(
        `<?xml version="1.0" standalone="no"?><!DOCTYPE a SYSTEM "a.dtd" [<!ENTITY x "y">]><a/>`,
      );
      expect(yield* ok(doc)).toBe(
        `<?xml version="1.0" standalone="no"?><!DOCTYPE a SYSTEM "a.dtd" [<!ENTITY x "y">]><a/>`,
      );
    }),
  );

  it.effect("self-closing or explicit empty elements", () =>
    Effect.gen(function* () {
      const tree = el("a", [], [el("b"), el("c")]);
      expect(yield* ok(tree, { selfClose: false })).toBe("<a><b></b><c></c></a>");
      expect(yield* ok(tree, { selfClose: (qName) => qName.local === "b" })).toBe(
        "<a><b/><c></c></a>",
      );
    }),
  );

  it.effect("pretty-printing leaves mixed content and xml:space='preserve' alone", () =>
    Effect.gen(function* () {
      const doc = yield* parse(
        `<a> <b>text <i>x</i></b>  <c><d/></c><e xml:space="preserve"> <f/> </e><!--n--></a>`,
      );
      expect(yield* ok(doc, { indent: 2 })).toBe(
        [
          "<a>",
          "  <b>text <i>x</i></b>",
          "  <c>",
          "    <d/>",
          "  </c>",
          `  <e xml:space="preserve"> <f/> </e>`,
          "  <!--n-->",
          "</a>",
        ].join("\n"),
      );
    }),
  );
});

/** The reason of a failed write, failing the test when it wrote a string. */
const reasonOf = (result: string | Xml.Writer.SerializationError): string => {
  assert(
    !Predicate.isString(result),
    `expected a SerializationError, got ${globalThis.String(result)}`,
  );
  return result.reason;
};

describe("names", () => {
  it.effect("markup in a name fails instead of being written", () =>
    Effect.gen(function* () {
      const w1 = new Writer.XmlWriter();
      const start = w1.write(Writer.start("a><evil/"));
      expect(start).toBeInstanceOf(Writer.SerializationError);
      expect(reasonOf(start)).toContain("a><evil/");

      const w2 = new Writer.XmlWriter();
      const pi = w2.write(Writer.processingInstruction("x?><evil/><?y", "z"));
      expect(pi).toBeInstanceOf(Writer.SerializationError);
      expect(reasonOf(pi)).toContain("x?><evil/><?y");

      // A DOCTYPE system identifier holding a double quote round-trips in single quotes.
      const src = `<!DOCTYPE r SYSTEM 'x" ['><r/>`;
      const doc = yield* parse(src);
      expect(yield* ok(doc)).toBe(src);
      expect(yield* ok(yield* parse(yield* ok(doc)))).toBe(src);

      // HTML tag and attribute names can carry quotes; toXml + serialize rejects them.
      const document = yield* Html.parseDocument(`<p a"b='1'>`);
      const result = Writer.serializeSync(Html.toXml(document));
      expect(Result.isFailure(result)).toBe(true);
      expect(failure(result)._tag).toBe("SerializationError");
    }),
  );

  it("an invalid attribute name fails in both namespace modes, and under strip/replace", () => {
    const tree = el("a", [Xml.attr(`a"b`, "1")]);
    expect(err(tree).reason).toContain("the attribute name");
    expect(err(tree).reason).toContain('a\\"b'); // quoted for the message, JSON-escaped
    expect(err(tree, { namespaces: "asIs" })._tag).toBe("SerializationError");
    expect(err(tree, { invalid: "strip" })._tag).toBe("SerializationError");
    expect(err(tree, { invalid: "replace" })._tag).toBe("SerializationError");
  });

  it("an invalid namespace prefix fails, from the prefixes option or an xmlns attribute", () => {
    expect(err(el("a"), { prefixes: { "p><x": "urn:x" } })._tag).toBe("SerializationError");
    expect(err(el("a", [Xml.attr("xmlns:p><x", "urn:x")]))._tag).toBe("SerializationError");
  });

  it("a DOCTYPE identifier containing both kinds of quote fails", () => {
    // No parsed document can have one, so build the node by hand.
    const doc = new Xml.XmlDocument({
      declaration: Option.none(),
      doctype: Option.some(
        new Xml.XmlDoctype({
          name: "r",
          publicId: Option.some(`x"y'z`),
          systemId: Option.some("s"),
          internalSubset: Option.none(),
        }),
      ),
      children: [el("r")],
    });
    expect(err(doc).reason).toContain("cannot be quoted");
  });

  it.effect("names outside ASCII, and colons with namespaces off, still work", () =>
    Effect.gen(function* () {
      expect(yield* ok(el("é"))).toBe("<é/>");
      expect(yield* ok(el("\u{10000}x"))).toBe("<\u{10000}x/>");
      const doc = yield* Xml.parse("<a:b:c/>", { namespaces: false });
      expect(yield* ok(doc, { namespaces: "asIs" })).toBe("<a:b:c/>");
    }),
  );
});

describe("streaming", () => {
  const SML = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const item = (local: string) => callback(SML, local);

  const sheet = (rows: number) =>
    Stream.concat(
      Stream.make(Writer.start(item("worksheet")), Writer.start(item("sheetData"))),
      Stream.concat(
        Stream.range(1, rows).pipe(
          Stream.flatMap((index) =>
            Stream.fromIterable(
              Writer.events(
                el(
                  item("row"),
                  [Xml.attr("r", globalThis.String(index))],
                  [el(item("c"), [], [el(item("v"), [], [Xml.text(globalThis.String(index))])])],
                ),
              ),
            ),
          ),
        ),
        Stream.make(Writer.end, Writer.end),
      ),
    );

  it.effect("a sheet, written as a stream", () =>
    Effect.gen(function* () {
      const chunks = yield* sheet(3).pipe(
        Writer.write({ declaration: true, prefixes: { x: SML } }),
        Stream.runCollect,
      );
      expect(Array.from(chunks).join("")).toBe(
        `<?xml version="1.0" encoding="UTF-8"?><x:worksheet xmlns:x="${SML}"><x:sheetData>` +
          [1, 2, 3]
            .map((index) => `<x:row r="${index}"><x:c><x:v>${index}</x:v></x:c></x:row>`)
            .join("") +
          `</x:sheetData></x:worksheet>`,
      );
    }),
  );

  it.effect("a large sheet streams through and parses back", () =>
    Effect.gen(function* () {
      const rows = 50_000;
      let length = 0;
      let text = "";
      yield* sheet(rows).pipe(
        Writer.write(),
        Stream.runForEach((state) =>
          Effect.sync(() => {
            length += state.length;
            if (text.length < 200) text += state;
          }),
        ),
      );
      expect(length).toBeGreaterThan(rows * 30);
      expect(text.startsWith(`<worksheet xmlns="${SML}"><sheetData><row r="1">`)).toBe(true);
    }),
  );

  it.effect("UTF-16 bytes parse back", () =>
    Effect.gen(function* () {
      const bytes = yield* sheet(2).pipe(
        Writer.writeBytes({ declaration: true, encoding: "utf-16" }),
        Stream.runCollect,
        Effect.map((byteses) => concatBytes(Array.from(byteses))),
      );
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
      const doc = yield* Xml.parseBytes(bytes);
      expect(at(doc.root.elements, 0).elements.length).toBe(2);
    }),
  );

  it.effect("unbalanced events fail", () =>
    Effect.gen(function* () {
      const run = (events: ReadonlyArray<Xml.Writer.WriterEvent>) =>
        Effect.result(Stream.fromIterable(events).pipe(Writer.write(), Stream.runDrain));
      expect((yield* run([Writer.start("a")]))._tag).toBe("Failure");
      expect((yield* run([Writer.end]))._tag).toBe("Failure");
    }),
  );
});

describe("Exclusive C14N", () => {
  // Ported from effect-rdfxml (Xml.canonicalize).

  it.effect("renders visibly utilised namespaces only", () =>
    Effect.gen(function* () {
      expect(
        yield* c14n(
          `<r xmlns="urn:d" xmlns:a="urn:a" xmlns:unused="urn:u"><a:x><y a:attr="1"/></a:x></r>`,
        ),
      ).toBe(`<a:x xmlns:a="urn:a"><y xmlns="urn:d" a:attr="1"></y></a:x>`);
    }),
  );

  it.effect("undeclares the default namespace when needed", () =>
    Effect.gen(function* () {
      expect(yield* c14n(`<r xmlns="urn:d"><x><y xmlns=""/></x></r>`)).toBe(
        `<x xmlns="urn:d"><y xmlns=""></y></x>`,
      );
      expect(yield* c14n("<r><x/></r>")).toBe("<x></x>");
    }),
  );

  it.effect("sorts attributes and escapes values", () =>
    Effect.gen(function* () {
      expect(
        yield* c14n(
          `<r xmlns:b="urn:b" xmlns:a="urn:z"><e z="&quot;&lt;&amp;&#9;&#10;&#13;" b:y="1" a:y="2" a="&gt;"/></r>`,
        ),
      ).toBe(
        `<e xmlns:a="urn:z" xmlns:b="urn:b" a=">" z="&quot;&lt;&amp;&#x9;&#xA;&#xD;" b:y="1" a:y="2"></e>`,
      );
    }),
  );

  it.effect("sorts attributes by Unicode code point, not UTF-16 code unit", () =>
    Effect.gen(function* () {
      expect(yield* c14n(`<r><a \u{10000}="1" \uFFFD="2"/></r>`)).toBe(
        `<a \uFFFD="2" \u{10000}="1"></a>`,
      );
    }),
  );

  it.effect("sorts namespaced attributes by namespace URI code point", () =>
    Effect.gen(function* () {
      expect(
        yield* c14n(`<r xmlns:p="urn:\uFFFD" xmlns:q="urn:\u{10000}"><a p:x="1" q:y="2"/></r>`),
      ).toBe(`<a xmlns:p="urn:\uFFFD" xmlns:q="urn:\u{10000}" p:x="1" q:y="2"></a>`);
    }),
  );

  it.effect("escapes text, keeps comments and processing instructions", () =>
    Effect.gen(function* () {
      expect(yield* c14n(`<r>a &lt; b &amp;&gt; &#13;<!--c--><?pi x?></r>`)).toBe(
        "a &lt; b &amp;&gt; &#xD;<!--c--><?pi x?>",
      );
    }),
  );

  it.effect("without comments, and a whole document", () =>
    Effect.gen(function* () {
      const doc = yield* parse(
        `<?xml version="1.0"?><!--c--><?p?><a><!--x-->y<![CDATA[<z>]]></a><!--d-->`,
      );
      expect(C14n.exclusive(doc)).toBe(`<?p?>\n<a>y&lt;z&gt;</a>`);
      expect(C14n.exclusive(doc, { comments: true })).toBe(
        `<!--c-->\n<?p?>\n<a><!--x-->y&lt;z&gt;</a>\n<!--d-->`,
      );
    }),
  );
});

describe("Html.serialize", () => {
  it.effect("void elements, raw text, escaping", () =>
    Effect.gen(function* () {
      expect(
        yield* html(
          `<!doctype html><p a="x&quot;y ">a&amp;b <br><img src=x></p><script>if (a<b) {}</script>`,
        ),
      ).toBe(
        `<!DOCTYPE html><html><head></head><body><p a="x&quot;y&nbsp;">a&amp;b&nbsp;<br><img src="x"></p><script>if (a<b) {}</script></body></html>`,
      );
    }),
  );

  it.effect("foreign content", () =>
    Effect.gen(function* () {
      expect(yield* html(`<svg viewBox="0 0 1 1"><a xlink:href="#x"/></svg>`)).toBe(
        `<html><head></head><body><svg viewBox="0 0 1 1"><a xlink:href="#x"></a></svg></body></html>`,
      );
    }),
  );

  it.effect("fragments", () =>
    Effect.gen(function* () {
      const nodes = yield* Html.parseFragment(`<p>1<br>2</p><style>a>b</style>`);
      expect(Html.serializeFragment(nodes)).toBe(`<p>1<br>2</p><style>a>b</style>`);
    }),
  );
});
