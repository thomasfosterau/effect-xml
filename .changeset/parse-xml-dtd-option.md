---
"@thomasfosterau/effect-xml": minor
---

`fn:parse-xml` ignores the text's internal DTD subset by default, like every other parser here. Pass `dtd: "internal"` to `XQuery.evaluate` or `XQuery.stream` to expand its entities and apply its attribute defaults.
