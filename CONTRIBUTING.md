# Contributing

Thanks for helping. Vespiary runs agents with people's provider accounts and git credentials, so a
change should be small and easy to review: one change per pull request, and a behavior change comes
with a test.

## Setup

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
npm ci
node --run test
node --run lint
node --run format:check
node --run typecheck
```

Node 24.12 or later is needed (`node:sqlite`). The tests need no provider account, no chat platform
and no network: they run a fake agent CLI (`test/helpers/fake-agent.js`), an in-memory messaging
platform and a daemon in a temporary folder.

The store tests also run against PostgreSQL when `VESPIARY_TEST_PG_URL` is set. Each run uses a
throwaway schema, so any database you can write to works:

```sh
docker run --rm -d --name vespiary-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:5432:5432 postgres:18
VESPIARY_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/postgres node --run test
```

To run a daemon from the checkout:

```sh
VESPIARY_HOME="$PWD/.dev" ./bin/vespiary.js init --non-interactive
VESPIARY_HOME="$PWD/.dev" ./bin/vespiary.js daemon
```

`.dev/` is yours to delete. It holds a master key and a database, and `.gitignore` keeps it, and any
`master.key` or `*.db` elsewhere in the checkout, out of commits.

## Style

- oxfmt formats, at 120 columns, and oxlint lints, with the settings in `.oxfmtrc.json` and
  `.oxlintrc.json`. `tsc` checks the JSDoc types of `bin/`, `scripts/`, `src/` and `test/` strictly,
  and those of the dashboard's `web/js/` with `tsconfig.web.json` (`node --run typecheck` runs
  both). CI checks all three. `node --run format` fixes the formatting.
- Plain JavaScript modules, named exports only, small focused files.
- A comment says why, not what. Do not restate the code.
- Every `await` is a statement of its own: `const x = await f();`, never `g(await f())`. The
  project's own lint rule in `scripts/oxlint-plugin.js` enforces it.
- Throw `VespiaryError` with a stable code from `src/core/errors.js`, and validate every input that
  crosses a boundary (REST, MCP, chat, files, agent output) with zod.
- Subprocesses get an argument array, an explicit environment and a timeout, never a shell string.
- A new dependency needs a reason in the pull request. Pin it exactly (`npm install --save-exact`),
  prefer packages with npm provenance and without install scripts.
- Commit messages are an imperative sentence with a type, as in `fix(queue): keep the rank on
  retry`, and the body says why.

## Changing what Vespiary does

- Read [docs/architecture.md](docs/architecture.md) first. Anything that loosens a security default
  (the gate, approvals, roles, what the container may do) needs a good reason in the pull request
  and a line in [docs/security.md](docs/security.md).
- No SQL outside `src/store/` and `src/services/`. Routes, MCP tools, chat commands and the CLI go
  through the services.
- Everything the dashboard can change, the CLI can change too. A new setting goes in
  `src/config/settings.js`, with a test, in [docs/configuration.md](docs/configuration.md), and gets
  a CLI command or works through `vespiary config set`.
- A new provider is one adapter in `src/providers/` with its argv unit-tested, and a section in
  [docs/providers.md](docs/providers.md). Say in the pull request which CLI versions you tried.
- A new chat platform is one adapter in `src/messaging/platforms/`, tested through the memory
  platform, and a section in [docs/messaging.md](docs/messaging.md).
- Deployment files (`Dockerfile`, `deploy/`, `.github/`) have tests in `test/deploy/`: every action
  pinned by SHA, minimal permissions, the chart's values in step with its templates.

## Releasing

A `v*` tag runs [`release.yml`](.github/workflows/release.yml): the whole of CI on the tag, then
the npm package (trusted publishing with provenance), then the multi-arch image on GHCR with an SBOM
and an attestation, then a GitHub release whose notes are generated from the merged pull requests
([`.github/release.yml`](.github/release.yml) groups them). The notes are the changelog.

1. Bump the version in a pull request with `npm version 0.2.0 --no-git-tag-version`, which changes
   `package.json` and `package-lock.json`, and merge it.
2. Tag the merge commit and push the tag: `git tag -s v0.2.0 && git push origin v0.2.0`.

npm trusts a workflow only for a package that already exists, so the very first version is
published by hand from the tagged commit (`npm publish --access public`). Then, in the package's
settings on npmjs.com (or with `npm trust github vespiary --file release.yml --repo
ovflowd/vespiary --env npm`), add the trusted publisher: this repository, the workflow
`release.yml` and the environment `npm`. The release workflow finds that version already on npm
and goes on with the image and the release notes.

Dependabot does not bump the Node.js version the Azure Coder template installs
(`node_version` in `deploy/coder/vm-azure/main.tf`); move it with the Dockerfile's.

## AI assistants

Vespiary is a tool for running coding agents, and agents may have helped write it. If you used an AI
assistant for a change, say so in the pull request. You remain responsible for it, and for having
read it.

## License of contributions

By contributing, you agree that your work is licensed under the [MIT license](LICENSE). This project
follows a [code of conduct](CODE_OF_CONDUCT.md).

## Reporting a problem

Questions and ideas are welcome as issues too. For a bug, include `vespiary version`, how you run it
(npm, container, chart, Coder), your Node version and operating system, the providers and chat
platforms you use, and what you saw. `vespiary doctor --json` helps. Never paste tokens, API keys,
`master.key`, WhatsApp session files, prompts or job output from private repositories. For a
security problem, see [SECURITY.md](SECURITY.md).
