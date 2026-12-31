/**
 * The XDM 3.1 model behind `XQuery`: the atomic type hierarchy, atomic values
 * and their canonical forms, node handles and document order, maps, arrays,
 * atomization and the effective boolean value.
 */
import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as BigDecimal from "effect/BigDecimal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Xml, XQuery } from "../src/index.ts";
import { QName } from "../src/Name.ts";
import { at, failure, some, success } from "./support/narrow.ts";

const atomicTypes = XQuery.AtomicTypes;
const isQName = Schema.is(QName);
const { AtomicValue } = XQuery;

const parse = (xml: string, options?: XQuery.NodeOptions) =>
  Effect.gen(function* () {
    return XQuery.XdmNode.fromDocument(
      yield* Xml.parse(xml, { limits: { maxDepth: 100_000 } }),
      options,
    );
  });

const lexical = (type: XQuery.AtomicType, text: string) =>
  XQuery.atomicString(success(XQuery.fromLexical(type, text), `${text} as xs:${type.name}`));

const resolve = (prefix: string) => (prefix === "p" ? "urn:p" : undefined);

const bindings = (xdmNode: XQuery.XdmNode) =>
  xdmNode.namespaces.map((ns) => [
    Option.getOrElse(
      Option.map(ns.name, (qName) => qName.local),
      () => "",
    ),
    ns.stringValue,
  ]);

const ebv = (...items: XQuery.Sequence) => XQuery.effectiveBooleanValue(items);

const code = (result: Result.Result<unknown, XQuery.XQueryError>) => failure(result).code.local;

describe("atomic type hierarchy", () => {
  it("derivation follows XML Schema, re-rooted at xs:anyAtomicType", () => {
    expect(XQuery.derivesFrom(atomicTypes.unsignedByte, atomicTypes.integer)).toBe(true);
    expect(XQuery.derivesFrom(atomicTypes.unsignedByte, atomicTypes.decimal)).toBe(true);
    expect(XQuery.derivesFrom(atomicTypes.int, atomicTypes.unsignedInt)).toBe(false);
    expect(XQuery.derivesFrom(atomicTypes.ID, atomicTypes.NCName)).toBe(true);
    expect(XQuery.derivesFrom(atomicTypes.string, atomicTypes.anyAtomicType)).toBe(true);
    expect(some(atomicTypes.decimal.base)).toBe(atomicTypes.anyAtomicType);
    expect(Option.isNone(atomicTypes.anyAtomicType.base)).toBe(true);
  });

  it("the types XDM adds", () => {
    expect(some(atomicTypes.untypedAtomic.base)).toBe(atomicTypes.anyAtomicType);
    expect(some(atomicTypes.dayTimeDuration.base)).toBe(atomicTypes.duration);
    expect(some(atomicTypes.yearMonthDuration.base)).toBe(atomicTypes.duration);
    expect(some(atomicTypes.dateTimeStamp.base)).toBe(atomicTypes.dateTime);
  });

  it("primitive types", () => {
    expect(atomicTypes.byte.primitive).toBe("decimal");
    expect(atomicTypes.token.primitive).toBe("string");
    expect(atomicTypes.dayTimeDuration.primitive).toBe("duration");
    expect(atomicTypes.untypedAtomic.primitive).toBe("untypedAtomic");
    expect(XQuery.isNumericType(atomicTypes.short)).toBe(true);
    expect(XQuery.isNumericType(atomicTypes.float)).toBe(true);
    expect(XQuery.isNumericType(atomicTypes.string)).toBe(false);
  });

  it("lookup by expanded name", () => {
    const xs = "http://www.w3.org/2001/XMLSchema";
    expect(some(XQuery.atomicType(xs, "integer"))).toBe(atomicTypes.integer);
    expect(Option.isNone(XQuery.atomicType(xs, "anyType"))).toBe(true);
    expect(Option.isNone(XQuery.atomicType("", "integer"))).toBe(true);
  });
});

