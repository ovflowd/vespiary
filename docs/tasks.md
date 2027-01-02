# Tasks

Write down what you want done, and let Vespiary work on a task when you are ready, or on a
[goal](#goals) of several, one after another. Tasks are on the [Tasks page](dashboard.md#tasks), under
**All tasks**, and on the command line. You can also [add open issues as tasks](#tasks-from-issues) and
[link jobs you already have](#jobs-of-a-task).

```sh
vespiary tasks add 'Add a sitemap' --project web --text 'Search engines should find every page.'
vespiary tasks planned
vespiary tasks start <id>
```

A task has a project and a title, and optionally a text, an issue of the project and a person who
does it. Vespiary does not start a task that a person does. Open tasks have an order per project,
which you can change. A task opened again goes to its end. Nothing starts until somebody starts the
task or its goal.

## Add tasks in place

Choose **+ Add task** under **To do** or at the bottom of a board column or table group that
holds no states. Type a title and press **Enter**, or tap **Add** on a phone. The field stays
ready for another task. Press **Escape** to close it.

The row starts with the filtered project, the board’s only project or the last project you used
in this browser. Select the project name to change it. A person or goal filter fills in that
part of the task. You need permission to assign work to add a task under a person filter.

Type **#** to find [open issues](#tasks-from-issues) by number or words. Use the arrow keys
and **Enter**, or press an issue to add it. On a phone, search in the sheet that opens.
Outside issue text remains untrusted.

Use **+** beside the input to **Create with details**, **Add from repository** or **Add many**.
Pasting several lines opens **Add many** for review, one title per line. On a board filled by
hand, **Add existing tasks** also lets you pick tasks already written. Work already under way
follows its state.

## States

A task's jobs set its state. You only mark a task done or leave it out.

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

The table and the board show the state saved on each task. They are a few seconds behind a job, and
up to a minute behind what happens to its work afterwards, such as a landing or a merged pull
request. A task's own details are always current.

A job that only succeeded does not make a task done: its work has to land, through the merge queue
or a pull request that the Git host says was merged at that commit. If the work got there another
way, or there was nothing to change, choose **Mark as done**.

## Jobs of a task

Work under way can belong to a task too. Choose **Link a job** in a task's menu and pick a job of
its project that is in no task, or choose **Add to task** on the job's page.

```sh
vespiary tasks candidates <task>
vespiary tasks link <task> <job>
vespiary tasks unlink <task> <job>
vespiary tasks show <task>
```

- A job belongs to one task at most. Reviews, fix rounds, sub-jobs and reruns come with the job they
  work for, so link that one.
- A linked job counts like the one Start queued. Once its work landed, the task is done, even if the
  job is old.
- Linking changes nothing about what the job may do or who asked for it, and the task's title and
  text do not reach it. A job linked to a [task added from an issue](#tasks-from-issues) then waits
  for a person before it lands, also after **Unlink**. Linked to any other task, its approval stays
  as it was.
- **Unlink** takes a linked job out again, with what came with it. The job Start queued stays.
- Opening a done or left-out task again unlinks its jobs. With linked jobs, that takes the
  permission to steer, also for your own task.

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

**From issues** lists the open issues of the project's own repository, searchable by words or
number. **Add** makes one a task, once per issue. Nothing is written to the Git host. The project
needs a [Git account](git.md) that can read its issues.

```sh
vespiary tasks issues --project web --search sitemap
vespiary tasks add-issue 12 --project web
```

The task takes the issue's title, for your list. Anybody may have written that issue, and unless
[everyone who wrote and changed it is on Vespiary](security.md#issue-text-from-outside-vespiary),
it counts as outside. So:

- The job's title and prompt name only the issue's number. Its title and text reach the agent marked
  as untrusted data. Only the first 3,000 characters of the text do, and no comments. What you write
  under **What should happen** is your instruction.
- A person approves the landing of work from outside text, whoever added or started the task. No
  [standing or automatic approval](merge-queue.md#standing-approvals) lands it, and the orchestrator
  never approves it. The entry and its landing request say "Needs you" and that the work is for an
  issue.
- The people on Vespiary who wrote an issue that is not outside count as writers of the task's work,
  like whoever wrote a task.
- The same holds for work that continues it: a retry or rerun, a fix or review round, a conflict or
  check repair, a sub-job, a follow-up and a job its agent queues. It also holds for a
  [linked job](#jobs-of-a-task), for a clean-up of what reviews or agents noticed in such work, and
  for a [repair of red CI](ci-observe.md#let-vespiary-repair-it) on a commit that such work landed.
  A job that anybody queues from scratch, with the same words copied into it, is not known to be such
  work.

The table and the board mark it **From issue**, and `vespiary tasks planned` names the issue under
`FROM`.

A task added from an issue keeps that issue. Leave the task out if you do not want it.

An issue you only attach to a task you wrote gives the job your words, and the issue's title as
untrusted data. Where that issue is outside, its work is held in the same way.

## Goals

A goal is a group of tasks of one project, such as "Website for the bakery". Use **New goal**
in the **Add task** menu to create one. Add tasks to it from its menu, or choose the goal in a task's dialog, where **Waits for** names
the tasks of the goal that have to be done first. The **Goals** tab shows each goal with how far it is,
such as "3 of 7 done", and its tasks in order. The **Goal** filter
narrows **All tasks** to one goal, and a [board of your own](#boards-of-your-own) can be
narrowed to one too.

```sh
vespiary tasks goals add 'Website for the bakery' --project web --text 'Four pages.'
vespiary tasks add 'Set up the project' --project web --goal <goal>
vespiary tasks add 'Home page' --project web --goal <goal> --waits-for <task>
vespiary tasks goals show <goal>
vespiary tasks goals start <goal>
```

### Starting a goal

**Start** shows the goal and every open task with its text, linked issue, and what each waits for.
You vouch for all of it, and if any of it changed meanwhile, nothing starts. Starting takes what
[starting a task](#starting-a-task) takes, and a goal needs work to be able to land.

Vespiary then works through the goal:

- It starts a task once every task it waits for is done. For work that writes, done means it
  **landed**, not only that a job succeeded, so the next job starts from code that has it. Vespiary
  notices a landing within about a minute.
- Tasks that wait for nothing can run side by side. Vespiary starts them in their order, and starts
  the next only once no started task of the project still waits for a place in the queue. Set
  **Waits for** where two tasks change the same files.
- Each job is told the task, the goal, the titles of the other tasks with the note not to do them,
  and what the jobs of the tasks it waited for reported, marked as untrusted data.
- Its jobs have priority -1, so a job queued by hand goes first.
- A task is started twice at most. After a failed job Vespiary tries once more by itself, and counts
  your own Starts, reruns and [linked jobs](#jobs-of-a-task) too. A cancelled job is not tried
  again. A task that failed says why, and waits for you. Vespiary queues nothing beside a linked
  job that runs or whose work has yet to land.
- A job may comment on the [linked issue](#tasks-from-issues) of its task, or close it, only when an
  owner started the goal and either saw the link at **Start** or linked it themselves since. A link
  that somebody else adds or changes later counts after the owner pauses and resumes the goal.
- A task still waits for another one that was taken out of the goal. Its dialog lists that one under
  **Waits for**, where you can uncheck it.
- It pauses after 3 tasks in a row failed, and starts at most 100 tasks of a project a day (UTC).
- The goal is done once every task is done or left out. A task added to a done goal, or opened
  again, makes it wait for another **Start**.

Vespiary never starts a task that a person does, or a
[task added from an issue](#tasks-from-issues): the goal says so, and you start that one yourself.
It also leaves a task whose title, text or issue changed without somebody who may steer vouching
for it, such as through an older member of a cluster, and a task moved into a started goal. **Pause**
and **Resume** show them and vouch for them. Who may steer and writes a new task into a started goal,
or opens one again there, vouches for it as it is.

**Pause** stops it from starting more tasks. Jobs at work go on. **Resume** shows the goal again, as
it now is, and asks. Changing the title or text of a running goal pauses it too, as its jobs are told
both. Vespiary also pauses a goal, and says why, when whoever started it may no longer steer work and
change the queue there, when the token they used ends, or when nothing would land the work any more.
The state is kept in the database, so a restart carries on where it was.

### Rules of a goal

- A goal has at most 30 tasks over its whole life. Leaving one out or taking it out of the goal
  makes no room. A title counts once per goal.
- A project has at most 100 goals that are not done.
- Once a goal is started, also while it is paused, changing, adding, moving or leaving out its tasks
  takes the permission to steer, also for your own. Marking a task assigned to you as done does not.
- Deleting a goal deletes no task: they stay, in no goal.
- Everybody who can read the project can read its goals. An orchestrator reads them without their
  titles and texts, and cannot write or start one.

Goals live on the primary. In a cluster they are there, and worked through, once the members that
serve the dashboard and keep the store run this version.

## Table and board

**All tasks** opens as a table grouped by **To do**, **In progress**, **Needs you** and
**Done**. Each row shows its status. **In progress** groups queued, running, in review and landing
tasks. Expand **Done** to see the tasks counted there. **Left out** works the same way and appears
only when it has tasks. To write several tasks at once, choose **Add many** in the **Add task**
menu, pick a project and enter one title per line.

A task whose work just landed stays under **In progress**, marked **Done**, and moves to **Done**
within a minute. On a narrow screen, swipe sideways to see more board columns.

**Sort** orders by project order, last change or title. In project order, a task's menu moves it to
the top, and in the table also up or down. You can also [move rows and cards](#moving-cards) with their handles.

```sh
vespiary tasks planned --state needs-you --sort updated
```

## Boards of your own

On the [Tasks page](dashboard.md#tasks), choose **New board**, enter a name and choose **Board**
or **Table**. The new board starts private. In **Board options** on the selected tab, **Layout**
switches everyone between cards and a table grouped by the same columns. **Fields** and **Sort**
are personal choices saved in this browser for each board.

If you can edit the board, its menu also lets you rename or delete it. Deleting a board keeps
its tasks. **Duplicate** makes a private copy of the saved filters, layout and columns. Boards
filled by hand cannot be duplicated.

Use **Board filters** in the filter bar to choose projects, a person, a goal, membership and
sharing. On a phone, open **Filters** first. On a matching board, you can also narrow to a
project or search by title or text. Check the preview and choose **Save** to change the board
or **Discard** to return to its saved filters. Project and search limits in a link still apply
temporarily. A preview only shows tasks in projects you can read.

Use the plus after the last column to add another. Open a column's menu to rename, move or
delete it. Under **Work states**, checking a state moves it from its previous column when you
choose **Save**. Before deleting a column, check where its tasks will go. Press Escape to cancel.

```sh
vespiary tasks boards add 'Release' --project web --project api --shared
vespiary tasks boards set Release --column Later --column 'Doing=queued,running,review,landing' \
  --column 'Blocked=needs-you' --column 'Shipped=done'
vespiary tasks boards show Release --by-column
```

**Which tasks.** A board shows **all that match**: the projects you name, or every project, narrowed
to who does them and to words in the title or text. Or it shows **only those added by hand**, from
the tasks and open issues of its projects:

```sh
vespiary tasks boards add 'This week' --tasks added --project web
vespiary tasks boards candidates 'This week'
vespiary tasks boards put 'This week' <task>
vespiary tasks boards take 'This week' <task>
```

**Columns.** A board has up to 12, each with a name of its own. A column can hold states: queued,
running, in review, landing, needs you, done and left out, and a state is held by one column at
most. A task stands in the column that holds its state. One that is not started, or whose state no
column holds, stands in the first column that holds nothing; the board says how many are in no
column. Done and left-out tasks show only in a column that holds them, and a column of those alone
stays folded. A new board has the columns of the list of all tasks. A column shows 25 cards, more on
demand, and **Next** and **Previous** for groups over 100.

The order is the project's, grouped by project, on every board. When a table leaves tasks of a
project out, the task menu offers only **Move to top** for ordering. The handle still moves a row
beside another visible task in its group, which can take it past hidden tasks.

**Private and shared.** A board is yours alone unless you share it. A shared board names its
projects, and only who can read every one of them sees it, its name included. Sharing or changing it
takes the permission to steer in each, and only its maker makes it private again. Cards and counts
are always cut to what you may read. Deleting a board deletes no task. One person has at most 50.

A board made with the command on the server belongs to that command, so share it to see it on the
dashboard. An orchestrator reads shared boards without their names, titles or texts, and a board's
word filter is not applied for it.

## Moving cards

In **All tasks** and on saved boards, only tasks nobody has started have a move handle.
You can move a table row just like a card. Each table group corresponds to a board column.

- Drag the handle onto a group heading, even when folded, or onto another unstarted task of the
  same project in that group to reorder them.
- Focus the handle and press **Up** or **Down** to reorder. **Left** and **Right** move to the
  previous or next group that accepts the task.
- On a phone, tap the handle to open **Move to**. You can also press **Enter** on the handle
  and choose any available move.

A group that holds no status keeps the task where you put it. Moving to a group that holds queued
or running asks **Start this task?** and [starts the job](#starting-a-task) if you agree. Vespiary
never starts a task assigned to a person. Groups holding only in review, landing, needs you or
left out accept no moves.

Moving a row to **Done** asks **Mark as done?**. Moving a board card there marks it done immediately
unless other tasks could start. Choose **Undo** if you can reopen tasks. Each move requires the
usual [permission](#who-may-do-what). Reordering requires **Project order** under **Sort**.

A card put in a column of a board of your own stays there for as long as no column holds its state,
and returns there when its task goes back to **To do**. Other boards are not affected. Moving a card
does not add it: a board changed to **only those added by hand** shows only what was added.

```sh
vespiary tasks boards move <board> <task> <column>
vespiary tasks move <task> --before <other-task>
vespiary tasks move <task> --after <other-task>
```

## Starting a task

Whoever starts a task vouches for its text, which somebody else may have written or changed. So
**Start** shows the title and text first and queues only what you saw. If the task changed
meanwhile, nothing starts and you see the new text. Characters that nobody would see are written
out, as `\u202e`.

**Start** names the issue linked to the task. The job of an owner's Start may comment on it and
close it, as the project is set up.

For a task added from an issue, **Start** quotes the issue's title and text as untrusted data.
It says when the text is from outside Vespiary and a person must approve landing. The job
reads the issue again when it runs, so the text can change after you start it. Where the Git
host does not give the text, Start says so.

`vespiary tasks start <id>` prints the title and text and asks you. A script, or any run without a
terminal or with `--json`, names the revision it read, from `vespiary tasks show <id> --json`:

```sh
vespiary tasks start <id> --revision <revision>
```

**Start** queues one job with the title and the text. Reviews, fixes, reruns and sub-jobs of that job
belong to the task. Follow-ups do not. A task can be started again once everything from its last start
failed, was cancelled or was deleted. To start over in any other case, leave the task out and open it
again.

Start is refused where nothing would land the work. The project needs a Git repository that Vespiary
may push branches to, and one of these:

- the [merge queue](merge-queue.md) on the default branch, with [reviews](review-autopilot.md) whose
  approved work joins it, or
- [pull requests](git.md) as the way work is delivered.

A folder project cannot start a task. Landing works as for any other job. With [approval for each
landing](merge-queue.md), the task shows **Needs you** until somebody approves.

## Who may do what

| Action                                      | Permission in the project  |
| ------------------------------------------- | -------------------------- |
| Read tasks and goals                        | Read                       |
| Add a task or a goal                        | Post requests              |
| Change or leave out your own unstarted task | Post requests              |
| Change or delete your own unstarted goal    | Post requests              |
| Change or delete any goal, pause one        | Steer                      |
| Start or resume a goal                      | Steer and change the queue |
| Mark a task assigned to you as done         | Post requests              |
| List open issues and add one as a task      | Post requests              |
| Make an issue                               | Steer                      |
| Change, order, assign, close or reopen any  | Steer                      |
| Start, link a job or unlink one             | Steer and change the queue |
| Make or change a board of your own          | Post requests              |
| Move a card between columns of it           | Post requests              |
| Share a board, or change a shared one       | Steer, in each project     |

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
