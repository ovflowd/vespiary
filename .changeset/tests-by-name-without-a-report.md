---
"vespiary": minor
---

**Checks** in a project now names the tests that failed or took over 30 seconds also for a check without a test reader, if it runs Node's own test runner with the default `spec` reporter. A test that usually takes that long gets the label **Slow**. There is nothing to set, and no result changes: the exit code and the output of a check decide as before. Vespiary says nothing about a run whose output does not add up, for example if the check prints something after its tests. The names are for people: tokens without a person do not get them. Update the nodes to get them, in any order. An older node sends none, and an older primary is sent none. While a cluster still has members of an older version, those can show the names to agents too, and call such a test **Breaks often**.