describe("atomic values", () => {
  it("lexical forms are checked against their types", () => {
    expect(lexical(atomicTypes.integer, " +007 ")).toBe("7");
    expect(lexical(atomicTypes.decimal, "1.500")).toBe("1.5");
    expect(lexical(atomicTypes.decimal, "-.5")).toBe("-0.5");
    expect(lexical(atomicTypes.boolean, "1")).toBe("true");
    expect(lexical(atomicTypes.token, "  a   b ")).toBe("a b");
    expect(lexical(atomicTypes.string, "  a   b ")).toBe("  a   b ");
    expect(code(XQuery.fromLexical(atomicTypes.int, "2147483648"))).toBe("FORG0001");
    expect(code(XQuery.fromLexical(atomicTypes.dayTimeDuration, "P1Y"))).toBe("FORG0001");
    expect(code(XQuery.fromLexical(atomicTypes.yearMonthDuration, "PT1H"))).toBe("FORG0001");
    expect(code(XQuery.fromLexical(atomicTypes.dateTimeStamp, "2001-01-01T00:00:00"))).toBe(
      "FORG0001",
    );
    expect(code(XQuery.fromLexical(atomicTypes.anyAtomicType, "x"))).toBe("XPST0080");
  });

  it("integer-derived values are bigints, whatever their size", () => {
    expect(success(XQuery.fromLexical(atomicTypes.byte, "12")).value).toBe(12n);
    expect(
      success(XQuery.fromLexical(atomicTypes.integer, "123456789012345678901234567890")).value,
    ).toBe(123456789012345678901234567890n);
  });

  it("QNames resolve their prefixes", () => {
    const qname = success(XQuery.fromLexical(atomicTypes.QName, "p:x", { resolve })).value;
    assert(isQName(qname));
    expect(qname.clark).toBe("{urn:p}x");
    expect(code(XQuery.fromLexical(atomicTypes.QName, "q:x", { resolve }))).toBe("FONS0004");
    expect(code(XQuery.fromLexical(atomicTypes.QName, "1x"))).toBe("FORG0001");
  });

  it("canonical string forms of doubles and floats", () => {
    expect(XQuery.atomicString(AtomicValue.double(1e7))).toBe("1.0E7");
    expect(XQuery.atomicString(AtomicValue.double(123456))).toBe("123456");
    expect(XQuery.atomicString(AtomicValue.double(1e6))).toBe("1.0E6");
    expect(XQuery.atomicString(AtomicValue.double(0.000001))).toBe("0.000001");
    expect(XQuery.atomicString(AtomicValue.double(1.5e-7))).toBe("1.5E-7");
    expect(XQuery.atomicString(AtomicValue.double(-0))).toBe("-0");
    expect(XQuery.atomicString(AtomicValue.double(Number.NaN))).toBe("NaN");
    expect(XQuery.atomicString(AtomicValue.double(-Infinity))).toBe("-INF");
    expect(XQuery.atomicString(AtomicValue.float(0.1))).toBe("0.1");
    expect(XQuery.atomicString(AtomicValue.float(1e10))).toBe("1.0E10");
  });

  it("canonical string forms of the other types", () => {
    expect(XQuery.atomicString(AtomicValue.decimal(BigDecimal.fromStringUnsafe("100")))).toBe(
      "100",
    );
    expect(lexical(atomicTypes.decimal, "0.0000000000000000001")).toBe("0.0000000000000000001");
    expect(lexical(atomicTypes.hexBinary, "0aff")).toBe("0AFF");
    expect(lexical(atomicTypes.base64Binary, "AQID")).toBe("AQID");
    expect(lexical(atomicTypes.base64Binary, "AQ==")).toBe("AQ==");
    expect(lexical(atomicTypes.dayTimeDuration, "PT36H")).toBe("P1DT12H");
    expect(lexical(atomicTypes.yearMonthDuration, "P13M")).toBe("P1Y1M");
    expect(lexical(atomicTypes.yearMonthDuration, "P0Y")).toBe("P0M");
    expect(lexical(atomicTypes.duration, "-P0DT90S")).toBe("-PT1M30S");
    expect(lexical(atomicTypes.duration, "P0D")).toBe("PT0S");
    expect(lexical(atomicTypes.dateTime, "2001-01-01T12:00:00.500+00:00")).toBe(
      "2001-01-01T12:00:00.5Z",
    );
    expect(lexical(atomicTypes.time, "12:00:00.000")).toBe("12:00:00");
  });
});

