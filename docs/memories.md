# Memories

Open **Memory** in the dashboard. **All** shows the notes you can read.
Choose **Shared** for install-wide notes, **Projects** for notes across all
projects you can access or **Mine** for personal notes. Each project note
shows its project name. Use the **Project** filter to narrow the list to one
project or choose **All projects** to see them together again.
Search by text or add tags one at a time.
Each card shows how many jobs used the note and when it was last used. A
suggestion shows neither, because no job receives it yet.
Archive a note to stop using it, and choose **Restore** under **Archived** to
use it again.

## Test memory retrieval

Owners can open **Test memory retrieval** with the magnifying glass in the
**Memory** header. Choose a job project and describe a task or pick an example.
Enter starts a new line. Press Ctrl+Enter (Cmd+Enter on Mac) or choose **Run**
to see which notes a job you request would receive. Check **Not included** for
the reasons other notes were left out. The budget uses the same conservative
UTF-8 byte limit as jobs. Previewing leaves usage counts and last-used times
unchanged.

The **match score** estimates relevance on a scale from 0 to 100. It cannot
predict what an agent will do. Each matching tag adds five points. Each task
word of three or more characters that appears in the title or body adds one,
also inside a longer word. For this, only the first 100 different task words count.
Semantic similarity of at least 0.5 adds four times the similarity. The dashboard rounds
`100 × points / (points + 5)` to the nearest integer. A single word hit scores
17 even when it is the best match. One tag alone scores 50.

Each list shows the strongest matches first. Pins and recency can put a note
with a zero score into a job. A strong match can still exceed the budget.
Notes excluded before ranking, such as archived notes, have no score.

## Context

Jobs receive active, unexpired notes from Shared, their project and their
requester's Mine when a person is known. Pins come first, then matching tags
and words, with recent updates breaking ties. Whole notes must fit the budget.
A job links to the current versions you can still read. Deleting a note
removes its links. Orchestrator direct messages receive shared and personal
context when the daemon's orchestrator reads open chat requests.

