---
"@thomasfosterau/effect-xml": patch
---

XSD `pattern` facets match in time linear in the value. They ran on the platform's backtracking `RegExp`, so a short crafted value could take exponential time against a pattern with nested quantifiers. A pattern too long for `RegExp` now compiles instead of crashing `Xsd.compile`.
