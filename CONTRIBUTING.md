# Contributing

Thanks for helping. Vespiary runs agents with people's provider accounts and git credentials, so
keep each pull request to one small change that is easy to review, and add a test for any behavior
change.

## Setup

You need Node.js 26.13 or later, for `node:sqlite`.

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary
npm ci
npm run gate
```

Install Chromium as described under [Dashboard components](#dashboard-components). When Vespiary
lists the checks it runs after a work job, run the tests for the files you touched and
`npm run gate -- --changed --only lint:md,docs:api,test:storybook`.
For landing, review and jobs without automatic checks, run `npm run gate -- --changed` once on
the candidate.
Report failures and skips. Do not run a baseline.
In a review export Vespiary sets `VESPIARY_GATE_REPO` to the read-only checkout so the gate
compares the reviewed files even when the export has different agent instructions.

The changed gate compares the working tree (including untracked files) with the merge base of
HEAD and `origin/main`, falling back to local `main` when that is not there.
For a pending merge the comparison includes the merge parent alongside HEAD.
Set `VESPIARY_TEST_BASE` for another base. The gate follows imports from Node
tests and stories and runs affected stories in light mode at phone and desktop widths. Tests that
read the whole source tree are listed in `scripts/node-es-modules.mjs`, so add a new one there.
Use `npm run test:changed` or `npm run test:storybook:changed` for either suite alone.
While working, `npm run test:quick` or `npm run gate -- --quick` leaves out the slow tests of
`test/slow-files.json` that are not near your change and says how many, also for shared setup,
programs, scripts and packages. It is not the full check: run the changed gate before finishing, and
never put the quick one into `mergeQueue.checks`.
Documents, style sheets, workflow files and type files run what names them (the `ASSETS`
table there), and a style sheet every story. Shared setup, preview dependencies, package or
selector edits, missing history, deletions and unknown inputs run both full suites in the gate.
An unaffected suite is reported as skipped. A single test is stopped after three minutes. Set `VESPIARY_TEST_FULL=1` to run the whole suite whatever changed.
The changeset check still requires a shared commit. If none is available, restore
`refs/remotes/origin/main` and its history or set `VESPIARY_TEST_BASE` to an available
target ref or commit that shares history with HEAD.

The gate runs `changesets`, `format:check`, `lint`, `typecheck`, `lint:md`, `docs:api` (compare only),
`test` and `test:storybook`. It finishes all steps and exits nonzero for
unexpected failures. For quick feedback use `npm run gate -- --only lint,test`,
`--skip-storybook`. Use `npm run --silent gate -- --json` for JSON on stdout.

Each step has 60 minutes. A timeout fails the step and sets `timedOut` in the JSON result.
For Node tests, the summary shows up to ten running and ten queued files. The JSON result
lists all of them under `unfinished.running` and `unfinished.queued`.

Keep `test/known-failures.json` empty (`[]`) when green. A temporary entry must give
the test script in `step`, the exact reported `id`, a `reason` and either an `issue`
or a `date` (YYYY-MM-DD). Remove it when fixed. Crashes, incomplete runs and failures
in other steps still fail the gate.

The tests need no provider account, chat platform or network. They use a fake agent CLI
(`src/__tests__/fixtures/fake-agent.mjs`), an in-memory chat platform and a daemon in a temporary
folder. The agent CLIs on your machine are not run: for each one it has,
`src/__tests__/fixtures/machine.mjs` puts a stand-in first on the test's `PATH`, so add a new CLI
to its list. A test that builds a `PATH` of its own takes the system's folders from `SYSTEM_PATH`
of `#test/constants.mjs`, which has the stand-ins too.
`src/__tests__/e2e/live-browser.test.mjs` opens the dashboard in Chromium or Chrome and is skipped
where neither is installed.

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
- For docs and tests that invoke `sh`, check each script with `dash -n` and run it under both
  system `sh` and `dash` when available as part of `npm test`. Local `sh` can accept Bash syntax
  that fails on CI runners.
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
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org), as in
  `fix(queue): keep the rank on retry`. The types are `build`, `chore`, `ci`, `docs`, `feat`, `fix`,
  `perf`, `refactor`, `revert`, `style` and `test`. A `commit-msg` hook and the CI's commit check
  refuse other subjects. The body
  says why.

