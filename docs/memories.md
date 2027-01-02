# Memories

Open **Memory** in the dashboard. **All** shows the notes you can read, **Shared** install-wide
ones, **Projects** project notes and **Mine** personal ones. In Projects, the **Project** filter
narrows to one project. Search by text or add tags one at a time. A card shows how many jobs used
the note and when, except a suggestion, which no job receives yet. Its actions are icon buttons with
tooltips. **Archive** stops the use of a note, and **Restore** under **Archived** brings it back.

Memory shows two cards per row on wide screens and one on narrow screens. Use the page numbers
and **Rows** to browse. The link keeps your page and filters. Changing a filter starts on page one.
**Select page** checks the visible cards. **Select all matching** includes every page of the filtered
list. Changing pages clears the selection. If another person changes which cards belong on this
page, choose **Refresh memories** when you are ready to see them.

## Test memory retrieval

Owners open **Test memory retrieval** with the magnifying glass in the **Memory** header. Choose a
job project and describe a task, or pick an example. Ctrl+Enter (Cmd+Enter on Mac) or **Run** shows
the notes a job you request would receive, and **Not included** says why others were left out. The
budget is the same UTF-8 byte limit as for jobs. A preview changes no usage counts or last-used
times.

The **match score** estimates relevance from 0 to 100, not what an agent will do. Each matching tag
adds five points. Each task word of three or more characters that appears in the title or body, also
inside a longer word, adds one, counting the first 100 different words. Semantic similarity of at
least 0.5 adds four times the similarity. The score is `100 × points / (points + 5)`, rounded. So a
single word hit scores 17 even as the best match, and one tag alone 50.

The strongest matches come first. Pins and recency can put a note with a zero score into a job, and
a strong match can still exceed the budget. Notes excluded before ranking, such as archived ones,
have no score.

## Context

Jobs receive active, unexpired notes from Shared, their project and, when a person is known, their
requester's Mine. Pins come first, then matching tags and words, recent updates breaking ties. Whole
notes must fit the budget. A job links to the current versions you can still read, and deleting a
note removes its links. The orchestrator's direct messages get shared and personal context when the
daemon's orchestrator reads open chat requests.

