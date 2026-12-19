# Merge queue

**Protected-branch landing is disabled**, including manual approvals and standing grants.
A destination lease cannot ensure that the candidate still exists at the reviewed commit
when the remote updates the base. Checking the source before pushing leaves a race.

Use the repository host's protected pull request workflow for human review, required
checks and merging. Verify the exact candidate and base there. Vespiary job success,
review text, signatures and check output do not grant permission to land.

The daemon has no queue processor, decision endpoint or integration worker. It neither
creates integration jobs nor leases jobs marked as created by `merge-queue`. Legacy fix
jobs requested manually under a user's identity can still run as ordinary jobs. Review
and cancel any unwanted queued fixes before restarting. The daemon ignores
stored grants and entries. There is no baseline exemption, CI shortcut or speculative
landing. The dashboard offers no landing actions. CLI and MCP controls are unavailable.

When upgrading, stop old daemons and drain active integration jobs on every node first.
Review outstanding branches on the host. Existing records remain in storage, so running
an older build could reactivate old grants. Queue settings and legacy Land overrides are
read-only. Their configured bases remain [protected from job pushes](security.md#job-pushes-and-experimental-land).
