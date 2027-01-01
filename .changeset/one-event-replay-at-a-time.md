---
"vespiary": patch
---

The event stream reads missed events for one of a caller's streams at a time, a page each in turn,
so many reconnects at once no longer slow the daemon.
