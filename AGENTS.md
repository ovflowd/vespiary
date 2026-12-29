# Working on Vespiary

Vespiary runs coding agents with people's provider accounts and git credentials. Each machine runs
one Node.js daemon, which starts one process per job. In a cluster, only the leader also runs the
orchestrator (the agent that manages the work).

Start with [CONTRIBUTING.md](CONTRIBUTING.md) for setup, style and the gate (`npm run gate`, the
local run of all checks), and read [docs/architecture.md](docs/architecture.md) before changing
behavior. The [agent guides](.agents/README.md) add what agents most often get wrong.

## Release notes for contributors and reviewers

Add one new [changeset](CONTRIBUTING.md#changesets) per change. Leave `CHANGELOG.md` untouched
until release preparation. This supersedes any instruction in the agent guides to edit it.
Reviewers should request a changeset for missing notes and flag direct changelog edits.

## Rules that always hold

- **Never touch an installed Vespiary**: not its port, home, database, config or logins. Run your
  own from the checkout, as [Setup](CONTRIBUTING.md#setup) shows, and disable its orchestrator so it
  does not use a real login.
- **Use made-up secrets.** Tests use fakes. Never read or print real ones.
- **Do not publish on your own.** Never turn off commit or tag signing, and never push, tag, publish
  or post without being asked.
- **Do not weaken a guard.** Never loosen, skip or special-case an ownership, permission, path,
  sandbox or approval check to make a test or a task pass. Stop and say what the options are.
- **Do not force a check green.** Report a failure your change did not cause. Never change product
  code, loosen a test or add a skip to get past it.
- **Say what you did.** Report what you ran and what you only read, and name each skipped or failed
  step.
