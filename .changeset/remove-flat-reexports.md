---
"@thomasfosterau/effect-xml": minor
---

Breaking: the main entry no longer re-exports the errors, names and positions flat. Import them from the `XmlError`, `Name` and `Position` namespaces or subpaths.

Before:

```ts
import { QName, SaxError, origin } from "@thomasfosterau/effect-xml";
```

After:

```ts
import { Name, Position, XmlError } from "@thomasfosterau/effect-xml";
// or: import { QName } from "@thomasfosterau/effect-xml/Name";

const { QName } = Name;
type SaxError = XmlError.SaxError;
const origin = Position.origin;
```
