---
"@thomasfosterau/effect-xml": patch
---

XQuery: a range such as `1 to 100000000` held in a `let` or global variable, or passed to a declared function, is no longer built when only its size, ends, some of its items or its sum are needed, so `let $r := 1 to 100000000 return count($r)` works instead of failing with `err:XPDY0130`. `count($v)`, `$v[$n]` and the like no longer visit every item of `$v`.
