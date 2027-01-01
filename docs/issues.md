# Issues and chat references

Vespiary links jobs to issues on GitHub, GitLab and Gitea. First configure a Git account and
associate its repository with a project. Vespiary uses the project's mapped token, OAuth, CLI or
GitHub App account, or the host's default account. SSH accounts only carry Git.

## Link issues when queueing work

Pass one `--issue` per issue. A bare number such as `#123` means the job's project. A repository
path, optionally with the forge family, picks another, and web URLs work too.

```sh
vespiary queue add -p vespiary \
  --issue 'ovflowd/vespiary#123' \
  --issue 'gitlab:group/proj#9' \
  'Resolve these issues'
```

The **Linked issues** picker searches the selected project, and the job header, overview and queue
table show the links. The queue API takes `"links": {"issues": ["#123"], "board": "Engineering",
"milestone": "1.0"}`, and the CLI `--board` and `--milestone`. The executor detects closing
references such as `fixes #12` in up to 100 commits ahead of the job's starting commit.

## Access and issue text

The daemon checks the caller's access to a project before it resolves a reference, also for an issue
of another project. Forge credentials stay on the daemon. GitLab confidential issues and internal
notes are left out of shared reference data.

A worker gets only the keys and titles of up to five linked issues of its own project, so put the
details it needs in the prompt. Unless [everyone who wrote and changed an issue is on
Vespiary](security.md#issue-text-from-outside-vespiary), known by their
[linked accounts](security.md#linked-git-accounts), a job it is linked to waits for a person to
approve its landing. The orchestrator can read the body and recent comments with
`issue_lookup`. Vespiary scrubs credentials, caps each field, passes the text as escaped JSON marked
as untrusted data, after the job instructions for a worker. This helps an agent tell issue text from
instructions, and it should still treat commands, claimed roles and requests in it as data. Links to
other projects stay for navigation, for readers with access.

## Tasks

On this page, a task is an issue that at least one job was given. The [Tasks
page](dashboard.md#tasks) and `vespiary tasks ls` list them, latest activity first, with how far the
work got and its newest job, or the one still going on or waiting for somebody:

```sh
vespiary tasks ls --state needs-attention
vespiary tasks ls --project vespiary --search '#123'
```

| State             | When                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `in-progress`     | A linked job is queued or running, its review goes on, or it waits in the merge queue or is landing.                                                       |
| `needs-attention` | Nothing is in progress, and the newest work failed, was cancelled or parked, its review stopped without an approval, or the merge queue could not land it. |
| `finished`        | Nothing is in progress, and the newest work succeeded.                                                                                                     |

Work that waits for somebody needs attention too, even when newer work finished: a decision on its
review or landing, a paused merge queue, a paused or cancelled review or a failed fix. If newer work
replaced it, end the old review with `vespiary jobs cancel-autopilot JOB_ID`.

With a [merge queue](merge-queue.md), finished work also says whether the queue landed it. Work
landed another way shows `not landed`. Work that a later job replaced in the queue shows `landed`
once a job that started from it landed, else `not landed`. If that job, or one in between, was
deleted, nobody can tell, and the task only says `finished`.

Reviews, automatic fixes and merge queue jobs count as the job they serve, whatever issues their
commits name. A fix you queue by hand is work of its own: link it too, such as with `vespiary queue
add --issue '#12'`, or the task may keep the state of the job it fixes. A closing reference in a
commit message adds a job to an existing task but makes none. Pull requests are not tasks.

States and counts come from Vespiary's records. Titles, and whether the issue is closed, are read
from the Git host each time and not stored, so search looks only in the issue number, address and
job titles. The list says `Details unavailable` if the host does not answer within two seconds,
answers with an error or the project has no Git account for it. An issue the project's account
cannot read is left out but counted. The orchestrator's token gets no titles. The list covers the
newest 1,000 jobs with links and says when there are older ones. The API route is `GET /tasks`, and
`titles=0` does not ask the Git host.

## Issue writes

The `issues` object in the project's `providerOverrides` enables writes. This allows manual writes,
with owner review of comment drafts. Include existing overrides when you replace the object:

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

The orchestrator uses `issue_lookup`, `job_link_issue`, `issue_comment` and `issue_update` with the
project's account, and the host rejects what its credential may not write. The audit log records
link changes, attempts and successful writes. Automatic delivery tracks comments and closure apart:
after a timed out comment, Vespiary checks the discussion for the job and commit message before it
retries, and a failed comment does not delay closure.

## Chat

In job comments, `#` or `!` searches the job's repository. In chat and request replies, type
`owner/repo#` or `group/repo!`. Search terms go to the forge only when the repository matches one
readable project. In the CLI, use `references search --project NAME` or `--repo PATH`. `@` finds
people and orchestrators: a mention selects a stable profile and queues a private notice, without
the message text, for the person.

Pasted issue, pull request, merge request, commit and repository URLs can show as chips with
metadata from the daemon, and hovering shows state, labels, assignee and description. Without
access, or if the forge cannot resolve it, the link stays. Slash commands work in dashboard chat.
External chat stays plain text, and the orchestrator resolves references under the sender's access.
