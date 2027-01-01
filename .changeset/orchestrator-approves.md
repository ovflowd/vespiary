---
"vespiary": minor
---

New switch **Allow orchestrator to approve**, off by default, for all projects or one. Reviewed work then lands without a person once GitHub's required checks pass. An owner, or for one project its admin, turns it on with a passkey. It approves nothing where two or more approvals are needed, where the branch requires no checks, for changes to workflows, test and build settings or other protected files, or for work asked for by somebody who may not approve. Revoking a standing approval turns it off. Protected files now also include test, lint and build settings, the code they load and files that a workflow or recipe names, so more work that Vespiary started by itself waits for you.
