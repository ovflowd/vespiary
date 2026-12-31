---
"vespiary": patch
---

A test that a run skipped, or never got to, no longer counts as passed in it. It could be called **Known flaky** or **Breaks often** although nobody had seen it pass. Now only a run whose report says that the test passed counts, from the first landing after this update on, so a label can come a few commits later. A job of a satellite also ends when its exit code is larger than PostgreSQL can store, as some on Windows are.
