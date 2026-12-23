import { it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Eq from "effect/Equal";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { Html, Position, Sax, Xml, XQuery, Xsd } from "../src/index.ts";
import { failingSeeds } from "./helpers/fuzz.ts";
import { splitEvery } from "./support/chunks.ts";

const XML: Arr.NonEmptyReadonlyArray<string> = [
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE a [<!ENTITY e "v"><!ELEMENT a ANY>]><a xmlns="u" xmlns:p="q"><!--c--><p:b k="v&amp;&#65;" p:j='2'/>t&lt;x<![CDATA[<z>]]]]><?pi d?></a>`,
  `<a><b>x</b><b/>\r\n<c d="1"/></a>`,
];
const HTML: Arr.NonEmptyReadonlyArray<string> = [
  `<!doctype html><html><head><title>a&b</title><script>if(a<b)"</scr"</script></head><body><p>x<b>y<i>z</b>q</i><table><tr><td>1<td>2<caption>c</table><svg><foreignObject><p>x</svg><math><mi>x</mi></math><select><option>a<option>b</select><textarea>\n<a></textarea></body></html>`,
  `<a href="x&amp=1&notit;">y</a><template><td>z</template><p><a><p><a>a<ul><li>b<li>c</ul><nobr><nobr>`,
];
const SCHEMAS: Arr.NonEmptyReadonlyArray<string> = [
  `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="u" xmlns="u"><xs:element name="a" type="T"/><xs:complexType name="T"><xs:sequence><xs:element name="b" type="xs:int" minOccurs="0" maxOccurs="3"/><xs:choice><xs:element name="c" type="S"/><xs:any/></xs:choice></xs:sequence><xs:attribute name="k" type="xs:date" use="required"/></xs:complexType><xs:simpleType name="S"><xs:restriction base="xs:string"><xs:pattern value="[a-z]+\\d{2,3}"/><xs:maxLength value="5"/></xs:restriction></xs:simpleType></xs:schema>`,
];
const PATTERNS: Arr.NonEmptyReadonlyArray<string> = [
  String.raw`[a-z-[aeiou]]+\d{2,3}|(\p{L}|\i\c*)?[^\s.]*`,
  String.raw`((a|b)*c){0,4}\.\p{IsBasicLatin}+`,
];
const QUERIES: Arr.NonEmptyReadonlyArray<string> = [
  `for $x in 1 to 10 where $x mod 2 eq 0 order by $x descending return <a b="{$x}">{$x * 2}</a>`,
  `let $m := map { "a": 1, "b": [1,2,3] } return $m?b?2 + count((1,2))`,
  `declare function local:f($n as xs:integer) as xs:integer { if ($n le 1) then 1 else $n * local:f($n - 1) }; local:f(5)`,
  `//a[@b='1']/following-sibling::*[position()<3]/text()`,
  `try { 1 div 0 } catch * { $err:code }`,
];

const NO_SPAN = { start: Position.origin, end: Position.origin };

/** The events without their spans, with each run of text joined, as a chunk may split it. */
const joined = (events: Iterable<Sax.SaxEvent>) =>
  Arr.reduce(
    Arr.map(Arr.fromIterable(events), (event): Sax.SaxEvent => ({ ...event, span: NO_SPAN })),
    Arr.empty<Sax.SaxEvent>(),
    (merged, event) => {
      const last = Option.filter(Arr.last(merged), Sax.isText);
      return Option.isSome(last) && Sax.isText(event)
        ? [...merged.slice(0, -1), { ...event, data: `${last.value.data}${event.data}` }]
        : [...merged, event];
    },
  );

const readsBack = (text: string) =>
  Effect.gen(function* () {
    const written = Xml.serializeDocument(yield* Xml.parse(text));
    return Xml.serializeDocument(yield* Effect.orDie(Xml.parse(written))) === written;
  });

/** Whether splitting the text into chunks of one to three characters changes the events. */
const chunksAlike = (text: string) =>
  Effect.gen(function* () {
    const whole = yield* Stream.runCollect(Sax.tokenizeString(text));
    const chunks = Stream.fromIterable(text.match(/[^]{1,3}/g) ?? []);
    const chunked = yield* Effect.orDie(Stream.runCollect(Sax.tokenize()(chunks)));
    return Eq.equals(joined(chunked), joined(whole));
  });

/** Whether HTML streamed in pieces, down to single characters, builds the whole text's document. */
const streamsAlike = (text: string) =>
  Effect.gen(function* () {
    // Compared as text: `Equal.equals` takes exponential time on nested elements.
    const whole = Html.serialize(yield* Html.parseDocument(text));
    const streamed = yield* Effect.forEach(
      [1, 7, 64],
      (size) =>
        Effect.orDie(Stream.fromIterable(splitEvery(text, size)).pipe(Html.parseDocumentStream())),
      { concurrency: 1 },
    );
    return Arr.every(streamed, (document) => Html.serialize(document) === whole);
  });

/** A schema whose one simple type has `pattern` as its facet. */
const schemaOf = (pattern: string) =>
  `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="a"><xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="${pattern.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")}"/></xs:restriction></xs:simpleType></xs:element></xs:schema>`;

describe("mutated input", () => {
  it.effect("XML reads back as it was written", () =>
    Effect.gen(function* () {
      expect(yield* failingSeeds(XML, readsBack)).toEqual([]);
    }),
  );
  it.effect("chunk boundaries do not change the events", () =>
    Effect.gen(function* () {
      expect(yield* failingSeeds(XML, chunksAlike)).toEqual([]);
    }),
  );
  it.effect("HTML", () =>
    Effect.gen(function* () {
      expect(
        yield* failingSeeds(HTML, (text: string) => Effect.as(Html.parseDocument(text), true)),
      ).toEqual([]);
    }),
  );
  it.effect("HTML streamed in pieces", () =>
    Effect.gen(function* () {
      expect(yield* failingSeeds(HTML, streamsAlike)).toEqual([]);
    }),
  );
  it.effect("XML Schemas", () =>
    Effect.gen(function* () {
      expect(
        yield* failingSeeds(SCHEMAS, (text: string) => Effect.as(Xsd.compile(text), true)),
      ).toEqual([]);
    }),
  );
  it.effect("XML Schema patterns", () =>
    Effect.gen(function* () {
      expect(
        yield* failingSeeds(PATTERNS, (text: string) =>
          Effect.as(Xsd.compile(schemaOf(text)), true),
        ),
      ).toEqual([]);
    }),
  );
  it.effect("XQuery", () =>
    Effect.gen(function* () {
      expect(
        yield* failingSeeds(QUERIES, (text: string) =>
          Effect.suspend(() => Effect.as(Effect.fromResult(XQuery.compile(text)), true)),
        ),
      ).toEqual([]);
    }),
  );
});