A job is also told up to ten of its project's [known flaky
tests](ci-observe.md#tests-that-failed-by-chance), up to 2,000 bytes. These are measured, so they
need no yes, and `swarm.memoryTokens` does not change them. They are marked as untrusted data, and
checks decide as before.

## History

An edit keeps the replaced title, body and tags, up to 20 versions. **History** on a note you can
edit compares them, and **Restore** puts one back, moving the current text into the history.
Deleting a note deletes its history. Exports carry only the current text.

Suggested and archived notes and earlier texts show as plain text, because rendered Markdown leaves
out parts that a job still receives.

## Cleanup

The [janitor](configuration.md#janitor) archives shared and project notes that

- have expired,
- repeat a note saved later in the same place, with the same title, text, tags
  and expiry, or
- went to no job or direct message for `janitor.memoryUnusedDays` (90), while
  at least 20 jobs started that could have used them.

It never deletes a note, and leaves pinned notes, suggestions and personal notes alone. Pin a note
to keep it. A copy you restore stays. **Logs** shows why a note was archived and links to it.

Notes are cleaned on the leader. To see what a full pass would archive there, run `vespiary janitor
run --full`, or choose **Full pass** and **Dry run** under **Housekeeping** on the Nodes page.

## CLI and REST

The local socket has no personal identity, and API tokens get no private notes, so use a passkey
session for Mine. The CLI takes a JSON object, a file with an `@` prefix or standard input with `-`.
Keep exports private.

```sh
vespiary memory create '{"scope":"shared","title":"Tests","body":"Tests use Node 24.","tags":["node"]}'
vespiary memory search '{"search":"Node","tags":["node"]}'
vespiary memory export '{"scope":"shared"}' > notes.json
vespiary memory import @notes.json
vespiary memory list '{"status":"pending"}'
vespiary memory approve '{"id":"mem_example","revision":"REVISION_FROM_LIST"}'
vespiary memory merge '{"id":"mem_new","revision":"REVISION_FROM_LIST","into":{"id":"mem_old","revision":"REVISION_FROM_REPEATS"}}'
vespiary memory history '{"id":"mem_example"}'
vespiary memory restore '{"id":"mem_example","version":12}'
```

POST a JSON object to [the API](api.md) at `/api/v1/memories`. Set `action`
to `list` (optional search, tags, scope, projectId, status, limit and offset),
`create` (scope, title, body, optional tags, pinned and expiresAt in epoch
milliseconds, plus projectId for projects), `export` or `import` (items array,
up to 500 records per batch). Imports create copies. Supply an id for
`update`, `pin` (pinned false to unpin), `archive`, `delete`, `approve`,
`reject`, `merge`, `history` or `restore`. `approve` also needs the `revision` that `list`
shows for the note, so it accepts the text you read and nothing newer. `merge`
needs it too, and in `into` the `id` and `revision` that `repeats` lists. Add a
`version` from the history to restore that text, or leave it out to bring an
archived note back. The CLI uses these action names too.

To approve or reject several together, read each suggestion first, then copy its `id` and `revision`
into `targets`:

```sh
vespiary memory approve '{"targets":[{"id":"mem_a","revision":"REV_A"},{"id":"mem_b","revision":"REV_B"}]}'
```

`reject` takes the same input. Each decision has its own audit entry. If any note changed or is
outside your permissions, the whole batch rolls back, so list the pending notes again before you
retry.

`"scope":"project"` lists notes across your projects, and `projectId` narrows to one. Creating a
project note needs a `projectId`.

`list` with `facets: true` adds counts by scope, project and status, and the tags across matching
pages. Owners can send `retrieve` with `projectId` and the task description in `body` for a preview.

See [security](security.md#memory-privacy) and [settings](configuration.md).

## Local ranking

In **Integrations → Models**, install `nomic-embed-text:v1.5` on the node that handles retrieval.
Check the installed list there, or run these with your node name:

```sh
vespiary models pull nomic-embed-text:v1.5 --node workstation
vespiary models ls
```

`swarm.memoryEmbeddingModel` takes another installed embedding model, or `null` to turn embeddings
off. They stay off until Vespiary finds the model on an Ollama [it
uses](providers.md#whose-server-is-used), and it checks the local inventory and weights before
inference. It encrypts vectors with the text, refreshes them on edits and indexes up to 32 missing
ones per retrieval. A cosine similarity of at least 0.5 adds up to four points, a matching tag five
and a matching word one. Pins come first, and scored notes need a match to appear. Missing vectors,
incompatible responses and unavailable models fall back to tag, word and recency ranking within the
same budget.

## Suggestions from jobs

A job can propose a lasting fact about its project with the `memory_add`
[tool](mcp.md#memory-tools). No job receives a suggestion before a person accepts it. The number
beside **Memory** in the sidebar counts those waiting for you. Under **Suggested**, follow the
source job, edit, accept or discard a suggestion. You accept the exact text on the card, and the
dashboard asks first, showing that text. It also asks before a discard, which removes the suggestion
for good. If the job edited it meanwhile, the card shows the new text first.
When the last suggestion is handled, **Suggested** switches to **Active** and keeps your other
filters.

To review several, check their cards and open **Actions**. **Accept**, **Discard** and **Merge**
count only suggestions you can change. **Merge** counts those with a “Says nearly the same as” match
and shows how many it skips. Choose the selected cards or all matches across pages, and expand each
title to read the exact text before you confirm. **Discard** deletes them permanently.

One request covers the batch: if a check fails, no note changes, and the dialog names the problem.
In the API, send `targets` with each note's `id` and `revision` instead of one `id` for `approve`,
`reject`, `merge` or `delete`, and for `merge` also `into` with the `id` and `revision` from that
suggestion's `repeats`. One request takes at most 2000.

At most 10 suggestions of one job wait at a time, and 100 in one place. Vespiary refuses one that
repeats a note there. With `swarm.memoryTokens` at 0, jobs neither receive nor suggest notes.

Jobs often learn the same thing, and a card says when its note shares most of its words with an
earlier one in the same place. **Merge** puts its title and text below the earlier note's text and
adds its tags. For a suggestion, the dashboard asks first. Nothing is left out, so shorten the
result with **Edit**. It keeps the later expiry date, or none if either had none.

The merged note goes to **Archived**, also a suggestion. To undo a merge, restore it there and
restore the earlier text from **History**. When several suggestions of a batch change one note,
**History** saves the text from before the batch once.

A job can receive its requester's **Mine** notes, and its suggestions may repeat them. If you are an
owner, only you see those suggestions until you accept them. For anyone else, such a job can only
suggest notes for **Mine**. A job that read several people's notes cannot suggest any.

### Suggestions from a local model

A local model can also read finished jobs for facts their agents did not suggest. Install a
generation model and enable it for chosen project IDs:

```sh
vespiary config set swarm.memorySuggestionModels '{"p_example":"qwen3:4b"}'
```

After a successful job the daemon can suggest up to three project decisions, conventions or gotchas
from its scrubbed result or summary. It tries once per five minutes per project and skips jobs that
read personal notes, and their continuations, even after the notes are deleted. This is off by
default and never targets Shared or Mine. Generation runs in the background, and a model failure
leaves the job successful.

## Markdown files

Select a writable scope in Memory. In **Projects**, select one project for file actions. In **All**,
they use **Shared** for owners and **Mine** for others. **Import Markdown** takes files such as
CLAUDE.md, AGENTS.md and MEMORY.md, or a folder of notes. Review the preview, then choose **Import
for review**. **Export Markdown** downloads the selected scope and status as MEMORY.md with titles
and bodies only. Use JSON for tags and lifecycle settings.

```sh
vespiary memory preview '{"scope":"shared"}' AGENTS.md
vespiary memory preview '{"scope":"shared"}' ./notes
vespiary memory import '{"scope":"shared"}' ./notes
vespiary memory export '{"scope":"shared","status":"active","format":"markdown"}' > MEMORY.md
```

The CLI reads Markdown files recursively, skips hidden entries and refuses symlinks. It counts up to
500 entries, directories included, at most 32 levels deep. In the API, send `preview` and then
`import` with `scope`, `projectId` for projects and `files`, objects with `name` and `text`. Each
heading of one to six hashes outside fenced code starts a section, and leading text uses the
filename. A batch has at most 800 KB and 500 sections, a title 160 characters and a body 8,000.
Matching bodies in the destination or batch are duplicates, whatever case and whitespace. File
imports always start pending.
