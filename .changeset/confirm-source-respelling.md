---
"vespiary": patch
---

Changing a project's source, also to write the same repository differently, such as with or without
`.git`, now needs an owner's passkey while its merge queue holds work that has not landed, as the
queue starts empty under the new source. Tokens and the CLI are refused.
