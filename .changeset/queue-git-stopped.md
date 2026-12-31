---
"vespiary": patch
---

When Git is stopped while the merge queue compares finished work with the target branch, for example
because it takes too long, the queue now looks again. Before, it could withdraw work that was on the
target already as "Source branch deleted". After three tries it goes on without an answer.
