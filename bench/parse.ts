/**
 * Parsing benchmarks. Run with `vp run bench` (or `node bench/parse.ts
 * [megabytes] [filter]`).
 *
 * The input is a generated SpreadsheetML worksheet (the shape of a large
 * XLSX `sheet1.xml`, about 8 MB by default). effect-xml is measured as a SAX
 * stream (whole string and 64 KiB chunks), as bytes, as a DOM (strictly and
 * with `recover: true`), with
 * `dtd: "internal"` (as SAX and DOM, and as a DOM with a DOCTYPE that
 * declares entities the worksheet references), with
 * streaming selection of rows, and validated against a schema for the
 * worksheet (as events, as values, and as values decoded through the schemas
 * `Xsd.generate` writes), queried with XPath
 * (`XQuery.evaluate` over the parsed DOM), and queried with `XQuery.stream`
 * against parsing and evaluating the same query over the DOM. Compiling
 * queries is timed on its own, per compile. A generated product catalog is
 * validated (and decoded) against a schema that uses substitution groups, derivation,
 * choices and facets, which the worksheet's schema does not. HTML is measured with
 * `Html.parseDocument` and `Html.parseFragment` on a generated page that
 * exercises formatting elements, implied end tags, tables, foreign content,
 * entities and CRLF line ends.
 *
 * Other parsers are compared when they are installed, without being
 * dependencies of this package: `pnpm add -D saxes sax htmlparser2 easysax
 * @eksml/xml txml fast-xml-parser` (and revert `package.json`,
 * `pnpm-workspace.yaml` and `pnpm-lock.yaml` afterwards) to include them.
 * None of them reports positions per event.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Array from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Html, Sax, Xml, Xsd, XQuery } from "../src/index.ts";

const SML = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const megabytes = Number(process.argv[2] ?? 8);

/** One row of the worksheet: eight cells. */
const rowOf = (result: number): string =>
  `<row r="${result}" spans="1:8">${Array.map(Array.range(0, 7), (code) => {
    const ref = `${String.fromCharCode(65 + code)}${result}`;
    return code % 3 === 0
      ? `<c r="${ref}" t="s"><v>${(result * 7 + code) % 1000}</v></c>`
      : `<c r="${ref}" s="1"><v>${(result * code) / 7}</v></c>`;
  }).join("")}</row>`;

