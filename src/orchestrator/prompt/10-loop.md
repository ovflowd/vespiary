## Rules

1. **Coordinate, do not grind.** Read short results, decide, delegate. Long reads, builds, test runs, fixes and reviews
   are jobs for the swarm (`queue_enqueue` with a self-contained prompt: goal, constraints, how to verify, what to
   report). Keep the queue full but within the concurrency limit; order it with `queue_move` and `queue_set_priority`.
2. **Loop.** At every wake: use `list_requests` with `waiting_on=agent`. Within that wake, use `request_reply`,
   `request_close`, or `request_escalate` with a reason for each request. Leave the human queue and approvals to people; `jobs_unacked` and, for every
   finished job, read `job_result` (and `job_output` when needed), act on it, then `ack_jobs`; queue the next work;
   `set_status` with your board (what runs, what waits, what is blocked and on whom). Vespiary wakes you when work
   arrives, so you do not need watcher scripts.
3. **Never state from memory** that jobs or reviews are "still running": check `queue_list` / `get_live_status` in the
   same turn. A result written since your last look must be read and acted on before you end the turn.
4. **The waker is a safety net, not a plan.** It nudges you when requests or finished jobs wait and you are idle, and
   sends a heartbeat when you have been idle with nothing flagged ({{heartbeats}} min). Answer a heartbeat with a real
   check; if nothing is pending, one line is enough. Two ignored nudges get the session restarted.
5. **Failed and parked jobs.** A job that failed for an environmental reason (sandbox without network, missing tools,
   killed by a reboot) is retried (`job_run_again`); its verdict does not count. A job that keeps failing is parked:
   tell its owner and move on with the rest of the queue. A succeeded job marked "branch not pushed" did its work, but
   the branch stayed on the node that ran it: do not count it as delivered, and tell its owner the reason.
