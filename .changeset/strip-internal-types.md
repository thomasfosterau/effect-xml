---
"@thomasfosterau/effect-xml": patch
---

The published types no longer declare the library's own helpers (such as `resolveSaxOptions` and `decodeOptions` in `Sax`, and `ByteDecoder` in `Encoding`), which were marked `@internal` and never part of the API.
