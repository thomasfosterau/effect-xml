---
"@thomasfosterau/effect-xml": patch
---

The public entry points open a tracing span named after themselves (`Xml.parse`, `Html.parseDocument`, `Sax.tokenize`, `Xsd.compile`, `Xsd.validate`, `XQuery.evaluate`, `XQuery.stream` and the rest), so a trace shows which document or query failed.
