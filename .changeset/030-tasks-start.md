---
"vespiary": patch
---

**Start** shows the title and text of a task, and for a task from an issue the issue's, and queues
its job as you saw it; a script passes `vespiary tasks start <id> --revision <n>`. The task then
shows how far its work is, up to **Done** once it landed, and says why when it needs you. Start is
refused, with the reason, where nothing would land the work. The orchestrator approves a landing of
such a job only when whoever started the task, and everybody who wrote it, may approve landings.
