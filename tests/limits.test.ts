import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { Encoding, Html, Limits, Sax, Xml } from "../src/index.ts";
import type { SaxError } from "../src/Error.ts";
import { splitEvery } from "./support/chunks.ts";
import { some } from "./support/narrow.ts";

/** Run an effect that must fail with LimitExceeded, within a time budget, and return the error. */
const limitFailure = (effect: Effect.Effect<unknown, SaxError>, budgetMs = 5000) =>
  Effect.gen(function* () {
    const start = performance.now();
    const result = yield* Effect.result(effect);

    expect(performance.now() - start).toBeLessThan(budgetMs);
    assert(Result.isFailure(result), "expected failure");
    expect(result.failure._tag).toBe("LimitExceeded");
    assert(Predicate.isTagged(result.failure, "LimitExceeded"));
    return result.failure;
  });

const deep = (count: number) => "<a>".repeat(count) + "x" + "</a>".repeat(count);

describe("resource limits", () => {
  it.effect("100,000 levels of nesting: a typed failure, not a stack overflow", () =>
    Effect.gen(function* () {
      const limitExceeded = yield* limitFailure(Xml.parse(deep(100_000)));
      expect(limitExceeded.limit).toBe("maxDepth");
      expect(limitExceeded.max).toBe(Limits.defaultLimits.maxDepth);
      expect(some(limitExceeded.position)).toEqual({ offset: 3072, line: 1, column: 3073 });
    }),
  );

  it.effect("100,000 levels while streaming", () =>
    Effect.gen(function* () {
      const chunks = splitEvery(deep(100_000), 4096);
      const limitExceeded = yield* limitFailure(
        Stream.fromIterable(chunks).pipe(Xml.parseStream()),
      );
      expect(limitExceeded.limit).toBe("maxDepth");
    }),
  );

  it.effect("100,000 levels of HTML, document and fragment", () =>
    Effect.gen(function* () {
      const html = "<div>".repeat(100_000);
      expect((yield* limitFailure(Html.parseDocument(html))).limit).toBe("maxDepth");
      expect((yield* limitFailure(Html.parseFragment(html))).limit).toBe("maxDepth");
      expect((yield* limitFailure(Stream.make(html).pipe(Html.parseDocumentStream()))).limit).toBe(
        "maxDepth",
      );
    }),
  );

  it.effect("HTML depth is the tree's, not the count of unclosed tags", () =>
    Effect.gen(function* () {
      // Each <p> closes the previous one, so the tree stays shallow.
      const doc = yield* Html.parseDocument("<p>x".repeat(5000));
      expect(doc.documentElement.textContent.length).toBe(5000);
    }),
  );

  it.effect("deep HTML within the limit builds, serializes, converts and reads text", () =>
    Effect.gen(function* () {
      // Deeper than any call stack: tree construction's scope checks skip the
      // walk when no open element bears the name, so this stays linear.
      const input = "<div>".repeat(100_000) + "x";
      const doc = yield* Html.parseDocument(input, { limits: { maxDepth: Infinity } });
      expect(doc.documentElement.textContent).toBe("x");
      expect(doc.documentElement.descendants("div").length).toBe(100_000);
      const serialized = Html.serialize(doc);
      expect(serialized.length).toBeGreaterThan(input.length);
      expect(Html.toXml(doc).root.textContent).toBe("x");
      // The lenient builder, too.
      const deeper = "<div>".repeat(100_000) + "x";
      const nodes = yield* Html.parseFragment(deeper, { limits: { maxDepth: Infinity } });
      expect(Html.serializeFragment(nodes).length).toBeGreaterThan(deeper.length);
      const [root] = Html.toXml(nodes);
      expect(root?._tag === "XmlElement" && root.textContent).toBe("x");
    }),
  );

  it.effect("deep nesting within the limit still parses, serializes and reads text", () =>
    Effect.gen(function* () {
      const doc = yield* Xml.parse(deep(50_000), { limits: { maxDepth: Infinity } });
      expect(doc.root.textContent).toBe("x");
      expect(Xml.serialize(doc.root)).toBe(deep(50_000));
    }),
  );

  it.effect("a huge attribute list", () =>
    Effect.gen(function* () {
      const attrs = Array.from({ length: 100_000 }, (_, index) => ` a${index}="v"`).join("");
      const limitExceeded = yield* limitFailure(Xml.parse(`<a${attrs}/>`));
      expect(limitExceeded.limit).toBe("maxAttributes");
    }),
  );

  it.effect("a megabyte-long element name", () =>
    Effect.gen(function* () {
      const name = "n".repeat(1024 * 1024);
      expect((yield* limitFailure(Xml.parse(`<${name}/>`))).limit).toBe("maxNameLength");
    }),
  );

  it.effect("a megabyte-long attribute name", () =>
    Effect.gen(function* () {
      const name = "n".repeat(1024 * 1024);
      expect((yield* limitFailure(Xml.parse(`<a ${name}="1"/>`))).limit).toBe("maxNameLength");
    }),
  );

  it.effect("text longer than maxTextLength", () =>
    Effect.gen(function* () {
      const limitExceeded = yield* limitFailure(
        Xml.parse(`<a>${"x".repeat(2000)}</a>`, { limits: { maxTextLength: 1000 } }),
      );
      expect(limitExceeded.limit).toBe("maxTextLength");
    }),
  );

  it.effect("an unfinished token is not buffered past maxTextLength", () =>
    Effect.gen(function* () {
      // A comment that never ends, streamed: fail once it outgrows the limit
      // (give or take the stream's batching), instead of buffering forever.
      let pulled = 0;
      const chunks = Stream.make("<a><!--").pipe(
        Stream.concat(
          Stream.forever(
            Stream.fromEffect(
              Effect.sync(() => {
                pulled++;
                return "x".repeat(1000);
              }),
            ),
          ),
        ),
      );
      const limitExceeded = yield* limitFailure(
        chunks.pipe(Xml.parseStream({ limits: { maxTextLength: 50_000 } })),
      );
      expect(limitExceeded.limit).toBe("maxTextLength");
      expect(pulled).toBeLessThan(10_000);
    }),
  );

  it.effect("maxTotalBytes, for strings and bytes", () =>
    Effect.gen(function* () {
      const doc = `<a>${"x".repeat(100)}</a>`;
      expect((yield* limitFailure(Xml.parse(doc, { limits: { maxTotalBytes: 50 } }))).limit).toBe(
        "maxTotalBytes",
      );
      const bytes = new TextEncoder().encode(doc);
      expect(
        (yield* limitFailure(Xml.parseBytes(bytes, { limits: { maxTotalBytes: 50 } }))).limit,
      ).toBe("maxTotalBytes");
    }),
  );

  it.effect("limits apply to the SAX stream", () =>
    Effect.gen(function* () {
      const limitExceeded = yield* limitFailure(
        Sax.tokenizeString(`<a b="1" c="2"/>`, { limits: { maxAttributes: 1 } }).pipe(
          Stream.runDrain,
        ),
      );
      expect(limitExceeded.limit).toBe("maxAttributes");
    }),
  );

  it.effect("unlimited switches every limit off", () =>
    Effect.gen(function* () {
      const doc = yield* Xml.parse(`<a b="1" c="2">${"x".repeat(100)}</a>`, {
        limits: Limits.unlimited,
      });
      expect(doc.root.attributes.length).toBe(2);
    }),
  );
});

