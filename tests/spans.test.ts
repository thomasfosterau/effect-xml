import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { Html, Sax, Xml, XmlError, XQuery, Xsd } from "../src/index.ts";

/** Run `effect` under a tracer that records the name of every span it opens, and how each ended. */
const traced = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* Effect.exit(Effect.withTracer(effect, tracer));

    return spans;
  });
const namesOf = (spans: ReadonlyArray<Tracer.NativeSpan>) => spans.map((span) => span.name);

const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="a" type="xs:string"/></xs:schema>`;
const bytes = new TextEncoder().encode("<a>x</a>");

type Failure = XmlError.SaxError | Xsd.XsdSchemaError | XQuery.XQueryError;

/** Each entry point, as an effect that opens its span. */
const entryPoints: ReadonlyArray<readonly [string, Effect.Effect<unknown, Failure>]> = [
  ["Xml.parse", Xml.parse("<a/>")],
  ["Xml.parseBytes", Xml.parseBytes(bytes)],
  ["Xml.parseStream", Stream.make("<a/>").pipe(Xml.parseStream())],
  ["Xml.parseBytesStream", Stream.make(bytes).pipe(Xml.parseBytesStream())],
  ["Xml.parsePlain", Xml.parsePlain("<a/>")],
  ["Html.parseDocument", Html.parseDocument("<p>x")],
  ["Html.parseDocumentBytes", Html.parseDocumentBytes(bytes)],
  ["Html.parseDocumentStream", Stream.make("<p>x").pipe(Html.parseDocumentStream())],
  ["Html.parseDocumentFragment", Html.parseDocumentFragment("<td>x")],
  ["Html.parseFragment", Html.parseFragment("<p>x")],
  ["Html.parseFragmentStream", Stream.make("<p>x").pipe(Html.parseFragmentStream())],
  ["Sax.tokenize", Stream.runDrain(Stream.make("<a/>").pipe(Sax.tokenize()))],
  ["Sax.tokenizeBytes", Stream.runDrain(Stream.make(bytes).pipe(Sax.tokenizeBytes()))],
  ["Sax.forEach", Sax.forEach("<a/>", () => undefined)],
  ["Xsd.compile", Xsd.compile(xsd)],
  ["XQuery.evaluate", XQuery.evaluate("1 + 1")],
  [
    "XQuery.stream",
    Stream.runDrain(Stream.make("<a><b/></a>").pipe(Sax.tokenize(), XQuery.stream("//b"))),
  ],
];

describe("tracing spans", () => {
  it.effect.each(entryPoints)("%s opens a span of its name", ([name, effect]) =>
    Effect.gen(function* () {
      expect(namesOf(yield* traced(effect))).toContain(name);
    }),
  );

  it.effect("the Xsd entry points over a compiled model", () =>
    Effect.gen(function* () {
      const model = yield* Xsd.compile(xsd);
      const events = Sax.tokenizeString("<a>x</a>");
      expect(namesOf(yield* traced(Xsd.parse(model, "<a>x</a>")))).toContain("Xsd.parse");
      expect(namesOf(yield* traced(Xsd.parseBytes(model, bytes)))).toContain("Xsd.parseBytes");
      expect(
        namesOf(yield* traced(Stream.make("<a>x</a>").pipe(Xsd.parseStream(model)))),
      ).toContain("Xsd.parseStream");
      expect(namesOf(yield* traced(Stream.runDrain(events.pipe(Xsd.validate(model)))))).toContain(
        "Xsd.validate",
      );
      expect(
        namesOf(yield* traced(Stream.runDrain(events.pipe(Xsd.select(model, "/a"))))),
      ).toContain("Xsd.select");
    }),
  );

  it.effect("a failure ends its span with the failure", () =>
    Effect.gen(function* () {
      const spans = yield* traced(Xml.parse("<a>"));
      const span = spans.find((nativeSpan) => nativeSpan.name === "Xml.parse");
      expect(span?.status._tag).toBe("Ended");
      if (span?.status._tag !== "Ended") return;
      expect(Exit.isFailure(span.status.exit)).toBe(true);
    }),
  );
});
