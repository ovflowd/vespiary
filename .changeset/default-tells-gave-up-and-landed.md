---
"vespiary": minor
---

Under the default chat preset, you now hear of a job that gave up and of landed work. A job that
failed for good, or is parked after its last attempt or because it cannot run as set up, reaches
the owners at once. Work the merge queue landed joins the daily digest. Without a saved rule, both
go out privately, never to a group. A job that waits for an approval is no longer reported as parked after its last
attempt, and a parked job now says why it is parked.

What changes for existing installations: saved rules stay valid and still win. Without a rule for
`failed` or `info`, the default preset now sends these two. To stop them, set
`messaging.notifications.defaults.failed` or `messaging.notifications.defaults.info` to `never`.