describe("node handles", () => {
  const fixture = Effect.fn("fixture")(function* () {
    const doc = yield* parse(
      `<a xmlns="urn:d" xmlns:p="urn:p" p:x="1" y="2">one<![CDATA[two]]><![CDATA[]]><b xml:lang="fr" xmlns=""><c/></b><!--note--><?pi data?></a>`,
      { documentUri: "http://example.org/doc.xml" },
    );

    const xdmNode = at(doc.children, 0);
    return { doc, a: xdmNode, b: at(xdmNode.children, 1) };
  });

  it.effect("kinds, merged text and attributes without namespace declarations", () =>
    Effect.gen(function* () {
      const { a: xdmNode, doc } = yield* fixture();
      expect(doc.kind).toBe("document");
      expect(xdmNode.children.map((child) => child.kind)).toEqual([
        "text",
        "element",
        "comment",
        "processing-instruction",
      ]);
      expect(at(xdmNode.children, 0).stringValue).toBe("onetwo");
      expect(xdmNode.attributes.map((attribute) => some(attribute.name).clark)).toEqual([
        "{urn:p}x",
        "y",
      ]);
      expect(some(at(xdmNode.children, 3).name).local).toBe("pi");
      expect(at(xdmNode.children, 3).stringValue).toBe("data");
    }),
  );

  it.effect("in-scope namespaces, with the default undeclared below", () =>
    Effect.gen(function* () {
      const { a: firstXdmNode, b: secondXdmNode } = yield* fixture();
      expect(firstXdmNode.namespaces.map((ns) => ns.stringValue)).toEqual([
        "http://www.w3.org/XML/1998/namespace",
        "urn:d",
        "urn:p",
      ]);
      expect(Option.isNone(at(firstXdmNode.namespaces, 1).name)).toBe(true);
      expect(bindings(at(secondXdmNode.children, 0)).map(([prefix]) => prefix)).toEqual([
        "xml",
        "p",
      ]);
    }),
  );

  it.effect("identity, parents and the root", () =>
    Effect.gen(function* () {
      const { a: firstXdmNode, b: secondXdmNode, doc } = yield* fixture();
      expect(at(firstXdmNode.children, 1)).toBe(secondXdmNode);
      expect(some(secondXdmNode.parent)).toBe(firstXdmNode);
      expect(at(secondXdmNode.children, 0).root).toBe(doc);
      expect(Option.isNone(doc.parent)).toBe(true);
      expect(secondXdmNode.depth).toBe(2);
      // A second tree over the same DOM is a different tree.
      expect(XQuery.XdmNode.fromDocument(yield* Xml.parse("<a/>"))).not.toBe(doc);
    }),
  );

  it.effect("string values, languages and URIs", () =>
    Effect.gen(function* () {
      const { a: firstXdmNode, b: secondXdmNode, doc } = yield* fixture();
      expect(doc.stringValue).toBe("onetwo");
      expect(at(firstXdmNode.attributes, 0).stringValue).toBe("1");
      expect(some(at(secondXdmNode.children, 0).lang)).toBe("fr");
      expect(Option.isNone(firstXdmNode.lang)).toBe(true);
      expect(some(doc.documentUri)).toBe("http://example.org/doc.xml");
      expect(some(at(firstXdmNode.attributes, 0).baseUri)).toBe("http://example.org/doc.xml");
      expect(Option.isNone(firstXdmNode.documentUri)).toBe(true);
    }),
  );

  it.effect("xml:base resolves on the way down", () =>
    Effect.gen(function* () {
      const tree = yield* parse(`<a xml:base="sub/"><b xml:base="x.xml"/></a>`, {
        baseUri: "http://example.org/base/",
      });
      const inner = at(at(tree.children, 0).children, 0);
      expect(some(inner.baseUri)).toBe("http://example.org/base/sub/x.xml");
    }),
  );

  it.effect("document order: ancestors first, namespaces and attributes before children", () =>
    Effect.gen(function* () {
      const { a: firstXdmNode, b: secondXdmNode, doc } = yield* fixture();
      const thirdXdmNode = at(secondXdmNode.children, 0);
      const [fourthXdmNode, fifthXdmNode] = [
        at(firstXdmNode.attributes, 0),
        at(firstXdmNode.attributes, 1),
      ];
      const ns = at(firstXdmNode.namespaces, 0);
      expect(XQuery.compareDocumentOrder(doc, thirdXdmNode)).toBe(-1);
      expect(XQuery.compareDocumentOrder(thirdXdmNode, firstXdmNode)).toBe(1);
      expect(XQuery.compareDocumentOrder(fourthXdmNode, fifthXdmNode)).toBe(-1);
      expect(XQuery.compareDocumentOrder(ns, fourthXdmNode)).toBe(-1);
      expect(XQuery.compareDocumentOrder(fifthXdmNode, at(firstXdmNode.children, 0))).toBe(-1);
      expect(XQuery.compareDocumentOrder(thirdXdmNode, at(firstXdmNode.children, 2))).toBe(-1);
      expect(XQuery.compareDocumentOrder(secondXdmNode, secondXdmNode)).toBe(0);
      expect(
        XQuery.sortDocumentOrder([thirdXdmNode, firstXdmNode, doc, thirdXdmNode, fourthXdmNode]),
      ).toEqual([doc, firstXdmNode, fourthXdmNode, thirdXdmNode]);
    }),
  );

  it.effect("document order across trees is stable", () =>
    Effect.gen(function* () {
      const one = yield* parse("<a/>");
      const two = yield* parse("<a/>");
      expect(XQuery.compareDocumentOrder(at(one.children, 0), two)).toBe(-1);
      expect(XQuery.compareDocumentOrder(two, at(one.children, 0))).toBe(1);
    }),
  );

  it.effect("trees made by interleaved evaluations each have their own place in the order", () =>
    Effect.gen(function* () {
      // Each evaluation yields between building its two trees, so the fibers interleave.
      const pairs = yield* Effect.forEach(
        Array.range(1, 8),
        () =>
          Effect.gen(function* () {
            const first = at((yield* XQuery.evaluate("<a/>")).filter(XQuery.isNode), 0);
            yield* Effect.yieldNow;
            const second = at((yield* XQuery.evaluate("<b/>")).filter(XQuery.isNode), 0);

            return [first, second] as const;
          }),
        { concurrency: "unbounded" },
      );
      const nodes = pairs.flat();
      const ids = yield* Effect.forEach(
        nodes,
        (node) =>
          Effect.map(XQuery.evaluate("generate-id(.)", { context: node }), (sequence) =>
            at(sequence, 0),
          ),
        { concurrency: 1 },
      );
      expect(Array.dedupe(ids.filter(XQuery.isAtomic).map(XQuery.atomicString))).toHaveLength(16);
      expect(
        pairs.map(([first, second]) => XQuery.compareDocumentOrder(first, second)),
      ).toStrictEqual(Array.replicate(-1, 8));
      const sorted = Array.sort(nodes, XQuery.compareDocumentOrder);
      expect(Array.zipWith(sorted, sorted.slice(1), XQuery.compareDocumentOrder)).toStrictEqual(
        Array.replicate(-1, 15),
      );
    }),
  );

  it("a parentless element is the root of its own tree", () => {
    const element = XQuery.XdmNode.fromElement(Xml.element("e", [Xml.attr("k", "v")]));
    expect(element.kind).toBe("element");
    expect(element.root).toBe(element);
    expect(at(element.attributes, 0).stringValue).toBe("v");
  });

  it.effect("deep documents need no deep stack", () =>
    Effect.gen(function* () {
      const depth = 20_000;
      const xml = `${"<d>".repeat(depth)}x${"</d>".repeat(depth)}`;
      const tree = yield* parse(xml);
      const deepest = Array.reduce(Array.range(2, depth), at(tree.children, 0), (node) =>
        at(node.children, 0),
      );
      expect(deepest.depth).toBe(depth);
      expect(XQuery.compareDocumentOrder(tree, deepest)).toBe(-1);
      expect(deepest.root).toBe(tree);
      expect(tree.stringValue).toBe("x");
    }),
  );
});

