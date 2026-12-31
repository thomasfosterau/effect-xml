# @thomasfosterau/effect-xml

## 0.9.1

### Patch Changes

- [#344](https://github.com/thomasfosterau/effect-xml/pull/344) [`efb0c3b`](https://github.com/thomasfosterau/effect-xml/commit/efb0c3b50e9e93bea9a91f2e23cc8ae8cb715d37) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Bundlers now drop the parts of the library an app doesn't use: the calls each module makes while loading are marked pure.

## 0.9.0

### Minor Changes

- [#342](https://github.com/thomasfosterau/effect-xml/pull/342) [`0b7e7eb`](https://github.com/thomasfosterau/effect-xml/commit/0b7e7eb2e2158266fe75bcc7b3a3211ca52b8116) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Breaking:** the `@thomasfosterau/effect-parse` peer is now 0.7 to 0.11; 0.4, 0.5 and 0.6 no longer work. Nothing changes in this package's own API, so upgrade effect-parse alongside it.

### Patch Changes

- [#341](https://github.com/thomasfosterau/effect-xml/pull/341) [`d9d0593`](https://github.com/thomasfosterau/effect-xml/commit/d9d0593ff1089e865f0d8badc6bf0b346e16ecc9) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The HTML encoding prescan runs in linear time on unclosed comments, ignores a `<meta>` inside one, and reads `<!-->` and `<!--->` as whole comments.

- [#341](https://github.com/thomasfosterau/effect-xml/pull/341) [`d9d0593`](https://github.com/thomasfosterau/effect-xml/commit/d9d0593ff1089e865f0d8badc6bf0b346e16ecc9) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.

## 0.8.2

### Patch Changes

- [#336](https://github.com/thomasfosterau/effect-xml/pull/336) [`9a5b28a`](https://github.com/thomasfosterau/effect-xml/commit/9a5b28aa2eace495b4f6a4ee4773d5bc8da4ab95) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - HTML fragments now match browsers on four kinds of malformed input. An HTML end tag that matches no open element no longer closes the `svg`/`math` element around it (the standard ignores it). `<hr>` inserts without reconstructing the active formatting elements, so `<p><b>a<hr>b` reads as `<p><b>a</b></p><hr><b>b</b>`. A `<head>` start tag in a body fragment context is ignored like the other stray table-section tags. And the tokenizer drops duplicate attributes on a tag, keeping the first, as the standard requires.

## 0.8.1

### Patch Changes

- [#334](https://github.com/thomasfosterau/effect-xml/pull/334) [`e0a3a3c`](https://github.com/thomasfosterau/effect-xml/commit/e0a3a3ca17dea602e78947464b26ac6fd4703533) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - HTML: a definition list inside another, as in `<dl><dd><dl><dt>a</dt></dl></dd></dl>`, keeps its nesting. A `<dt>`, `<dd>` or `<li>` start tag closed an open item of the same kind through any element between them that isn't a scope boundary, such as `<dl>`, `<blockquote>` or `<fieldset>`. It now stops at every "special" element except `address`, `div` and `p`, as the HTML standard says.

## 0.8.0

### Minor Changes

- [#324](https://github.com/thomasfosterau/effect-xml/pull/324) [`f3721d6`](https://github.com/thomasfosterau/effect-xml/commit/f3721d6797b0aa7c3b2bd622620fb1dedb6f0201) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - - XML with the default `dtd: "ignore"` now fails with `MalformedDeclaration` when the DOCTYPE's internal subset is not well-formed, as XML 1.0 §5.1 requires. It was read past unchecked. `recover` and `strict: false` still skip the check.
  - With `dtd: "internal"`, each use of an `<!ATTLIST>` default counts the entity text in it against `maxEntityExpansion`. It was counted once, however many elements took the default.
  - With `dtd: "internal"`, elements that come from an entity's replacement text take their `<!ATTLIST>` defaults and types too.
  - `Html.parseDocumentStream` and `Html.parseDocumentBytesStream` build the same document as `Html.parseDocument`: `<title>`, `<style>` or `<textarea>` inside SVG and MathML is an ordinary element. The new `Html.buildDocumentStream` is the same driver without the span.
  - `fn:parse-json` and `fn:json-to-xml` treat a duplicate `"__proto__"` key like any other duplicate.
  - `fn:parse-xml` and `fn:parse-xml-fragment` parse in place instead of evaluating the query again for each text, so a query over many texts takes linear time. They also work in a function item called outside an evaluation, and in the selection predicates of `XQuery.stream`.

- [#300](https://github.com/thomasfosterau/effect-xml/pull/300) [`103e5aa`](https://github.com/thomasfosterau/effect-xml/commit/103e5aa0d37b1118cf50ef4b171e2ddcea54be9d) Thanks [@Beehtrix](https://github.com/Beehtrix)! - `XQuery.evaluate` accepts `maxCallDepth` (default 1000) and fails with `err:XPDY0130` when user function calls nest deeper than that, instead of waiting for the JavaScript stack to overflow. Stack overflows from SpiderMonkey (`InternalError: too much recursion`) are now reported as `err:XPDY0130` too.

### Patch Changes

- [#327](https://github.com/thomasfosterau/effect-xml/pull/327) [`a8b62cd`](https://github.com/thomasfosterau/effect-xml/commit/a8b62cd6557ed2681b26a73e7b0009c9df1e8737) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - An XQuery loop over many resources, such as `for $u in $uris return doc($u)`, collects everything it needs and fetches it together. The query used to run again from the start for each resource, so its cost grew with the square of their number.

- [#332](https://github.com/thomasfosterau/effect-xml/pull/332) [`d997ff7`](https://github.com/thomasfosterau/effect-xml/commit/d997ff7a099d8ac40c9419baa70ebce197795f21) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Equal.equals` and `Hash.hash` on parsed XML and HTML documents and elements take time proportional to their size, at any depth. The time used to double with each level of nesting: comparing two HTML documents with 18 nested tags took 28 seconds. Documents with no root element can now be compared too, instead of throwing `MissingRootElement`.

- [#329](https://github.com/thomasfosterau/effect-xml/pull/329) [`2d3009f`](https://github.com/thomasfosterau/effect-xml/commit/2d3009f181f9bd388a811ba0bae1bb2fb542fcf3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery: a range such as `1 to 100000000` held in a `let` or global variable, or passed to a declared function, is no longer built when only its size, ends, some of its items or its sum are needed, so `let $r := 1 to 100000000 return count($r)` works instead of failing with `err:XPDY0130`. `count($v)`, `$v[$n]` and the like no longer visit every item of `$v`.

- [#326](https://github.com/thomasfosterau/effect-xml/pull/326) [`865ae24`](https://github.com/thomasfosterau/effect-xml/commit/865ae248ffba21c1dfa8931e8032da40b4424afe) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XSD `pattern` facets match in time linear in the value. They ran on the platform's backtracking `RegExp`, so a short crafted value could take exponential time against a pattern with nested quantifiers. A pattern too long for `RegExp` now compiles instead of crashing `Xsd.compile`.

- [#326](https://github.com/thomasfosterau/effect-xml/pull/326) [`91a86cd`](https://github.com/thomasfosterau/effect-xml/commit/91a86cdb81d8197d481f4bcc54b7040676f097dc) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The published types no longer declare the library's own helpers (such as `resolveSaxOptions` and `decodeOptions` in `Sax`, and `ByteDecoder` in `Encoding`), which were marked `@internal` and never part of the API.

## 0.7.0

### Minor Changes

- [#319](https://github.com/thomasfosterau/effect-xml/pull/319) [`ad6cb04`](https://github.com/thomasfosterau/effect-xml/commit/ad6cb04441a73e6aeed1269c2cadf0140b0435b3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `fn:parse-xml` ignores the text's internal DTD subset by default, like every other parser here. Pass `dtd: "internal"` to `XQuery.evaluate` or `XQuery.stream` to expand its entities and apply its attribute defaults.

- [#318](https://github.com/thomasfosterau/effect-xml/pull/318) [`19b7bb3`](https://github.com/thomasfosterau/effect-xml/commit/19b7bb3e602490fa080687e11fbc7c9fe3ab9613) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Breaking: the main entry no longer re-exports the errors, names and positions flat. Import them from the `XmlError`, `Name` and `Position` namespaces or subpaths.

  Before:

  ```ts
  import { QName, SaxError, origin } from "@thomasfosterau/effect-xml";
  ```

  After:

  ```ts
  import { Name, Position, XmlError } from "@thomasfosterau/effect-xml";
  // or: import { QName } from "@thomasfosterau/effect-xml/Name";

  const { QName } = Name;
  type SaxError = XmlError.SaxError;
  const origin = Position.origin;
  ```

### Patch Changes

- [#306](https://github.com/thomasfosterau/effect-xml/pull/306) [`2f6132d`](https://github.com/thomasfosterau/effect-xml/commit/2f6132d205be769eefee0965edf64756e3bdaaea) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Keep carriage returns in CDATA sections when writing XML, and order canonical XML attributes and namespaces by Unicode code point.

- [#315](https://github.com/thomasfosterau/effect-xml/pull/315) [`7a7d697`](https://github.com/thomasfosterau/effect-xml/commit/7a7d69732d86abf4c3c8f131f5f1aa0df9122d85) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The HTML tree builders, `Encoding.decode` and `Encoding.decodeBytes` read `Limits.CurrentLimits`. The decoders were unlimited by default and now stop at `maxTotalBytes`; pass `Infinity` for no limit.

- [#309](https://github.com/thomasfosterau/effect-xml/pull/309) [`14a3aa2`](https://github.com/thomasfosterau/effect-xml/commit/14a3aa20b4ef4907e6ab35f5716127f3cc19a944) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Declaring and applying DTD attribute defaults takes time in proportion to their number.

- [#304](https://github.com/thomasfosterau/effect-xml/pull/304) [`20fc097`](https://github.com/thomasfosterau/effect-xml/commit/20fc097bd570436b9216b71f03c47eea57b14a5b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Keep the attributes of an explicit `<head>` start tag when parsing HTML.

- [#313](https://github.com/thomasfosterau/effect-xml/pull/313) [`466864f`](https://github.com/thomasfosterau/effect-xml/commit/466864f29b4374fd59de49068855bbc6fd1e11ae) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The XML writer fails with a `SerializationError` for an element, attribute, prefix, processing instruction or DOCTYPE name that is not a valid XML name, and quotes DOCTYPE identifiers correctly.

- [#314](https://github.com/thomasfosterau/effect-xml/pull/314) [`2af6b14`](https://github.com/thomasfosterau/effect-xml/commit/2af6b1489555448e7274762926f678c451909072) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Reject a surrogate code unit without its pair in XML string input, as XML requires.

- [#305](https://github.com/thomasfosterau/effect-xml/pull/305) [`ceef94e`](https://github.com/thomasfosterau/effect-xml/commit/ceef94efa83e830139b7b1b738fc882339dae8c8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Find the end of an XQuery window from its start instead of rescanning from the first item.

- [#312](https://github.com/thomasfosterau/effect-xml/pull/312) [`fa27203`](https://github.com/thomasfosterau/effect-xml/commit/fa27203f3e10e7fb52dd059e9a4829110669ab34) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - A bundle that only parses XML no longer includes the HTML named entity table, which makes it about 35 kB smaller before compression.

- [#316](https://github.com/thomasfosterau/effect-xml/pull/316) [`d209d2b`](https://github.com/thomasfosterau/effect-xml/commit/d209d2b02d074bd5d178c4d8ccf262fdf960f96d) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Evaluating XPath from many cursors of one document is no longer quadratic: the tree over a document is built once and kept with it. `generate-id()` is now stable across evaluations.

## 0.6.0

### Minor Changes

- [#272](https://github.com/thomasfosterau/effect-xml/pull/272) [`3838cf6`](https://github.com/thomasfosterau/effect-xml/commit/3838cf69356ed2ff12183c72267dcc72676aaf48) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Breaking:** `Encoding.sniffXml` and `Encoding.sniffHtml` return a `Result<Option<Detected>, UnsupportedEncoding>` (the new `Encoding.Sniffed`). Before, they returned `Detected | NeedMore | UnsupportedEncoding`. `Option.none()` means the sniffer needs more bytes, and an unsupported encoding is the failure. `Encoding.NeedMore` is removed.

  Migrating:

  ```ts
  // Before
  const found = Encoding.sniffXml(head, final);
  if (found === Encoding.NeedMore) return waitForMore();
  if (found._tag === "UnsupportedEncoding") return fail(found);
  use(found.encoding);

  // After
  Result.match(Encoding.sniffXml(head, final), {
    onFailure: fail,
    onSuccess: Option.match({ onNone: waitForMore, onSome: (found) => use(found.encoding) }),
  });
  ```

### Patch Changes

- [#268](https://github.com/thomasfosterau/effect-xml/pull/268) [`a441352`](https://github.com/thomasfosterau/effect-xml/commit/a4413523707ed5512d9ab3ba916a2292a7200a11) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The public entry points open a tracing span named after themselves (`Xml.parse`, `Html.parseDocument`, `Sax.tokenize`, `Xsd.compile`, `Xsd.validate`, `XQuery.evaluate`, `XQuery.stream` and the rest), so a trace shows which document or query failed.

- [#271](https://github.com/thomasfosterau/effect-xml/pull/271) [`8b10528`](https://github.com/thomasfosterau/effect-xml/commit/8b10528cb5af71a89043b3192efb485c200b5e57) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `recover: true` reads complete input as fast as a strict parse: `Xml.parse` and `Sax.forEach` read it directly up to the first thing that needs repair, rather than always through the lexer. The events and trees are unchanged.

## 0.5.0

### Minor Changes

- [#261](https://github.com/thomasfosterau/effect-xml/pull/261) [`9042d5d`](https://github.com/thomasfosterau/effect-xml/commit/9042d5dd0a5199a8372709d6e33e79927d2acd06) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Limits.CurrentLimits` is a `Context.Reference` holding the limits every parser runs under, `defaultLimits` unless an application provides others: `Effect.provideService(Limits.CurrentLimits, { ...Limits.defaultLimits, maxDepth: 256 })` sets them once for `Sax`, `Xml`, `Html`, `Xsd` and `XQuery.stream`. A call's own `limits` option still wins, field by field, so existing code behaves as before.

- [#257](https://github.com/thomasfosterau/effect-xml/pull/257) [`2f26123`](https://github.com/thomasfosterau/effect-xml/commit/2f26123b6a95be63ec8fe3829771b50027b41f14) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Sax.named` and `Sax.getAttribute` are dual: `Sax.named(events, "row")` works alongside `events.pipe(Sax.named("row"))`, and `Sax.getAttribute("r")` works in a pipe alongside `Sax.getAttribute(start, "r")`. Existing calls are unchanged.

- [#263](https://github.com/thomasfosterau/effect-xml/pull/263) [`f7089c5`](https://github.com/thomasfosterau/effect-xml/commit/f7089c518ae282ca4719d722077512a6f91006ba) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `recover: true` with `dtd: "internal"` now repairs entity replacement text that isn't well-formed instead of failing: it is recovered as content is and then balanced (elements left open are closed, stray end tags and declarations dropped), and a `&` in an entity value that starts no valid reference is a literal `&`. Strict parsing is unchanged.

- [#262](https://github.com/thomasfosterau/effect-xml/pull/262) [`16a3478`](https://github.com/thomasfosterau/effect-xml/commit/16a34781ff54ba6a6b8f8038b786617231053a64) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xsd.SchemaResolver` is a service `Xsd.compile` fetches included and imported schema documents through when it is given no `resolve` function, with `SchemaResolver.layer(resolve)` and `SchemaResolver.layerStatic(documents)`; the `resolve` option still works, and wins. `XQuery.Resolver` gains `Resolver.layer(resolver)` and `Resolver.layerStatic(resources)`.

- [#258](https://github.com/thomasfosterau/effect-xml/pull/258) [`29fd3bc`](https://github.com/thomasfosterau/effect-xml/commit/29fd3bc801a03b898df192afedc23ab05729e3f8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XmlDocument.rootOption` and `HtmlDocument.documentElementOption` are total forms of `root` and `documentElement`: `Option.none()` for a hand-built document with no element, where the getters throw `MissingRootElement`. Parsed documents always have one, so the getters are unchanged.

### Patch Changes

- [#265](https://github.com/thomasfosterau/effect-xml/pull/265) [`3d457fe`](https://github.com/thomasfosterau/effect-xml/commit/3d457fedc25c803683aabd001996cc1b246a2614) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.stream` makes the copies of a match's ancestors only when something reads above the match (its `parent`, `fn:lang`, in-scope namespaces, serialization and the like), which makes streaming a path that returns nodes 15–25% faster.

- [#260](https://github.com/thomasfosterau/effect-xml/pull/260) [`4b79b51`](https://github.com/thomasfosterau/effect-xml/commit/4b79b5151b0f315c0fa0df4de4317113746b3a0f) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xsd.compile` fails with an `XsdSchemaError` when a `schemaLocation` can't be resolved against its document's location (a relative reference under a `urn:` location, say), instead of dying with a `TypeError: Invalid URL`.

## 0.4.0

### Minor Changes

- [#241](https://github.com/thomasfosterau/effect-xml/pull/241) [`7adc8ff`](https://github.com/thomasfosterau/effect-xml/commit/7adc8ff603ba14853886a60959b0449931567a87) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Export the shared modules as namespaces with their own subpaths, like the layers: `XmlError` (`./XmlError`: the tagged errors, `SaxError`, `isSaxError`), `Name` (`./Name`: `QName`, `TagName`, `AttrName`, …) and `Position` (`./Position`: `Position`, `Span`, `origin`, …).

  The flat re-exports from the root entry (`import { QName, SaxError } from "@thomasfosterau/effect-xml"`) still work and are deprecated; they will be removed in the next minor release. Migrate with `Name.QName`, `XmlError.SaxError`, `Position.origin` and so on.

  One name changes now: at the root entry, `Position` is the namespace, so the position type is `Position.Position` (or `import type { Position } from "@thomasfosterau/effect-xml/Position"`).

- [#242](https://github.com/thomasfosterau/effect-xml/pull/242) [`302e783`](https://github.com/thomasfosterau/effect-xml/commit/302e783e76a755e9a5e2d8a8a56333dfcca4fa8c) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.atomicType` takes the namespace as a string, `""` for no namespace (as in the rest of XDM), instead of `string | null`. Migrate `XQuery.atomicType(null, local)` to `XQuery.atomicType("", local)`.

- [#243](https://github.com/thomasfosterau/effect-xml/pull/243) [`fbfb0c7`](https://github.com/thomasfosterau/effect-xml/commit/fbfb0c7bc221d9decef3e5c8627bf74c0b0c75ec) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `recover: true` in XML now covers more of XML5's recoveries. `</>` closes the current element: `Sax` emits an `EndElement` named after the innermost open element. A comment may contain `--`, as in HTML. Markup the input ends inside of is recovered: a start or end tag is dropped, and a comment, CDATA section or processing instruction keeps what it has. A DOCTYPE XML can't read, such as `<!doctype html>`, is read as HTML reads it, and `<?` without a `Name` target is a bogus comment. A strict parse is unchanged.

### Patch Changes

- [#246](https://github.com/thomasfosterau/effect-xml/pull/246) [`3f9c424`](https://github.com/thomasfosterau/effect-xml/commit/3f9c424d83158387ed2beee33ebd07016ea0fbe5) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.stream` and `Sax.select` match each start tag with less work: namespace scopes are shared until an element declares one, attributes resolve in one loop, and events dispatch with a `switch`. `XQuery.stream` on the benchmark's rows query is about 20% faster.

## 0.3.0

### Minor Changes

- [#209](https://github.com/thomasfosterau/effect-xml/pull/209) [`2f0efe2`](https://github.com/thomasfosterau/effect-xml/commit/2f0efe2c301d051f6a1efb7621d7683d2460c9a2) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Add the `./Encoding` and `./Limits` subpaths.

### Patch Changes

- [#209](https://github.com/thomasfosterau/effect-xml/pull/209) [`ff02eb5`](https://github.com/thomasfosterau/effect-xml/commit/ff02eb5cf2445fb014c9e07961babb52dc3817ba) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Ship the licence as `LICENSE.md` and drop issue references from doc comments.

## 0.2.0

### Minor Changes

- [#182](https://github.com/thomasfosterau/effect-xml/pull/182) [`27b53b8`](https://github.com/thomasfosterau/effect-xml/commit/27b53b800b78515dbdcb890b3499c7b700f5c4ea) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Optional members and parameters are spelled `x?: T`, no longer `x?: T | undefined` ([#68](https://github.com/thomasfosterau/effect-xml/issues/68)). The package compiles with `exactOptionalPropertyTypes`, so the old spelling accepted an explicit `undefined` and the new one does not.

  **Breaking:** a caller can no longer pass `undefined` explicitly to an optional option (`{ limits: maybeLimits }` where `maybeLimits` may be `undefined`); it omits the key instead. Passing the options object through unchanged, or building it so the key is only present when there is a value, needs no other change. At runtime nothing differs: an explicit `undefined` is still read as absent.

  The public types affected, by module (import by subpath):

  - `Sax`: `SaxOptions`, `SaxBytesOptions` and `ForEachOptions`.
  - `Xml`: `ParseOptions` and `ParseBytesOptions`, `BuildOptions`, `PlainOptions`, `CursorOptions`, `C14nOptions`, `WriterOptions` and `WriterEvent` (`StartElement.inline`, and the `start` constructor's `inline` parameter), `XPath.CompileOptions` and `XPath.EvaluateOptions`, and in `Bind` `FieldBinding`, `ElementName`, `NameOptions`, `ElementOptions`, `DecodeOptions` and `EncodeOptions`.
  - `Html`: `HtmlBytesOptions`, `HtmlFragmentOptions` and the options of `buildFragment`.
  - `Xsd`: `ParseOptions` and `ValidateOptions` (`Validate`), `CompileOptions`, `GenerateOptions`, and the compiled `Model` types `ElementParticle`, `AnyParticle`, `GroupParticle`, `Facets`, `SimpleType`, `AttributeUse`, `ComplexType`, `ElementDeclaration` and `IdentityConstraint`. A `Model` built by hand must leave a member out rather than set it to `undefined`.
  - `XQuery`: `CompileOptions` (and the static-context options it extends), `EvaluateOptions` (and the dynamic-context options it extends), `StaticResources` and `ResourceResolver`.
  - `Encoding`: `DecodeOptions` and `SniffOptions`.
  - `Limits`: unchanged.

- [#195](https://github.com/thomasfosterau/effect-xml/pull/195) [`e7579f7`](https://github.com/thomasfosterau/effect-xml/commit/e7579f713086c287c0f2aba3f0e171c9630f79c7) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The public API spells an absent value as `Option`, no longer `null` or `undefined` ([#68](https://github.com/thomasfosterau/effect-xml/issues/68)). **Breaking.** The encoded (JSON) form of every `Schema` class is unchanged: the fields that may be absent are `Schema.OptionFromNullOr`, so encoded documents still carry `null`, and decoding them gives `Option.none()`. Every change, by subpath (old → new):

  **Root (`@thomasfosterau/effect-xml`)**

  - `QName.prefix`: `string | null` → `Option<string>`; `QName.namespace`: `string | null` → `Option<string>`. `new QName({ prefix, local, namespace })` takes the `Option`s; `QName.simple`, `QName.fromRaw`, `qualified` and `clark` are unchanged.
  - `LimitExceeded.position`: `{ offset, line, column } | null` → `Option<{ offset, line, column }>` (`Option.none()` for a limit hit while decoding bytes).
  - `Encoding.canonicalEncoding(label)`: `string | null` → `Option<string>`.
  - `Limits.resolveLimits(limits: Partial<Limits> | undefined)` → `resolveLimits(limits?: Partial<Limits>)`.

  **`/Sax`**

  - `SaxEvent.Doctype`: `publicId`, `systemId`, `internalSubset`: `string | null` → `Option<string>`.
  - `SaxEvent.XmlDeclaration`: `encoding`: `string | null` → `Option<string>`; `standalone`: `boolean | null` → `Option<boolean>`.

  **`/Xml`**

  - `NameLike.namespace`: `string | null` → `Option<string>`.
  - `NameArgs`: `[namespace: string | null, local: string]` → `[namespace: Option<string>, local: string]`, for `XmlElement.child`, `childElements`, `descendants`, `text`, `attributeNS` and the `Cursor` lookups: `el.child(null, "b")` becomes `el.child(Option.none(), "b")` (or `el.child(Xml.Ns.none("b"))`), `el.child(uri, "b")` becomes `el.child(Option.some(uri), "b")`.
  - `XmlElement.attribute(name)`: `string | undefined` → `Option<string>`.
  - `XmlDeclaration.encoding`: `string | null` → `Option<string>`; `XmlDeclaration.standalone`: `boolean | null` → `Option<boolean>`.
  - `XmlDoctype.publicId`, `systemId`, `internalSubset`: `string | null` → `Option<string>`.
  - `XmlDocument.declaration`: `XmlDeclaration | null` → `Option<XmlDeclaration>`; `XmlDocument.doctype`: `XmlDoctype | null` → `Option<XmlDoctype>`.
  - `Cursor.parent`: `Cursor | null` → `Option<Cursor>` (`lang` and `base` were `Option`s already).
  - `Ns.Namespace.uri`: `string | null` → `Option<string>`. `Ns.make(uri: string | null)` → `Ns.make(uri: string)`; names in no namespace use `Ns.none`, as before.
  - `Bind.FieldBinding.namespace`, `Bind.ElementName.namespace`, `Bind.NameOptions.namespace` (and so `ElementOptions`): `string | null` (`null`: no namespace) → `Option<string>` (`Option.none()`: no namespace). Left out still means "inherit" / "any namespace": `Bind.named({ name: "note", namespace: "urn:notes" })` becomes `Bind.named({ name: "note", namespace: Option.some("urn:notes") })`.
  - `XPath.NodeTest`: the `Name` test's `namespace`: `string | null` → `Option<string>`; the `Any` test's `namespace`: `string | null | undefined` (`undefined` for `*`) → `namespace?: Option<string>` (left out for `*`).
  - `Writer.WriterOptions.escape`: `(codePoint: number) => string | undefined` → `(codePoint: number) => Option<string>` (`Option.none()` leaves the character to `invalid`).

  **`/Html`**

  - `HtmlAttribute.namespace`: `HtmlAttributeNamespace | null` → `Option<HtmlAttributeNamespace>`; `HtmlAttribute.prefix`: `string | null` → `Option<string>`.
  - `HtmlElement.content`: `HtmlTemplateContent | null` → `Option<HtmlTemplateContent>`.
  - `HtmlElement.attribute(name)`: `string | undefined` → `Option<string>`.
  - `HtmlElement.attributeNS(namespace: HtmlAttributeNamespace | null, name)` → `attributeNS(namespace: Option<HtmlAttributeNamespace>, name)`.
  - `HtmlDocument.doctype`: `HtmlDoctype | null` → `Option<HtmlDoctype>`.
  - `Html.toXml`: a DOCTYPE's absent (`""`) identifiers become `Option.none()` (they were `null`), as the new `XmlDoctype` fields have it.

  **`/Xsd`**

  - `XsdSchemaError.location`: `string | null` → `Option<string>`.
  - `XsdValue`: `SimpleValue | null | XmlElement | XsdRecord` → `SimpleValue | XmlElement | XsdRecord | Option<SimpleValue | XmlElement | XsdRecord>`. The value of an element declared `nillable` is now an `Option` of its value, `Option.none()` when it is nil (`xsi:nil="true"`; it was `null`) and `Option.some(value)` otherwise (it was the bare value).
  - `Xsd.generate`: a nillable element's type is `Option.Option<T>` (it was `T | null`), and a module that has one imports `type * as Option from "effect/Option"`; a schema type named `Option` is now numbered (`Option2`), as `Xsd`, `Xml`, `BigDecimal` and `model` are.

  **`/XQuery`**

  - `ResourceResolver.text`: `(uri: string, encoding: string | undefined) => …` → `(uri: string, encoding: Option<string>) => …`.
  - `Query.options` (an XQuery query): `CompileOptions | undefined` → `Option<CompileOptions>`.
  - `XQueryError.code`, `errorCode(local)` and `NotStreamableCode` are `QName`s, so their `prefix` and `namespace` are `Option`s (see the root entry).

- [#180](https://github.com/thomasfosterau/effect-xml/pull/180) [`d11452b`](https://github.com/thomasfosterau/effect-xml/commit/d11452b1ff3546cb78cbcba7a4a29813836a04ab) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Clear the type-aware lint findings ([#80](https://github.com/thomasfosterau/effect-xml/issues/80)). Three changes break downstream code that imports by subpath (effect-document, effect-rdf, effect-ext):

  - **Nominal brands.** Every `Schema.Class` / `TaggedClass` / `TaggedError` the package exports now carries `{ readonly brand: unique symbol }` as its second type argument: `QName`, `XmlAttribute`, `XmlText`, `XmlCData`, `XmlComment`, `XmlElement`, the other Xml and Html nodes, `XmlBindError`, `XPathError`, `XQueryError`, `XsdSchemaError` / `XsdValidationError` and every error in `Error.ts`. A structurally compatible plain object no longer type-checks as an instance; build values with `new`. There is no runtime change.
  - **Finite and integer schemas.** Positions and offsets (`line`, `column`, `offset`), `XPathError.offset`, `XQueryError.offset`, `XmlBindError.path` indices and `LimitExceeded.max` are `Schema.Int` / `Schema.Finite` instead of `Schema.Number`, so decoding rejects `NaN`, `Infinity`, `-Infinity` (and, for `Int`, fractions) in those fields. The `Xml.Bind` documentation uses `Schema.Finite` / `Schema.FiniteFromString`.
  - **Renamed error fields** (a payload field `name` hid the error's own `name`): `UnexpectedEndTag.name` is now `tagName`; `UnboundNamespacePrefix.name` is now `qualifiedName`; `InvalidNamespace.name` is now `invalidName`.

  Also: `unsafeTagName` / `unsafeAttrName` are `Brand.nominal` constructors with the same signature, and the internal lexer events are typed with `TagName` / `AttrName`.

- [#183](https://github.com/thomasfosterau/effect-xml/pull/183) [`bf0e467`](https://github.com/thomasfosterau/effect-xml/commit/bf0e4677f9430918ac0017416cce71513ae5b857) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `recover: true` now recovers in the tokenizer too, so `Xml.parse` and the other `Xml` parsers read XML from the wild (feeds with `AT&T` in a title, `&nbsp;`, unquoted attributes) instead of failing on it. A `<` that opens no markup is text. An `&` that starts no well-formed reference, or one to an undeclared entity, stays as written (HTML's named references are not expanded). An unquoted attribute value runs to whitespace or `>`, and a valueless attribute has the value `""`. `</` without a name and an unknown `<!…>` are bogus comments, as in XML5. References and CDATA sections outside the root go into the recovered tree, and a late XML declaration or DOCTYPE is dropped. `Sax.tokenize`, `Sax.forEach` and `Sax.collect` take the new `recover` option for the recovered events. Characters XML does not allow, resource limits and encoding errors still fail, and a document strict XML reads is read the same. Without `recover`, events, spans and errors are unchanged.

- [#189](https://github.com/thomasfosterau/effect-xml/pull/189) [`2f6e477`](https://github.com/thomasfosterau/effect-xml/commit/2f6e477b2f183c7d73c5a235fe098437a379fa52) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Close small XQuery gaps: `fn:default-language` returns the new `defaultLanguage` option of `XQuery.evaluate` (default `en`); a library module that gives the context item a value is `err:XQST0113`; whitespace in a library module's namespace URI literal is normalized as it is in an import's; the `i` flag of `fn:matches`, `fn:replace` and `fn:tokenize` no longer makes `\p{Lu}` and `\p{Ll}` match every cased letter; an absolute `xml:base` stands as written (`base-uri` no longer adds a trailing slash to `http://example.com`); an array lookup casts an untyped key to `xs:integer`; a map is an instance of a function type only if its result type admits the empty sequence; a `processing-instruction("…")` test whose name is not an NCName is `err:XPTY0004`; a direct element constructor in another's content inherits only the namespaces its enclosing constructors declare; and a range may have up to two million items.

- [#190](https://github.com/thomasfosterau/effect-xml/pull/190) [`94c7c14`](https://github.com/thomasfosterau/effect-xml/commit/94c7c148a5039cfe1e1a0bafd693506d8d6422a5) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery: the UCA collations (`http://www.w3.org/2013/collation/UCA?…`) run on `Intl.Collator`. `lang`, `strength`, `caseLevel`, `alternate`, `caseFirst`, `numeric` and `normalization` map onto it, `fallback=no` raises `err:FOCH0002` (`err:XQST0038` in `default collation`) for what it can't honour, `fn:contains` and its relatives match under them, `order by`, `group by`, value comparisons, `switch` and `fn:deep-equal` use them as the default collation, and `fn:collation-key` raises `err:FOCH0004` for them, since `Intl` has no sort keys.

- [#200](https://github.com/thomasfosterau/effect-xml/pull/200) [`b0919e0`](https://github.com/thomasfosterau/effect-xml/commit/b0919e0ed6fd10e45228ed0b36072f7c353582a5) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xsd.parser` decodes through an Effect `Schema` instead of casting to a type the caller names, and `Xsd.generate` writes a `Schema` for every type ([#181](https://github.com/thomasfosterau/effect-xml/issues/181)). **Breaking.** A value the schema does not describe now fails with a `Schema.SchemaError` instead of being typed as something it is not. Every change, on the `/Xsd` subpath (and `Xsd` from the root):

  **`Xsd.parser`**

  - `parser<A, S>(model, element, streams?: { [K in keyof S]: string }): Parser<A, S>` → `parser(model, element, schema, streams?: { [name]: { element, schema } }): Parser<S, C>`, which decodes each root value with `Schema.decodeUnknownEffect(schema)`. `parser(model, element)`, with no schema, still gives the `XsdValue` as it is, with no decoding pass (`Parser<typeof Xsd.XsdValue>`).
  - `Parser<A, S>` → `Parser<S extends Schema.Top, C>`: `parse`, `parseBytes`, `parseStream`, `parseBytesStream` and `decode` give `S["Type"]` and fail with `Xsd.ParserError` (`XsdError | Schema.SchemaError`), needing `S["DecodingServices"]`. The parser has the schema as `schema`.
  - `Parser.stream<B>(path, options?)` → `stream(path, schema, options?)`: each selected value decoded with `schema`.
  - `Parser.streams.line` (a record of streams, typed by `S`) → `Parser.streams("line")` (a function of the child's name, typed by its schema).
  - `Streams<S>` is gone; new: `Child<S>` (`{ element, schema }`), `Children`, `ParserError`.

  **Values**

  - New schemas `Xsd.XsdValue`, `Xsd.XsdRecord` and `Xsd.SimpleValue` for the types of the same names (what a generated module uses for `xs:anyType` content). `XsdRecord` is a type alias, no longer an interface.

  **Generated modules (`Xsd.generate`, `effect-xml-xsd generate`)**

  - A `Schema` per type and its type: `export const Line = Schema.Struct({ … })` with `export type Line = typeof Line.Type`, where they were `export interface Line { … }`; a simple type `export const Sku = Schema.String` with `export type Sku = typeof Sku.Type`. A type whose values can contain its own is written out as `export type Node = { … }` beside its schema.
  - The value types are unchanged, except that the integer types that fit a `number` (`int`, `short`, …) decode through `Schema.Int`.
  - Parsers: `Xsd.parser<Order, { readonly line: Line }>(model, "{urn}order", { line: "{urn}line" })` → `Xsd.parser(model, "{urn}order", Order, { line: { element: "{urn}line", schema: Line } })`.
  - Imports: `import * as Schema from "effect/Schema"` and `import { Xml, Xsd } from …` (the value `Xml`, for `Schema.toType(Xml.XmlElement)`); the `effect/BigDecimal` and `effect/Option` type imports only for written-out types.
  - A generated module no longer names a type `Schema`, `ReadonlyArray`, `Readonly`, `Record` or `Uint8Array` (they are numbered, as `model` was).

  Regenerate generated modules after upgrading.

### Patch Changes

- [#161](https://github.com/thomasfosterau/effect-xml/pull/161) [`4192a61`](https://github.com/thomasfosterau/effect-xml/commit/4192a6189a75a7b818f1beb3b6bd89c7610580e8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The published package now includes `CHANGELOG.md`, so the release notes can be read from `node_modules`.

- [#201](https://github.com/thomasfosterau/effect-xml/pull/201) [`8cb0266`](https://github.com/thomasfosterau/effect-xml/commit/8cb026657973f7555d38a72faf6b3c03e1f8f791) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Doc comments only: the HTML parsers (`Html.parseDocument`, `Html.parseDocumentStream`) now document character-reference decoding and the lockstep tokenizer, `Xsd.compile` the schema-for-schemas checks it skips, and the `Sax`, `Xml`, `Html`, `Xsd` and `XQuery` module comments link to their guides in `docs/`. No behaviour changes.

- [#192](https://github.com/thomasfosterau/effect-xml/pull/192) [`5a6011a`](https://github.com/thomasfosterau/effect-xml/commit/5a6011aa4d80242327f50ee57df9320101c583df) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `dtd: "internal"` no longer slows down a document that declares nothing. Until a DOCTYPE declares a general entity, it reads with the grammars, the scanner and (for complete input) the direct read that `dtd: "ignore"` uses, so a document without a DOCTYPE, or with one that declares no entity, reads about as fast as with `"ignore"`. An 8 MB document without a DOCTYPE took over 13 s as one string (`Sax.tokenizeString`, `Sax.forEach`, `Xml.parse`) and about 3× `"ignore"` in 64 KiB chunks; it now takes the same time as `"ignore"`. Events, spans and errors are unchanged, except for a processing instruction whose target is a `Name` but not a `QName`, such as `<?p: x?>`, which strict reading now rejects however the input is chunked (it was read only when the scanner, not the grammar, got to it whole).

- [#198](https://github.com/thomasfosterau/effect-xml/pull/198) [`25638d7`](https://github.com/thomasfosterau/effect-xml/commit/25638d74eb9b3887fee98704ce52823d10a85566) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - With `dtd: "internal"`, reading a large document as one string no longer takes superlinear time once a DOCTYPE declares an entity ([#191](https://github.com/thomasfosterau/effect-xml/issues/191)). The DTD-aware text grammar searched for an `&` to the end of the buffer for every run of text; it now reads each run once. Events, positions and errors are unchanged.

- [#164](https://github.com/thomasfosterau/effect-xml/pull/164) [`bdd4115`](https://github.com/thomasfosterau/effect-xml/commit/bdd41157f6b37334dd06df9338850b5bc3f58d2d) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The `@thomasfosterau/effect-parse` peer range now accepts 0.5 as well as 0.4 (`^0.4.1 || ^0.5.0`), so an application on effect-parse 0.5 gets no peer conflict and no second copy.

- [#159](https://github.com/thomasfosterau/effect-xml/pull/159) [`c97c198`](https://github.com/thomasfosterau/effect-xml/commit/c97c1980341b348f780b5bc17617d36618d22a90) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Sax.forEach`, `Xml.parse` and the other direct reads of complete input no longer spend most of a small document's time on setup: the name table each read allocates was built with `Array.from({ length: 256 })`, about 10 µs a call. Reading `<a/>` is now about 10× faster; events, spans and errors are unchanged.

- [#163](https://github.com/thomasfosterau/effect-xml/pull/163) [`9177a3f`](https://github.com/thomasfosterau/effect-xml/commit/9177a3fbfa2c0d38f33fca98e2b3ae23ca01d9db) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The package is now published one module per source file instead of one bundle per entry point, so bundlers can drop what a program never uses. A program that imports `@thomasfosterau/effect-xml/Sax` and calls only `Sax.forEach` now bundles about 105 KB of this package (minified, peers not counted) instead of 255 KB, and no longer carries the XQuery and XML Schema engines; `Xml.parse` from `@thomasfosterau/effect-xml/Xml` is about 110 KB. Importing from the root entry still brings in every layer: import from the layer's own entry point when bundle size matters.

- [#160](https://github.com/thomasfosterau/effect-xml/pull/160) [`3b64969`](https://github.com/thomasfosterau/effect-xml/commit/3b6496912b1da2402ee971120994353aecc76386) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - An attribute value whose quote is never closed (`<a x="1>`) now fails with `UnexpectedEndOfInput` where the input ends, instead of `UnexpectedCharacter` at the attribute's name saying attributes must be separated by whitespace.

- [#193](https://github.com/thomasfosterau/effect-xml/pull/193) [`9cb1593`](https://github.com/thomasfosterau/effect-xml/commit/9cb1593df8c0399fb8db4a65d3d20ff54bfc870c) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery: a comment, processing instruction, attribute or text node with no parent has no base URI (it no longer takes the static base URI), `fn:resolve-uri` follows RFC 3986 on the text as written (an IRI stays an IRI, a malformed reference or base is `FORG0002`), and `declare base-uri` collapses whitespace and resolves a relative URI against the host's base URI (`XPST0001` when there is none).

- [#187](https://github.com/thomasfosterau/effect-xml/pull/187) [`f417ab2`](https://github.com/thomasfosterau/effect-xml/commit/f417ab24a9e9c5dc949219c61bfe3b62bc8bc1de) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Fix XQuery casting and date edge cases: dates, dateTimes, `xs:gYear` / `xs:gYearMonth` and durations beyond the supported range raise `err:FODT0001` / `err:FODT0002` (in casts, `adjust-*-to-timezone`, `avg` and date and duration arithmetic); `xs:anyURI` casts check escapes and the scheme; `24:00:00` casts to its canonical form; an `xs:untypedAtomic` argument for an `xs:QName` or `xs:NOTATION` parameter is `err:XPTY0117`; `xs:base64Binary` rejects non-zero padding bits, `xs:gMonth` rejects the XSD 1.0 `--MM--` form, and `namespaces: { "": uri }` sets the default element namespace.

- [#168](https://github.com/thomasfosterau/effect-xml/pull/168) [`6633afd`](https://github.com/thomasfosterau/effect-xml/commit/6633afd316ee3b20699811926f8c68b638c2b288) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery: a declared variable's initializer must now match its declared type as it is, with no conversion (`declare variable $i as xs:double := 1` raises `XPTY0004`, as XQuery 3.1 §4.16 says); a value the host supplies for an external variable is still converted. The context item is checked against `declare context item as …` (in the main module and in every imported library module) and must be exactly one item, so a declared default that is empty, or a host context item of the wrong type, raises `XPTY0004`. A library module may import its own namespace under its own prefix.

- [#188](https://github.com/thomasfosterau/effect-xml/pull/188) [`93bcde6`](https://github.com/thomasfosterau/effect-xml/commit/93bcde6f047bb6985262dae4d691aec71cb3932a) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Fix XQuery JSON conversion and map key edge cases: `fn:json-doc` reports undecodable bytes as `FOUT1200`, `fn:json-to-xml` and `fn:xml-to-json` follow F&O 3.1 for escapes, attributes, `indent`, option atomization, the `duplicates` values and the result's base URI, `group by` compares keys as `fn:deep-equal` does, and casting a float or double to `xs:decimal` keeps its exact value so it is the same map key.

- [#196](https://github.com/thomasfosterau/effect-xml/pull/196) [`1624bac`](https://github.com/thomasfosterau/effect-xml/commit/1624bac2a9f063221949d208b65c2167d241eb1b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery: a range `a to b` is held by its bounds wherever its items aren't needed, so `count(1 to 100000000)`, `(1 to 10000000000)[5]`, `fn:empty`, `fn:exists`, `fn:head`, `fn:tail`, `fn:reverse`, `fn:subsequence`, `fn:sum` and `fn:avg` of a range, general comparisons against a range (`5 = (1 to 10000000000)`), and `for` clauses and quantified expressions over one (which now iterate it instead of building it) work on ranges of any length. An operation that does build a range's items still stops at two million with `err:XPDY0130`.

- [#185](https://github.com/thomasfosterau/effect-xml/pull/185) [`4e96c35`](https://github.com/thomasfosterau/effect-xml/commit/4e96c35ca9698044f041efe7ad7be2faf626a78b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.CompileOptions`, `XQuery.ModuleSource` and `XQuery.StreamOptions` are declared as type aliases of the types they extended rather than as empty interfaces. They describe the same shapes; only code that merged declarations into those interfaces is affected.

- [#166](https://github.com/thomasfosterau/effect-xml/pull/166) [`f636527`](https://github.com/thomasfosterau/effect-xml/commit/f636527d44349b84434a8da1c9a76d064ad167e5) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XML Schema identity constraints (`xs:key`, `xs:unique`, `xs:keyref`) are checked in linear time: a key table was copied for every row added and every child that closed, and each uniqueness and reference check scanned it. Validating a 4 MB worksheet with a key on its rows drops from about 9.9 s to 1.5 s. Results and errors are unchanged.

## 0.1.0

### Minor Changes

- [#20](https://github.com/thomasfosterau/effect-xml/pull/20) [`b48957d`](https://github.com/thomasfosterau/effect-xml/commit/b48957d4cdc0457460b9fbaeaecacb429dd970ed) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Parse bytes with encoding detection (`Xml.parseBytes`, `Xml.parseBytesStream`, `Sax.tokenizeBytes`, `Html.parseDocumentBytes`, `Html.parseDocumentBytesStream`, and the `Encoding` sniffers and decoder), enforce resource limits on every parser (`Limits`, failing with `LimitExceeded`), and interpret a DOCTYPE's internal subset on request (`dtd: "internal"`, with bounded entity expansion).

  Navigate by namespace (`XmlElement.child`, `childElements`, `descendants`, `attributeNS`, `text`, and `Xml.Ns`), resolve inherited `xml:lang` / `xml:space` / `xml:base` with `Xml.cursor`, query with an XPath subset (`Xml.XPath`), and select matching subtrees from a SAX stream (`Sax.select`).

  Write XML with managed namespaces, indentation and streaming output (`Xml.Writer`), canonicalize it (`Xml.C14n.exclusive`), and serialize HTML (`Html.serialize`, `Html.serializeFragment`).

- [#26](https://github.com/thomasfosterau/effect-xml/pull/26) [`bd80119`](https://github.com/thomasfosterau/effect-xml/commit/bd801193bc85c1d7c58bcbfbfabf4c8197bbe012) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Require `@thomasfosterau/effect-parse` `^0.2.0` (the peer range was `^0.1.0`): a consumer on effect-parse 0.1 must upgrade it alongside this release. The lexer, raw-text, entity and name grammars are now compiled with effect-parse's JIT and run through `Parser.run`, which roughly doubles SAX throughput. Events, spans and errors are unchanged.

- [#54](https://github.com/thomasfosterau/effect-xml/pull/54) [`bcd7a3f`](https://github.com/thomasfosterau/effect-xml/commit/bcd7a3f516fcf83c15b588c484120696a3dfd6f0) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Require `@thomasfosterau/effect-parse` `^0.4.0` (the peer range was `^0.3.0`): a consumer on effect-parse 0.3 must upgrade it alongside this release. Events, spans, trees and errors are unchanged.

- [#124](https://github.com/thomasfosterau/effect-xml/pull/124) [`1b76e8e`](https://github.com/thomasfosterau/effect-xml/commit/1b76e8e4e777c1e15bffc0efe88af07815c7d2d8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Three faster ways to read XML. `Sax.forEach(input, f, options?)` hands every event of a whole string or byte array to a callback, without a stream. The SAX option `positions: false` leaves positions out of events (every span is the origin; failures keep theirs), about a third faster to tokenize. `Xml.parsePlain(input, options?)` parses into a plain tree (`PlainElement`: `{ name, attributes, children }` objects and text strings), as strictly as `Xml.parse` with `namespaces: false` and about 1.4 times as fast. With `strict: false`, `Sax.forEach` and `Xml.parsePlain` read leniently, for documents known to be well-formed: the same events or tree for a well-formed document, about 2.5 and 2 times as fast again, with names, duplicate attributes, forbidden characters, unknown references and most resource limits left unchecked. `Xml.parse` and `Xml.parseBytes` take `strict: false` too: the typed tree is built from a lenient reading (about 1.5 times as fast), and any failure is reread strictly, so failures are the strict ones.

- [#136](https://github.com/thomasfosterau/effect-xml/pull/136) [`c9cea41`](https://github.com/thomasfosterau/effect-xml/commit/c9cea41314770c6afae7b8c59ba9bc0a64cad3d8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Sax.forEach` passes its callback a second argument, `position()`: where the event being handed over starts, made only when called. With `positions: false` it locates events without a span on each, as a classic SAX parser reports its current position; it is the event's `span.start` when events have positions. Line lookups that move forward a little at a time are cheaper too.

- [#78](https://github.com/thomasfosterau/effect-xml/pull/78) [`d21b0b7`](https://github.com/thomasfosterau/effect-xml/commit/d21b0b7e11822e5ddec5670fedef5fc199fa8ab9) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - **Breaking:** the HTML parsers build an HTML DOM of their own instead of the XML DOM. `Html.parseDocument` (and `parseDocumentStream`, `parseDocumentBytes`, `parseDocumentBytesStream`) returns an `Html.HtmlDocument`; `Html.parseDocumentFragment`, `parseFragment` and `parseFragmentStream` return `ReadonlyArray<Html.HtmlNode>`. The new classes (`HtmlDocument`, `HtmlDoctype`, `HtmlElement`, `HtmlTemplateContent`, `HtmlAttribute`, `HtmlText`, `HtmlComment` and the `HtmlNode` union) are `Schema` classes like the XML DOM's, shaped like the WHATWG DOM:

  - an element has a short `namespace` (`"html"`, `"svg"` or `"mathml"`; `Html.NAMESPACE_URIS` maps them to URIs) and its local `name`, plus `attribute`, `attributeNS`, `elements`, `child`, `childElements`, `descendants`, `text` and `textContent`;
  - a `<template>`'s contents are a separate `content` fragment, not its children;
  - the document records its `mode` (`"no-quirks"`, `"quirks"` or `"limited-quirks"`), now worked out with the WHATWG's complete DOCTYPE tables (an HTML 4.01 strict DOCTYPE used to be taken for quirks mode), and `documentElement`;
  - only adjusted foreign attributes (`xlink:href`, `xml:lang`, …) carry a `namespace` (`"xlink"`, `"xml"`, `"xmlns"`) and `prefix`; a DOCTYPE's absent identifiers are `""`;
  - there are no CDATA or processing-instruction nodes: tree construction turns a processing-instruction event into a comment, as the HTML tokenizer does, and the lenient `parseFragment` turns a CDATA section into text (merged with adjacent text) and a processing instruction into a comment.

  `Html.serialize` and `Html.serializeFragment` take the HTML DOM (writing a template's contents). `parseDocument` is also about 5% faster (`parseFragment` is unchanged): tree construction now builds attributes, text and comments as their final nodes and reuses its working arrays, instead of converting a whole second tree at the end.

  **Migrating:** wrap a result in `Html.toXml(...)` to get the XML DOM the parsers used to return (element names as `QName`s in their namespace URIs, template contents as children), for XPath, `C14n`, the XML `Writer`, cursors and `Xml.serialize`. `doc.root` becomes `doc.documentElement`, `el.name.local` becomes `el.name`, and `el.name.namespace === Html.SVG_NS` becomes `el.namespace === "svg"`.

- [#50](https://github.com/thomasfosterau/effect-xml/pull/50) [`5c6cb6b`](https://github.com/thomasfosterau/effect-xml/commit/5c6cb6bf1afe19ea8ff158cb7cc5e36a7ba5f1dc) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Html.parseDocumentFragment(input, { context })` parses an HTML fragment with the WHATWG fragment parsing algorithm, as a browser's `innerHTML` setter does: the context element (`"td"`, `"textarea"`, `"svg path"`, …; default `"body"`) sets the tokenizer's initial state and the insertion mode, and the result is the nodes the context element would hold. The lenient `Html.parseFragment` is unchanged. A new `scripting` option (on every `Html` entry point, and `Sax.tokenize` in HTML mode) sets the scripting flag: with it on, `<noscript>` content is raw text. The html5lib conformance gate now runs its `#document-fragment` and `#script-on` cases too: 1405 of 1405 pass.

- [#111](https://github.com/thomasfosterau/effect-xml/pull/111) [`1e63dc7`](https://github.com/thomasfosterau/effect-xml/commit/1e63dc7274f8f98255c63d3731ceed876ee91d87) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Source positions are lazy: the parsers no longer work out a line and column for every token boundary, only for the ones you read. An event's `span` now holds the offsets of its two ends and makes each end's `Position` on first read; a position's `offset` is computed as before, while its `line` and `column` are getters resolved on read against a per-input index of line breaks (one number per line break, kept for as long as any span or position of that input is). Parsing does less work as a result: per parse of a 1 MB input, about 7% fewer instructions for `Sax.tokenizeString`, 10% for 64 KiB chunks, 12% for bytes, 9% for `Xml.parse`, 6% for `Html.parseDocument` and 4% for `Html.parseFragment`, with no position objects made for span ends that are never read.

  The values are unchanged, whenever they are read, however the input was chunked. The `Position` and `Span` types are unchanged too (any object with those fields still is one), and so are errors: each copies its `position` into a plain `{ offset, line, column }` object, with the same Schema encoding and messages.

  **Migration.** What changes is that the spans and positions the parsers produce are no longer plain objects:

  - `Object.keys`, `Object.entries`, spreading (`{ ...span.start }`) and `structuredClone` see only a position's `offset`, and nothing on a span. Read the fields (`span.start.line`) or use JSON.
  - Structural matchers that compare own properties, such as Vitest's / Jest's `toEqual` and `toStrictEqual` or Node's `assert.deepStrictEqual`, no longer see `line` / `column` (or a span's `start` / `end`): a parser's span no longer equals a literal `{ start: { offset, line, column }, end: … }`, and any two parser spans look alike to them. Compare `JSON.parse(JSON.stringify(value))` instead.
  - `JSON.stringify` is unchanged: spans and positions have a `toJSON` that gives `{ start, end }` and `{ offset, line, column }`.
  - `Equal.equals` and `Hash.hash` compare spans and positions by their resolved values (so `Equal.equals` on two events still compares their spans), but a parser's span or position is never equal to a plain object literal. The new `makePosition({ offset, line, column })` makes a position in the parsers' form, which `Equal.equals` compares with theirs; `origin` and `advance` now return such positions.
  - Node's `util.inspect` (and so `console.log`) shows the resolved `{ offset, line, column }` / `{ start, end }`.
  - Holding on to a span or position keeps its input's line index alive (about 8 bytes per line of input, never the text).

- [#35](https://github.com/thomasfosterau/effect-xml/pull/35) [`85369c2`](https://github.com/thomasfosterau/effect-xml/commit/85369c258e48ca1d30c0210b737f71498278bdf5) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - With namespace processing on (`Xml.parse*`'s default `namespaces: true`, and always in `Sax.select`), enforce the constraints of Namespaces in XML 1.0. Documents that parsed before may now fail:

  - Element and attribute names must be `QName`s: no colon at the start or end, at most one, and an `NCName` after it (`xmlns:` alone included).
  - No two attributes may have the same expanded name: `a:x` and `b:x` with `a` and `b` bound to the same URI fail with `DuplicateAttribute`.
  - The reserved prefixes and namespaces: `xml` may only be bound to its own namespace, and no other prefix may be; `xmlns` may not be declared, nor its namespace bound; neither namespace may be the default; no element may have the prefix `xmlns`.
  - `xmlns:p=""` undeclares `p` in an XML 1.1 document and is an error in XML 1.0.
  - Processing instruction targets, and entity and notation names in the internal subset, may not contain a colon.

  These fail with the new `InvalidNamespace` error (in the `SaxError` union), carrying the offending `name`, a `reason` and a `position`. With `namespaces: false` the same documents are accepted, and entity names in the internal subset may now contain colons there. The W3C conformance gate now rejects all 951 of its not-wf documents and accepts 600 of 601 valid ones.

- [#34](https://github.com/thomasfosterau/effect-xml/pull/34) [`4cecb6c`](https://github.com/thomasfosterau/effect-xml/commit/4cecb6c292ab61a8359d1b2cdbef21acfda67f58) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Parse the DOCTYPE internal subset's declarations against their grammar instead of skimming them. Documents that parsed before may now fail with `MalformedDeclaration`:

  - element type declarations: `EMPTY` / `ANY` (case-sensitive), mixed content (`(#PCDATA)` or `(#PCDATA | a)*`, `#PCDATA` first and `*` once there are names), and children content models with one connector kind per group, occurrence indicators directly after a name or `)`, and no SGML forms (`&` connectors, minimization, inclusions and exclusions, `CDATA` / `RCDATA` content);
  - attribute enumerations and `NOTATION` types (unquoted, `|`-separated, at least one);
  - notation declarations (`SYSTEM` or `PUBLIC` identifiers), and public identifiers restricted to `PubidChar`s in entity declarations too;
  - `NDATA` on a parameter entity, a malformed reference or a parameter-entity reference in any entity value (parameter entities' included, used or not);
  - in the subset, an XML declaration, a processing instruction whose target is not a Name or has no whitespace before its data, and `--` inside a comment. These two checks also apply with `dtd: "ignore"`.

  The W3C conformance gate now rejects 932 of its 951 not-wf documents (from 777).

- [#31](https://github.com/thomasfosterau/effect-xml/pull/31) [`6237dce`](https://github.com/thomasfosterau/effect-xml/commit/6237dced5fe524d8a5a9cc4223bd16fe1d9935e2) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The strict XML lexer now rejects malformed documents it used to accept (W3C conformance suite: 777 of 951 not-wf documents rejected, up from 618). Documents that parsed before may now fail:

  - Characters XML 1.0 does not allow (C0 controls other than tab, LF and CR; U+FFFE, U+FFFF) anywhere in the input, and character references to them, fail with `UnexpectedCharacter` / `InvalidEntity`. A hexadecimal reference must use a lower-case `x` (`&#x58;`, not `&#X58;`).
  - A comment may not contain `--`; text may not contain `]]>`.
  - Element and attribute names must be XML `Name`s; every attribute needs `=` and a quoted value, with no literal `<` in it, and whitespace between attributes.
  - The XML declaration must be at the very start of the document, and references and CDATA sections are not allowed outside the root element (`InvalidDocumentStructure`).

  HTML mode is unchanged.

- [#20](https://github.com/thomasfosterau/effect-xml/pull/20) [`d2cba66`](https://github.com/thomasfosterau/effect-xml/commit/d2cba66b035560f34b327360a9907f85232e381c) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Ship as a built, tree-shakeable ESM package (`dist/`, with `@thomasfosterau/effect-xml/Sax`, `@thomasfosterau/effect-xml/Xml` and `@thomasfosterau/effect-xml/Html` subpath entries) instead of raw TypeScript sources.

  The parse errors, `SerializationError` and `XPathError` are now `Schema.TaggedError` classes (same tags, fields and messages). `XmlDocument.root` throws the tagged `MissingRootElement` instead of a plain `Error`. `Html.voidElements`, `rawTextElements`, `rcdataElements` and `formattingElements` are `HashSet<string>`s instead of `ReadonlySet<string>`s, and `Html.HTML_NS` joins the other namespace URIs. Option members accept an explicit `undefined`. Every export is documented.

- [#51](https://github.com/thomasfosterau/effect-xml/pull/51) [`60521f9`](https://github.com/thomasfosterau/effect-xml/commit/60521f980b5862f3f49ea205317de703451f83a1) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xml.parse`, `parseStream`, `parseBytes` and `parseBytesStream` take `recover: true` (`BuildOptions.recover`), an XML5-style recovering parse. Instead of failing on a well-formedness error, the tree builder repairs the document:

  - a mismatched end tag closes up to the element it names, or is ignored;
  - open elements are closed at the end;
  - content after the root's end tag is kept under the root;
  - character data before the root opens a synthesized `<root>`;
  - repeated attributes keep their first value;
  - unbound prefixes leave names without a namespace.

  A document that needs no repair parses exactly as it does strictly. Tokenizer errors still fail. The default is unchanged.

- [#25](https://github.com/thomasfosterau/effect-xml/pull/25) [`32801cf`](https://github.com/thomasfosterau/effect-xml/commit/32801cf1d5914ee9dc21ec9b115f7c1df8b878e7) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Decode XML into an Effect `Schema`'s type and encode it back with `Xml.Bind`: annotate fields with `Bind.attribute`, `Bind.element` (renamed, namespaced or wrapped) or `Bind.text`, name struct types with `Bind.named`, and decode with `Bind.decode` / `Bind.decodeElement` (which composes with `Sax.select`) or encode with `Bind.encode` / `Bind.encodeElement`. Unannotated fields are child elements; arrays are repeated elements, unions of structs are choices picked by element name, and leaves decode from text through `Schema.toCodecStringTree`.

- [#135](https://github.com/thomasfosterau/effect-xml/pull/135) [`fe4afad`](https://github.com/thomasfosterau/effect-xml/commit/fe4afad0c742b97fe35b3cc85776f23bab186c47) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xml.XPath` now runs on the XQuery engine, in XPath 1.0 compatibility mode, and takes the whole of XPath 1.0: every axis but `namespace`, unions, arithmetic (`+`, `-`, `*`, `div`, `mod`, unary minus), variables (declared with `CompileOptions.variables`, given to the evaluation functions' new `options` argument) and every XPath 1.0 function, plus the rest of XPath 3.1. An expression no longer has to be a location path: the new `Xml.XPath.number`, `boolean` and `evaluate` read any value, and `evaluate` returns the dynamic error an XPath 3.1 expression can raise (`select` and the others then return nothing). `XPathError`'s `reason` now ends with the error code (`(err:XPST0003)`), and `Axis` names all thirteen axes.

  Results follow the XPath data model: adjacent text and CDATA nodes are one text node (`text()` selects the run; `select` still returns the DOM nodes it is made of), and from a document, `/` is the document node, so `/node()` includes the comments and processing instructions around the root element. Selection over a document is about 40% faster, and XSD identity constraints about 10%.

  `XQuery.XPath.compile` takes `xpath1Compatibility` (XPath 3.1's XPath 1.0 compatibility mode: general comparisons, arithmetic and static function arguments convert as XPath 1.0 did), and the QT3 tests that depend on it run.

- [#104](https://github.com/thomasfosterau/effect-xml/pull/104) [`c85b3a6`](https://github.com/thomasfosterau/effect-xml/commit/c85b3a6289257473f71f755f2a14226c1837e0f5) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` runs XQuery's node constructors: direct elements (attributes with enclosed expressions, namespace declarations, boundary whitespace), comments and processing instructions, and the computed `element`, `attribute`, `text`, `document`, `comment`, `processing-instruction` and `namespace` constructors, with the dynamic errors the specification gives them. Constructed nodes have a fresh identity and are ordinary `Xml` DOM values underneath; the prolog's `boundary-space` and `copy-namespaces` modes are honoured. `XQuery.XdmNode` gains `fromAttribute`, `fromText`, `fromComment`, `fromProcessingInstruction` and `fromNamespace` for parentless nodes.

- [#87](https://github.com/thomasfosterau/effect-xml/pull/87) [`3383e52`](https://github.com/thomasfosterau/effect-xml/commit/3383e520922e9e67e72cc81d79dc22742c30ef4b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Add the `@thomasfosterau/effect-xml/XQuery` entry (also `XQuery` on the root entry), the first part of XPath 3.1 and XQuery 3.1 support: the XDM 3.1 data model and the XQuery error. `XdmNode` handles give the `Xml` DOM node identity, parents and document order (`compareDocumentOrder`, `sortDocumentOrder`), with in-scope namespaces, base URIs and `xml:lang`; `AtomicValue`s carry their type from the `AtomicTypes` hierarchy (`derivesFrom`, `atomicType`), read from lexical forms with `fromLexical` and written in canonical form with `atomicString`; `MapItem` (keys compared as `op:same-key`), `ArrayItem` and `FunctionItem` complete the items. `atomize`, `effectiveBooleanValue` and `stringValue` follow XPath 3.1, failing with `XQueryError`: an `err:` QName code, a description, an optional query offset and an optional error value.

- [#94](https://github.com/thomasfosterau/effect-xml/pull/94) [`f826ce7`](https://github.com/thomasfosterau/effect-xml/commit/f826ce70c865844a70e9e025c96acd9bad605b4d) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Add `XQuery.evaluate`, the XQuery 3.1 / XPath 3.1 evaluator core: it runs a compiled `Query` (or query text) against a context item (an XDM item, or a parsed document or element) and external variables, to an XDM sequence or the first `XQueryError` with its `err:` code and the offset of the expression that raised it. It evaluates path expressions on every axis but `namespace` (`XPST0010`), with name, wildcard and kind tests, predicates (numbers select by position), `/`, `//`, document order and `!`; `union`, `intersect` and `except`; arithmetic with numeric promotion and on dates, times and durations; value, general (with 3.1's `xs:untypedAtomic` rules) and node comparisons; `for`, `let`, `where`, `count`, `some`, `every`, `if`, `switch`, `typeswitch`, `try` / `catch`, ranges, `||`, arrows and string constructors; sequence types with `instance of`, `treat as`, `cast as`, `castable as` and the function conversion rules; inline functions (closures), named function references, partial application and dynamic calls; map and array constructors and lookups; and the prolog's variables and functions. The new `Resolver` service (with `staticResolver` for resources in memory) serves `fn:doc`, `fn:collection` and `fn:unparsed-text`. Built-in functions so far are the core ones (booleans, the focus, counting and taking sequences apart, string and typed values, names, `fn:deep-equal`, `fn:error`, `fn:QName`, documents, collections and texts, map and array accessors); a construct or function not implemented yet fails with the code `NotImplemented` in the new `ImplementationNamespace`. `XdmNode.name` is faster.

- [#105](https://github.com/thomasfosterau/effect-xml/pull/105) [`9b4a2e9`](https://github.com/thomasfosterau/effect-xml/commit/9b4a2e9f7989b871c851795c95fca625747e0a4a) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` runs every FLWOR clause: `order by` (`stable`, `ascending` / `descending`, `empty least` / `greatest` and `declare default order empty`, NaN ordered beside the empty sequence, the codepoint and HTML ASCII case-insensitive collations, relative collation URIs resolved against the base URI), `group by` (grouping keys compared as `fn:deep-equal` does, the other variables concatenated per group, typed grouping variables), tumbling and sliding `window` clauses with `start` / `end` / `only end` conditions and their `previous`, `next` and positional variables, and `count` after reordering. `for $x as T allowing empty` now checks the empty binding against `T`.

- [#116](https://github.com/thomasfosterau/effect-xml/pull/116) [`2fabcd7`](https://github.com/thomasfosterau/effect-xml/commit/2fabcd7433ae41b37c5fe0ee3997d06897a53762) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` implements the date, time and duration functions of Functions and Operators 3.1: the component functions (`year-from-dateTime` … `timezone-from-time`, `years-from-duration` … `seconds-from-duration`), `dateTime`, `adjust-dateTime-to-timezone`, `adjust-date-to-timezone`, `adjust-time-to-timezone` and `parse-ietf-date`. Map keys that are dates or times are now the same key when they denote the same instant (`xs:time("12:00:00Z")` and `xs:time("13:00:00+01:00")`, or `24:00:00` and the next day's midnight), as `op:same-key` requires.

- [#119](https://github.com/thomasfosterau/effect-xml/pull/119) [`deb802f`](https://github.com/thomasfosterau/effect-xml/commit/deb802f6c64b74d086055b357a80d1e79cc30b6f) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery and XPath: the formatting functions of F&O 3.1. `fn:format-integer` (decimal digit patterns in any Unicode digit family, with grouping; alphabetic, roman, circled and English-word numbering; ordinals), `fn:format-number` (decimal formats from `declare decimal-format`, from the new `decimalFormats` compile option, or named by its third argument), and `fn:format-date` / `fn:format-time` / `fn:format-dateTime` (English names, the `AD` and `ISO` calendars with ISO weeks, timezones as offsets, military letters or names, and an IANA `$place` through `Intl`; other languages and calendars fall back with a `[Language: en]` or `[Calendar: AD]` prefix).

- [#117](https://github.com/thomasfosterau/effect-xml/pull/117) [`6c25fd6`](https://github.com/thomasfosterau/effect-xml/commit/6c25fd6123d4eff4687c8834d4945d620467e2a2) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` implements the JSON functions of Functions and Operators 3.1: `parse-json` and `json-doc` (with the `duplicates`, `escape` and `fallback` options; `liberal` accepts only standard JSON), `json-to-xml` (`validate` is not supported and fails with `FOJS0004`) and `xml-to-json`.

- [#114](https://github.com/thomasfosterau/effect-xml/pull/114) [`425ffcb`](https://github.com/thomasfosterau/effect-xml/commit/425ffcb065abb799b118ebb883d9c9f7a6e6391d) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` implements the numeric functions of Functions and Operators 3.1 (`abs`, `ceiling`, `floor`, `round` and `round-half-to-even` with a precision, each keeping the input's primitive numeric type), the aggregates `sum`, `avg`, `min` and `max` (numeric promotion, durations, `NaN`, collations for strings), the `math:` functions (`pi`, `exp`, `exp10`, `log`, `log10`, `pow`, `sqrt`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`), and `random-number-generator`, a deterministic generator per seed with `number`, `next` and `permute`.

- [#120](https://github.com/thomasfosterau/effect-xml/pull/120) [`31c34f4`](https://github.com/thomasfosterau/effect-xml/commit/31c34f447d58752953633eeecebe498014fa7ec7) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery and XPath: `fn:parse-xml` and `fn:parse-xml-fragment` (through `Xml.parse`; `FODC0006` for text that is not well-formed), `fn:serialize` (the `xml`, `xhtml`, `html`, `text`, `json` and `adaptive` methods, with parameters from an options map or an `output:serialization-parameters` element; `indent`, `omit-xml-declaration`, `standalone`, `version`, `item-separator`, `use-character-maps`, `allow-duplicate-names` and `json-node-output-method` take effect, the other parameters are checked and ignored), `fn:unparsed-text-lines`, `fn:uri-collection`, `fn:id` / `fn:element-with-id` (over `xml:id`) and `fn:idref`, and `fn:environment-variable` / `fn:available-environment-variables` over the new `environment` evaluate option (empty by default; the process environment is never read). `fn:unparsed-text` now fails with `FOUT1190` for an unknown encoding name and for text with characters XML does not allow.

- [#115](https://github.com/thomasfosterau/effect-xml/pull/115) [`1934dda`](https://github.com/thomasfosterau/effect-xml/commit/1934dda694e45031a3f8fe96a31ff1ff39172c6d) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` implements more of Functions and Operators 3.1: the sequence functions `index-of`, `distinct-values`, `insert-before`, `remove`, `unordered`, `sort`, `trace` and `deep-equal` with a collation; the node functions `has-children`, `innermost`, `outermost`, `path`, `generate-id`, `nilled`, `base-uri`, `document-uri` and `lang`; `resolve-QName`, `prefix-from-QName`, `local-name-from-QName`, `namespace-uri-from-QName`, `in-scope-prefixes`, `namespace-uri-for-prefix`, `resolve-uri` and `implicit-timezone`; the higher-order functions `function-lookup`, `function-name`, `for-each`, `filter`, `fold-left`, `fold-right`, `for-each-pair` and `apply`; and every remaining `map:` and `array:` function. `XdmNode.identity` is a new string that identifies a node, as `generate-id` returns it. Integer arithmetic is faster.

- [#113](https://github.com/thomasfosterau/effect-xml/pull/113) [`064ee81`](https://github.com/thomasfosterau/effect-xml/commit/064ee81b9e65e1d555a3472a411462f4da778237) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` implements the string functions of Functions and Operators 3.1: `codepoints-to-string`, `string-to-codepoints`, `compare`, `codepoint-equal`, `substring`, `normalize-space`, `normalize-unicode`, `upper-case`, `lower-case`, `translate`, `contains`, `starts-with`, `ends-with`, `substring-before`, `substring-after`, `contains-token`, `collation-key`, `default-collation`, `encode-for-uri`, `iri-to-uri` and `escape-html-uri`, with the codepoint and HTML ASCII case-insensitive collations (other collations fail with `FOCH0002`); and the regular-expression functions `matches`, `replace`, `tokenize` and `analyze-string`, with XPath's regular expressions (anchors, capturing and non-capturing groups, back-references, reluctant quantifiers) and the `s`, `m`, `i`, `x` and `q` flags.

- [#106](https://github.com/thomasfosterau/effect-xml/pull/106) [`38eaf1c`](https://github.com/thomasfosterau/effect-xml/commit/38eaf1cf7354de810cbe86860727b8faaa3ed17b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery library modules: `import module` loads modules from the new `CompileOptions.modules` (sources by target namespace, so compiling checks imported names and keeps `%private` functions and variables private), or, for a query compiled without them, through the `Resolver`'s new optional `module` method when it is evaluated. Modules may import each other in cycles. Imports report `XQST0059` for a namespace with no module, `XQST0034` / `XQST0049` when an imported function or variable clashes with a declaration, and the library module's own errors (`XQST0048`, `XQST0088`, …). A compiled `Query` now carries its `libraries`, `unresolvedImports` and `options`, and `XQuery.ModuleSource` describes a module's text and location.

- [#92](https://github.com/thomasfosterau/effect-xml/pull/92) [`60de8cf`](https://github.com/thomasfosterau/effect-xml/commit/60de8cfb2936a031c17d00608c4c526e4a3a4fba) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Add `XQuery.compile` and `XQuery.XPath.compile`, the XQuery 3.1 / XPath 3.1 compiler front end: the whole grammar of Appendix A (the prolog, FLWOR with windows, `group by`, `order by` and `count`, direct, computed and string constructors, `switch`, `typeswitch`, `try` / `catch`, `validate`, extension expressions, maps, arrays, lookups, arrows and inline functions), with its lexical rules (nested comments, reserved function names, `Q{uri}local` names, entity and character references) and grammar notes, to a tagged syntax tree with offsets. Compiling builds the static context (predeclared and host namespaces, default namespaces, variables, function signatures, base URI, boundary-space, construction, ordering and the other prolog settings) and reports the first static error as an `XQueryError` at its offset: `XPST0003`, `XPST0008`, `XPST0017`, `XPST0051`, `XPST0080`, `XPST0081`, and the prolog's and constructors' `XQST` errors.

- [#126](https://github.com/thomasfosterau/effect-xml/pull/126) [`d502b1c`](https://github.com/thomasfosterau/effect-xml/commit/d502b1c18b1aaf39a54c7a1fa6dc3c60ac88d075) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery streaming: `XQuery.stream(query, options?)` evaluates a query over a stream of SAX events, building each subtree its path selects when the subtree ends and running the rest of the query on it, so results stream out in document order (equal to `XQuery.evaluate` over the parsed document) in memory bounded by the largest match. `XQuery.compileStream` checks and compiles a query once for any number of streams. The streamable subset is a selection of `child`, `descendant`, `self` and `descendant-or-self` steps with element tests, whose predicates read attributes, names and positions among the siblings seen so far, followed by `/` steps, content predicates and `!` expressions that stay within each match; a query outside it fails with an `XQueryError` whose code is `XQuery.NotStreamableCode` (`NotStreamable` in `XQuery.ImplementationNamespace`). `Sax.select` and `Xsd.select` now go through the same analysis, with the same behaviour as before (they also accept predicates such as `count(@*) > 1` over the element's attributes).

- [#47](https://github.com/thomasfosterau/effect-xml/pull/47) [`d7e9aa5`](https://github.com/thomasfosterau/effect-xml/commit/d7e9aa59cc74b6f50100951f85fe927998d32c87) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xsd.generate` now writes a typed stream for every child element of a root that can occur more than once, grouped under the root's parser and named after the property the child fills: `Order.order.streams.line` streams each `<line>` of an `<order>` as an `Order.Line`. `Xsd.parser<A, S>(model, element, streams?)` takes the children to stream (property → expanded name), and `Xsd.Parser` gains `streams` (`Xsd.Streams<S>`).

- [#27](https://github.com/thomasfosterau/effect-xml/pull/27) [`ebea983`](https://github.com/thomasfosterau/effect-xml/commit/ebea98356828368296b6a067bfedf035a0c8fd11) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Add XML Schema support (`@thomasfosterau/effect-xml/Xsd`): compile an XSD 1.0 schema (with its includes and imports) into a serializable `Model`, validate documents against it as they stream, failing at the first violation with a typed `XsdValidationError` (rule, path and position), and get typed values back (`Xsd.parse`, `parseStream`, `parseBytes`, `decode`, `validate`, `parser`). `Xsd.generate` writes a TypeScript module from a schema: an interface or alias per type, the compiled model, and a typed parser per global element.

- [#43](https://github.com/thomasfosterau/effect-xml/pull/43) [`ca37b83`](https://github.com/thomasfosterau/effect-xml/commit/ca37b83dfc3e1359d11297a479423113abfd9a43) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xsd.select(model, path, options?)` validates a stream of SAX events against a schema and streams out the typed value of each element matching a streamable path as soon as it ends, instead of building it into the document's value; a generated or hand-made `Xsd.parser` gains a typed `stream<B>(path, options?)`. The whole document is still validated and the stream fails at the first violation; a streamed child's parent array stays empty, and elements inside an identity-constraint scope are emitted when the scope closes.

### Patch Changes

- [#147](https://github.com/thomasfosterau/effect-xml/pull/147) [`21b6026`](https://github.com/thomasfosterau/effect-xml/commit/21b60261fe303c6739b7d983e24350602430bef4) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The `effect` peer range is now `^4.0.0` (was `^4.0.5`), per the peer-range policy: no dependency needs more (`@thomasfosterau/effect-parse` peers on `effect ^4.0.0`), and the package's checks, tests and examples pass against effect 4.0.0. Only the range widens; no code changes.

- [#64](https://github.com/thomasfosterau/effect-xml/pull/64) [`a1025b1`](https://github.com/thomasfosterau/effect-xml/commit/a1025b19a5c187b397a340b875f933c2a6cca721) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Document what `Writer.events` yields (`@yields`) in its doc comment, and look up the XML Schema reader's and validator's fixed name tables (unsupported schema components, facet names, `xsi:` attributes, Unicode categories, blocked derivations) and `isSaxError`'s tag list as keyed sets instead of scanning arrays. No behaviour change.

- [#59](https://github.com/thomasfosterau/effect-xml/pull/59) [`aeea6f4`](https://github.com/thomasfosterau/effect-xml/commit/aeea6f48f0f694a6f6a3292755bb23eaf8d2f03c) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Byte input (`Sax.tokenizeBytes`, `Xml.parseBytes`, `Encoding.decode` / `decodeBytes`) is much faster for large first chunks: XML encoding detection now reads only as much of the input as the XML declaration needs, instead of converting the whole first chunk to text before decoding it (decoding a 2 MB document drops from about 300 ms to under 10 ms, making `Sax.tokenizeBytes` as fast as `Sax.tokenizeString`). Detection results are unchanged.

- [#98](https://github.com/thomasfosterau/effect-xml/pull/98) [`5d96c32`](https://github.com/thomasfosterau/effect-xml/commit/5d96c3290e9636208a28ad44aa7cb5e00da98644) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Faster parsing of small documents from bytes and with `dtd: "internal"`. `dtd: "internal"` no longer builds and compiles its token grammars afresh for every document (and every entity expansion): they are built once and shared, so parsing a small document with it is about ten times as fast. `Xml.parseBytes` and `Xsd.parseBytes` decode their byte array up front instead of through a decoding stream, and encoding sniffing reads only as far as the XML declaration needs rather than the first 4 KB, which together make `Xml.parseBytes` and `Sax.tokenizeBytes` about 1.4–1.6 times as fast on small documents. Output is unchanged.

- [#58](https://github.com/thomasfosterau/effect-xml/pull/58) [`48d8d21`](https://github.com/thomasfosterau/effect-xml/commit/48d8d21967b621224e18246e816043079173a964) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - The SAX stream (`Sax.tokenize`, `Sax.tokenizeString`, `Sax.tokenizeBytes`, and everything built on them) is faster and uses far less memory on large chunks. Events are now read lazily as the stream is pulled and emitted in chunks of at most 1024, instead of all the events of an input chunk being built up front (a whole document, for `tokenizeString`); line and column numbers no longer re-scan the text of every token; and each lexer event is passed on as the SAX event rather than copied into a new one. The events, their spans and the errors are unchanged; only how events are grouped into stream chunks differs.

- [#108](https://github.com/thomasfosterau/effect-xml/pull/108) [`47013f7`](https://github.com/thomasfosterau/effect-xml/commit/47013f7667e33ca1167266b07453b280c9b7f73f) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Html.parseDocument` honours the WHATWG tokenizer's force-quirks flag: a DOCTYPE with no name, a bogus one (`<!DOCTYPE html bogus>`), a missing or unterminated identifier, or one cut short by the end of input now puts the document in quirks mode, as browsers do. `SaxEvent.Doctype` carries the flag as `forceQuirks` (always `false` in XML mode).

- [#108](https://github.com/thomasfosterau/effect-xml/pull/108) [`59c0e66`](https://github.com/thomasfosterau/effect-xml/commit/59c0e66accd663f78722ef9a91f98867277bc8e3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Html.parseDocument` is linear in nesting depth: tree construction counts the open elements by name, so a scope check for a name with no open element (a block start tag asking whether a `p` is in button scope) no longer walks the whole stack. 40,000 nested `<div>`s parse in about 60 ms instead of 7 s.

- [#93](https://github.com/thomasfosterau/effect-xml/pull/93) [`31d7946`](https://github.com/thomasfosterau/effect-xml/commit/31d79464edd3c5f2027b0d30a1d731fff7efca13) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Document that `Html.serialize` and `Html.serializeFragment` follow the WHATWG serialization algorithm for `<pre>`, `<textarea>` and `<listing>`: no extra newline is written at their start, so text that really begins with a newline loses it when the output is parsed again (whatwg/html#944). Behaviour is unchanged.

- [#65](https://github.com/thomasfosterau/effect-xml/pull/65) [`6fe8e22`](https://github.com/thomasfosterau/effect-xml/commit/6fe8e2282a33c44613f926a0702775d75b80d848) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Html.parseDocument` (and `parseDocumentFragment` / `parseDocumentBytes`) and `Html.parseFragment` are faster: about 1.7 and 1.3 times as fast on the bundled benchmark. Tree construction dispatches each token with a `switch`, tests tag categories with one flag lookup per name instead of a table lookup per test, walks the stack of open elements without allocating, feeds the lexer's events to the builder without building a SAX event for each, and shares one `QName` per distinct name. Output is unchanged.

- [#60](https://github.com/thomasfosterau/effect-xml/pull/60) [`36aa6ff`](https://github.com/thomasfosterau/effect-xml/commit/36aa6ff821909552185c6d75977e1e3efe02daf3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Lexing is faster: the token grammars build start tags, attributes and spanned tokens directly instead of through intermediate tuples and span objects, and ASCII element and attribute names are validated with a plain character class before the full Unicode `Name` production. Tokens, spans and errors are unchanged.

- [#23](https://github.com/thomasfosterau/effect-xml/pull/23) [`c8a59b5`](https://github.com/thomasfosterau/effect-xml/commit/c8a59b551e64fb69aafc272431727d9cd15978e6) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Tokenize faster: the lexer's markup, attribute-value and entity choices are built once, as records of cases, instead of building parsers on every tag and reference. Events, spans and errors are unchanged.

- [#24](https://github.com/thomasfosterau/effect-xml/pull/24) [`2683423`](https://github.com/thomasfosterau/effect-xml/commit/26834238d0eac7743a31d85f10b888737237ee21) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Publish as `@thomasfosterau/effect-xml` (formerly `effect-sax`, never released under that name). Import from `@thomasfosterau/effect-xml`, `@thomasfosterau/effect-xml/Sax`, `@thomasfosterau/effect-xml/Xml` and `@thomasfosterau/effect-xml/Html`.

- [#86](https://github.com/thomasfosterau/effect-xml/pull/86) [`361b55b`](https://github.com/thomasfosterau/effect-xml/commit/361b55b0b4bb0dffd23660472abd883184e1afe0) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Sax.select` and `Xsd.select` match path steps against the elements outside a selected subtree without allocating: a name test reads the element's name directly (its node is built only for a step with predicates), and the steps an element matched are no longer kept in hash sets. A path that rarely or never matches (`//x:nope`) is about 5–8% faster.

- [#134](https://github.com/thomasfosterau/effect-xml/pull/134) [`7516039`](https://github.com/thomasfosterau/effect-xml/commit/7516039ea4327d0104408c72c60652ee9321bfe3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Make event spans cheaper to build: a span sets one field for its two ends, made together on first read, instead of one per end. Strict SAX with positions is 2–10% faster.

- [#55](https://github.com/thomasfosterau/effect-xml/pull/55) [`72e2cab`](https://github.com/thomasfosterau/effect-xml/commit/72e2cab1026c237b5c087d879216e7a87a7d1bb6) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Build DOM nodes faster. `Xml.parse`, `Sax.select`, `Html.parseDocument` and `Html.parseFragment` no longer re-run each node class's Schema constructor on values they have just produced themselves; skipping it makes them roughly 1.7 to 2.9 times as fast. The XSD validator does the same for the elements it keeps for identity constraints and `select`. The trees are unchanged: the same classes, fields, equality, hashing and encodings. Constructing nodes yourself (`new XmlElement(...)`, `Xml.element`, `QName.fromRaw`) still validates its input.

- [#63](https://github.com/thomasfosterau/effect-xml/pull/63) [`163b1d4`](https://github.com/thomasfosterau/effect-xml/commit/163b1d41ced67ea7cba0ff4b7c69a281e117498c) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Select subtrees faster: `Sax.select` consumes the SAX stream a chunk of events at a time, synchronously, instead of building a `Stream` per event. The selected elements, their order and errors are unchanged.

- [#97](https://github.com/thomasfosterau/effect-xml/pull/97) [`debe673`](https://github.com/thomasfosterau/effect-xml/commit/debe673feffec64667e388df793d0fc933749949) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xml.parse`, `Xml.parseStream` and `Sax.select` build DOM nodes faster: the parser now assigns each node's fields directly instead of copying them from an argument object, about 7–10% fewer instructions for `Xml.parse` on a large document.

- [#133](https://github.com/thomasfosterau/effect-xml/pull/133) [`05654d9`](https://github.com/thomasfosterau/effect-xml/commit/05654d9a74b2b5cbe565e50597459ae0637da2ef) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Complete XML documents read faster: `Sax.forEach`, `Xml.parse`, `Xml.parseBytes` and `Xml.parsePlain` drive the tokenizer's scanner over the whole input in one loop, with the lexer's checks and limits, and read with the lexer only from where that loop stops (markup it leaves to the grammars, a check that fails), so events and failures are unchanged. Strict `Sax.forEach` is about 1.25 times as fast; on the benchmark's documents it now reads as fast as saxes and htmlparser2.

- [#121](https://github.com/thomasfosterau/effect-xml/pull/121) [`6d44b59`](https://github.com/thomasfosterau/effect-xml/commit/6d44b59686b059f88b41738b0b5707de0e449b3b) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XML mode now rejects a document type declaration outside the prolog (XML 1.0 §2.8): a `<!DOCTYPE>` inside or after the root element, or a second one, fails `Sax.tokenize`, `Xml.parse` and everything built on them with `InvalidDocumentStructure` instead of being silently accepted and dropped. HTML mode is unchanged.

- [#122](https://github.com/thomasfosterau/effect-xml/pull/122) [`a2b4f10`](https://github.com/thomasfosterau/effect-xml/commit/a2b4f1000cf0026d900fdd4e7ddc586114c97ec3) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xml.parse` now resolves an unprefixed name under `xmlns=""` to no namespace (`QName.namespace` is `null`), not the empty string, as `Sax.select` and the XSD validator already did. Namespace-aware lookups for no-namespace names (XPath and XQuery `//p`, `Xml.Ns`) now find such elements.

- [#124](https://github.com/thomasfosterau/effect-xml/pull/124) [`1b76e8e`](https://github.com/thomasfosterau/effect-xml/commit/1b76e8e4e777c1e15bffc0efe88af07815c7d2d8) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Faster XML tokenizing and DOM building. In XML mode (without `dtd: "internal"`) the lexer reads text, start and end tags, comments, CDATA sections and processing instructions with a hand-written scanner, names with non-ASCII characters included; anything else (DOCTYPEs, the XML declaration, unusual references) and every error goes to the token grammars, which stay the specification, so every event, span and error is unchanged. `Xml.parse` and `Xml.parseBytes` build the tree in one synchronous pass without positions, and rerun with positions only to report a failure. Positions are cheaper on input with many lines. Measured over the built package in Node 22 on an 8 MB spreadsheet worksheet, the SAX stream is about 2.4 times as fast (~645 → ~265 ms) and `Xml.parse` about 3.9 times (~1420 → ~370 ms); on a document with Japanese element and attribute names, about 2.5 and 3.3 times.

- [#85](https://github.com/thomasfosterau/effect-xml/pull/85) [`48898f1`](https://github.com/thomasfosterau/effect-xml/commit/48898f1fa0c488fc004e067909f852a7698444d4) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xml.parse`, `Xml.parseStream` and `Sax.select` allocate less per element: an open element's node is built once, when it closes, and a start tag's attributes are checked for repeats without a hash set unless it has more than eight. `Xml.parse` is about 5–10% faster.

- [#62](https://github.com/thomasfosterau/effect-xml/pull/62) [`71b2631`](https://github.com/thomasfosterau/effect-xml/commit/71b2631b95533a4a47691d18aa46406bc11d88af) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Build documents and select subtrees faster: `Xml.parse` (and the stream and byte variants) and `Sax.select` split each raw element and attribute name once and share one `QName` per raw name and namespace, instead of building a new one (often two) for every element and attribute. Trees, names, equality and errors are unchanged.

- [#117](https://github.com/thomasfosterau/effect-xml/pull/117) [`16a61e0`](https://github.com/thomasfosterau/effect-xml/commit/16a61e0e6203ef5db66c164d3e1a39d07afd9940) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `XQuery.evaluate` coerces a map or array passed where a function type is expected (XPath 3.1 §3.1.5.3) instead of raising `err:XPTY0004`: one that already stands for the type stays a map or array, and one that does not (`filter((4, 5, 6), [1, 2, 3, true(), false(), true()])`) is wrapped in a function item that converts its arguments and checks its result.

- [#123](https://github.com/thomasfosterau/effect-xml/pull/123) [`ecef700`](https://github.com/thomasfosterau/effect-xml/commit/ecef7001bc600e5d4578addea2ac4f2883bec3ad) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - XQuery / XPath: partially applying a function, as in `substring(?, 1)` or `$f(?, 1)`, now makes an anonymous function item (XPath 3.1 §3.1.5.2), so `fn:function-name` of it is the empty sequence instead of the original function's name.

- [#42](https://github.com/thomasfosterau/effect-xml/pull/42) [`47791cc`](https://github.com/thomasfosterau/effect-xml/commit/47791cc52f8ad0585ddf940f5fa59a3be51ddbe9) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - `Xsd`: `unique`, `key` and `keyref` fields now compare as typed values in their value spaces (XSD 1.0 §3.11.4) instead of whitespace-collapsed strings. A `decimal` `1.0` and `1` are the same value, an `int` `01` matches a key `1`, and a `string` `1` differs from an `int` `1`. Lists compare item by item and a union value by the member type that accepts it; a field with no simple type (wildcard-matched or nilled) still compares by its collapsed string.

- [#100](https://github.com/thomasfosterau/effect-xml/pull/100) [`f64203a`](https://github.com/thomasfosterau/effect-xml/commit/f64203a4d4c720e84d9ce4c251741c7ee0ddb99a) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Faster XML Schema validation: `Xsd.validate`, `Xsd.parse`, `Xsd.select` and the parsers `Xsd.generate` writes check each start tag, its attributes and its end tag with far fewer allocations, resolve each repeated element and attribute name once, and decode an attribute's default once per document rather than once per element.

- [#101](https://github.com/thomasfosterau/effect-xml/pull/101) [`097dfe4`](https://github.com/thomasfosterau/effect-xml/commit/097dfe470b0e33e802dfc70d2debe428fe2fde26) Thanks [@thomasfosterau](https://github.com/thomasfosterau)! - Faster XML Schema value checks: whitespace normalization skips values that are already normalized, a restricted type tests only the facets it has, integers that fit a `number` and plain decimals are decoded without rewriting, and ASCII names (`NCName`, `ID`, `QName`, ...) are recognized without running the full name grammar.
