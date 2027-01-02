# Job capacity

Each node admits jobs against one memory pool, subject to its CPU load and existing job concurrency
limit. Configure `swarm.memory.maxTotal` as a percentage of RAM or an absolute size such as `32G`.
It defaults to `75%`. The node also preserves `swarm.memory.reserveForHost` of available RAM
(default `10%`) for the daemon, orchestrator and other host work.

The allocator uses the 90th percentile of the latest 24 memory peaks for each combination of
project, mode, workload kind and provider. Review jobs use their own kind. For other jobs a
`metadata.memoryKind` of `build`, `fix` or `design` takes precedence. Jobs titled with a leading
`fix`, `bugfix` or `design` use that kind. Other jobs use the build kind. Profiles without recent
samples use 1.5 GiB up to the job ceiling. The history holds up to 2,048 samples across profiles
and ignores observations older than 30 days. Turn **Auto** off to use the default estimate.
A job that retries after OOM still keeps its larger reservation.

Starts are spaced by 15 seconds while measured jobs launch. For the first two minutes, a job
reserves the gap between its usage and estimate until its peak reaches the estimate. An unreadable
job reserves its ceiling. Admission checks both the remaining pool and available host memory after
the host reserve, growth reservations and potentially reclaimable job cache. Memory pressure or
CPU load can also hold starts.

With one node, **Room for** on the Overview shows how many more jobs fit, and its tooltip the
independent budgets of memory, CPU and the job limit. While something holds starts, **Next job**
says what it waits for instead. **Memory by job** compares each job's use to its estimate. For
memory, the remaining pool is divided by the candidate job's estimate, or the default when no
candidate was evaluated. With 6.9 GiB used in a
35 GiB pool and no reservations, nine 3 GiB estimates fit. With 25 GiB available and a 4.7 GiB
host reserve, at most six fit on the host. Five running jobs leave three starts under
`swarm.maxConcurrentJobs = 8`. A node's `cluster.capacity` overrides that setting and runner slots
also consume capacity. The scheduler checks all constraints again before each start.

## Set a node's limits

An owner changes what a node may take of its machine with the gear on its card on the **Nodes**
page, also for a satellite nobody has a shell on: jobs at once, memory for all jobs, memory left for
the host, memory, cores and processes per job, and the **Processor load limit**. The load limit
(`swarm.memory.loadPerCpu`) is how busy the processor may be before the node takes no new job: its
one-minute load per core. At 1.5, a node with 4 cores takes no new job while its load is above 6.

**Jobs at once** covers agent jobs and standalone CI jobs together. A job keeps its slot while it
waits for checks and while they run. On Linux, one job per 8 CPU threads (rounded down, with a
minimum of two) can normally run checks at a time. Checks start anyway after 10 minutes of waiting
or 20 minutes of waiting across the job. Set **Jobs at once** to 0 to pause new jobs.

Empty fields show the current value. Hover over, focus or tap the hint under a field to see
the node's own value and more detail.

A value set there goes over the node's `config.yaml` and settings, and an empty field keeps the
node's own. Cores per job are what a job gets unless its project or the job asks for another number.
Set above the node's `executor.limits.cpuQuota`, they raise that maximum too. **Use the node's own** clears all of them. Nothing restarts: a node applies them at its
next look for work, a satellite after its next heartbeat or when it is back, and running jobs keep
the limits they started with. The dialog says what holds now, and whether the node still has to
take what you set. It needs a fresh passkey, no API token may do it, and the change is in the audit
log as `node.limits`. The API has it as `PUT /api/v1/nodes/:id/limits`.

On the command line, `nodes limits` shows what is set, what the node has of its own and what holds.
The options change only the values they name, an empty one (`--jobs ''`) takes that value away, and
`--clear` takes away all of them:

```sh
vespiary nodes limits n_abc123
vespiary nodes limits n_abc123 --jobs 2 --memory-max 8G
vespiary nodes limits n_abc123 --clear
```

