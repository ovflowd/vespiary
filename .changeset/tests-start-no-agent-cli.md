---
"vespiary": patch
---

Running the tests no longer starts the agent CLIs installed on your machine. Where a test would find
one, a stand-in comes first on its `PATH` and reports that it does not run.
