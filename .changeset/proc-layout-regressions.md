---
"vespiary": patch
---

Test review PID and socket isolation under each supported proc layout. Verify that
pre-push hooks can use their own empty proc directory even when the worker refuses
both fresh procfs and the review proc cover.
