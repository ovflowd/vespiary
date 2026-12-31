---
"vespiary": patch
---

Keep the runner cache's `current` file readable by GitHub slots after a runner download. The daemon's `UMask=0077` left it owner-only, so every new runner version took all slots of the node out of service until someone changed the mode by hand. To repair a node that is in that state, run `sudo vespiary install runners --kind github` again on it with the options of the first install (`--max-slots`, `--docker`, `--memory`, `--cpu`), as it does not remember them.
