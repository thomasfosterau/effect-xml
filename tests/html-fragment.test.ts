import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Html } from "../src/index.ts";
import { narrowAt, isHtmlElement, isHtmlText } from "./support/narrow.ts";

const fragment = (input: string, options?: Html.HtmlFragmentOptions) =>
  Html.parseDocumentFragment(input, options);
const html = (input: string, options?: Html.HtmlFragmentOptions) =>
  Effect.gen(function* () {
    return Html.serializeFragment(yield* fragment(input, options));
  });

describe("Html.parseDocumentFragment", () => {
  it.effect("defaults to a body context", () =>
    Effect.gen(function* () {
      expect(yield* html("<p>a<p>b")).toBe("<p>a</p><p>b</p>");
      // No <html> / <head> / <body> is synthesized around the fragment.
      expect(yield* html(" x ")).toBe(" x ");
    }),
  );

  it.effect("the context selects the insertion mode", () =>
    Effect.gen(function* () {
      expect(yield* html("<td>a<td>b", { context: "tr" })).toBe("<td>a</td><td>b</td>");
      expect(yield* html("<tr><td>x", { context: "table" })).toBe(
        "<tbody><tr><td>x</td></tr></tbody>",
      );
      // In a div, table-structure tags are dropped.
      expect(yield* html("<td>a", { context: "div" })).toBe("a");
      expect(yield* html("<option>a<option>b", { context: "select" })).toBe(
        "<option>a</option><option>b</option>",
      );
    }),
  );

  it.effect("a list item start tag closes an open item only up to a special element", () =>
    Effect.gen(function* () {
      const nested = [
        "<dl><dt>a</dt><dd><dl><dt>b</dt><dd>c</dd></dl></dd></dl>",
        "<dl><dd><div><dl><dd>a</dd></dl></div></dd></dl>",
        "<ul><li><blockquote><li>a</li></blockquote></li></ul>",
        "<dl><dd><svg><foreignObject><dd>a</dd></foreignObject></svg></dd></dl>",
      ];
      expect(yield* Effect.forEach(nested, (input) => html(input), { concurrency: 1 })).toEqual(
        nested,
      );
      // `address`, `div` and `p` are special, but don't stop it.
      expect(yield* html("<li><address><div>a<li>b")).toBe(
        "<li><address><div>a</div></address></li><li>b</li>",
      );
      expect(yield* html("<dt><b>a<dd>b")).toBe("<dt><b>a</b></dt><dd><b>b</b></dd>");
    }),
  );

  it.effect("an html context builds head and body", () =>
    Effect.gen(function* () {
      expect(yield* html("x", { context: "html" })).toBe("<head></head><body>x</body>");
    }),
  );

  it.effect("raw-text contexts read everything as text", () =>
    Effect.gen(function* () {
      const nodes = yield* fragment("a <b>c</b> &amp; </textarea>", { context: "textarea" });
      expect(nodes).toHaveLength(1);
      // rcdata decodes character references; no end tag is appropriate.
      expect(narrowAt(nodes, 0, isHtmlText).data).toBe("a <b>c</b> & </textarea>");
      const script = yield* fragment("if (a < b) {} </script> &amp;", { context: "script" });
      expect(narrowAt(script, 0, isHtmlText).data).toBe("if (a < b) {} </script> &amp;");
      // Context names are case-insensitive.
      expect((yield* fragment("<i>", { context: "TITLE" }))[0]?._tag).toBe("HtmlText");
    }),
  );

  it.effect("a template context keeps template contents rules", () =>
    Effect.gen(function* () {
      expect(yield* html("<tr><td>x", { context: "template" })).toBe("<tr><td>x</td></tr>");
    }),
  );

  it.effect("a foreign context parses its children as foreign content", () =>
    Effect.gen(function* () {
      const circle = narrowAt(
        yield* fragment("<circle r=1></circle>", { context: "svg svg" }),
        0,
        isHtmlElement,
      );
      expect(circle.namespace).toBe("svg");
      const title = narrowAt(
        yield* fragment("<title>t</title>", { context: "svg svg" }),
        0,
        isHtmlElement,
      );
      expect(title.namespace).toBe("svg");
      // An HTML breakout tag leaves foreign content.
      const narrowAtResult = narrowAt(
        yield* fragment("<p>x", { context: "math math" }),
        0,
        isHtmlElement,
      );
      expect(narrowAtResult.namespace).toBe("html");
    }),
  );

  it.effect("the lenient parseFragment keeps what parseDocumentFragment drops", () =>
    Effect.gen(function* () {
      const el = narrowAt(yield* Html.parseFragment("<td>a"), 0, isHtmlElement);
      expect(el.name).toBe("td");
    }),
  );

  it.effect("a template's contents are its content fragment", () =>
    Effect.gen(function* () {
      const narrowAtResult = narrowAt(
        yield* fragment("<template><td>x</td></template>"),
        0,
        isHtmlElement,
      );
      expect(narrowAtResult.children).toEqual([]);
      expect(
        Html.serializeFragment(
          Option.match(narrowAtResult.content, {
            onNone: () => [],
            onSome: (htmlTemplateContent) => htmlTemplateContent.children,
          }),
        ),
      ).toBe("<td>x</td>");
      expect(Html.serialize(narrowAtResult)).toBe("<template><td>x</td></template>");
    }),
  );
});

