## What changes, and why

## How I tested it

- [ ] `node --run test` passes
- [ ] `node --run lint`, `node --run format:check` and `node --run typecheck` are clean
- [ ] A new [changeset](../CONTRIBUTING.md#changesets) describes the change. Only releases edit `CHANGELOG.md`.
- [ ] A behavior change has a test and a line in the docs
- [ ] A new setting or dashboard action also works from the CLI
- [ ] A change to a provider adapter says which CLI versions I tried
- [ ] No tokens, keys, prompts or private job output in tests or docs
- [ ] A new dependency is pinned exactly, and the description says why
- [ ] An npm lockfile change includes any regenerated `THIRD_PARTY_NOTICES` changes and passes `node scripts/licenses.mjs`
- [ ] A change that loosens a security default says why and has a line in docs/security.md
- [ ] The description says whether an AI assistant helped