The command on the server changes them as it is. With `--url`, give `--session` a fresh owner
passkey session, [written as for the merge queue](cli.md#merge-queue).

On a node with a separate agent user, the installed `vespiary-agent@.service` bounds each job's
memory, processor quota and process count, and only root can change that. A higher memory or core
value is kept but does not apply: the dialog says which and what holds instead. The process count is
the unit's alone there, so it cannot be set. To raise a bound, run `vespiary install service` as
root on the node. It reads the memory values set in the dashboard, and takes the quota and the
process count from the node's `executor.limits`. The memory pool of all jobs follows the value set
without root.

The primary and the node both refuse values the machine cannot give, such as more memory or cores
than it has. A node with an older version takes none until it is updated.

## CPU cores and affinity

An owner can set the default and maximum CPU cores per job in the local executor settings.
On a satellite, set `executor.limits.cpuCores` and `executor.limits.cpuQuota` locally.
The maximum is also the default when no other value is set. Leaving both empty requests no quota,
and until somebody sets a limit, jobs start and run as they did before.
CPU time is shared. A quota of 2 cores can make Node see two CPUs and run only one test file
at a time under `node --test`.

Edit a project to set cores per job, a separate value for merge check jobs and optional affinity.
For example, `providerOverrides.cpu` can be `{"cores":2,"checkCores":4,"affinity":"0-3,6"}`.
The queue saves these choices when creating a job. **Add job** can override either field with
`cpu.cores` or `cpu.affinity`. A CPU list restricts where a job runs but gives it no exclusive CPUs.
Use numbers available on the target node. A job and commands it runs share a single quota.

The worker caps requests at its own maximum and available processor count. Each lease reserves
that many cores. A job without a limit reserves none and does not wait for any. The queue can pass
over a job until its reservation [fits](#jobs-that-do-not-fit). The load and memory checks still
apply.

The queue shows requests. Older workers ignore them and send no CPU reservation or readback.
Job details and `queue show` compare the capped request with the running unit's cgroup v2
`cpu.max` and `cpuset.cpus.effective` at launch. **Unverified** means the worker could not
confirm a limit, including on detached launches. User units need delegated `cpu` and `cpuset`
controllers for `CPUQuota` and `AllowedCPUs`. For the separate agent user, reinstall the system
units to update the controller. It only tightens a template quota and leaves existing affinity
in place. A stale template can therefore cap a job below the node setting. The controller cannot
turn on `cpu` or `cpuset` for `vespiary-agents.slice`. If systemd has not, the job runs without that
limit and its details show **Unverified**.

## Jobs give way

Jobs, their checks and the checks of the merge queue give way to the other programs on the machine: to
those of a person who works there, and to the daemon. While others want the CPU, jobs get about a
tenth of it. Otherwise they use all of it and lose nothing. Nothing needs to be set. Under systemd,
`vespiary.slice` has `CPUWeight=10`, which includes [remote runners](runners.md) on the same
machine. For the separate agent user, rerun the system service installer once to add it. Use
`systemctl edit vespiary.slice` for another weight. Each job also lowers its own priority to nice 10,
which counts in a container and for detached jobs. A `sched_ext` scheduler replaces the one of the
kernel and may ignore both, as `scx_lavd` does. There, only CPUs that jobs may not use stay free for
others, for example with `systemctl set-property vespiary.slice AllowedCPUs=2-31`. As it runs by
default, `scx_lavd` also ignores CPU limits (`CPUQuota`), so a job can use every core.
`vespiary doctor` warns about `scx_lavd` while jobs have no `AllowedCPUs`.

The time limit of a check is wall-clock time, so on a busy machine a check can run out of it.

Only a few jobs of a node run their checks at the same time: one for every 8 CPU threads, and at
least two. The others wait, which counts against neither the time limit of the job nor that of a
check. A job stops waiting and runs its checks anyway after 10 minutes, or once it has waited 20
minutes in all. The job log says when it waits. This works on Linux, and needs no setting. It does
not limit the tests an agent runs during its work.

## Jobs that do not fit

A job whose estimate is larger than the free memory, or that needs more CPU cores than are left to
reserve, does not stop the jobs behind it. The node starts the next ones that fit, for up to 15
minutes from when it first went past the job. After that it holds back for the job, so that its
running jobs end and make room. Jobs that come earlier in the queue still start. Once the job runs,
the 15 minutes of the other large jobs start again, so the node holds back for one at a time. Checks
of the merge queue and other jobs count apart. Each node counts for itself, and goes past at most 50
jobs at a time.

The 15 minutes do not apply to
[integrations and conflict repairs of the merge queue](merge-queue.md#place-in-the-job-queue). If one
does not fit, the node holds back for it at once.

## Memory pressure

The node is under pressure, and offers no memory slots, in two cases:

- Host available memory drops below the reserve or pool usage reaches its maximum. This counts at
  once, whatever PSI says.
- Host or pool memory PSI reaches `swarm.memory.pressureAvg10` while memory is also scarce: the
  host has less left above its reserve than the reserve itself (at least 10% of RAM), or less than
  10% of the pool is free.

PSI alone never throttles, freezes or stops admission. A job that hits its own soft limit stalls and
raises the PSI of the job, the pool and the host even on an idle node. While a job is held that way,
and for 30 seconds after, scarce memory with high PSI only holds new starts, with the reason
**Job held by its memory limit**. A breached reserve or a full pool still counts at once.

On cgroup v2 with a delegated systemd user manager, jobs run under `vespiary-agents.slice` with
`MemoryMax` equal to the pool maximum. A transient job has a soft `MemoryHigh` at its estimate
and a hard `MemoryMax` at its configured ceiling, or half the pool when unset.

A job that reaches its soft limit with little left to reclaim gets a higher one, up to its ceiling,
as long as the pool and the host above its reserve have room. File cache of running jobs counts as
used, since a job can turn it into memory it keeps, and 2% of the pool is never promised. Cache left
behind by finished jobs counts as free. The added memory stays reserved for two minutes, so other
jobs are not admitted into it. Without room the job stays at its limit and shows **Held by its own
memory limit**.

If such a job stalls for 15 seconds, the daemon takes back unused room and file cache from jobs that
are not held. If two or more jobs still stall after a minute, they are waiting for each other. The
daemon then freezes the one with the lowest priority and the least CPU time spent, and stops it after
a minute of pause so the others can use its memory. A single stalled job waits for the running ones.

Under pressure the daemon stops admission and lowers the soft limit of every job at once, to 75% of
its usage. It never goes below the memory the kernel cannot take back (anonymous, shared and kernel
memory, less any swap the job may use) plus a margin of 10%, at least 256 MiB. When little memory is
left the margin shrinks, so that together the jobs can take at most half of it. This also stops a job
from growing into a limit it was given earlier. If pressure lasts 15 seconds and no limit can go lower,
the daemon can freeze the lowest-priority eligible job with the least CPU time spent. Frozen jobs
retain their slot and resident memory. Lowered limits are raised and frozen jobs resume after 20
seconds without pressure, even if PSI is still high. A restarted daemon thaws the jobs it finds
frozen. Job finalization and the orchestrator are outside this policy.

A confirmed OOM is recorded as a memory failure and receives at most one retry without consuming a
normal attempt. The retry reserves twice the prior estimate, capped at the job ceiling.

The installed system launcher runs separate-user units under the system manager. The system service
installer writes a root-managed slice and the per-job ceiling from the current settings. Changing
those settings takes effect through the installed memory controller socket. The controller accepts
only resource updates within the system job slice. Detached execution and
environments without memory controller support use conservative scheduler reservations and show the
kernel limit as **Not enforced**. External processes started by a separate service manager, such as a
remote Docker daemon, are outside the job's cgroup.

## Memory limits

An explicitly configured `executor.limits.memoryMax` is a hard ceiling. A missing setting uses half
the pool. Running work keeps its launch limits. On a system installation using the separate agent
user, rerun the system service installer with the daemon available to install
`vespiary-agents.slice` and update the template. With manual units, install the slice and service
template together, then reload the system manager. Units that are already running move into the
slice on their next launch.

If **Kernel limit** says **Not enforced**, check `systemctl status vespiary-agents.slice
vespiary-memory.socket`. For a missing system unit, rerun `vespiary install service --systemd-system`
as root with the original user and home options. It reads `swarm.memory.maxTotal` from the daemon.
For manual installs, copy the units in `deploy/systemd/` and set a matching limit with
`systemctl edit vespiary-agents.slice` before enabling the units.

```ini
[Slice]
MemoryMax=35G
```

```sh
systemctl daemon-reload
systemctl enable --now vespiary-agents.slice vespiary-agent.socket vespiary-memory.socket
systemctl show vespiary-agents.slice -p MemoryMax -p ControlGroup
```

For user units, check `systemctl --user status vespiary-agents.slice` and memory controller
delegation. Without a verified slice the scheduler continues checking headroom.

## Inspect and reset

With one node, the **Capacity** card on Overview shows its pool, host headroom, job reservations and
what the next job waits for. Open **Memory by job** for a scrollable list of live readings.
The chart and dialog use matching job numbers and colours. The legend scrolls when
its entries fill more than two lines. With more than one node, the card shows
every node:

- what keeps a job off it, such as **Offline**, **Drained**, **Paused** or **Job limit**;
- how many jobs it runs, of how many, unless it is offline;
- the memory used in its pool, and **Not enforced** where the kernel does not limit it.

The card says **Available** when a node can take a job, **Unknown** when none is known to and a
reading is missing, and **Waiting** otherwise. **Memory by job** then lists the running jobs of all
nodes, each with its node.

On **Nodes**, the card of each node that runs jobs has **Host free**, with the reserve kept aside, and
**Kernel limit**.

A reading older than 60 seconds is not shown as current. A node then says **No recent reading**, and
the card for a single node says that capacity measurements are unavailable. An offline node has no
reading.

Job details show the last usage sample, peak and any memory pause. `vespiary capacity --json` and
`GET /api/v1/capacity` have the connected node's pool and, under `nodes`, every node.
`vespiary capacity` alone prints that one pool. **Settings → Swarm → Capacity** edits the pool. Use
**Reset what it learned** or `vespiary capacity --reset` to clear the history.
Doctor warns when the configured cap exceeds RAM, slice enforcement cannot be verified or some
learned profiles are stale.
