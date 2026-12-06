---
"@thomasfosterau/effect-xml": patch
---

`XQuery.stream` and `Sax.select` match each start tag with less work: namespace scopes are shared until an element declares one, attributes resolve in one loop, and events dispatch with a `switch`. `XQuery.stream` on the benchmark's rows query is about 20% faster.
