---
"@thomasfosterau/effect-xml": minor
---

Export the shared modules as namespaces with their own subpaths, like the layers: `XmlError` (`./XmlError`: the tagged errors, `SaxError`, `isSaxError`), `Name` (`./Name`: `QName`, `TagName`, `AttrName`, …) and `Position` (`./Position`: `Position`, `Span`, `origin`, …).

The flat re-exports from the root entry (`import { QName, SaxError } from "@thomasfosterau/effect-xml"`) still work and are deprecated; they will be removed in the next minor release. Migrate with `Name.QName`, `XmlError.SaxError`, `Position.origin` and so on.

One name changes now: at the root entry, `Position` is the namespace, so the position type is `Position.Position` (or `import type { Position } from "@thomasfosterau/effect-xml/Position"`).