describe("atomization", () => {
  const fixture = Effect.fn("fixture")(function* () {
    const doc = yield* parse(`<a n="1">4<!--c--><?p d?></a>`);

    return { doc, a: at(doc.children, 0) };
  });

  it.effect("nodes give their typed values: untypedAtomic, or string for comments and PIs", () =>
    Effect.gen(function* () {
      const { a: xdmNode, doc } = yield* fixture();
      const atoms = success(
        XQuery.atomize([
          doc,
          at(xdmNode.attributes, 0),
          at(xdmNode.children, 1),
          at(xdmNode.children, 2),
        ]),
      );
      expect(atoms.map((atom) => [atom.type.name, atom.value])).toEqual([
        ["untypedAtomic", "4"],
        ["untypedAtomic", "1"],
        ["string", "c"],
        ["string", "d"],
      ]);
    }),
  );

  it("arrays atomize to their members; maps and functions fail", () => {
    const array = new XQuery.ArrayItem([[AtomicValue.integer(1n)], [], [AtomicValue.string("s")]]);
    expect(success(XQuery.atomize([array])).map(XQuery.atomicString)).toEqual(["1", "s"]);
    expect(code(XQuery.atomize([XQuery.MapItem.empty]))).toBe("FOTY0013");
    const functionItem = new XQuery.FunctionItem(Option.none(), 0, () => Result.succeed([]));
    expect(code(XQuery.atomize([functionItem]))).toBe("FOTY0013");
    expect(code(XQuery.stringValue(functionItem))).toBe("FOTY0014");
  });
});

