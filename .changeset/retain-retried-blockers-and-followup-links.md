---
"vespiary": patch
---

Keep the release class of a blocker when a same-head review retry relabels it.
Close the canonical follow-up after an independently verified fix lands, even
when the first report under a new alias has no comparison.
Include the reproduction helper in the dependency graph so review changes
can run affected tests.
