---
"@thomasfosterau/effect-xml": patch
---

`XQuery.stream` makes the copies of a match's ancestors only when something reads above the match (its `parent`, `fn:lang`, in-scope namespaces, serialization and the like), which makes streaming a path that returns nodes 15–25% faster.
