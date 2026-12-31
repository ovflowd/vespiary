---
"vespiary": patch
---

A clean-up of follow-ups now needs your approval when it deletes or moves a test file, leaves fewer
tests in one, or skips one, so no standing or automatic approval lands it. This also holds, together
with the rule for protected files, for every clean-up the orchestrator queues, also one you asked it
for. A bug that the orchestrator files from a message now keeps who sent it: they count as a
contributor of the fix, and the orchestrator does not approve it if they may not approve landings.
