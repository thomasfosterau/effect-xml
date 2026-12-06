---
"@thomasfosterau/effect-xml": minor
---

`Xsd.SchemaResolver` is a service `Xsd.compile` fetches included and imported schema documents through when it is given no `resolve` function, with `SchemaResolver.layer(resolve)` and `SchemaResolver.layerStatic(documents)`; the `resolve` option still works, and wins. `XQuery.Resolver` gains `Resolver.layer(resolver)` and `Resolver.layerStatic(resources)`.
