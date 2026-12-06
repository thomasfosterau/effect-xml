---
"@thomasfosterau/effect-xml": minor
---

`XmlDocument.rootOption` and `HtmlDocument.documentElementOption` are total forms of `root` and `documentElement`: `Option.none()` for a hand-built document with no element, where the getters throw `MissingRootElement`. Parsed documents always have one, so the getters are unchanged.
