---
"@thomasfosterau/effect-xml": patch
---

`Xsd.compile` fetches the schema documents one level of includes and imports refers to up to 8 at a time, rather than one by one. The model, and which failure is reported when several fail, are the same as before.
