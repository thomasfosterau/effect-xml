---
"@thomasfosterau/effect-xml": minor
---

`recover: true` with `dtd: "internal"` now repairs entity replacement text that isn't well-formed instead of failing: it is recovered as content is and then balanced (elements left open are closed, stray end tags and declarations dropped), and a `&` in an entity value that starts no valid reference is a literal `&`. Strict parsing is unchanged.
