---
"@thomasfosterau/effect-xml": patch
---

The HTML tree builders, `Encoding.decode` and `Encoding.decodeBytes` read `Limits.CurrentLimits`. The decoders were unlimited by default and now stop at `maxTotalBytes`; pass `Infinity` for no limit.
