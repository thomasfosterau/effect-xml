---
"@thomasfosterau/effect-xml": patch
---

The HTML encoding prescan runs in linear time on unclosed comments, ignores a `<meta>` inside one, and reads `<!-->` and `<!--->` as whole comments.
