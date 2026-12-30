---
"vespiary": patch
---

Reject malformed current CI settings during bootstrap and config import so a
failed restore cannot silently enable CI observation or drop workflow filters.
