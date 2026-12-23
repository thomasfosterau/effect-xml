---
"@thomasfosterau/effect-xml": patch
---

An XQuery loop over many resources, such as `for $u in $uris return doc($u)`, collects everything it needs and fetches it together. The query used to run again from the start for each resource, so its cost grew with the square of their number.
