# Merge queue

Use **Queue → Merge queue** to integrate reviewed work onto a Git project's default branch.
The leader lands one entry per project and base at a time. Each job runs on the normal
executor fleet. The leader alone updates the base.

## Configure a project

Set a default branch and enable branch pushes. The following example replaces the project's
provider overrides. Include any existing overrides you want to keep.

```sh
vespiary projects set demo defaultBranch main
vespiary projects set demo pushBranches on
vespiary projects set demo providerOverrides '{"land":{"queueReviewedWork":true,"requireSignature":true,"checks":[["npm","run","lint"],["npm","run","typecheck"],["npm","run","format:check"],["npm","run","docs:api"],["npm","run","test:storybook"],["npm","test"]]}}'
```

Set up dependencies with the project's setup command. Checks run directly with the setup
environment in separate worktrees at the base and candidate commits. The default list is
empty. A nonzero exit is baseline-only if the same command failed with the same exit code and
output fingerprint on the base. For a complete Node spec failure summary, Vespiary compares
test titles and locations alongside stderr, ignoring variable test durations. For other reporters,
use deterministic output because timings, paths and other
variable output can cause a repeat failure to block. Inspect both logs before retrying.

Configure a signing profile and make its public key available for verification. The default
requires a signature verifiable by Git on the leader. A project that permits unsigned commits
can set `requireSignature` to `false`. A change to the remote, branch, signature requirement or
commands selects a separate queue. Revoke active grants before switching configuration.

## Add reviewed work

Queue a read-only review with the work job as its parent. A review without a base ref defaults
to the parent's commit. The latest review must succeed on the pushed SHA, start its result with
`APPROVED` on a line alone and have no line starting with `BLOCKER`. For branches ending in
`-rN`, review the newest fix job. Its head must include the earlier changes. Work predating the
executor's checkout and remote records needs a fresh run and review.

With a land policy, new approvals enter automatically unless you turn this off. You can also use
**Add to merge queue** on the job page or the `merge_queue_add` MCP tool. Agents can add or
reorder work in their project. The job ID shown by the queue identifies the latest fix round.

```sh
vespiary merge-queue manual demo
vespiary merge-queue add j_first
vespiary merge-queue add j_second --depends j_first --priority 5
vespiary merge-queue ls
vespiary merge-queue up j_second
vespiary merge-queue down j_second
vespiary merge-queue priority j_second --priority 2
vespiary merge-queue automatic demo
```

Higher priorities run first, then arrival order. Add dependencies first. A dependent waits until
every listed entry lands. The integration agent applies the reviewed change to the current
base, resolves conflicts and by default leaves a squash for the executor to commit with the source message.
The queue links the integration and both check jobs.

## Approve and operate the queue

Inspect the candidate SHA and logs. Choose **Approve Land** on the queue or on **Approvals →
Merge queue**. Select standing approval in [settings](configuration.md#mergequeue) before granting it.
The grant covers reviews completed during its configured lifetime. Only owners and local administrators can
authorize landing. See [security](security.md#job-pushes-and-experimental-land).

```sh
vespiary merge-queue approve j_first --candidate "$sha"
vespiary merge-queue settings --project demo '{"approvalMode":"standing","approvalHours":2}'
vespiary merge-queue grant demo
vespiary merge-queue revoke demo
vespiary merge-queue pause demo
vespiary merge-queue resume demo
vespiary merge-queue retry j_first
vespiary merge-queue fix j_first
vespiary merge-queue remove j_first
```

The leader fetches the exact refs, verifies the configured commit history against the tested base and pushes without
force. A moved base sends the entry to the front for fresh integration and approval. The audit
log records the old and new SHA and approver. Landed and failed entries emit alerts. On failure
the next eligible entry can proceed. Retry a transient failure or queue a fix on the original
work and review that new round. Removing an entry leaves its jobs and logs in the job history.
