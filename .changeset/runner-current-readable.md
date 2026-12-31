---
"vespiary": patch
---

Keep the runner cache's `current` file readable by GitHub slots after a runner download. The daemon's `UMask=0077` left it owner-only, so every new runner version took all slots of the node out of service until someone changed the mode by hand.
