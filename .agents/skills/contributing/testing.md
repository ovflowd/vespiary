# Testing

[CONTRIBUTING.md](../../../CONTRIBUTING.md#setup) explains the gate and its options.

## Table of Contents

- [What to run](#what-to-run)
- [Writing tests](#writing-tests)
- [Stories](#stories)
- [When a check fails](#when-a-check-fails)
- [Running safely](#running-safely)

## What to run

- **While working**: `npm run test:quick` picks Node tests from the changed files and leaves out the
  slow ones that are not near them. `npm run test:changed` runs those too.
- **Before handing over**: `npm run gate -- --changed`, once. A quick pass does not replace it.
- **Everything**: `npm run gate` runs every step. `npm test` runs only the Node tests. The full gate
  must pass before a release.

## Writing tests

- A fix needs a test that fails without it. Run it both ways.
- Do not assume anything about the machine, such as an empty `/tmp`, a normal clone, a working
  sandbox or a fresh `/proc`. Build what the test needs.
- Test SQL, queue and store changes on PostgreSQL too (`VESPIARY_TEST_PG_URL`). It returns JSON
  columns already parsed, so read them with `fromJson`, not `JSON.parse`.

## Stories

The stories in one file share a page, and `localStorage` also survives into the next file.

- Each story sets up the state it reads and mocks every request its component makes.
- A story that passes alone and fails in the full run points at shared state. Reproduce it with a
  fixed shuffle seed and one worker before fixing.

## When a check fails

- If your change did not cause it, say which check failed and why you think so. Do not edit product
  code or tests to get green, or add it to `test/known-failures.json` unless the owner asks.
- Install dependencies in a worktree with `HUSKY=0 npm ci` instead of linking `node_modules`. With a link,
  one static test about vendored packages fails.

## Running safely

- Run one full suite, and one full story run, at a time on a machine.
- Point `TMPDIR` at a folder on disk. A full run can fill one that is held in memory.
