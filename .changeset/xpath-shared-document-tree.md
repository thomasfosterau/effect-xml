---
"@thomasfosterau/effect-xml": patch
---

Evaluating XPath from many cursors of one document is no longer quadratic: the tree over a document is built once and kept with it. `generate-id()` is now stable across evaluations.