Beside the notes, a job is told up to ten of its project's
[known flaky tests](ci-observe.md#tests-that-failed-by-chance), up to 2,000 bytes. These are
measured, not suggested, so they need no yes, and `swarm.memoryTokens` does not change them. They
are marked as untrusted data, and checks decide as before.

## History

An edit keeps the text it replaces: title, body and tags, up to the 20 newest.
Open **History** on a note you can edit to compare them and choose **Restore**
to put one back. The current text then moves to the history. Deleting a note
deletes its history. Exports carry the current text only.

Suggested and archived notes and earlier texts appear as plain text, because
rendered Markdown leaves out parts that a job still receives.

## Cleanup

The [janitor](configuration.md#janitor) archives shared and project notes that

- have expired,
- repeat a note saved later in the same place, with the same title, text, tags
  and expiry, or
- went to no job or direct message for `janitor.memoryUnusedDays` (90), while
  at least 20 jobs started that could have used them.

It never deletes a note and leaves pinned notes, suggestions and personal notes
alone. Pin a note to keep it. A copy you restore stays. **Logs** shows why
a note was archived and links to it.

Notes are cleaned on the leader. To see what a full pass there would archive, run
`vespiary janitor run --full`, or choose **Full pass** and **Dry run** under
**Housekeeping** on the Nodes page.

## CLI and REST

The local socket has no personal identity, and API tokens get no private notes.
Use a passkey session for Mine. The CLI accepts a JSON object, a file with an
`@` prefix or standard input with `-`. Keep exports private.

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

To approve or reject several together, read each suggestion first. Copy the
`id` and `revision` of each one into `targets`. For example, to accept two notes
through the CLI, run

```sh
vespiary memory approve '{"targets":[{"id":"mem_a","revision":"REV_A"},{"id":"mem_b","revision":"REV_B"}]}'
```

Use `reject` with the same input to discard them. Each decision has its own
audit entry. If any note changed or is outside your permissions, the whole
batch rolls back. List the pending notes again before retrying.

Use `"scope":"project"` to list notes across accessible projects. Add
`projectId` to narrow the list to one project. Creating a project note
requires a `projectId`.

Use `list` with `facets: true` to include counts by scope, project and status
and the available tags across matching pages. Owners can send `retrieve` with
`projectId` and the task description in `body` for a retrieval preview.

See [security](security.md#memory-privacy) and [settings](configuration.md).

## Local ranking

In **Integrations → Models**, install `nomic-embed-text:v1.5` on the node
handling retrieval. Check the installed list there or run these commands
with your node name.

```sh
vespiary models pull nomic-embed-text:v1.5 --node workstation
vespiary models ls
```

Set `swarm.memoryEmbeddingModel` to another installed embedding model or
`null` to disable embeddings. They stay off until Vespiary finds the model on
an Ollama [it uses](providers.md#whose-server-is-used), and it checks the local
inventory and weights before inference. It encrypts vectors with the text, refreshes
them on edits and indexes up to 32 missing vectors per retrieval. A cosine
similarity of at least 0.5 adds up to four points. A matching tag adds five
and a matching word adds one. Pins always come first. Scored notes need a
match to appear. Missing vectors, incompatible responses and unavailable
models fall back to tag, word and recency ranking within the same budget.

## Suggestions from jobs

Agents suggest what they learned: a job can propose a lasting fact about its
project with the `memory_add` [tool](mcp.md#memory-tools). No job receives a
suggestion before a person accepts it. The number beside **Memory** in the
sidebar counts those waiting for you. Choose **Suggested** to follow the source
job, edit a suggestion, accept it or discard it. You accept the exact text on
the card, and the dashboard asks first with that text. It also asks before it
discards one, which removes it for good. If the job edited it meanwhile, the
card shows the new text first.

To review several suggestions together, check their cards and open **Actions**.
**Accept**, **Discard** and **Merge** count only suggestions you can change.
**Merge** counts those with a “Says nearly the same as” match and shows how
many records it skips. Choose the selected cards or all matches across all
pages. Expand a title to read the exact text before you confirm. **Discard**
permanently deletes the suggestions.

One request covers the batch. If a check fails, no notes change. The dialog
identifies the problem so you can refresh and review the selection again.
With the API, send `targets` instead of a single `id` for `approve`, `reject`,
`merge` or `delete`. Include each note's `id` and `revision`. For `merge`, also
include `into` with the `id` and `revision` from that suggestion's `repeats`.
One request takes at most 2000; select fewer and repeat for more.

At most 10 suggestions of one job wait at a time, and at most 100 in one place.
Vespiary refuses a suggestion that repeats a note there. With
`swarm.memoryTokens` at 0, jobs neither receive nor suggest notes.

Jobs often learn the same thing. A card says so when its note shares most of
its words with an earlier one in the same place. Choose **Merge** to put the
note's title and text below the earlier note's text and add its tags. For a
suggestion the dashboard asks first. Nothing
is left out, so shorten the merged note with **Edit** if it says something
twice. It keeps the later expiry date, or none if either note had none.

The merged note goes to **Archived**, also if it was still a suggestion. To
undo a merge, restore it there and restore the earlier text from **History**.
When several suggestions change the same note in one batch, **History** saves
the text from before the batch once.

A job can receive its requester's notes from **Mine**, and its suggestions may
repeat them. If you are an owner, only you see those suggestions until you
accept them. For anyone else, such a job can only suggest notes for **Mine**.
A job that read several people's notes cannot suggest any.

### Suggestions from a local model

A local model can also read finished jobs for facts their agents did not
suggest. Install a generation model and enable it for selected project IDs.
For example, replace the example ID with the ID from your project list.

```sh
vespiary config set swarm.memorySuggestionModels '{"p_example":"qwen3:4b"}'
```

After a successful job the daemon can use its scrubbed result or summary
to suggest up to three project decisions, conventions or gotchas. It tries
once per five minutes per project and skips jobs that read personal notes
and their continuations, even after the notes are deleted.
These are off by default and never target Shared or Mine. Generation
runs in the background. If the model fails, the job still succeeds.

## Markdown files

Select a writable scope in Memory. In **Projects**, select one project
for file actions. In **All**, file actions use **Shared**
for owners and **Mine** for other people. **Import Markdown** accepts individual
files such as CLAUDE.md, AGENTS.md and MEMORY.md or a folder of notes.
Review the preview, then select **Import for review**. **Export Markdown**
downloads the selected scope and status as MEMORY.md. It includes titles
and bodies only. Use JSON for tags and lifecycle settings.

```sh
vespiary memory preview '{"scope":"shared"}' AGENTS.md
vespiary memory preview '{"scope":"shared"}' ./notes
vespiary memory import '{"scope":"shared"}' ./notes
vespiary memory export '{"scope":"shared","status":"active","format":"markdown"}' > MEMORY.md
```

The CLI reads local Markdown files recursively, skips hidden entries and refuses
symlinks. It counts up to 500 entries including directories, at most 32 levels
deep. For REST, send `preview` and then `import` with `scope`, `projectId`
for projects, and `files` containing objects with `name` and `text`. Each
heading starting with one to six hashes starts a section outside fenced
code. Leading text uses the filename. Keep batches within 800 KB and 500
sections, with at most 160 characters per title and 8,000 per body.
Matching bodies in the destination or batch count as duplicates regardless
of case and whitespace. File imports always start pending.
