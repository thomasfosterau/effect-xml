---
"@thomasfosterau/effect-xml": patch
---

HTML fragments now match browsers on four kinds of malformed input. An HTML end tag that matches no open element no longer closes the `svg`/`math` element around it (the standard ignores it). `<hr>` inserts without reconstructing the active formatting elements, so `<p><b>a<hr>b` reads as `<p><b>a</b></p><hr><b>b</b>`. A `<head>` start tag in a body fragment context is ignored like the other stray table-section tags. And the tokenizer drops duplicate attributes on a tag, keeping the first, as the standard requires.
