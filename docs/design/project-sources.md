# Design: project sources and the Integrations page

Status: built in `src/integrations` and `src/sources`, apart from rolling a write-back back
(`projects push --revert`). The user-facing pages are [cli.md](../cli.md#integrations) and
[dashboard.md](../dashboard.md#integrations); this page keeps the decisions and why. It builds on
provider accounts and sign-ins (`src/providers`), the
[Git accounts and profiles](git-profiles.md) feature, [remote runners](remote-runners.md), the
[GitHub Actions runners](github-actions-runners.md) design and chat channels. Nothing here may
become a second copy of any of them.

## Why

A project today is a git URL or a local folder, typed by hand. Hosted platforms (Vercel, Netlify,
Render, Coolify) start from a connected Git provider instead: pick the provider, see the
repositories its credential can reach, pick one and a branch, adjust settings, create. People also
keep work outside Git, on SFTP servers and Samba shares, and want agents to work there too.

Meanwhile every external system Vespiary talks to has its own page and command group: provider
accounts, Git accounts, chat channels, runners. They are all the same thing to a user, a
connection to something outside, with a credential to add, test and remove.

## Decisions

- **An integration is a connection with a credential.** Kinds come in five groups: agent providers,
  Git hosts, file remotes, CI and chat. Existing records stay where they are. The Integrations
  service is a registry of adapters over the existing services, not a new table that copies them.
  Only the file remotes are new records.
- **Project sources are `git`, `path`, `sftp`, `scp` and `smb`.** A git project can name a Git
  account and profile from Git integrations. A file project names a file-remote integration and a
  root folder on it.
- **Every job still gets a git worktree.** A file project is pulled into a local git repository,
  one commit per snapshot, so diffs, review, retry and rollback reuse the git path unchanged.
- **Writing back to a file remote always needs an approval**, with the diff in it, whoever queued
  the job and whatever the gate allows. The setting can't be turned off.
- **System tools, no new npm dependencies.** OpenSSH (`sftp`, `scp`, `rsync -e ssh`, already
  needed for git over SSH) and Samba's `smbclient`. The pure-JS SMB clients are SMB2-only with
  NTLM, no encryption and no releases since 2022 or so. `ssh2` has an install script.
  `mount.cifs` needs root. Sources are in the [appendix](#appendix-sources).

## Integration kinds

| Group       | Kinds                                                                       | Backed by                                             | Connect                                                                 |
| ----------- | --------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| Agent       | Claude Code, Codex, OpenCode, Grok, GitHub Copilot, Perplexity, Ollama, MLX | `services.accounts`, login sessions                   | API key, OAuth token, or Sign in (the existing flows)                   |
| Git host    | GitHub (and GHES), GitLab (and self-managed), Gitea/Forgejo, generic git    | Git accounts and profiles                             | Token, GitHub App, `gh`/`glab` login, SSH key; generic git: URL and key |
| File remote | SFTP, SCP, Samba                                                            | new `file_remotes` records                            | Host, user, key or password, pinned host key; Samba: share, domain      |
| CI          | GitHub Actions runners                                                      | `src/runners`, with a GitHub integration's credential | Pick a GitHub integration, an org or repository, a pool size            |
| Chat        | WhatsApp, Telegram, Discord, Slack                                          | messaging channels                                    | The existing guided setup per platform                                  |

Each adapter in `src/integrations/kinds/` implements `list()`, `get(id)`, `test(id)`, `remove(id)`
and describes its connect form (a zod schema plus which existing flow it hands off to, such as
`accounts login`). Results share one shape: `{ id, kind, group, name, status, detail, usedBy }`,
where `status` is `ok`, `failing`, `untested` or `disabled` and `usedBy` counts the projects,
orchestrators, runners or channels that depend on it. Removing one in use is refused with
`INTEGRATION_IN_USE` and the list of users, unless `--force` detaches them.

The GitHub Actions design needs "a GitHub App or fine-grained token held by the daemon". That
credential is a GitHub integration, so one connection serves repository import, pushing and runner
registration, each checked against the permissions it needs.

## Import project

The New project dialog and `vespiary projects import` follow the same steps:

1. **Integration.** Pick a connected Git host or file remote, or connect one inline (the connect
   form opens, then returns here). "Git URL" and "Local folder" stay as the manual options.
2. **Browse.** Git hosts list repositories with search; file remotes list folders, one level at a
   time, from the integration's root.
3. **Pick.** A repository and branch (default branch preselected), with an optional subdirectory;
   or a remote folder.
4. **Settings.** Name (from the repository or folder), setup command, labels, pushing, Git profile
   (for git), sync options (for file remotes).
5. **Create.** Validated by the same `createSchema` as `projects add`, which grows the new kinds.

### Listing repositories

| Host          | Repositories                                                           | Branches                                           |
| ------------- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| GitHub App    | `GET /installation/repositories` with an installation token            | `GET /repos/{owner}/{repo}/branches`               |
| GitHub token  | `GET /user/repos?affiliation=owner,collaborator,organization_member`   | same                                               |
| GitLab        | `GET /api/v4/projects?membership=true&min_access_level=30&simple=true` | `GET /projects/:id/repository/branches`            |
| Gitea/Forgejo | `GET /api/v1/user/repos`, `GET /api/v1/repos/search`                   | `GET /api/v1/repos/{owner}/{repo}/branches`        |
| Generic git   | none: the URL is typed                                                 | `git ls-remote --symref <url> HEAD 'refs/heads/*'` |

- **Permissions are the credential's.** Vespiary lists what the token or installation can see and
  adds no ACL of its own. The listing shows whether the credential can push (GitHub
  `permissions.push`, GitLab `access_level >= 30`), and a project with pushing on warns when it
  can't. A repository missing from the list links to where its access is granted (the GitHub
  App's installation settings, the token's scopes).
- **Caching.** The repository list is cached per integration in the store for 10 minutes, with
  the ETag for GitHub, so reopening the dialog costs a 304. Refresh is a button and
  `--refresh`. Search filters the cached list; GitHub's search API is not used (30 requests a
  minute). Branches are fetched on pick, never cached.
- Calls go through one HTTP client per host kind with a 15-second timeout, pagination capped at
  2,000 repositories, and every field read through zod. Only admins can list; members see the
  projects, not the integration's repositories.
- `git ls-remote` doubles as the connection test for every Git host, with the credential the
  fetch will use.

## File projects

A file project's source is `{ integration, root }`, where `root` is a folder on the remote. Its
clone in `repos/<project>` is a local git repository on the branch `vespiary/source`.

**Pull.** Before a job, the executor pulls when the last snapshot is older than the project's
`sync.maxAge` (default 5 minutes) or the job asks for a fresh one. A pull copies the remote root
into a fresh folder, validates it (below), and commits it on `vespiary/source` with a manifest
(path, size, mtime, SHA-256) in the commit message trailer and in `repos/<project>/.vespiary/`.
Unchanged pulls make no commit. The job's worktree branches from that commit, as with git.

- SFTP and SCP: `rsync -e ssh` when the remote has rsync (checksums, and `--itemize-changes`
  for a preview), otherwise `sftp -b` with a generated batch file. `scp` is the kind for servers
  without the SFTP subsystem, and uses `scp -O`.
- Samba: `smbclient -T c -` streams the folder as a tar to stdout, read by our own tar reader, so
  no per-file command strings are built for smbclient's parser.
- Limits per project: total size (default 1 GiB), file count (100,000) and a timeout, plus
  `.vespiaryignore`-style exclude globs in the project settings.

**Push back.** When a job finishes with changes, `finalize` builds the change set (added,
modified, deleted, from the git diff against the snapshot commit) and opens an approval of kind
`source.write` with the diff summary. On approval:

1. The remote is read again (rsync dry run, or `smbclient` stat of the touched files) and
   compared with the snapshot's manifest. A file changed on the remote since the snapshot is a
   **conflict**: nothing is written, the approval fails with the list, and the job's branch keeps
   the work. Re-running the job on a fresh pull is the way forward. No merging, no overwrite.
2. Files are written over in place (sftp and smbclient `put`, `scp`), so a changed file keeps
   its owner, group, mode, ACLs and hard links, and needs write permission on itself only. A
   temporary name renamed into place would spare readers half a file, but the new file would be
   the login user's, with the folder's defaults: a 0600 secret could turn world-readable, and a
   file a group shares could leave the group. Deletes happen last, only once every upload went
   through, and only for files the approver saw listed.
3. A new snapshot is pulled and committed, so the next job starts from what is now there.

A denied or expired approval leaves the remote untouched and the branch in place. Read-only jobs
never push. "Rollback" for a file project is a job (or `vespiary projects push --revert <job>`)
that writes the snapshot's previous contents back, through the same approval.

## Credentials

- File-remote secrets (a private key, a password, a Samba password) are `secret:<id>` references,
  encrypted like every other secret. The host key pin is not secret and is shown.
- At run time the executor writes the key or the `smbclient -A` authentication file to a 0600 file
  in the job's state folder, deletes it when the pull or push ends, and never passes a password in
  argv or the environment of the agent. The agent never gets file-remote credentials: it works on
  the local snapshot only.
- SSH runs with `BatchMode=yes`, `IdentitiesOnly=yes`, `StrictHostKeyChecking=yes`,
  `UserKnownHostsFile=` a file holding only the pinned key, and an explicit environment, as git
  does today.
- Git hosts use the Git integrations' credentials, handed to git through an askpass helper or
  `GIT_SSH_COMMAND`, never in the remote URL.

## Nodes

Satellites never see secrets, so a satellite can't pull from a file remote or a private Git host
with a stored credential.

- **v1.** Pulls and pushes run on nodes that hold the master key (standalone or members) and
  have the `agents` capability, and jobs of credentialed projects run there. The queue adds this
  as an implicit constraint and says so in the job's "waiting for" reason. An integration can
  carry `labels` for networks only some members reach (an SMB share on the LAN), which its
  projects inherit.
- **Later.** A member pulls, and serves the snapshot commit to a satellite as a `git bundle` over
  the satellite's tunnel, scoped to the job it leased. The credential never leaves the member,
  and the satellite's job is an ordinary git worktree. Push back runs on the member after the
  approval.
- **Node folders are not file remotes.** [Node file sharing](../cluster.md#file-sharing) serves
  a node's own folders through the primary, under that node's policy and approvals. A later
  source kind `node` could import a `read` root through it into the same snapshot repository,
  with write back as a `node_put` drop to an `inbox` root; it needs no credential, so it is not
  an integration.

## Security

- **Paths.** Every remote name is checked before it touches disk: no `..` component, no absolute
  path, no NUL, no backslash (Samba), no name that collides with another by case or Unicode
  normalisation, no `.git` component. The tar reader refuses absolute members, links and device
  files. Extraction goes into a fresh folder, and each final path is resolved and checked to stay
  inside it.
- **Symlinks.** Remote symlinks are not followed or copied on pull (rsync `--no-links`, SFTP
  `lstat`), and are listed as skipped in the pull report. Symlinks a job creates are never pushed.
- **Host keys.** Pinned per integration when it is connected: the admin confirms the fingerprint
  shown from a first `ssh-keyscan`, or pastes the expected one. A changed key is a hard failure
  with an `integration.host_key_changed` alert. Re-pinning is an admin action, audited.
- **Samba.** SMB3 minimum and `--client-protection=encrypt` by default. An admin may lower it to
  signing for a server that can't encrypt (Samba before 4.2, some NAS boxes); that loosening goes
  in [security.md](../security.md) with the rest. Unsigned is not offered.
- **Remote content is untrusted input,** like a cloned repository: a setup command runs in the
  worktree only if the project sets one, and the gate applies as for any job.
- **Parent reviews** run under Linux bubblewrap in a fresh checkout of the detached
  commit under `$TMPDIR/export`, preserving the project's subdirectory. A private Git
  index is checked against the commit tree. Archive attributes have no effect.
  Use the checkout named in the prompt for history. Run installs and checks in the
  export. Each attempt gets private scratch with mode `0700`. The wrapper removes it
  after collecting usage and writing status. Recovery and retries clean abandoned
  directories as the agent user. If isolation fails, the review stops before launch.
- **Review dependencies** are off by default. Only Git and Git-backed path projects can
  opt in with `reviewInstall: true`. SFTP, SCP and SMB snapshots never qualify. An explicit
  setup command takes precedence. Otherwise a read-only review with a package-lock.json
  runs `npm ci --include=dev --ignore-scripts --no-audit --no-fund` before the agent starts.
  The wrapper uses a private home, empty user config and fresh cache in job scratch. It
  refuses linked working directories, symlinks and .npmrc files in the install tree, and
  workspace patterns outside the supported relative paths and simple wildcards.
  For reviews without a parent, Linux setpriv with Landlock restricts writes to the
  project directory and private scratch. If setpriv lacks Landlock support, working
  bubblewrap limits writes to the same directories. If bubblewrap also fails, Linux
  x64 and arm64 hosts can use Landlock ABI 3 or newer directly through `/usr/bin/python3`
  with ctypes. Hosts without these options use Node write permissions, which do not
  support dependency symlinks.
  Dependency URLs can still use the network. Enable this only for repositories you trust.
  Unsafe trees fail the job. A nonzero npm exit or timeout blocks the review and follows
  normal setup retries. Set `reviewInstall` to false to disable the install.
- Every connect, test, re-pin, pull, push, conflict and removal is audited with the integration
  id, never a secret.

## Integrations page

One page, `#/integrations`, replaces the top-level Accounts page in the navigation. Sections
follow the groups above, each a list of cards with name, kind icon, status, `usedBy` and actions:
**Connect** (or **Sign in** where a sign-in exists), **Test**, **Edit**, **Disable**,
**Disconnect**. "Add integration" opens a picker of every kind, then that kind's existing form.

| Today                     | On the Integrations page                                                                        | Old route                                         |
| ------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Accounts page             | Agent section, same form and Sign in flow                                                       | `#/accounts` redirects to `#/integrations/agents` |
| Git accounts and profiles | Git section; profiles and the repository map as a tab                                           | its route redirects                               |
| Messaging channels        | Chat section, same guided setup; people stay under Messaging & people                           | `#/messaging` keeps people                        |
| Runners                   | CI section lists GitHub Actions pools; Runners page stays for claude.ai runners and live status | unchanged                                         |
| (new)                     | File remotes section: SFTP, SCP, Samba                                                          | none                                              |

Since built: people moved to their own People page, and Runners became a section of the
Integrations page that replaced the CI section ([dashboard.md](../dashboard.md#integrations)).

Usage windows stay on the agent cards and the Usage page; the Settings sections for messaging
and providers stay where they are.

### CLI

`vespiary integrations` is an umbrella. Existing groups keep working unchanged, and the umbrella
calls the same services.

| Command                                                              | Does                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `integrations ls [--group <g>] [--json]`                             | Every integration with kind, status and users                                                           |
| `integrations add <kind> [...]`                                      | Dispatches to `accounts add`, the Git command, `messaging add`, `runners add`, or adds a file remote    |
| `integrations test <id>`                                             | The kind's test: `accounts test`, `git ls-remote`, an SFTP `ls`, an `smbclient` listing, a channel test |
| `integrations login <id>`                                            | `accounts login` or `gh`/`glab` sign-in, where the kind has one                                         |
| `integrations rm <id> [--force]`                                     | Refuses while in use unless forced                                                                      |
| `integrations repos <id> [--search q] [--refresh]`                   | The repository or folder listing the import dialog shows                                                |
| `integrations pin <id> [--fingerprint f]`                            | Pins or re-pins a host key                                                                              |
| `projects import <integration> <repo\|path> [--branch] [--name] ...` | The import flow without prompts                                                                         |
| `projects pull <name>` / `projects push --revert <job>`              | Refresh a file project's snapshot / roll one back (approval)                                            |

An integration's id is `<group>:<existing id>` (`agent:ac…`, `chat:<channel id>`, `ci:rn…`), so
the umbrella never renames anything and each id says which service owns it. REST mirrors it under
`/api/v1/integrations`, and MCP gets read-only `list_integrations` for the orchestrator (no secrets,
no repository listing).

## Store

- `file_remotes`: id, kind, name, host, port, user, share (Samba), root, secret reference, host key
  pin, protection (Samba), labels, created and updated times.
- `projects`: `source_kind` gains `sftp`, `scp` and `smb`; new nullable `integration_id`,
  `git_profile_id` and `sync` (JSON) columns. Existing rows are untouched.
- `integration_cache`: integration id, key, ETag, body, fetched time. Safe to drop at any time.

## Rejected or deferred

- **Mounting** (`mount.cifs`, `sshfs`): root or FUSE on every node, and the agent would write
  straight to the remote with no approval. Rejected.
- **Pure-JS SMB and `ssh2`:** above.
- **Two-way live sync** (Mutagen-style): conflicts would land in the middle of a job. Snapshots
  with a checked push are simpler and reviewable.
- **Bitbucket and Azure DevOps** listing: deferred; generic git covers them by URL.
- **Webhooks** that queue a job on a push: a later step, once a GitHub App integration exists.
- **One Vercel-style app run by the project** for all users: Vespiary is self-hosted, so each
  instance registers its own GitHub App (with a manifest flow) or uses a fine-grained token.

## Appendix: sources

- Vercel: [Git integrations](https://vercel.com/docs/git),
  [for GitHub](https://vercel.com/docs/git/vercel-for-github),
  [for GitLab](https://vercel.com/docs/git/vercel-for-gitlab). Self-managed GitLab and Bitbucket
  Data Center only through their pipelines.
- Netlify: [self-hosted Git](https://docs.netlify.com/build/git-workflows/self-hosted-git) (one
  instance per provider, public URL required),
  [repository permissions](https://docs.netlify.com/build/git-workflows/repo-permissions-linking).
- Render: [Git providers](https://render.com/docs/git-provider),
  [GitLab](https://render.com/docs/gitlab) (gitlab.com only).
- Coolify: [GitHub App](https://coolify.io/docs/applications/sources/github/app) (one, selected or
  all repositories), [deploy keys](https://coolify.io/docs/applications/sources/github/deploy-key),
  [Gitea and Forgejo](https://coolify.io/docs/applications/sources/gitea),
  [pinned host keys](https://coolify.io/docs/core/security/credentials/ssh-keys).
- npm, checked 2026-12-17: `ssh2` 1.17.0 runs `node install.js`; `@marsaud/smb2` 0.18.0 and `smb2`
  0.2.11 last published in 2022; `node-smb2` 1.3.5 (2025) is a fork with NTLM only.
- `smbclient(1)` from Samba 4.25: `-A` authentication file, `--client-protection=sign|encrypt|off`,
  `-T` tar mode.
