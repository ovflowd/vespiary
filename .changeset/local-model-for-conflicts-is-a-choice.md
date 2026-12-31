---
"vespiary": minor
---

The merge queue no longer picks an enabled Ollama model for conflict repair by itself. To use a
local model, set **Local model for simple conflicts** (`mergeQueue.localRepairModel`) to
`ollama:<model>` or `mlx:<model>`; it then gets the first attempt. It is off after the update. A
local model writes only while **Review each repair** is off. If a list of repair models should keep
a local model, name it there. Update every cluster member before you set it.
