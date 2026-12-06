---
"@thomasfosterau/effect-xml": minor
---

`XQuery.atomicType` takes the namespace as a string, `""` for no namespace (as in the rest of XDM), instead of `string | null`. Migrate `XQuery.atomicType(null, local)` to `XQuery.atomicType("", local)`.
