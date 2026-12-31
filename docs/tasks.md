# Tasks

Write down what you want done, and let Vespiary work on one task when you are ready. Tasks are on the
[Tasks page](dashboard.md#tasks), under **Planned**, and on the command line.

```sh
vespiary tasks add 'Add a sitemap' --project web --text 'Search engines should find every page.'
vespiary tasks planned
vespiary tasks start <id>
```

A task has a project, a title, and optionally a text, an issue of the project and a person who does
it. Open tasks have an order per project, which you can change. A task that is opened again goes to
the end of that order. Nothing starts by itself.

## States

The state of a task comes from its jobs. You never set it, except to mark a task done or leave it
out.

| State     | When                                              |
| --------- | ------------------------------------------------- |
| To do     | Nobody started it                                 |
| Queued    | Its job waits to run                              |
| Running   | A job of the task runs                            |
| In review | Its work is being reviewed                        |
| Landing   | The merge queue has the work                      |
| Needs you | Nothing goes on by itself. The row says why       |
| Done      | The work landed, or somebody marked the task done |
| Left out  | Somebody left it out                              |

A job that only succeeded does not make a task done: its work has to land. The merge queue landing it
counts, and so does a pull request of the job once the Git host says it merged that commit. If the work
got there another way, or the job had nothing to change, choose **Mark as done**.

## Starting a task

**Start** queues one job with the title and the text. Reviews, fixes, reruns and sub-jobs of that job
belong to the task. Follow-ups do not. A task can be started again once everything from its last start
failed, was cancelled or was deleted. To start over in any other case, leave the task out and open it
again.

Start is refused where nothing would land the work. A project needs one of these:

- the [merge queue](merge-queue.md) on the default branch, with [reviews](review-autopilot.md) whose
  approved work joins it, or
- [pull requests](git.md) as the way work is delivered.

Either way the project needs a Git repository that Vespiary may push branches to. A folder project
cannot start a task.

Landing works as for any other job. With [approval for each landing](merge-queue.md), the task shows
**Needs you** until somebody approves.

## Who may do what

| Action                                      | Permission in the project  |
| ------------------------------------------- | -------------------------- |
| Read tasks                                  | Read                       |
| Add a task                                  | Post requests              |
| Change or leave out your own unstarted task | Post requests              |
| Mark a task assigned to you as done         | Post requests              |
| Change, order, assign, close or reopen any  | Steer                      |
| Start                                       | Steer and change the queue |

Only people write and start tasks: on the dashboard, with a token of their own, or with the command on
the server. Orchestrators, jobs and tokens with a role of their own read them at most, and an
orchestrator sees a task without its title and text.

A job started from a task counts as asked for by the person who started it and by everybody who wrote
the task's title, text or issue. Where the [orchestrator may approve landings](merge-queue.md), it
does so only when each of them may approve landings. A standing or automatic approval lands it as it
lands other queued work.

## Limits

A project has at most 500 open tasks, and one task per issue. A title has at most 200 characters and a
text at most 20,000.
