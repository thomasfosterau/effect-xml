---
"@thomasfosterau/effect-xml": minor
---

`XQuery.evaluate` accepts `maxCallDepth` (default 1000) and fails with `err:XPDY0130` when user function calls nest deeper than that, instead of waiting for the JavaScript stack to overflow. Stack overflows from SpiderMonkey (`InternalError: too much recursion`) are now reported as `err:XPDY0130` too.
