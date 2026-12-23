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
`"links": {"issues": ["#123"], "board": "Engineering", "milestone": "0.3.0"}`.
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
