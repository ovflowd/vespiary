# Writing the docs

How the docs are organized, the template every page follows, what is generated from the code, and
the checks that keep the pages right. Read it before you add a page or change a route, a command
or a setting.

## Where a page goes

[The index](../README.md) is the table of contents on GitHub and the sidebar of the
[site](#the-site). A new page needs a line there, in its section:

| Section         | What goes there                                                                      |
| --------------- | ------------------------------------------------------------------------------------ |
| Getting started | One path from nothing to a working node                                              |
| Guides          | One part of Vespiary each: what it does, why, and how to use it                      |
| Reference       | Complete lists kept in step with the code by tests: CLI, configuration, API, MCP     |
| Deployment      | One way to install and run Vespiary each                                             |
| Security        | What Vespiary protects and where that stops, and how to report a vulnerability       |
| Contributing    | This page, [CONTRIBUTING.md](../../CONTRIBUTING.md), and the designs behind features |

A guide explains and links to the reference for the details: a flag, a setting or a route is
described once, in its reference page. A design in `docs/design/` is written before the code and
says, at the top, whether and where it was built.

Once a page is published, its path stays: systemd units, CLI messages and the releases people run
link to the pages on GitHub. Restructure through the index, not by moving files.

## The page template

```markdown
# Title in sentence case

One paragraph on what the page covers and who it is for. The index and the site use it as the
page's description.

## A section

What it is, then how to use it. Examples in code blocks with their language.
```

`docs/__tests__/structure.test.mjs` checks that each page:

- starts with its only level-1 heading, followed by the description paragraph;
- goes down one heading level at a time;
- is in the index once.

The style is the rest of the docs': short sentences in the present tense, addressed to the reader;
the name of a setting, command or route in code; no em dashes (a test checks); prose wrapped at
about 100 columns. A feature that is experimental says so in its section's heading and says how to
turn it on. `node --run format` formats Markdown, and `node --run lint:md` checks its structure.

## Generated from the code

Some reference pages are generated or checked against the code, so they cannot drift:

- **The API reference.** Every route has an operation in `src/api/openapi/operations`: its path,
  method, id, section, summary, the roles that may call it, and the zod schemas of its parameters,
  query and body, which the route or the service behind it validates with. `node --run docs:api`
  writes the OpenAPI document `docs/api/openapi.json` and the route tables of [api.md](../api.md)
  from them. The tests in `src/api/openapi/__tests__` fail when a route has no operation, when an
  operation leaves out a role the route's guard lets through or names one it refuses, when the
  route or its service checks the request with a schema the operation does not name (they record
  every `parseInput`, which `validate` calls too, and the OAuth endpoints' form parsers), when the
  operation names a schema nothing checked the request with although the request got that far (but
  for the MCP route and client registration, which check theirs where the tests do not look), or
  when the committed document is out of date. To check a role the guard lets through without
  changing anything, they send a body or query the route's schema refuses, or an id that does not
  exist; an admin is not sent through the few admin-only routes nothing would stop, such as starting
  the orchestrator. A release bumps the version the document carries, so run `node --run docs:api`
  after `npm version` too.
- **The MCP tools.** `node --run docs:mcp` writes the tool reference of [mcp.md](../mcp.md) from the
  tools themselves: each tool once, the roles that see it, what kind of change it makes, its
  arguments from its zod input schema, and its description. A test in `scripts/__tests__` fails
  when the committed reference is out of date.
- **Settings.** [configuration.md](../configuration.md) must name every setting and bootstrap
  variable, and its YAML examples must pass the bootstrap schema.

## Examples that are tested

A test reads these examples and fails when they stop working:

- every `curl` command in [api.md](../api.md): its route must exist and its JSON body must pass the
  route's schema;
- every `vespiary` command in a `sh` block of any page: the command and each `--flag` must exist
  where it stands, and for `vespiary integrations add` in the command it hands off to;
- the bootstrap and seed examples of [configuration.md](../configuration.md);
- the Slack app manifest of [messaging.md](../messaging.md).

Write an example as something a reader can paste. A value they must replace goes in angle
brackets, such as `<id>`, or in an environment variable, such as `$VESPIARY_TOKEN`.

## Checks

| Command                 | What it checks                                                                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node --run lint:md`    | The Markdown structure of every Markdown file Git tracks, with markdownlint and the rules in `.markdownlint.yaml`; the pre-commit hook checks the staged ones               |
| `node --run test`       | Links and anchors in the docs, the deploy READMEs, `.github` and the top-level Markdown files, the template, the index, the examples, and the generated files being current |
| `node --run docs:build` | That the site builds, and that no link on it leads nowhere                                                                                                                  |

CI runs all three on every pull request, offline: links to other sites are not followed, since CI
jobs may reach only the hosts they need.

## The site

`node --run docs:build` writes the docs as a static site to `.build/site`: every page with the
index as its sidebar, the assets, and the API reference rendered from the committed
`docs/api/openapi.json`. To look at it, serve the folder, for example with
`python3 -m http.server --directory .build/site`.
On pushes to `main`, the [Docs workflow](../../.github/workflows/docs.yml) publishes it to GitHub
Pages.

## The API reference's renderer

The reference is rendered by [Redoc](https://github.com/Redocly/redoc): its standalone build is
vendored in [`web/vendor/redoc`](../../web/vendor/redoc), with its license, and pinned by version
and SHA-256 in `vendor.json`, which a test checks the files against. Dependabot does not see it. To
move to another version:

```sh
node scripts/vendor-redoc.mjs 3.4.1
```

The script downloads the package from the npm registry, refuses a tarball that does not match the
registry's integrity, makes the changes `BUNDLE_PATCHES` lists in the bundle, and writes the files
and `vendor.json`, which names those changes. There is one: the sidebar's "API docs by" link loads
Redocly's logo from `cdn.redoc.ly`, so it names Redocly in text instead, and neither the daemon nor
the site asks a third party for anything. A change that no longer fits a new version stops the
script. The daemon reads Redoc on the first request for it, not at start, and serves it gzipped.

The daemon serves the reference at `/api/docs` with the dashboard's Content-Security-Policy,
loosened for that page only: Redoc's styles are allowed by a nonce per response. Scripts stay
`'self'`, without `'unsafe-eval'`, so Redoc cannot build its search worker: the console shows that
refusal, and search runs on the page instead.

Telemetry is off, and the policy would block it anyway. Open `/api/docs` in a browser after
moving to another Redoc version, and check its console for anything else the policy blocks.
