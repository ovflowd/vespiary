# Tasks

Write down what you want done, and let Vespiary work on one task when you are ready. Tasks are on the
[Tasks page](dashboard.md#tasks), under **Planned**, and on the command line. You can also
[add open issues as tasks](#tasks-from-issues) and [link jobs you already have](#jobs-of-a-task).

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

A task follows the newest of its jobs that changes files. A read-only job counts only while it runs,
or when the task has no other. While any job of the task runs or waits to run, the task says so.

A job that only succeeded does not make a task done: its work has to land. The merge queue landing it
counts, and so does a pull request of the job once the Git host says it merged that commit. If the work
got there another way, or the job had nothing to change, choose **Mark as done**.

## Jobs of a task

Work that is under way already can belong to a task. Choose **Link a job** in a task's menu and pick a
job of its project that is in no task, or choose **Add to task** on the job's page.

```sh
vespiary tasks candidates <task>
vespiary tasks link <task> <job>
vespiary tasks unlink <task> <job>
vespiary tasks show <task>
```

- A job belongs to one task at most. Reviews, fix rounds and sub-jobs come with the job they work for,
  so you link that job, not them. Reruns of a linked job come along too, also later ones.
- The task's state follows a linked job like the job Start queued. A linked job whose work has landed
  makes the task done, even if the job is old.
- Linking changes nothing about what the job may do or who asked for it, and the task's title and
  text do not reach it. A job linked to a [task added from an issue](#tasks-from-issues) then waits
  for a person before it lands, also after **Unlink**. Linked to any other task, its approval stays as
  it was.
- **Unlink** takes a linked job out again, with what came with it. The job Start queued stays.
- Opening a done or left-out task again unlinks its jobs, so that it starts over. With linked jobs,
  that takes the permission to steer, also for your own task.

## Make an issue

On an unlinked task, choose **Make an issue** or run `vespiary tasks make-issue <id>` in a
terminal. You need permission to steer work in the project, a connected GitHub or GitLab account
and [issue writes](issues.md#issue-writes) enabled. Review the repository and its visibility, the title and
the full text before confirming. **Anyone can read an issue in a public repository.**

Vespiary masks credentials and adds a hidden comment to identify the issue. It links the new
issue to this task alone. If the reply is lost, repeat the action. Vespiary looks for that
comment and leaves the task unlinked if it cannot tell whether the issue exists. You can also
link the issue by its address using **Edit**.

## Tasks from issues

**From issues** lists the open issues of a project's own repository, which you can search by words or
number. **Add** makes one a task, once per issue. Nothing is written to the Git host. The project needs
a [Git account](git.md) that can read its issues.

```sh
vespiary tasks issues --project web --search sitemap
vespiary tasks add-issue 12 --project web
```

The task takes the issue's title, for your list. Anybody may have written that issue, so:

- The job's title and prompt name only the issue's number. Its title and text reach the agent marked
  as untrusted data. Only the first 3,000 characters of the text do, and no comments. What you write
  under **What should happen** is your instruction.
- A person approves the landing of its work, whoever added or started the task. No [standing or
  automatic approval](merge-queue.md#standing-approvals) lands it, and the orchestrator never approves
  it. The entry and its landing request say "Needs you" and that the work is for an issue.
- The same holds for work that continues it: a retry or rerun, a fix or review round, a conflict or
  check repair, a sub-job, a follow-up and a job its agent queues. It also holds for a
  [linked job](#jobs-of-a-task), for a clean-up of what reviews or agents noticed in such work, and
  for a [repair of red CI](ci-observe.md#let-vespiary-repair-it) on a commit that such work landed.
  A job that anybody queues from scratch, with the same words copied into it, is not known to be such
  work.

The table and the board mark it **From issue**, and `vespiary tasks planned` names the issue under
`FROM`.

A task added from an issue keeps that issue. Leave the task out if you do not want it.

An issue you only attach to a task you wrote does not change the above: the job gets your words, and
the issue's title as untrusted data.

## Table and board

Tasks show as a table or as a board with the columns **To do**, **In progress**, **Needs you** and
**Done**. The dashboard remembers which you chose, for you and in that browser. **Done** stays folded
until you choose **Show** in its heading, and left-out tasks are folded away under the board. The table
lists the open tasks, and **Show** narrows it to one column, or to **Done** or **Left out**, which are
otherwise folded away under the list. A column of the board shows 20 tasks and more on demand, up to 100. A task whose work just landed
stays under **In progress**, marked **Done**, until it moves to the **Done** column, within a minute.
On a narrow screen, swipe sideways to reach the other columns.

**Sort** orders by project order, last change or title. In project order, a task's menu moves it: to
the top, up or down in the table, and to the top on the board. You cannot drag cards.

```sh
vespiary tasks planned --state needs-you --sort updated
```

## Starting a task

Whoever starts a task vouches for its text. Somebody else may have written it, or changed it since you
last looked, so **Start** shows you the title and the text first and queues only what you were shown.
If the task changed meanwhile, nothing starts and you see what it says now. Characters that nobody
would see are written out, as `\u202e`.

A task added from an issue also shows that issue's title and text, as a job would get them, marked as
untrusted: anybody may have written them on the Git host. They are read again when the job runs, so
they can change after you start it. Where the Git host does not give them, Start says so.

On the command line, `vespiary tasks start <id>` prints the title and text and asks you. A script, or
any run without a terminal or with `--json`, names the revision it read instead, which
`vespiary tasks show <id> --json` gives:

```sh
vespiary tasks start <id> --revision <revision>
```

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
| List open issues and add one as a task      | Post requests              |
| Make an issue                               | Steer                      |
| Change, order, assign, close or reopen any  | Steer                      |
| Start, link a job or unlink one             | Steer and change the queue |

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
