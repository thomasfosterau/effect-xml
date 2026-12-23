---
"@thomasfosterau/effect-xml": minor
---

- XML with the default `dtd: "ignore"` now fails with `MalformedDeclaration` when the DOCTYPE's internal subset is not well-formed, as XML 1.0 §5.1 requires. It was read past unchecked. `recover` and `strict: false` still skip the check.
- With `dtd: "internal"`, each use of an `<!ATTLIST>` default counts the entity text in it against `maxEntityExpansion`. It was counted once, however many elements took the default.
- With `dtd: "internal"`, elements that come from an entity's replacement text take their `<!ATTLIST>` defaults and types too.
- `Html.parseDocumentStream` and `Html.parseDocumentBytesStream` build the same document as `Html.parseDocument`: `<title>`, `<style>` or `<textarea>` inside SVG and MathML is an ordinary element. The new `Html.buildDocumentStream` is the same driver without the span.
- `fn:parse-json` and `fn:json-to-xml` treat a duplicate `"__proto__"` key like any other duplicate.
- `fn:parse-xml` and `fn:parse-xml-fragment` parse in place instead of evaluating the query again for each text, so a query over many texts takes linear time. They also work in a function item called outside an evaluation, and in the selection predicates of `XQuery.stream`.
