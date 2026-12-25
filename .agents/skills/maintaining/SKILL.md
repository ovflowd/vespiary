---
name: maintaining
description: Use when reviewing changes, running Vespiary jobs, landing or releasing.
---

# Maintaining

Also read [Jobs and landing](jobs-and-landing.md) before queuing or landing work, and
[Releasing](releasing.md) before a release.

## Reviewing

- Start from what the change claims, then look for what else it changes: permissions, environment,
  defaults, stored data and upgrade behavior.
- "No behavior change" is a claim to check, most of all around who may approve, answer or see
  something.
- A green run proves only what it ran. Check that the new test fails without the change.
- A change to permissions, approvals, the sandbox, signing or file ownership gets a
  [security review](../security-audit/SKILL.md) before it lands.
- Give one verdict (land, land with changes, or no), with findings ranked and each marked as run or
  read.

## Keeping knowledge

Write a fact once, where the next person looks for it.

| What                       | Where                                           |
| -------------------------- | ----------------------------------------------- |
| How Vespiary behaves       | [docs](../../../docs/README.md)                 |
| Why it was chosen          | [docs/decisions.md](../../../docs/decisions.md) |
| What a user notices        | [CHANGELOG.md](../../../CHANGELOG.md)           |
| How to work on the project | [These guides](../../README.md)                 |

Do not keep session logs.
