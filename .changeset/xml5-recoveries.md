---
"@thomasfosterau/effect-xml": minor
---

`recover: true` in XML now covers more of XML5's recoveries. `</>` closes the current element: `Sax` emits an `EndElement` named after the innermost open element. A comment may contain `--`, as in HTML. Markup the input ends inside of is recovered: a start or end tag is dropped, and a comment, CDATA section or processing instruction keeps what it has. A DOCTYPE XML can't read, such as `<!doctype html>`, is read as HTML reads it, and `<?` without a `Name` target is a bogus comment. A strict parse is unchanged.