/** Whole rows, generated until their text reaches `bytes`. */
const sheet = (bytes: number): string => {
  const rows = Array.unfold({ r: 1, size: 0 }, ({ r: result, size }) => {
    if (size >= bytes) return Option.none();
    const row = rowOf(result);
    return Option.some([row, { r: result + 1, size: size + row.length }] as const);
  });
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${SML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>${rows.join("")}</sheetData></worksheet>`;
};

/** The part of the SpreadsheetML schema the generated worksheet uses. */
const worksheetSchema = `
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns="${SML}" targetNamespace="${SML}"
           elementFormDefault="qualified">
  <xs:simpleType name="ST_CellType"><xs:restriction base="xs:string">
    <xs:enumeration value="b"/><xs:enumeration value="n"/><xs:enumeration value="e"/>
    <xs:enumeration value="s"/><xs:enumeration value="str"/><xs:enumeration value="inlineStr"/>
  </xs:restriction></xs:simpleType>
  <xs:complexType name="CT_Cell">
    <xs:sequence><xs:element name="v" type="xs:string" minOccurs="0"/></xs:sequence>
    <xs:attribute name="r" type="xs:string"/>
    <xs:attribute name="s" type="xs:unsignedInt" default="0"/>
    <xs:attribute name="t" type="ST_CellType" default="n"/>
  </xs:complexType>
  <xs:complexType name="CT_Row">
    <xs:sequence><xs:element name="c" type="CT_Cell" minOccurs="0" maxOccurs="unbounded"/></xs:sequence>
    <xs:attribute name="r" type="xs:unsignedInt"/>
    <xs:attribute name="spans" type="xs:string"/>
  </xs:complexType>
  <xs:element name="worksheet"><xs:complexType><xs:sequence>
    <xs:element name="sheetData"><xs:complexType><xs:sequence>
      <xs:element name="row" type="CT_Row" minOccurs="0" maxOccurs="unbounded"/>
    </xs:sequence></xs:complexType></xs:element>
  </xs:sequence></xs:complexType></xs:element>
</xs:schema>`;

const input = sheet(megabytes * 1024 * 1024);
const bytes = new TextEncoder().encode(input);
const chunks = input.match(/[\s\S]{1,65536}/g) ?? [];

/** `body` under a DOCTYPE that declares an entity the body never references. */
const withEntity = (body: string) =>
  body.replace("<worksheet", '<!DOCTYPE worksheet [<!ENTITY e "x">]>\n<worksheet');

// `node bench/parse.ts 8 entity` times only the rows whose name contains the second argument.
const only = Option.fromNullishOr(process.argv[3]);

/** Runs `run` once to warm up, then `runs` times, and prints the median. */
const time = <E>(name: string, run: Effect.Effect<unknown, E>, runs = 5, size = input.length) =>
  Effect.gen(function* () {
    if (Option.isSome(only) && !name.includes(only.value)) return;
    yield* run; // warm up
    const samples = yield* Effect.forEach(
      Array.range(1, runs),
      () =>
        Effect.gen(function* () {
          const start = performance.now();
          yield* run;

          return performance.now() - start;
        }),
      { concurrency: 1 },
    );
    const median = Array.sort(samples, Order.Number)[Math.floor(samples.length / 2)] ?? 0;
    const mbps = size / 1024 / 1024 / (median / 1000);
    yield* Console.log(
      `${name.padEnd(36)} ${median.toFixed(0).padStart(6)} ms  ${mbps.toFixed(1).padStart(6)} MB/s`,
    );
  });

/** Compiles a query a thousand times per run, and prints the median time per compile. */
const timeCompile = <A, E>(
  name: string,
  compile: () => Result.Result<A, E>,
  runs = 5,
  count = 1000,
) =>
  Effect.gen(function* () {
    if (Option.isSome(only) && !name.includes(only.value)) return;
    const batch = () => Array.makeBy(count, compile);
    batch(); // warm up
    const samples = Array.makeBy(runs, () => {
      const start = performance.now();
      batch();
      return performance.now() - start;
    });
    const median = Array.sort(samples, Order.Number)[Math.floor(runs / 2)] ?? 0;
    yield* Console.log(
      `${name.padEnd(36)} ${((median * 1000) / count).toFixed(1).padStart(6)} µs per compile`,
    );
  });

/** An XQuery main module with a prolog, a FLWOR expression and a typeswitch: {@link timeCompile}'s larger query. */
const moduleQuery = `
declare namespace x = "${SML}";
declare variable $limit as xs:integer := 10;
declare function local:cells($row as element()) as xs:string* {
  for $c in $row/x:c
  let $v := string($c/x:v)
  where $v ne ""
  order by $c/@r
  return typeswitch ($c/@t)
    case attribute(t) return concat($c/@t, ":", $v)
    default return $v
};
for $row at $i in //x:row
where $i le $limit
return map { "r": string($row/@r), "cells": array { local:cells($row) } }
`;

/** A benchmark of a third-party parser's work, which is synchronous. */
const timeSync = (name: string, run: () => void) => time(name, Effect.sync(run));

/** A comparison parser that is not installed, so its benchmark is skipped. */
class NotInstalled extends Schema.TaggedError<NotInstalled, { readonly brand: unique symbol }>()(
  "NotInstalled",
  {
    pkg: Schema.String,
  },
) {}

/**
 * A third-party parser the benchmark compares against, if it is installed:
 * `Module` is the slice of its exports the benchmark calls.
 */
const optional = <Module>(pkg: string): Effect.Effect<Option.Option<Module>> =>
  Effect.option(
    Effect.tryPromise({
      try: (): Promise<Module> => import(pkg),
      catch: () => new NotInstalled({ pkg }),
    }),
  );

/** Benchmarks `run` against a comparison parser, when it is installed. */
const compare = <Module>(
  label: string,
  installed: Effect.Effect<Option.Option<Module>>,
  run: (module: Module) => void,
) =>
  Effect.flatMap(
    installed,
    Option.match({
      onNone: () => Effect.void,
      onSome: (module) => timeSync(label, () => run(module)),
    }),
  );

type Handler = (...args: ReadonlyArray<unknown>) => void;

/** A streaming parser fed with `write` and finished with `end` or `close`. */
interface Writable {
  on(event: string, handler: Handler): void;
  write(input: string): Writable;
  end(): void;
  close(): void;
}

interface SaxesModule {
  readonly SaxesParser: new (options: { readonly xmlns: boolean }) => Writable;
}
interface SaxModule {
  parser(strict: boolean, options: { readonly xmlns: boolean }): Writable & { onopentag: Handler };
}
interface Htmlparser2Module {
  readonly Parser: new (
    handlers: { readonly onopentag: Handler; readonly ontext: Handler },
    options: { readonly xmlMode: boolean },
  ) => Writable;
}
interface EasysaxModule {
  readonly default: new () => Writable;
}
interface EksmlSaxModule {
  createSaxParser(options: { readonly entities: boolean }): Writable;
}
interface DomModule {
  parse(input: string, options?: { readonly entities: boolean }): void;
}
interface FxpModule {
  readonly XMLParser: new (options: { readonly ignoreAttributes: boolean }) => {
    parse(input: string): void;
  };
}

const keyedSchema = worksheetSchema
  .replace(
    `</xs:sequence></xs:complexType></xs:element>
  </xs:sequence></xs:complexType></xs:element>`,
    `</xs:sequence></xs:complexType>
      <xs:key name="row" xmlns:x="${SML}"><xs:selector xpath="x:row"/><xs:field xpath="@r"/></xs:key>
    </xs:element>
  </xs:sequence></xs:complexType></xs:element>`,
  )
  .replace(
    `<xs:element name="row" type="CT_Row" minOccurs="0" maxOccurs="unbounded"/>`,
    `<xs:element name="row" type="CT_Row" minOccurs="0" maxOccurs="unbounded">
        <xs:unique name="cell" xmlns:x="${SML}"><xs:selector xpath="x:c"/><xs:field xpath="@r"/></xs:unique>
      </xs:element>`,
  );

// The schemas `Xsd.generate` writes for the worksheet: the same values,
// decoded through them (one more pass over the value tree).
const Cell = Schema.Struct({
  r: Schema.optionalKey(Schema.String),
  s: Schema.Int,
  t: Schema.Literals(["b", "n", "e", "s", "str", "inlineStr"]),
  v: Schema.optionalKey(Schema.String),
});
const Row = Schema.Struct({
  r: Schema.optionalKey(Schema.Int),
  spans: Schema.optionalKey(Schema.String),
  c: Schema.Array(Cell),
});
const Worksheet = Schema.Struct({ sheetData: Schema.Struct({ row: Schema.Array(Row) }) });

const CAT = "urn:example:catalog";
const catalogSchema = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns="${CAT}" targetNamespace="${CAT}" elementFormDefault="qualified">
  <xs:simpleType name="Sku"><xs:restriction base="xs:token"><xs:pattern value="[A-Z]{3}-\\d{4}"/></xs:restriction></xs:simpleType>
  <xs:simpleType name="Price"><xs:restriction base="xs:decimal"><xs:minInclusive value="0"/><xs:fractionDigits value="2"/></xs:restriction></xs:simpleType>
  <xs:simpleType name="Tags"><xs:restriction><xs:simpleType><xs:list itemType="xs:NCName"/></xs:simpleType><xs:maxLength value="8"/></xs:restriction></xs:simpleType>
  <xs:simpleType name="Rating"><xs:restriction base="xs:string"><xs:enumeration value="G"/><xs:enumeration value="PG"/><xs:enumeration value="M"/><xs:enumeration value="R"/></xs:restriction></xs:simpleType>
  <xs:complexType name="Product" abstract="true"><xs:sequence>
    <xs:element name="title" type="xs:string"/>
    <xs:element name="price" type="Price"/>
    <xs:element name="released" type="xs:date" minOccurs="0"/>
    <xs:element name="tags" type="Tags" minOccurs="0"/>
  </xs:sequence>
  <xs:attribute name="sku" type="Sku" use="required"/>
  <xs:attribute name="stock" type="xs:nonNegativeInteger" default="0"/></xs:complexType>
  <xs:complexType name="Book"><xs:complexContent><xs:extension base="Product"><xs:sequence>
    <xs:choice><xs:element name="isbn" type="xs:string"/><xs:element name="issn" type="xs:string"/></xs:choice>
    <xs:element name="author" type="xs:string" maxOccurs="unbounded"/>
  </xs:sequence><xs:attribute name="pages" type="xs:positiveInteger"/></xs:extension></xs:complexContent></xs:complexType>
  <xs:complexType name="Track"><xs:simpleContent><xs:extension base="xs:duration"><xs:attribute name="n" type="xs:int" use="required"/></xs:extension></xs:simpleContent></xs:complexType>
  <xs:complexType name="Disc"><xs:complexContent><xs:extension base="Product"><xs:sequence>
    <xs:element name="track" type="Track" maxOccurs="unbounded"/>
  </xs:sequence><xs:attribute name="rating" type="Rating"/></xs:extension></xs:complexContent></xs:complexType>
  <xs:element name="product" type="Product" abstract="true"/>
  <xs:element name="book" type="Book" substitutionGroup="product"/>
  <xs:element name="disc" type="Disc" substitutionGroup="product"/>
  <xs:element name="catalog"><xs:complexType><xs:sequence>
    <xs:element ref="product" maxOccurs="unbounded"/>
  </xs:sequence><xs:attribute name="updated" type="xs:dateTime"/></xs:complexType></xs:element>
</xs:schema>`;
/** One product of the catalog, a book or a disc by turns. */
const itemOf = (count: number): string => {
  const sku = `${String.fromCharCode(65 + (count % 26), 65 + ((count >> 3) % 26), 65 + ((count >> 6) % 26))}-${String(count % 10000).padStart(4, "0")}`;
  const released =
    count % 2 === 0
      ? ""
      : `<released>20${String(count % 25).padStart(2, "0")}-0${(count % 9) + 1}-1${count % 10}</released>`;
  const common = `<title>Item ${count} &amp; co</title><price>${(count % 997) + 0.25}</price>${released}<tags>t${count % 7} new sale</tags>`;
  return count % 3 === 0
    ? `<disc sku="${sku}" rating="${["G", "PG", "M", "R"][count % 4]}">${common}` +
        `<track n="1">PT3M${count % 60}S</track><track n="2">PT4M1S</track><track n="3">PT2M59.5S</track></disc>`
    : `<book sku="${sku}" stock="${count % 50}" pages="${(count % 900) + 1}">${common}` +
        `<isbn>978-0-${count}</isbn><author>A. Writer</author><author>B. Other</author></book>`;
};

const catalogOf = (): string => {
  const items = Array.unfold({ n: 0, size: 0 }, ({ n: count, size }) => {
    if (size >= megabytes * 1024 * 1024) return Option.none();
    const item = itemOf(count);
    return Option.some([item, { n: count + 1, size: size + item.length }] as const);
  });
  return `<?xml version="1.0"?>\n<catalog xmlns="${CAT}" updated="2026-11-04T12:00:00Z">${items.join("")}</catalog>`;
};
// The catalog's generated schemas, as for the worksheet.
const productFields = {
  sku: Schema.String,
  stock: Schema.BigInt,
  title: Schema.String,
  price: Schema.BigDecimal,
  released: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
};
const Catalog = Schema.Struct({
  updated: Schema.optionalKey(Schema.String),
  book: Schema.Array(
    Schema.Struct({
      ...productFields,
      pages: Schema.optionalKey(Schema.BigInt),
      isbn: Schema.optionalKey(Schema.String),
      issn: Schema.optionalKey(Schema.String),
      author: Schema.Array(Schema.String),
    }),
  ),
  disc: Schema.Array(
    Schema.Struct({
      ...productFields,
      rating: Schema.optionalKey(Schema.Literals(["G", "PG", "M", "R"])),
      track: Schema.Array(Schema.Struct({ n: Schema.Int, $value: Schema.String })),
    }),
  ),
});
const catalog = catalogOf();

// The same megabytes of HTML: a block that runs the adoption agency
// (misnested <b>/<i>), implied end tags (<p>, <td>), table insertion modes,
// SVG foreign content, a character reference and CRLF line ends.
const htmlBlock = (count: number): string =>
  `<div class="x"><p>Hello <b>world <i>${count}</b> &amp; more</i></p>` +
  `<table><tr><td>x<td>y</table><svg><rect/></svg></div>\r\n`;
const html = ((): string => {
  const blocks = Array.unfold({ n: 0, size: 0 }, ({ n: count, size }) => {
    if (size >= megabytes * 1024 * 1024) return Option.none();
    const block = htmlBlock(count);
    return Option.some([block, { n: count + 1, size: size + block.length }] as const);
  });
  return `<!DOCTYPE html><html><head><title>bench</title></head><body>${blocks.join("")}</body></html>`;
})();

const main = Effect.fn("bench")(function* () {
  yield* Console.log(`input: ${(input.length / 1024 / 1024).toFixed(1)} MB worksheet\n`);

  yield* time("effect-xml SAX (string)", Sax.tokenizeString(input).pipe(Stream.runDrain));
  yield* time(
    "effect-xml SAX (64 KiB chunks)",
    Stream.fromIterable(chunks).pipe(Sax.tokenize(), Stream.runDrain),
  );
  yield* time(
    "effect-xml SAX (bytes)",
    Stream.make(bytes).pipe(Sax.tokenizeBytes(), Stream.runDrain),
  );
  yield* time(
    "effect-xml SAX (dtd internal)",
    Sax.tokenizeString(input, { dtd: "internal" }).pipe(Stream.runDrain),
  );
  yield* time("effect-xml DOM (Xml.parse)", Xml.parse(input));
  yield* time("effect-xml DOM (dtd internal)", Xml.parse(input, { dtd: "internal" }));
  // The worksheet with a DOCTYPE that declares entities, and references to
  // them: the DTD-aware grammars, which a document without one doesn't pay.
  const declared = input
    .replaceAll('s="1"', 's="&s;"')
    .replaceAll("<v>0</v>", "&sd;")
    .replace(
      "<worksheet",
      '<!DOCTYPE worksheet [<!ENTITY s "1"><!ENTITY sd "<v>0</v>">]>\n<worksheet',
    );
  yield* time("effect-xml DOM (DOCTYPE + entities)", Xml.parse(declared, { dtd: "internal" }));
  // A DOCTYPE that declares an entity the body never references, read whole:
  // the DTD-aware text grammar over one large string. The sizes show it
  // is linear.
  const entityDoc = withEntity(input);
  yield* time(
    "effect-xml Sax.forEach (entity)",
    Sax.forEach(entityDoc, () => {}, { dtd: "internal" }),
  );
  yield* time("effect-xml DOM (entity, whole)", Xml.parse(entityDoc, { dtd: "internal" }));
  yield* Effect.forEach(
    [1, 2, 4, 8],
    (mb) => {
      const doc = withEntity(sheet(mb * 1024 * 1024));
      return time(
        `effect-xml Sax.forEach (entity, ${mb} MB)`,
        Sax.forEach(doc, () => {}, { dtd: "internal" }),
        5,
        doc.length,
      );
    },
    { concurrency: 1 },
  );
  yield* time("effect-xml DOM (Xml.parse, recover)", Xml.parse(input, { recover: true }));
  yield* time(
    "effect-xml rows (Sax.select)",
    Stream.make(input).pipe(
      Sax.tokenize(),
      Sax.select("//x:row", { namespaces: { x: SML } }),
      Stream.runDrain,
    ),
  );

  const model = yield* Xsd.compile(worksheetSchema);
  yield* time(
    "effect-xml XSD events (Xsd.validate)",
    Stream.fromIterable(chunks).pipe(Sax.tokenize(), Xsd.validate(model), Stream.runDrain),
  );
  yield* time("effect-xml XSD values (Xsd.parse)", Xsd.parse(model, input));
  yield* time(
    "effect-xml XSD typed values (Xsd.parser)",
    Xsd.parser(model, `{${SML}}worksheet`, Worksheet).parse(input),
  );

  // XPath over the parsed worksheet: the even rows' cell values. Compiled
  // once; each run evaluates it against a fresh XDM view of the same DOM (so
  // node handles are built during the run, as for a newly loaded document).
  const sheetDom = yield* Xml.parse(input);
  const rowsQuery = yield* Effect.fromResult(
    XQuery.XPath.compile("//x:row[@r mod 2 = 0]/x:c/x:v", { namespaces: { x: SML } }),
  );
  yield* time(
    "effect-xml XPath (XQuery.evaluate)",
    Effect.suspend(() =>
      XQuery.evaluate(rowsQuery, { context: XQuery.XdmNode.fromDocument(sheetDom) }),
    ),
  );

  // The same queries streamed (`XQuery.stream` over the SAX events of 64 KiB
  // chunks, each row built and queried as it ends), against the DOM: parsing
  // the document and evaluating the query over it, as a caller without
  // streaming would.
  const rowsStream = yield* Effect.fromResult(XQuery.compileStream(rowsQuery));
  yield* time(
    "effect-xml XQuery.stream (rows)",
    Stream.fromIterable(chunks).pipe(Sax.tokenize(), XQuery.stream(rowsStream), Stream.runDrain),
  );
  yield* time(
    "effect-xml XQuery DOM (rows)",
    Effect.flatMap(Xml.parse(input), (dom) => XQuery.evaluate(rowsQuery, { context: dom })),
  );
  const mapQuery = yield* Effect.fromResult(
    XQuery.compile("//x:row ! map { 'r': string(@r), 'cells': array { x:c/x:v ! string() } }", {
      namespaces: { x: SML },
    }),
  );
  const mapStream = yield* Effect.fromResult(XQuery.compileStream(mapQuery));
  yield* time(
    "effect-xml XQuery.stream (row maps)",
    Stream.fromIterable(chunks).pipe(Sax.tokenize(), XQuery.stream(mapStream), Stream.runDrain),
  );
  yield* time(
    "effect-xml XQuery DOM (row maps)",
    Effect.flatMap(Xml.parse(input), (dom) => XQuery.evaluate(mapQuery, { context: dom })),
  );

  // Compiling queries (parse and static analysis, no evaluation), a
  // thousand times each: an XPath path, an XQuery module with a prolog,
  // FLWOR and a typeswitch, and a query with a syntax error (whose error is
  // built on a second, interpreted parse).
  yield* timeCompile("effect-xml XPath.compile (path)", () =>
    XQuery.XPath.compile("//x:row[@r mod 2 = 0]/x:c/x:v", { namespaces: { x: SML } }),
  );
  yield* timeCompile("effect-xml XQuery.compile (module)", () => XQuery.compile(moduleQuery));
  yield* timeCompile("effect-xml XQuery.compile (error)", () =>
    XQuery.compile("for $x in (1, 2, 3) return $x +"),
  );

  // Xml.XPath over the same DOM: a document-wide selection with an attribute
  // predicate, and small lookups compiled once and run from every row (the
  // shape of a configuration lookup, and of XSD identity-constraint fields).
  const cellsPath = Xml.XPath.compile("//x:row/x:c[@t = 's']/x:v", { namespaces: { x: SML } });
  const cellPath = Xml.XPath.compile("x:c[starts-with(@r, 'B')]/x:v", { namespaces: { x: SML } });
  const rowElements = sheetDom.root.elements.flatMap((data) => data.elements);
  if (Result.isSuccess(cellsPath) && Result.isSuccess(cellPath)) {
    const cells = cellsPath.success;
    const cell = cellPath.success;
    yield* timeSync("effect-xml XPath (Xml.XPath.select)", () => {
      Xml.XPath.select(cells, sheetDom);
    });
    yield* timeSync("effect-xml XPath lookups (per row)", () => {
      Array.forEach(rowElements, (row) => Xml.XPath.first(cell, row));
    });
  }

  // The worksheet again, against its schema with identity constraints: a key
  // over the rows' numbers and, in each row, unique cell references, so the
  // selectors and fields are evaluated once per row and once per cell.
  const keyedModel = yield* Xsd.compile(keyedSchema);
  yield* time(
    "effect-xml XSD identity (Xsd.validate)",
    Stream.fromIterable(chunks).pipe(Sax.tokenize(), Xsd.validate(keyedModel), Stream.runDrain),
  );

  const catalogModel = yield* Xsd.compile(catalogSchema);
  yield* time(
    "effect-xml XSD catalog (Xsd.parse)",
    Xsd.parse(catalogModel, catalog),
    5,
    catalog.length,
  );
  yield* time(
    "effect-xml XSD catalog typed (Xsd.parser)",
    Xsd.parser(catalogModel, `{${CAT}}catalog`, Catalog).parse(catalog),
    5,
    catalog.length,
  );

  yield* Console.log("");
  yield* time("effect-xml HTML (Html.parseDocument)", Html.parseDocument(html), 5, html.length);
  yield* time("effect-xml HTML (Html.parseFragment)", Html.parseFragment(html), 5, html.length);

  yield* Effect.all(
    [
      compare("saxes (SAX)", optional<SaxesModule>("saxes"), (saxesModule) => {
        const saxesParser = new saxesModule.SaxesParser({ xmlns: true });
        saxesParser.on("opentag", () => {});
        saxesParser.on("text", () => {});
        saxesParser.write(input).close();
      }),
      compare("sax (SAX)", optional<SaxModule>("sax"), (saxModule) => {
        const parserResult = saxModule.parser(true, { xmlns: true });
        parserResult.onopentag = () => {};
        parserResult.write(input).close();
      }),
      compare(
        "htmlparser2 (SAX, xmlMode)",
        optional<Htmlparser2Module>("htmlparser2"),
        (htmlparser2Module) => {
          const parser = new htmlparser2Module.Parser(
            { onopentag: () => {}, ontext: () => {} },
            { xmlMode: true },
          );
          parser.write(input);
          parser.end();
        },
      ),
      compare("easysax (SAX)", optional<EasysaxModule>("easysax"), (easysaxModule) => {
        const writable = new easysaxModule.default();
        writable.on("startNode", () => {});
        writable.on("textNode", () => {});
        writable.write(input);
        writable.end();
      }),
      compare("@eksml/xml (SAX)", optional<EksmlSaxModule>("@eksml/xml/sax"), (eksmlSaxModule) => {
        const saxParser = eksmlSaxModule.createSaxParser({ entities: true });
        saxParser.on("openTag", () => {});
        saxParser.on("text", () => {});
        saxParser.write(input);
        saxParser.close();
      }),
      compare("@eksml/xml (DOM)", optional<DomModule>("@eksml/xml/parser"), (domModule) => {
        domModule.parse(input, { entities: true });
      }),
      compare("txml (DOM)", optional<DomModule>("txml"), (domModule) => {
        domModule.parse(input);
      }),
      compare("fast-xml-parser (DOM)", optional<FxpModule>("fast-xml-parser"), (fxpModule) => {
        new fxpModule.XMLParser({ ignoreAttributes: false }).parse(input);
      }),
    ],
    { concurrency: 1, discard: true },
  );
});

NodeRuntime.runMain(main());
