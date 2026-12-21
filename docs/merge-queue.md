# Merge queue

Use **Queue → Merge queue** for reviewed Git jobs. Each project and base has a queue. The
leader processes one eligible entry at a time in arrival order within each priority.
The integration and check jobs run on the executor fleet.

## Configure a project

Set a default branch and enable job branch pushes. Configure a signing identity and make
the public key available for verification on the leader. Then enable the queue in
**Settings → Merge queue** or set project overrides with the CLI.

```sh
vespiary projects set demo defaultBranch main
vespiary projects set demo pushBranches on
vespiary merge-queue settings --project demo '{"enabled":true,"baseBranches":["main"],"checks":[["npm","test"]],"allowBaselineFailures":false}'
```

The default check list is empty. Configure dependency installation for read-only check jobs.
Checks are argument arrays run with the setup environment. They execute code from the
repository, so only enable them on trusted projects. Signatures are required by default.
Keep speculative group size at 1, the only supported value in 0.3.0. Configured bases
remain protected from ordinary job pushes even if the queue is off.

## Queue and review

[Review autopilot](review-autopilot.md) submits the latest pushed work with the
review id and exact approved commit. Its read-only reviewer must use the
[final verdict format](review-prompt.md). A new review or a changed branch invalidates
the old decision. Only a successful read-only review with an APPROVED verdict for that
commit qualifies. Owner and triage decisions alone cannot enqueue changes-requested work.
Integration, checks, signatures and landing authorization still apply.
Autopilot requests enrollment on the first base by default. To keep it manual, set
`review.autoQueue` or the project's `mergeQueue.queueReviewedWork` to false, or set
the lane to manual. For work outside autopilot, legacy manual reviews remain supported.

Choose **Add to merge queue** on the job page. Enable automatic enrollment to queue
newly approved work on the first configured base. Agents can use `merge_queue_add` to
add, reorder or remove work in their project. Removal requires confirmation.
Use `merge_queue_list` to see queues. Administrators can use `merge_queue_manage` for
pause, resume, retry and revocation.

```sh
vespiary merge-queue add j_first --base main
vespiary merge-queue add j_second --depends j_first
vespiary merge-queue ls
vespiary merge-queue ls --json
vespiary merge-queue up j_second
vespiary merge-queue pause demo
vespiary merge-queue resume demo
```

The default list shows next up, work in progress and blocked jobs with reasons.
Use `--json` for complete records including history. Filter the dashboard by Waiting,
Landing, Failed or Retired. Retired includes landed, equivalent and removed jobs.
A newer approval in the same parent chain supersedes the previous job and redirects
dependencies to its replacement. The old row links to the replacement.

Dependencies must already be queued and must land first. The executor resolves the
target branch at setup and gives the integration job the exact SHA to verify.
The next integration starts from the tip left by the preceding landing, including
any intervening updates. By default the executor
commits a squash with the source message. It can also replay a linear range or keep
the reviewed head as a merge parent. Check jobs record results for the exact base and
candidate. With baseline failures allowed, a failing check needs the same exit code and
output fingerprint on both commits. Variable output may prevent a match. Inspect both
logs. Set `waitForRequiredCI` for GitHub.com protected status checks.

## Authorize landing

Inspect the two SHAs, review, integration log and check results. Select **Approve Land**
and verify with an owner passkey. The requester cannot approve. The decision covers
only that candidate and base. The CLI, agent tools, chat and bearer tokens cannot grant
approval. To authorize a time window instead, select standing approval in settings,
then grant it in **Approvals → Merge queue**. Only work reviewed during the window
qualifies. Revoke the grant there or with `vespiary merge-queue revoke demo`.
Revoke grants before changing policy. Changes to the remote, branch or verification
policy can select a separate queue.

## How the update works

Database leases serialize the worker and each base. Before sending a write the leader
persists an in-progress marker, verifies the integration and check records, fetches the
named branches, checks ancestry and verifies every incoming signature when required.
It rechecks leadership, review and authorization. The update always names the immutable
candidate SHA. Repointing the integration branch cannot substitute another commit.

- For Git remotes, the leader uses an explicit `--force-with-lease=refs/heads/<base>:<expected>`
  with the verified candidate as source. The remote must still have the expected old SHA
  when it locks the ref. A concurrent update after advertisement also fails that test.
- For GitHub.com HTTPS grants and a single-parent squash, the ref API receives the
  candidate and `force: false` when branch protection prevents force pushes and deletion
  and applies to administrators. Otherwise the leader uses the explicit Git lease. Any
  competing forward change then puts the candidate off the new history. Fast-forward
  alone does not detect a rewind or an intermediate commit in a longer range, so
  multi-commit updates use the explicit Git lease.