## Updating npm dependencies

After changing `package-lock.json`, run these commands from the repository root:

```sh
npm ci
node scripts/licenses.mjs --write
git diff -- THIRD_PARTY_NOTICES
node scripts/licenses.mjs
```

Review the notice diff and include any changes to `THIRD_PARTY_NOTICES` with the dependency
update. A development dependency can also appear in the notices if a runtime dependency pulls
it in. Include these steps in Vespiary job prompts for npm updates and use `HUSKY=0 npm ci` in
job worktrees. For a Dependabot npm pull request, run the steps on the pull request branch and
include any notice changes before merging.
See [Licenses and credits](docs/legal.md#credits-and-release-checks) for license review.

## Dashboard components

The dashboard in `web/` runs in the browser as it is, with no build step. Pages build on the
shared components in `web/js/components/` (`ui/`, `notice.mjs`, `fields/`, `buttons/`,
`dialog.mjs`, `list-controls.mjs`, `log-box.mjs` and the rest) instead of writing their markup
again, and a new pattern goes there as a component, in a module of its own. Give every control a
visible label or a `label` prop, and every icon-only button a `label`. Read what several pages
show (projects, accounts and their limits, updates, the catalog, local models) with the hooks in
`web/js/lib/resources.mjs`, which follow every change while the page is open.

For alignment, put a toolbar's controls in `control-row`, a field with a button beside it in
`FieldRow` (`field-row.mjs`), and fields side by side in `form-grid`. A plain `row` centers its
items, which misaligns controls under labels and hints.

An integration kind's icon (`IntegrationIcon`, set in `web/js/lib/integration-kinds.mjs`) is its
brand mark from Simple Icons when its data names no license for that mark but the project's own
CC0, else one of the dashboard's own icons; no two kinds share one. That data is not complete, and
a mark remains its owner's trademark: read the brand guidelines `vendor.json` links next to each
mark's source before adding one. The marks are vendored, not the package: list a new one in
`scripts/vendor-simple-icons.mjs` and run `node scripts/vendor-simple-icons.mjs <version>`, which
refuses a brand Simple Icons removed or one its data lists under another license, and copies its
license and disclaimer. Never draw a logo by hand.

Phone numbers are formatted with libphonenumber-js, vendored the same way: `node
scripts/vendor-libphonenumber.mjs <version>` takes its prebuilt bundle with the smallest metadata
as it is, wraps it as a module with types for what the dashboard imports, and copies its MIT
license and the Apache 2.0 license of the Google metadata it carries. A test checks the files
against the sums in its `vendor.json`.

Each shared component has a story in `web/js/components/__tests__/<name>.stories.mjs` that shows
its states; a test fails when one is missing. Storybook is a development tool only:

```sh
node --run storybook        # the catalog on http://localhost:6006, with a light and dark switch
npx playwright install --only-shell chromium   # once, for the next command
node --run test:storybook   # every story in Chromium, light and dark, phone and desktop, with axe
```

The full gate covers all four layouts. CI splits these into eight jobs and the Node
tests into 14. `scripts/shard.mjs` deals the files out so that all take about as long. It
knows the slow ones from `test/slow-files.json` and, for the stories, from
`test/slow-stories.json`; each run on GitHub prints those it had ("Slow test file"; Vitest prints
the time of every story file), so correct the lists when the shards drift apart. The job "Node 26"
checks the coverage after merging the raw reports of the shards.
The aggregate checks keep their original names.
Storybook defaults to two workers and a 4096 MiB
Node heap. Override with `VESPIARY_STORYBOOK_WORKERS` and `VESPIARY_STORYBOOK_HEAP_MB`.
Set `VESPIARY_CHROMIUM` to a browser executable to override Playwright. Outside CI,
Vespiary jobs use the system Chrome at `/opt/google/chrome/chrome` if installed.

To see what a change does to the look of the dashboard, compare its stories with main:

```sh
npm run test:visual                                                     # the stories your change affects
npm run test:visual -- web/js/components/__tests__/tab-bar.stories.mjs  # only these files
```

It takes a screenshot of each story on the commit where your branch left main and on your working
tree, in light mode at phone and desktop widths. It lists the stories that look different, are new
or are gone, and shows their images in `.build/visual/index.html`. Pass `--project=` with a layout,
such as `storybook-dark-large`, for another one. The images stay on your machine: nothing is
committed or uploaded, and CI does not run it. A difference is not an error. The command exits
nonzero only when a story fails or never stops moving.

A deleted module, or a change to a stylesheet, to `.storybook/` or to a module that the preview
imports, compares every story, which takes about twice as long as testing them. Both sides use the
packages you have installed, so an update of a package shows no difference.

Serve the output of `npm run storybook:build` from the web root. The build includes Mermaid's
sandboxed frame and its script. Apply the response policies from `.build/storybook/_headers`
when configuring a static host.

## Docs

The docs are in [docs/](docs/README.md): how they are organized, the page template, what is
generated from the code and how it is checked are in
[Writing the docs](docs/contributing/documentation.md). `node --run docs:build` builds them as the
site GitHub Pages serves.

## Changing what Vespiary does

Read [docs/architecture.md](docs/architecture.md) first, then:

- Anything that loosens a security default (the gate, approvals, roles, what the container may do)
  needs a good reason in the pull request and a line in [docs/security.md](docs/security.md).
- Keep SQL in `src/store/` and `src/services/`. Routes, MCP tools, chat commands and the CLI go
  through the services.
- A page asks the database as often for 50 rows as for 10, and reads no table whole that grows with
  every job. Add a new page to the list in `src/api/__tests__/page-queries.test.mjs`, which checks
  both.
- A new route needs an operation in `src/api/openapi/operations`, with the zod schemas it validates
  with and the roles its guard lets through, then `node --run docs:api` for the
  [API reference](docs/contributing/documentation.md#generated-from-the-code). Tests fail until
  both are there.
- A new or changed MCP tool needs `node --run docs:mcp` for the [tool reference](docs/mcp.md#tools),
  which a test checks against the tools.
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
- Dependabot bumps the PostgreSQL image of the Compose files only. Change `postgresql.image` in the
  chart's values with it; a test compares them.

## Changesets

For each change, add one file with a unique descriptive name such as
`.changeset/keep-queue-position.md`. Only release preparation edits `CHANGELOG.md`.
This replaces the changelog instruction in the agent guides. Reviewers should check
that the note matches the change and covers any upgrade steps, including node order.

```md
---
"vespiary": patch
---

Keep a job's queue position when retrying it.
```

Use `patch`, `minor` or `major` as appropriate. Write the note as prose without a leading
bullet. The release script supplies it and indents continued lines. The gate checks
the files against the same merge base as the changed tests, even in a full run.
Use `node scripts/changesets.mjs --check` to run just this check.

## Releasing

Vespiary is not published to npm: GitHub releases are where it is installed from. A `v*` tag runs
[`release.yml`](.github/workflows/release.yml): all of CI on the tag, then the multi-arch image on
GHCR with an SBOM and an attestation, then a GitHub release. The release job checks that the tag
matches `package.json`, packs the tarball with `npm pack` from the tagged commit, writes an SPDX
SBOM of its runtime dependencies from `package-lock.json` (`npm sbom --omit dev`) and the
`SHA256SUMS` of both, attests the tarball's build provenance and its SBOM, and creates the release
with the tarball, the SBOM and `SHA256SUMS` as assets and the version's section of
[CHANGELOG.md](CHANGELOG.md) as notes. A version with a pre-release part, such as `1.0.0-rc.1`, becomes a pre-release, which installs and update checks skip, and a version older than the current
latest release, such as a `0.9.1` backport after `1.0.0`, is not marked latest.

A version number works once. GitHub keeps the tag of an immutable release reserved after the
release is deleted, and pushing it again fails with "creations being restricted", also for an
admin. So never delete a release to redo it: take the next number, and add the deleted one to
`scripts/__tests__/release-version.test.mjs`, which fails on it.

To release:

1. Bump the version with `npm version <version> --no-git-tag-version`, which changes `package.json`
   and `package-lock.json`, set `appVersion` in `deploy/helm/vespiary/Chart.yaml` to the same version
   (a test checks it), run `node --run docs:api` for the version the OpenAPI document carries,
   replace the old version in the install guides and `deploy/compose/.env.example`, which
   `git grep -n <old version>` finds.
2. Run `node scripts/changesets.mjs --release`. It uses the package version and UTC date,
   carries forward existing Unreleased notes, adds changesets in filename order and removes
   the consumed files. Review the new `## <version> (date)` section, add upgrade guidance
   and leave Unreleased empty. Commit the release including the deletions to `main`.
3. Wait for CI to pass on that commit.
4. On a node that runs that commit, check the providers for real with
   `vespiary providers conform claude --account <account>`, the same for `codex`, and
   `vespiary providers conform ollama:<model>`. This spends tokens of those accounts
   ([what it checks](docs/providers.md#checking-a-provider-for-real)). On an x86-64 Linux with KVM and
   QEMU, `TMPDIR=/var/tmp node scripts/try-node-vm.mjs` tries the
   [setup script for cloud machines](docs/deployment/cloud.md) on a real Ubuntu.
5. Tag that commit with a signed tag and push the tag:
   `git tag -s v<version> -m v<version> && git push origin v<version>`.
6. Once the release is out, check it the way installs and updates do, since they refuse a release
   they cannot prove ([release verification](docs/security.md#release-verification)):

   ```sh
   dir=$(mktemp -d)
   file=vespiary-<version>.tgz
   curl -fsSL -o "$dir/$file" "https://github.com/ovflowd/vespiary/releases/download/v<version>/$file"
   digest=$(sha256sum "$dir/$file" | cut -d ' ' -f 1)
   curl -fsSL -o "$dir/attestations.json" \
     "https://api.github.com/repos/ovflowd/vespiary/attestations/sha256:$digest?predicate_type=provenance"
   node src/updates/release-provenance.mjs "$dir/$file" <version> "$dir/attestations.json"
   ```

A release after pre-releases gets one section, since `release.yml` publishes only the lines under
its `## X.Y.Z` heading as the notes: an intro, then `### Upgrading`, then `### Since X.Y.Z-rc.N`
with the newly collected items, then each pre-release's section demoted to a `###` heading. Its notes
then cover everything since the last release. When there are no new notes, the script
creates an empty stable section so you can add the intro, upgrade guidance and
pre-release notes before running CI.

## AI assistants

If an AI assistant helped with a change, say so in the pull request. You remain responsible for the
change, and for having read it.

## License of contributions

Read [Licenses and credits](docs/legal.md). Only contribute material you can license.
Do not copy code, text, prompts or assets without compatible terms and attribution.
Retain upstream notices and SPDX headers. Original files inherit the root license. If adding
an SPDX header use `SPDX-License-Identifier: BUSL-1.1` for original Vespiary code. Record asset
sources and licenses, regenerate notices and update the terms table for each new connector.

By contributing, you agree that your work is licensed under the [Business Source License 1.1](LICENSE). This project
follows a [code of conduct](CODE_OF_CONDUCT.md).

## Reporting a problem

Questions and ideas are welcome as issues too. For a bug, include `vespiary version`, how you run
it (from a release tarball, a checkout, the container, the chart or Coder), your Node.js version and
operating system, the providers and chat platforms you use, and what you saw.
`vespiary doctor --json` helps.

Never paste tokens, API keys, `master.key`, WhatsApp session files, prompts or job output from
private repositories. For a security problem, see [SECURITY.md](SECURITY.md).