describe("effective boolean value", () => {
  it.effect("the rules of XPath 3.1 §2.4.3", () =>
    Effect.gen(function* () {
      const doc = yield* parse("<a/>");
      expect(success(ebv())).toBe(false);
      expect(success(ebv(doc, AtomicValue.integer(0n)))).toBe(true);
      expect(success(ebv(AtomicValue.boolean(false)))).toBe(false);
      expect(success(ebv(AtomicValue.string("")))).toBe(false);
      expect(success(ebv(AtomicValue.untypedAtomic("0")))).toBe(true);
      expect(success(ebv(AtomicValue.anyURI("x")))).toBe(true);
      expect(success(ebv(AtomicValue.integer(0n)))).toBe(false);
      expect(success(ebv(AtomicValue.decimal(BigDecimal.fromStringUnsafe("0.0"))))).toBe(false);
      expect(success(ebv(AtomicValue.double(Number.NaN)))).toBe(false);
      expect(success(ebv(AtomicValue.float(-1)))).toBe(true);
    }),
  );

  it("everything else is err:FORG0006", () => {
    expect(code(ebv(AtomicValue.integer(1n), AtomicValue.integer(2n)))).toBe("FORG0006");
    expect(code(ebv(success(XQuery.fromLexical(atomicTypes.date, "2001-01-01"))))).toBe("FORG0006");
    expect(code(ebv(new XQuery.ArrayItem([])))).toBe("FORG0006");
    expect(code(ebv(XQuery.MapItem.empty))).toBe("FORG0006");
  });
});