- For GitLab.com HTTPS grants the leader checks the branch API and uses the Git lease
  for the write. A merge request's source SHA alone cannot pin the target or guarantee
  the resulting commit ID.

After every update attempt the leader reads the base back. Automatic confirmation
requires that the tip equals the candidate, even when Git reports an error or the reply
is lost. It saves the outcome before cleanup. For a landing it records both commits,
the approver and checks, then tries to remove the integration branch under
`vespiary/` with a lease on its exact tip. Cleanup failures produce warnings.

## Recover a queue

### Failure handling

The queue rejects duplicate source branches and checks the target for the reviewed
commit or equivalent changes. Each pass checks the target tip, including while checks
run or after failure. A clean merge of the reviewed range that leaves the target
tree unchanged counts as `landed-equivalent`, even after squashing or reapplying
commits. The upgrade deduplicates job records and resets saved inspection results.
The history note records the containing tip and releases dependencies.

The leader retires invalid reviews and jobs whose source branch has moved or
disappeared. Approvals expire after `mergeQueue.staleDays` (default 30).
Each retirement has an audit record. Uncertain landings still require reconciliation.

A moved target or checkout mismatch discards the old decision and triggers fresh
integration and checks. The executor uses Git directly without launching an agent
for these rebuilds. Retries back off from five seconds to two minutes while the base
moves. A Git conflict queues one repair job. Only missing or rewritten candidates
count toward `maxRetries` (three by default). After a write attempt, automatic retry
requires an explicit stale Git lease rejection or GitHub non-fast-forward refusal
(HTTP 422) and a read-back different from both the old base and the candidate.

The queue retries GitHub login refresh after one minute and again two minutes
later. Three failed attempts raise one account alert per node. The queue row
shows the attempt, reason and time until retry. For a conflict, policy failure
or exhausted retries, open the job, correct the problem and review the fix or
use `vespiary merge-queue retry j_first`. Landing, removal or replacement
clears the entry alert.

### Uncertain updates

Every other mismatch pauses the queue for that base with **unknown: verify**.
This includes an unchanged tip, a later commit that contains the candidate,
and an unreadable base. The alert gives the observed tip or read error, candidate,
old base and Git exit status or host response when available. An interrupted
landing also pauses the queue. No automatic retry follows. Check the host's ref
history and audit log for the candidate and confirm no write is still in flight.
In **Queue**, choose **Check remote history**. Review the observed tip and the
available outcome, then confirm with a fresh owner passkey. The server checks
the remote again before recording the decision.

- **Mark as landed** (`landed`) confirms an exact match between the protected
  branch tip and the candidate.
- **Mark as landed** (`landed-descendant`) is available only for **unknown: verify**
  when the branch advanced past the candidate. For example, a delayed push may
  have landed before another commit reached the branch. Vespiary fetches the
  protected branch and verifies that both the candidate and the recorded old
  base are ancestors of the observed tip. This preserves later commits and
  prevents the queue from replaying the entry.
- **Requeue** (`not-landed`) verifies that the candidate is absent and requeues the
  work for fresh integration, checks and approval.

If the host is unavailable or contradicts the selected outcome, the entry stays
unresolved. Until an owner reconciles it, edits, removal and resume are blocked.
After reconciliation, resume the queue. Either landing outcome satisfies
dependencies. The next job starts from the current remote tip. Use **Remove**
only to abandon work that did not land. Removal leaves its dependents blocked.

With `POST /merge-queue`, send action `inspect` with the job ID, base and candidate
SHA to see the tip, outcome and explanation. Inspection leaves the queue unchanged
and does not consume the passkey sign-in. To confirm, send action `reconcile`
with the same fields and the outcome through the API or MCP `merge_queue_manage`.

In the CLI, omit the outcome to inspect first. Supply the fresh owner passkey
session ID through a secret input, use the dashboard origin and omit any API
token. For example, if the inspection reports `landed-descendant`, confirm it
with the second command.

```sh
vespiary merge-queue reconcile j_first --base main --candidate "$SHA" \
  --url https://vespiary.example.org --session -
vespiary merge-queue reconcile j_first landed-descendant --base main --candidate "$SHA" \
  --url https://vespiary.example.org --session -
```

The queue stores confirmed landings with a pending audit record. The leader
retries audit delivery independently of dependent jobs. Reconciliation records
the outcome, operator, original approver, old base, candidate and observed tip.
