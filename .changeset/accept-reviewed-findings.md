---
"vespiary": patch
---

Accepting review findings with an owner passkey now files follow-ups and queues the exact
reviewed commit for checks. The request explains when the queue cannot take it. Update the
primary first. For earlier dashboard acceptances, run `vespiary merge-queue add <job-id>`.
CLI acceptance now needs a fresh owner session with `--url` and `--session`.
