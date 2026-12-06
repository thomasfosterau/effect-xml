---
"@thomasfosterau/effect-xml": patch
---

`Xsd.compile` fails with an `XsdSchemaError` when a `schemaLocation` can't be resolved against its document's location (a relative reference under a `urn:` location, say), instead of dying with a `TypeError: Invalid URL`.
