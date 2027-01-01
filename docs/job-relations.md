# Job relations

**Sub-jobs & follow-ups** on a job shows related work. The **Timeline** card says how each job is
linked, **Stack** in the Relations card moves between jobs and review rounds, the header links the
parent and the Overview shows sub-job progress. A waiting flag tracks unfinished parts without
holding an executor slot after the parent finishes, and `children` on the parent has their
summaries. Failures appear in project notifications. Cancelling a parent can also cancel its queued
sub-jobs, while running children and independent follow-ups keep going. `swarm.spawn.parkOnFailure`
parks a queued parent when a part fails. Running parents keep their workspace.

An owner can detach a branch of the stack, or rejoin it, with **Stack actions**, or `vespiary jobs
stack j_example --detach` and `vespiary jobs stack j_example`. This leaves job relations and spawn
limits as they are.

## Create related work

An owner can split work from Relations, one title per line with a shared prompt, or create a
follow-up from a review finding. If a later part fails to queue, the dialog keeps the remaining
titles.

```sh
vespiary queue add -p web --parent j_example 'Test the draft editor'
vespiary queue add -p web --follow-up-of j_example --mode ro 'Investigate slow saves'
vespiary jobs tree j_example
```

In the API, send `parent` or `followUpOf` to `POST /api/v1/queue`. Both use the source project and
inherit its required labels. `parentId` is for the review and branch continuation workflows. Related
work starts separately, with a scrubbed excerpt of the source's summary and diff statistics as
untrusted data.

Related jobs are for the same branch as their source unless you name one with `--base-ref`
(`baseRef` in the API, **Base branch** in the dialog). For a job on another job's `vespiary/`
branch, that is the branch below both. If the source started from a commit, a tag or an unknown job
branch, Vespiary cannot tell what it is for, and refuses new work that changes files until you name
the branch. Read-only work, and work that a running worker asks for, starts where the source
started. If you name another branch than the source's, the [merge
queue](merge-queue.md#queue-and-review) does not take the work by itself.

Add `dependsOn` with IDs of existing jobs in the project. Only new jobs can have dependencies, which
prevents cycles. The job starts once each one succeeded. A failed, cancelled or deleted dependency
parks it at scheduling time, so resume it after you resolved that. A dependency only sets the order:
the new job still starts from the default branch unless you name another.

## Wait until other work has landed

A dependency that succeeded has not reached the branch yet: its change still has to be reviewed and
merged. `startAfter: "landed"` with `dependsOn` waits for that, so the new job starts from a state
that has the change:

```sh
vespiary queue add -p web --after-landed j_example 'Document the new field'
```

Repeat `--after-landed` to wait for several jobs. The new job is for the same branch as that work.
Vespiary refuses another one, and refuses the job when it does not know the branch of that work. It
starts within half a minute after all of it landed, and work that changed nothing counts as landed.
The job's page and `vespiary queue show` say what it waits for.

If the work will not land, for example because it was cancelled, its review stopped or it left the
merge queue, the waiting job is parked with the reason. Sort that out and resume it, and it waits
again. To start it without the landing, cancel and resume it: it then starts once the other job
succeeded. A rerun of a finished job that waited for a landing waits too.

Vespiary sees a landing through its [merge queue](merge-queue.md), or a pull request that the Git
host reports as merged at exactly that commit. It does not see a branch merged by hand in another
way, and the job keeps waiting.

## Agent tools and limits

The orchestrator can call `job_split` with `job` and `parts`, or `job_create_followup` with
`from_job`. Both take `base_ref` for another branch and answer with each job's `baseRef`. A split
queues every part, or none if one is refused. A running worker can call `job_spawn` with `kind`
`sub` or `followup`, a title and prompt and optionally `depends_on`, `start_after`, priority, mode,
reason, provider and model. All three, and `queue_enqueue`, take `start_after: "landed"` to [wait
for the landing](#wait-until-other-work-has-landed) of the `depends_on` jobs. Workers keep the node
affinity and cannot name another base branch. A read-only worker can only request read-only work.

A worker's job runs on the worker's provider, account and model unless the request names others. It
may name the swarm provider or one in `swarm.fallbacks`, whose model then applies unless one is
named, and not the worker's account. `ollama` and `mlx` take only read-only work this way. A worker
pinned to an account or provider, or on a local model, stays there, and so do its jobs. At a usage
limit, a job without a pin moves to the [fallbacks](configuration.md).

[Spawn settings](configuration.md) are under `swarm.spawn`, and project owners can override fields
under `providerOverrides.spawn`. Spawning is on, and worker requests wait for approval, both by
default. The default limits are five jobs per source, three generations, ten per project per minute
and 100 per project per rolling day, counting retained sub-jobs and follow-ups. Review and fix
rounds follow the review policy. A rerun creates a new linked job, and a retry keeps its ID.
