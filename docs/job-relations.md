# Job relations

Open a job and choose **Sub-jobs & follow-ups** to see related work. The **Timeline** card says
how each related job is linked, and **Stack** in the Relations card moves between jobs and review
rounds. The header links the parent job. The Overview shows sub-job progress.
A waiting flag tracks unfinished parts without occupying an executor slot after the parent
finishes. Sub-job summaries are available in `children` on the parent. Failures appear in
project notifications. Cancelling a parent can also cancel its queued sub-jobs. Running
children and independent follow-ups keep going. Set `swarm.spawn.parkOnFailure` to park
a queued parent when one of its parts fails. Running parents retain their workspace.

An owner can use **Stack actions** to detach a branch of the stack or rejoin it. The
CLI equivalents are `vespiary jobs stack j_example --detach` and `vespiary jobs stack
j_example`. These controls leave the job relations and spawn limits intact.

## Create related work

An owner can split work from Relations or create a follow-up from a review finding.
Provide one title per line when splitting. The parts share the prompt. If a later part
fails to queue, the dialog retains the remaining titles.

```sh
vespiary queue add -p web --parent j_example 'Test the draft editor'
vespiary queue add -p web --follow-up-of j_example --mode ro 'Investigate slow saves'
vespiary jobs tree j_example
```

With the API, send `parent` or `followUpOf` to `POST /api/v1/queue`. Both use the source
project and inherit its required labels. Use `parentId` for existing review and branch
continuation workflows. Related work starts separately and receives a scrubbed excerpt
of the source summary and diff statistics as untrusted data.

Sub-jobs, follow-ups, children and copies are for the same branch as the job they come from, unless
you name another one with `--base-ref` (`baseRef` in the API, **Base branch** in the dialog). For a job
on top of another job's `vespiary/` branch that is the branch below both. If a job started from a
commit, a tag or an unknown job branch, Vespiary cannot tell what it is for. It then refuses new work
that changes files until you name the branch. Read-only work, and work that a running worker asks
for, starts where the source started. If you name another branch than the one of the source, the
[merge queue](merge-queue.md#queue-and-review) does not take the work by itself.

Add `dependsOn` with an array of existing job IDs in the same project. Only new jobs
can acquire dependencies, preventing cycles. Each dependency must succeed before
the job can start. A failed, cancelled or deleted dependency parks the job
at scheduling time. Resume it after resolving the dependency. A dependency only sets the order. The
new job starts from the project's default branch unless you name another one.

## Wait until other work has landed

A dependency that succeeded has not reached the branch yet: its change is still to be reviewed and
merged. Add `startAfter: "landed"` to `dependsOn` to wait for that, so that the new job starts from
the state that has the change. On the command line:

```sh
vespiary queue add -p web --after-landed j_example 'Document the new field'
```

Repeat `--after-landed` to wait for several jobs. The new job is for the same branch as the work it
waits for, and Vespiary refuses it if you name another one, or if the branch of that work is not
known. It starts within half a minute after all of that work has landed. Work that changed nothing
counts as landed. The job's page and `vespiary queue show` say what it waits for.

If the work will not land, for example because it was cancelled, its review was stopped or it was
taken out of the merge queue, the waiting job is parked with the reason. Sort that out and resume
the job, and it waits again. To start it without the landing, cancel it and resume it. It then
starts as soon as the other job has succeeded. A rerun of a finished job that waited for a landing
waits too.

Vespiary sees a landing through its [merge queue](merge-queue.md), or a pull request that the Git
host reports as merged at exactly that commit. A branch that somebody merges by hand in another way
is not seen, and the job keeps waiting.

## Agent tools and limits

The orchestrator can call `job_split` with `job` and `parts` or `job_create_followup` with
`from_job`. Both take a `base_ref` for work on another branch and answer with the `baseRef` of each
job. A split queues every part, or none when one is refused. A running worker can call
`job_spawn` with `kind` set to `sub` or `followup`, a title and prompt, and optional `depends_on`,
`start_after`, priority, mode, reason, provider and model. All three tools, and `queue_enqueue`,
take `start_after: "landed"` to [wait for the landing](#wait-until-other-work-has-landed) of the
`depends_on` jobs. Workers retain the node affinity and cannot name another base branch. A read-only
worker can only request read-only work.

A worker's job runs on the worker's provider, account and model unless the request names something
else. It may name the swarm provider or a provider listed in `swarm.fallbacks`. Such a job uses that
provider's model, unless one is named, and no account of the worker's job. `ollama` and `mlx` take
only read-only work this way. A worker whose job is pinned to an account or to its provider, or runs on a
local model, stays on that provider, and so do its jobs. At a usage limit, a job without a pin moves to the
[fallbacks](configuration.md) as other jobs do.

[Spawn settings](configuration.md) live under `swarm.spawn`. Project owners can override
individual fields under `providerOverrides.spawn`. Spawning is enabled by default.
Worker requests wait for approval by default. The default limits are five jobs per
source, three generations, ten per project per minute and 100 per project per rolling
day. Budgets count retained sub-jobs and follow-ups. Review and fix rounds use the
existing review policy. A rerun creates a new linked job. A retry keeps its original ID.
