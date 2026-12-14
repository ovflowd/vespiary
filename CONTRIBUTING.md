# Contributing

Thanks for helping. Vespiary runs agents with people's provider accounts and git credentials, so
keep each pull request to one small change that is easy to review, and add a test for any behavior
change.

## Setup

You need Node.js 24.12 or later, for `node:sqlite`.

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
npm ci
node --run test
node --run lint
node --run format:check
node --run typecheck
```

The tests need no provider account, chat platform or network. They use a fake agent CLI
(`src/__tests__/fixtures/fake-agent.mjs`), an in-memory chat platform and a daemon in a temporary
folder.

To run the store tests against PostgreSQL as well, set `VESPIARY_TEST_PG_URL`. Each run uses a
throwaway schema, so any database you can write to works:

```sh
docker run --rm -d --name vespiary-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:5432:5432 postgres:18
VESPIARY_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/postgres node --run test
```

To run a daemon from the checkout, on port 7701 so it stays apart from an installed Vespiary on
7700:

```sh
VESPIARY_HOME="$PWD/.dev" ./bin/vespiary.mjs init --non-interactive --listen 127.0.0.1:7701
VESPIARY_HOME="$PWD/.dev" ./bin/vespiary.mjs daemon
```

The daemon starts the orchestrator (Claude Code by default) right away. If you don't want it to use
your Claude Code login, run `VESPIARY_HOME="$PWD/.dev" ./bin/vespiary.mjs orchestrator disable`.
`.dev/` holds a master key and a database, and you can delete it any time. `.gitignore` keeps it,
and any `master.key` or `*.db`, out of commits.

## Style

- `node --run format` (oxfmt, 80 columns) and `node --run lint:fix` (oxlint) fix what they can. A
  pre-commit hook (husky and lint-staged) runs both on staged files. The config is in
  `.oxfmtrc.json` and `.oxlintrc.json`.
- `node --run typecheck` runs `tsc` strictly on the JSDoc types of `bin/`, `scripts/`, `src/` and
  every test, and on the dashboard's `web/js/` through `tsconfig.web.json`.
- CI runs the lint, format and type checks. It also fails below 90% coverage of lines and functions
  or 80% of branches. `node --run test:coverage` shows the coverage.
- Plain JavaScript ES modules with the `.mjs` extension, named exports only, small focused files.
- Imports across the top-level folders of `src/` use the `#area/*` subpath imports in
  `package.json` (`#core/errors.mjs`), never `../../`. Shared test helpers are `#test/*`.
- Tests sit next to the code in `__tests__` folders. Shared fixtures go in
  `src/__tests__/fixtures/`, cross-module tests in `src/__tests__/e2e/`.
- Every `await` is a statement of its own: `const x = await f();`, never `g(await f())`. A lint
  rule in `scripts/oxlint-plugin.mjs` enforces it.
- Throw `VespiaryError` with a stable code from `src/core/errors.mjs`. Validate every input that
  crosses a boundary (REST, MCP, chat, files, agent output) with zod.
- Subprocesses get an argument array, an explicit environment and a timeout, never a shell string.
- A new dependency needs a reason in the pull request. Pin it exactly (`npm install --save-exact`),
  and prefer packages with npm provenance and no install scripts.
- A comment says why, not what. Comments wrap at 80 columns like the code.
- Every function has a JSDoc block: one sentence on what it does and, if not obvious, why. Then
  `@param {type} name - text` and `@returns {type} text`. Leave a `void` or `Promise<void>` return
  bare.
- Shared types come from the area's `types.d.ts`, with one
  `/** @import { X } from './types.d.ts' */` per module.
- Commit messages follow Conventional Commits, as in `fix(queue): keep the rank on retry`. The body
  says why.

## Changing what Vespiary does

Read [docs/architecture.md](docs/architecture.md) first, then:

- Anything that loosens a security default (the gate, approvals, roles, what the container may do)
  needs a good reason in the pull request and a line in [docs/security.md](docs/security.md).
- Keep SQL in `src/store/` and `src/services/`. Routes, MCP tools, chat commands and the CLI go
  through the services.
- Anything the dashboard can change, the CLI can change too.
- A new setting goes in its section's schema in `src/config/sections/`, with a test, an entry in
  [docs/configuration.md](docs/configuration.md), and a CLI command or support in
  `vespiary config set`.
- A new provider is one adapter in `src/providers/` with its argv unit-tested, plus a section in
  [docs/providers.md](docs/providers.md). Say in the pull request which CLI versions you tried.
- A new chat platform is one adapter in `src/messaging/platforms/`, tested through the memory
  platform, plus a section in [docs/messaging.md](docs/messaging.md).
- Deployment files (`Dockerfile`, `deploy/`, `.github/`) have tests in `__tests__/` folders that
  check every action is pinned by SHA, permissions are minimal and chart values match templates.
- Dependabot does not bump `node_version` in `deploy/coder/vm-azure/main.tf`. Change it whenever
  you change the Dockerfile's Node.js version.

## Releasing

A `v*` tag runs [`release.yml`](.github/workflows/release.yml): all of CI on the tag, the npm
package (trusted publishing with provenance), the multi-arch image on GHCR with an SBOM and an
attestation, and a GitHub release. Its notes, generated from the merged pull requests and grouped
by [`.github/release.yml`](.github/release.yml), are the changelog.

The first release, 0.1.0 (already in `package.json`), is published by hand, because npm trusts a
workflow only for a package that already exists. Tag the commit with `git tag -s v0.1.0`, run
`npm publish --access public` from it, and only then `git push origin v0.1.0`. The workflow finds
0.1.0 on npm and goes on with the image and the release notes. Then add the trusted publisher in
the package's settings on npmjs.com (this repository, the workflow `release.yml` and the
environment `npm`), or run
`npm trust github vespiary --file release.yml --repo ovflowd/vespiary --env npm`.

Every later release:

1. In a pull request, bump the version with `npm version 0.1.0 --no-git-tag-version`, which changes
   `package.json` and `package-lock.json`, and merge it.
2. Tag the merge commit and push the tag: `git tag -s v0.1.0 && git push origin v0.1.0`.

## AI assistants

If an AI assistant helped with a change, say so in the pull request. You remain responsible for the
change, and for having read it.

## License of contributions

By contributing, you agree that your work is licensed under the [Business Source License 1.1](LICENSE). This project
follows a [code of conduct](CODE_OF_CONDUCT.md).

## Reporting a problem

Questions and ideas are welcome as issues too. For a bug, include `vespiary version`, how you run
it (from a checkout, npm, container, chart or Coder), your Node.js version and operating system,
the providers and chat platforms you use, and what you saw. `vespiary doctor --json` helps.

Never paste tokens, API keys, `master.key`, WhatsApp session files, prompts or job output from
private repositories. For a security problem, see [SECURITY.md](SECURITY.md).
