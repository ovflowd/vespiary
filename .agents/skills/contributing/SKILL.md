---
name: contributing
description: Use when writing or changing Vespiary's code, tests or docs.
---

# Contributing

[CONTRIBUTING.md](../../../CONTRIBUTING.md) has setup, style, the gate and
[where each kind of change goes](../../../CONTRIBUTING.md#changing-what-vespiary-does). This page is
the order to work in.

Also read [Testing](testing.md), and [Dashboard](dashboard.md) for a change people can see.

## Table of Contents

- [Before writing](#before-writing)
- [While writing](#while-writing)
- [Secrets in output](#secrets-in-output)
- [Branches and merges](#branches-and-merges)
- [Before handing over](#before-handing-over)

## Before writing

- **Design first** if the change affects what can be merged or who may approve it. Write a short
  design and have someone else read it. Check the recorded
  [decisions](../../../docs/decisions.md) before proposing a new rule.
- **Reuse first.** Look for an existing helper for files, modes, processes, errors and paths. Copy
  the newest pattern, not the most common one.
- **Read both ways**: every caller of what you change, and every function you call, down to the code
  that writes, runs or sends something.
- **Keep it small.** Add no setting, helper or layer for a case nobody has.

## While writing

- **Install layouts differ**: with and without an [agent user](../../../docs/security.md#agent-user)
  (a separate system account that jobs run as), service and user install, one machine or a
  [cluster](../../../docs/cluster.md), SQLite and PostgreSQL, Linux, macOS and Windows. Say which your
  change touches and which you tried.
- **Nodes update one at a time.** A new field, state or failure text must work when the primary (the
  main node) or a satellite (another node) is still on the older version. Say in the changelog which
  to update first.
- **With an agent user**, the daemon and jobs are different users in one group. A file a job makes
  must stay usable by the daemon, and a file the daemon runs or trusts must not be changeable by a
  job. Check modes and the umask on both sides.
- **Check rights at the last step.** Before anything lands, check again the right of whoever the
  landing rests on, a person who approved or the giver of a standing approval, not only when they
  gave it.
- **Missing proof is not a pass.** Where proof is required, an empty, unreadable or missing answer,
  such as no required check, an unprotected branch or a host that cannot be read, leaves the decision
  to a person.
- **Error messages** say what is wrong and what to do.
- **Shortened output** that an agent has to act on keeps its end and names what failed. The start of
  a test run says little.

> [!IMPORTANT]
> Do not tell a person, in a message, doc or release note, to run Git or delete a path inside a
> folder that jobs can write to, unless the conditions for doing so safely in
> [docs/security.md](../../../docs/security.md) are met and stated. A job may have planted something
> there.

## Secrets in output

- Mask the whole text first and cut it afterwards. A cut can remove the line that marked the rest as
  a secret.
- Every new way of showing output, such as a list of names, a summary or a second length, is a new
  masking path. Compare old and new masking on many generated inputs, not a few examples.

## Branches and merges

- Merge `main` into a long-lived branch as soon as `main` changes, and run the full gate on the
  result. Do the same after collecting several branches together.
- After a merge, read the files Git merged by itself where both sides changed one area. A symbol can
  end up declared twice, and a rule one side added may not reach code the other side added or moved.
- A refactor that moves files uses rename-only commits. A split moves whole functions unchanged and
  lists old and new places. A mechanical change comes with the script that made it, so other branches
  can run it.

## Before handing over

- Run the [tests](testing.md) for your change.
- Update the docs for what a user can notice, and [the CLI page](../../../docs/cli.md) for a CLI
  change. A changed route or schema needs `node --run docs:api`, and a changed MCP tool
  `node --run docs:mcp`.
- Add to `CHANGELOG.md`. Say what stops working after an upgrade and what the owner has to do.
- Follow Conventional Commits, and name AI help (`Assisted-by:`).
