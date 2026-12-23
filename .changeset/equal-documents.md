---
"@thomasfosterau/effect-xml": patch
---

`Equal.equals` and `Hash.hash` on parsed XML and HTML documents and elements take time proportional to their size, at any depth. The time used to double with each level of nesting: comparing two HTML documents with 18 nested tags took 28 seconds. Documents with no root element can now be compared too, instead of throwing `MissingRootElement`.
