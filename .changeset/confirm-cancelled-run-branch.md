---
"vespiary": patch
---

Keep queued GitHub Actions runs when their push could have come from a tag. Accept workflow
paths qualified with the displaced branch and retry cancellation on later branch moves after
ambiguous GitHub App token errors.
