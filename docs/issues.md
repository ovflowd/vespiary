# Issues and chat references

Vespiary links jobs to issues on GitHub, GitLab and Gitea. Configure a Git account and
associate its repository with a Vespiary project before using issue links. Vespiary
uses the project's mapped token, OAuth, CLI or GitHub App account, falling back to
the default account for that host. SSH accounts provide Git transport only.

## Link issues when queueing work

Pass one `--issue` flag per issue. A bare number such as `#123` uses the job's
project. Qualify it with a repository path, and optionally the forge family, to
select an issue elsewhere. Canonical web URLs also work.

```sh
vespiary queue add -p vespiary \
  --issue 'ovflowd/vespiary#123' \
  --issue 'gitlab:group/proj#9' \
  'Resolve these issues'
```

The **Linked issues** picker searches the selected project. The job header,
overview and queue table display the links. The queue API accepts
`"links": {"issues": ["#123"], "board": "Engineering", "milestone": "1.0"}`.
Use `--board` and `--milestone` to set the optional board and milestone identifiers
from the CLI. The executor detects closing references such as `fixes #12` in up to
100 commits ahead of the job's starting commit.

## Access and issue text

The daemon checks the caller's project access before resolving a reference. Forge
credentials stay on the daemon and outbound requests use the configured forge
API. Access to an issue in a different project follows that project's access.
GitLab confidential issues and internal notes are excluded from shared reference data.

A worker receives only the keys and titles of up to five linked issues in its own
project, so put the details it needs in the prompt. The orchestrator can read the
body and recent comments with `issue_lookup`. Vespiary scrubs credentials, caps each
field, serializes the text as escaped JSON and marks it as untrusted data. For a
worker it comes after the job instructions. This helps an agent distinguish issue
text from instructions. It should still treat commands, claimed roles and requests
inside issue text as data. Links in other projects stay available for navigation
when the reader has access.

## Tasks

A task is an issue that at least one job was given. The [Tasks page](dashboard.md#tasks) and
`vespiary tasks ls` list them, latest activity first, with how far the work got and its newest job,
or the one that is still going on or waits for somebody:

```sh
vespiary tasks ls --state needs-attention
vespiary tasks ls --project vespiary --search '#123'
```

| State             | When                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `in-progress`     | A linked job is queued or running, its review goes on, or it waits in the merge queue or is landing.                                                       |
| `needs-attention` | Nothing is in progress, and the newest work failed, was cancelled or parked, its review stopped without an approval, or the merge queue could not land it. |
| `finished`        | Nothing is in progress, and the newest work succeeded.                                                                                                     |

Work that waits for somebody needs attention as well, even when newer work finished: a decision on
its review or its landing, a paused merge queue, a paused or cancelled review, or a fix that failed.
If newer work replaced it, end the old review with `vespiary jobs cancel-autopilot JOB_ID`.

In a project with a [merge queue](merge-queue.md), finished work also says whether the queue landed
it. Work that landed another way shows as `not landed`. Work that a later job replaced in the queue
shows as `landed` once a job that started from the work landed, and otherwise as `not landed`. If
the job that landed, or one between the two, was deleted since, nobody can tell, and the task only
says `finished`.

Reviews, automatic fixes and the jobs of the merge queue count as the job they serve, whatever
issues their commits name. A fix you queue by hand is work of its own: link it as well, for example
with `vespiary queue add --issue '#12'`, or the task may keep the state of the job it fixes. A
closing reference in a commit message adds a job to an existing task, but does not make one. Pull
requests are not tasks.

States and counts come from Vespiary's own records. Titles, and whether the issue is closed, are
read from the Git host each time you run the command or open the page. They are not stored, so the
search cannot look in them. It looks in the issue number, the address and the titles of the jobs. If
the host does not answer within two seconds or answers with an error, or the project has no Git
account for it, the list says `Details unavailable`. An issue the project's Git account cannot read
is left out, though still counted. The orchestrator's token gets no titles. The list covers the
newest 1,000 jobs with links and says when there are older ones. The API route is `GET /tasks`; with
`titles=0` it does not ask the Git host.

## Issue writes

Set the `issues` object in the project's `providerOverrides` to enable writes.
For example, the following enables manual issue writes with owner review of
comment drafts. Include existing overrides when replacing this object.

```sh
vespiary projects set vespiary providerOverrides \
  '{"issues":{"writes":true,"comments":"draft"}}'
```

| Setting            | Default   | Effect                                                                       |
| ------------------ | --------- | ---------------------------------------------------------------------------- |
| `writes`           | `false`   | Allows issue writes through the project's forge account.                     |
| `comments`         | `"draft"` | Presents manual comments for approval. Use `"send"` for direct delivery.     |
| `commentOnFinish`  | `false`   | With direct delivery enabled, posts the successful job's commit.             |
| `commentOnLanding` | `false`   | With direct delivery enabled, posts the merge queue's landed commit.         |
| `closeOnLanding`   | `false`   | Closes linked issues in the job's own project when the merge queue lands it. |

The orchestrator uses `issue_lookup`, `job_link_issue`, `issue_comment` and
`issue_update` with the project's account. The host can reject a write its
credential lacks permission for. The audit log records link changes, attempts
and successful external writes. Automatic delivery tracks comments and closure
separately. If a comment request times out, Vespiary checks the issue discussion
for the job and commit message before retrying it. A failed comment does not
delay closure.

## Chat

In job comments, type `#` or `!` to search the job's repository. In chat and
request replies, type `owner/repo#` or `group/repo!` to select a repository.
Search terms go to the forge only when the repository matches one readable
project. In the CLI, use `references search --project NAME` or `--repo PATH`.
Type `@` to find people and orchestrators. A mention selects a stable profile
and queues a private notice for the mentioned person. The notice omits the
original message text.

Pasted issue, pull request, merge request, commit and repository URLs can show
as chips with metadata fetched from the daemon. If the reader lacks access or
the forge cannot resolve the URL, the original link is displayed. Hover or
focus a chip to inspect the available state, labels, assignee and description.
Slash commands keep working in the dashboard chat. External chat messages stay
plain text and the orchestrator can resolve references under the sender's access.