describe("Limits.CurrentLimits", () => {
  const shallow = Effect.provideService(Limits.CurrentLimits, {
    ...Limits.defaultLimits,
    maxDepth: 3,
  });
  const bytes = new TextEncoder().encode(deep(5));
  // HTML closes an open `<a>` at the next one, so its nesting is in `<div>`s.
  const divs = "<div>".repeat(5);

  it.effect.each([
    ["Xml.parse", Xml.parse(deep(5))],
    ["Xml.parseBytes", Xml.parseBytes(bytes)],
    ["Xml.parseStream", Stream.make(deep(5)).pipe(Xml.parseStream())],
    ["Xml.parsePlain", Xml.parsePlain(deep(5))],
    ["Sax.collect", Sax.collect(deep(5))],
    ["Sax.forEach", Sax.forEach(deep(5), () => undefined)],
    ["Sax.tokenizeBytes", Stream.make(bytes).pipe(Sax.tokenizeBytes(), Stream.runDrain)],
    ["Html.parseDocument", Html.parseDocument(divs)],
    ["Html.parseFragment", Html.parseFragment(divs)],
    ["Html.parseDocumentBytes", Html.parseDocumentBytes(new TextEncoder().encode(divs))],
    ["Html.parseDocumentStream", Stream.make(divs).pipe(Html.parseDocumentStream())],
    ["Html.buildDocument", Html.buildDocument(Sax.tokenizeString(divs, { mode: "html" }))],
    ["Html.buildDocumentString", Html.buildDocumentString(divs)],
    ["Html.buildFragmentString", Html.buildFragmentString(divs, Html.parseFragmentContext("body"))],
    ["Html.buildFragment", Html.buildFragment(Sax.tokenizeString(divs, { mode: "html" }))],
  ] as const)("%s reads the limits an application provides", ([, effect]) =>
    Effect.gen(function* () {
      const limitExceeded = yield* limitFailure(effect.pipe(shallow));
      expect(limitExceeded.limit).toBe("maxDepth");
      expect(limitExceeded.max).toBe(3);
    }),
  );

  it.effect("Encoding.decode and Encoding.decodeBytes read the current maxTotalBytes", () =>
    Effect.gen(function* () {
      const tiny = Effect.provideService(Limits.CurrentLimits, {
        ...Limits.defaultLimits,
        maxTotalBytes: 8,
      });
      const input = new TextEncoder().encode("<a>hello</a>");
      const streamed = yield* limitFailure(
        Stream.make(input).pipe(Encoding.decode(), Stream.runDrain, tiny),
      );
      expect(streamed.limit).toBe("maxTotalBytes");
      expect(streamed.max).toBe(8);
      const whole = yield* limitFailure(Encoding.decodeBytes(input).pipe(tiny));
      expect(whole.limit).toBe("maxTotalBytes");
      expect(whole.max).toBe(8);
    }),
  );

  it.effect("decodeBytes's own maxTotalBytes wins over the current one", () =>
    Effect.gen(function* () {
      const tiny = Effect.provideService(Limits.CurrentLimits, {
        ...Limits.defaultLimits,
        maxTotalBytes: 8,
      });
      const text = yield* Encoding.decodeBytes(new TextEncoder().encode("<a>hello</a>"), {
        maxTotalBytes: 1024,
      }).pipe(tiny);
      expect(text).toBe("<a>hello</a>");
    }),
  );

  it.effect("a call's own limits win, field by field", () =>
    Effect.gen(function* () {
      const fine = yield* Effect.result(
        Xml.parse(deep(5), { limits: { maxDepth: 10 } }).pipe(shallow),
      );
      expect(Result.isSuccess(fine)).toBe(true);
      const limitExceeded = yield* limitFailure(
        Xml.parse(`<a x="1" y="2"/>`, { limits: { maxDepth: 10 } }).pipe(
          Effect.provideService(Limits.CurrentLimits, {
            ...Limits.defaultLimits,
            maxAttributes: 1,
          }),
        ),
      );
      expect(limitExceeded.limit).toBe("maxAttributes");
    }),
  );

  it.effect("defaults to defaultLimits", () =>
    Effect.gen(function* () {
      expect(yield* Limits.CurrentLimits).toBe(Limits.defaultLimits);
    }),
  );
});
