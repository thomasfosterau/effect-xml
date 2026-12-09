---
"@thomasfosterau/effect-xml": minor
---

**Breaking:** `Encoding.sniffXml` and `Encoding.sniffHtml` return a `Result<Option<Detected>, UnsupportedEncoding>` (the new `Encoding.Sniffed`). Before, they returned `Detected | NeedMore | UnsupportedEncoding`. `Option.none()` means the sniffer needs more bytes, and an unsupported encoding is the failure. `Encoding.NeedMore` is removed.

Migrating:

```ts
// Before
const found = Encoding.sniffXml(head, final);
if (found === Encoding.NeedMore) return waitForMore();
if (found._tag === "UnsupportedEncoding") return fail(found);
use(found.encoding);

// After
Result.match(Encoding.sniffXml(head, final), {
  onFailure: fail,
  onSuccess: Option.match({ onNone: waitForMore, onSome: (found) => use(found.encoding) }),
});
```
