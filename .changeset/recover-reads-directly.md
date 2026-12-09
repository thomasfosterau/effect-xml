---
"@thomasfosterau/effect-xml": patch
---

`recover: true` reads complete input as fast as a strict parse: `Xml.parse` and `Sax.forEach` read it directly up to the first thing that needs repair, rather than always through the lexer. The events and trees are unchanged.
