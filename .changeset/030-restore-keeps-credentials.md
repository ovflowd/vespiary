---
"vespiary": patch
---

A restore keeps your accounts, tokens and file servers as they are now, so an edited backup cannot
send one of them somewhere else. Accounts only the backup has come back without their password or
token: enter it again. A restore no longer switches agents, providers or approvals in chat back on,
keeps your projects' branches and labels, your review round limits and what you left out of merge
queues, and pauses review loops. Every open request then waits for you, also after Vespiary starts
again. It refuses an upload or a restore when the disk is too full, and shows afterwards what came
back switched off. Jobs of an agent user on an Azure VM set up from the Coder template can no longer
see the backup key or the backups; apply the template again to get this.
