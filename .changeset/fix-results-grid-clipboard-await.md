---
'@mj-forge/renderer': patch
---

Await `navigator.clipboard.writeText()` with try/catch error handling across all clipboard operations in `ResultsGridComponent` so failures display an error notification instead of a false success toast.
