---
"@thomasfosterau/effect-xml": minor
---

`Limits.CurrentLimits` is a `Context.Reference` holding the limits every parser runs under, `defaultLimits` unless an application provides others: `Effect.provideService(Limits.CurrentLimits, { ...Limits.defaultLimits, maxDepth: 256 })` sets them once for `Sax`, `Xml`, `Html`, `Xsd` and `XQuery.stream`. A call's own `limits` option still wins, field by field, so existing code behaves as before.
