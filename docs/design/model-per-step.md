# A model per step and token use

Proposal for 0.4.0, based on 0.2.0. Give a fast model one small repair attempt. Count the tokens
spent through review and follow-up so project owners can tell whether that attempt saved work.

## What already runs

Jobs accept a model at enqueue and have project and node defaults (`swarm.nodeModels`).
[Review autopilot](../review-autopilot.md) already separates reviewer and fix models.
The [merge queue](../merge-queue.md) already starts a separate check repair job when
`gateRepairAttempts` permits it (default zero). It uses the review fix target or the author’s
model and requires fresh review. Keep that path and the separate conflict list
(`mergeQueue.repairModels`), whose automatic choices prefer eligible local Ollama.

Inside a job, `src/executor/run-gate.mjs` names failed tests, masks output and keeps its end.
It can resume the author twice. `completion-gate.mjs` prepares the arguments. Unlike the queue,
this loop has no separate repair model. Replace only the first eligible retry.

## Project defaults

| Step                                              | Default | Scope                                                 |
| ------------------------------------------------- | ------- | ----------------------------------------------------- |
| Analyse code, plan follow-ups, choose tests       | Strong  | Job model                                             |
| Read failed test or CI output and propose a patch | Fast    | Prefer an approved local model when available         |
| Review the complete candidate                     | Strong  | Separate read-only reviewer, never a writer’s session |

Let people with [project manage rights](../messaging.md) map each step to approved models,
including a local-only choice for repairs. Keep existing account and owner restrictions.
Reuse job and review targets. An explicit job model stays the author and fallback. Require a
strong reviewer or stop for a person. Keep current behaviour until a project opts in.

Vespiary’s own `scripts/affected.mjs` follows imports and maps assets to tests. Other projects
supply their own path rules and check commands. Let the strong model recommend extra tests
from that list. Unknown changes get the full set. Preserve the existing distinction between
`jobChecks` and landing checks. No model may drop required checks.

## One small attempt

1. For a new, repairable failure, start a fresh session in the job sandbox. Send only the
   masked failure summary, candidate diff and relevant excerpts from validated project paths.
   Cap the total input and output. Treat logs and filenames as untrusted data. Keep inherited
   failure decisions with the author.
2. Ask for a patch only. Apply it to an isolated copy of the exact candidate under the same
   write limits. Reject changes that weaken checks. On timeout, invalid patch or failed recheck,
   discard the attempt and give the job model the summary and remaining retry. Never
   reset the budget on restart. If no eligible helper exists, keep the original retry path.
3. Run the same checks and independent strong review on the resulting commit. Bind CI evidence
   to that revision. Missing evidence still blocks landing. The helper cannot approve, waive a failure or
   decide what lands. Keep all existing landing rules. For queue repairs, count the attempt against the queue limit, with no nested
   retry loop.

## Measure through review

Usage already tracks tokens and cost by job and model. Link those records to the project,
step, attempt and candidate revision.
Record tries, check outcomes, review acceptance without rework, elapsed time, token breakdown
and cost. Keep unknown outcomes distinct from failures. Count session usage once, including
failed attempts. Store no log text here.

Compare similar failures within a project. Show sample sizes, first-pass rates and total tokens
per accepted change including fallback, review and linked follow-ups. Suggest a cheaper route
only when it saves overall without reducing acceptance. A person applies it.

## Tools and open decisions

The existing local path runs [OpenCode](https://opencode.ai/docs/cli/) as the agent and
[Ollama](https://github.com/ollama/ollama) for inference. Both are actively maintained,
[MIT-licensed](https://github.com/anomalyco/opencode) programs. Check model licences separately.

Keep [rerere](https://git-scm.com/docs/git-rerere) disabled as in the executor. It runs inside
[Git](https://github.com/git/git/blob/master/COPYING) (maintained, GPLv2) and reapplies saved
resolutions. [git-imerge](https://pypi.org/project/git-imerge/) runs incremental Git merges
from Python (GPLv2+, last package release in 2020). The reported trial found no first-use gain.
Evaluate each separately on recurring conflicts in isolated copies, counting retries and review.

- Which models does the owner trust for strong review and for local repairs?
- What token and time limits should each project inherit for the first attempt?
