---
"vespiary": patch
---

Build the key masker's source-offset map only when normalized text contains
a key. This reduces allocation while scanning logs with repeated line breaks.
