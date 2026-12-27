---
"@thomasfosterau/effect-xml": patch
---

HTML: a definition list inside another, as in `<dl><dd><dl><dt>a</dt></dl></dd></dl>`, keeps its nesting. A `<dt>`, `<dd>` or `<li>` start tag closed an open item of the same kind through any element between them that isn't a scope boundary, such as `<dl>`, `<blockquote>` or `<fieldset>`. It now stops at every "special" element except `address`, `div` and `p`, as the HTML standard says.