describe("malformed input, as browsers read it", () => {
  it.effect("an HTML end tag with no match in foreign content is ignored", () =>
    Effect.gen(function* () {
      // The standard's foreign-content end-tag walk hands the token to the
      // HTML rules at the first HTML element, so it matches nothing there.
      expect(yield* html("<math></b> x")).toBe("<math> x</math>");
      expect(yield* html("<svg><circle></b></svg>")).toBe("<svg><circle></circle></svg>");
      // A matching foreign end tag still pops its element.
      expect(yield* html("<svg><g></svg>x")).toBe("<svg><g></g></svg>x");
      // </p> in foreign content abandons the foreign subtree first.
      expect(yield* html("<svg></p>x")).toBe("<svg></svg><p></p>x");
    }),
  );

  it.effect("<hr> inserts without reconstructing the active formatting elements", () =>
    Effect.gen(function* () {
      expect(yield* html("<p><b>a<hr>b")).toBe("<p><b>a</b></p><hr><b>b</b>");
      expect(yield* html("<p>a<hr>b")).toBe("<p>a</p><hr>b");
      expect(yield* html("<b>a<hr>b")).toBe("<b>a<hr>b</b>");
    }),
  );

  it.effect("a <head> start tag in the body is ignored", () =>
    Effect.gen(function* () {
      expect(yield* html("<g><head>a</g>b")).toBe("<g>a</g>b");
      expect(yield* html("<head>x")).toBe("x");
      expect(yield* html("<div><head>a</head>b</div>")).toBe("<div>ab</div>");
    }),
  );

  it.effect("duplicate attributes are dropped, keeping the first", () =>
    Effect.gen(function* () {
      expect(yield* html("<p a=1 a=2>")).toBe('<p a="1"></p>');
      // Names are compared as the tokenizer reads them: lowercased.
      expect(yield* html("<p A=1 a=2>")).toBe('<p a="1"></p>');
      expect(yield* html("<p a=1 A=2>")).toBe('<p a="1"></p>');
    }),
  );
});

describe("the scripting flag", () => {
  const noscript = "<noscript><b>x</b></noscript>";

  it.effect("off (the default): <noscript> content is markup", () =>
    Effect.gen(function* () {
      expect(yield* html(noscript)).toBe("<noscript><b>x</b></noscript>");
    }),
  );

  it.effect("on: <noscript> content is raw text", () =>
    Effect.gen(function* () {
      expect(yield* html(noscript, { scripting: true })).toBe(
        "<noscript>&lt;b&gt;x&lt;/b&gt;</noscript>",
      );
      const doc = yield* Html.parseDocument(noscript, { scripting: true });
      expect(Html.serialize(doc)).toContain(
        "<head><noscript>&lt;b&gt;x&lt;/b&gt;</noscript></head>",
      );
    }),
  );

  it.effect("on: the streaming document parser agrees with the string parser", () =>
    Effect.gen(function* () {
      const input = "<p><noscript><i>a</i></noscript>b</p>";
      const viaString = yield* Html.parseDocument(input, { scripting: true });
      const viaStream = yield* Stream.make("<p><nosc", "ript><i>a</i></nos", "cript>b</p>").pipe(
        Html.parseDocumentStream({ scripting: true }),
      );
      expect(Html.serialize(viaStream)).toBe(Html.serialize(viaString));
    }),
  );
});
