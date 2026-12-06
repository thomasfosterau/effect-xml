---
"@thomasfosterau/effect-xml": minor
---

`Sax.named` and `Sax.getAttribute` are dual: `Sax.named(events, "row")` works alongside `events.pipe(Sax.named("row"))`, and `Sax.getAttribute("r")` works in a pipe alongside `Sax.getAttribute(start, "r")`. Existing calls are unchanged.
