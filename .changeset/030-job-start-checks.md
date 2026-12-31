---
"vespiary": patch
---

A node on which jobs cannot start now says so. `vespiary doctor` has the running daemon try what a
job needs, as the agent user: read a launch file, write the job folder, run the review sandbox and
find the agent CLIs. It also reports hook paths that Claude jobs would refuse. A job whose process
ends at once carries the line that ended it. After three jobs in a row could not start, the node
stops leasing, raises an alert, and leases again once its check passes. Jobs that the node's setup
stopped keep their attempts.
