---
"vespiary": minor
---

Tasks can be grouped into goals, shown with how far they are, such as "3 of 7 done", and used as a
board filter. Starting a goal shows all its tasks and then works through them: a task starts once the
ones it waits for have landed, a failed one is tried twice and says why, and a goal can be paused and
resumed. Changing the title or text of a running goal pauses it, and a task moved into a started goal
waits for the next resume. `vespiary tasks goals` does the same on the command line. Start, of a task or a goal, now
names each linked issue, and a goal's job may comment on or close one only if its starter saw or
linked it. This adds database migration 123.
In a cluster, update every member that serves the dashboard and keeps the store: an older one shows
no goals, and starts none.