describe("maps and arrays", () => {
  it("numeric keys are compared by exact value", () => {
    const map = XQuery.MapItem.empty.set(AtomicValue.integer(1n), [AtomicValue.string("one")]);
    expect(map.has(AtomicValue.double(1))).toBe(true);
    expect(map.has(AtomicValue.decimal(BigDecimal.fromStringUnsafe("1.0")))).toBe(true);
    const tenth = XQuery.MapItem.empty.set(
      AtomicValue.decimal(BigDecimal.fromStringUnsafe("0.1")),
      [],
    );
    // xs:double 0.1 is not exactly one tenth.
    expect(tenth.has(AtomicValue.double(0.1))).toBe(false);
    expect(tenth.has(AtomicValue.float(0.1))).toBe(false);
    const nan = XQuery.MapItem.empty.set(AtomicValue.double(Number.NaN), []);
    expect(nan.has(AtomicValue.float(Number.NaN))).toBe(true);
  });

  it("strings, untyped values and URIs are the same key; other types are not", () => {
    const map = XQuery.MapItem.empty.set(AtomicValue.string("1"), []);
    expect(map.has(AtomicValue.untypedAtomic("1"))).toBe(true);
    expect(map.has(AtomicValue.anyURI("1"))).toBe(true);
    expect(map.has(AtomicValue.integer(1n))).toBe(false);
    const durations = XQuery.MapItem.empty.set(
      success(XQuery.fromLexical(atomicTypes.dayTimeDuration, "PT0S")),
      [],
    );
    expect(durations.has(success(XQuery.fromLexical(atomicTypes.yearMonthDuration, "P0M")))).toBe(
      true,
    );
  });

  it("maps are persistent", () => {
    const one = XQuery.MapItem.fromEntries([[AtomicValue.string("a"), [AtomicValue.integer(1n)]]]);
    const two = one.set(AtomicValue.string("b"), []);
    expect([one.size, two.size, two.remove(AtomicValue.string("a")).size]).toEqual([1, 2, 1]);
    expect(two.keys().map(XQuery.atomicString).toSorted()).toEqual(["a", "b"]);
    expect(
      some(one.get(AtomicValue.string("a"))).map((item) => success(XQuery.stringValue(item))),
    ).toEqual(["1"]);
  });

  it("arrays index from 1", () => {
    const array = new XQuery.ArrayItem([[AtomicValue.integer(1n)], []]);
    expect(array.size).toBe(2);
    expect(some(array.get(1)).length).toBe(1);
    expect(Option.isNone(array.get(0))).toBe(true);
    expect(XQuery.isFunction(array)).toBe(true);
    expect(XQuery.isFunction(AtomicValue.integer(1n))).toBe(false);
  });
});

describe("XQueryError", () => {
  it("carries an err: QName code, a description, an offset and an error value", () => {
    const error = new XQuery.XQueryError({
      code: XQuery.errorCode("FOER0000"),
      description: "raised",
      offset: 7,
      value: [AtomicValue.integer(1n)],
    });
    expect(error.code.clark).toBe("{http://www.w3.org/2005/xqt-errors}FOER0000");
    expect(error.message).toBe("err:FOER0000 at offset 7: raised");
    expect(XQuery.hasErrorCode(error, "FOER0000")).toBe(true);
    expect(XQuery.xqueryError("XPST0003", "bad").message).toBe("err:XPST0003: bad");
    // Not an item: `Any` lets it through to the error's own check.
    const values = Schema.decodeSync(Schema.Array(Schema.Any))([1]);
    expect(
      () => new XQuery.XQueryError({ code: XQuery.errorCode("X"), description: "", value: values }),
    ).toThrow("Schema validation failed");
  });
});
