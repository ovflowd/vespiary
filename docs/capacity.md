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

During launch, the scheduler holds memory up to the estimated usage and lets one measured job ramp
up at a time for 15 seconds. After that it counts measured usage. An unreadable running job reserves
its ceiling. When the pool or the host lacks headroom for the next eligible job, it stays queued.
The scheduler also holds starts at high memory PSI or CPU load.

On cgroup v2 with a delegated systemd user manager, jobs run under `vespiary-agents.slice` with
`MemoryMax` equal to the pool maximum. A transient job has a soft `MemoryHigh` at its estimate
and a hard `MemoryMax` at its configured ceiling, or half the pool when unset. Under pressure the
daemon stops admission, lowers the soft threshold on a large low-priority unit to increase
throttling, and can freeze the lowest-priority eligible job with the least CPU time spent if the
pressure persists. Frozen jobs retain their slot and resident memory. They resume automatically
after a sustained healthy reading. Job finalization and the orchestrator are outside this policy.
A confirmed OOM is recorded as a memory failure and receives at most one retry without consuming a
normal attempt. The retry reserves twice the prior estimate, capped at the job ceiling.

The installed system launcher runs separate-user units under the system manager. The system service
installer writes a root-managed slice and the per-job ceiling from the current settings. Changing
those settings takes effect through the installed memory controller socket. The controller accepts
only resource updates within the system job slice. For an older launcher, reinstall the system
units to enable per-job soft limits and freezing. Detached execution and
environments without memory controller support use conservative scheduler reservations and show
unverified slice enforcement. External processes started by a separate service manager, such as a
remote Docker daemon, are outside the job's cgroup.

## Upgrade

An explicitly configured `executor.limits.memoryMax` remains a hard ceiling. A missing setting now
uses half the pool instead of the former implicit 6 GiB limit. Existing work keeps its launch
limits. On a system installation using the separate agent user, rerun the system service installer
with the daemon available to install `vespiary-agents.slice` and update the template. With manual
units, install the slice and service template together, then reload the system manager. Previously
started units move into the slice on their next launch.

## Inspect and reset

Overview shows the local pool, host headroom, job reservations and the admission constraint.
Job details show the last usage sample, peak and any memory pause. The same pool snapshot is
available through `vespiary capacity --json` and `GET /api/v1/capacity`. **Settings → Swarm → Capacity**
edits the pool. Use **Reset learned estimates** or `vespiary capacity --reset` to clear the history.
Doctor warns when the configured cap exceeds RAM, slice enforcement cannot be verified or some
learned profiles are stale.
