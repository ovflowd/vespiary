# Design: project sources and the Integrations page

Status: built as of 0.3.0: Git imports, file snapshots, write-back and the Integrations page, in
`src/integrations` and `src/sources`. [Deferred items](#rejected-or-deferred) are not. See the
[CLI](../cli.md#integrations) and [dashboard](../dashboard.md#integrations) for setup.

## Why

A connected Git account can list repositories and branches, so people can pick a project
without copying its URL. A file remote lets agents work on files outside Git while keeping
the same review process. The Integrations page gives people one place to connect, test and
remove [provider accounts](../providers.md), [Git accounts](git-profiles.md), file remotes,
[runner pools](github-actions-runners.md) and [chat channels](../messaging.md).

## Decisions

- **An integration is a connection with a credential.** Kinds come in five groups: agent providers,
  Git hosts, file remotes, CI and chat. Existing records stay where they are. The Integrations
  service is a registry of adapters over the existing services, not a new table that copies them.
  Only the file remotes are new records.
- **Project sources are `git`, `path`, `sftp`, `scp` and `smb`.** A git project can name a Git
  account and profile from Git integrations. A file project names a file-remote integration and a
  root folder on it.
- **File projects use Git worktrees.** A file project is pulled into a local git repository,
  one commit per snapshot, so diffs, review, retry and rollback reuse the git path unchanged.
- **Writing back to a file remote always needs an approval**, which lists the changes, whoever
  queued the job and whatever the gate allows. The setting can't be turned off.
- **System tools, no new npm dependencies.** OpenSSH (`sftp`, `scp`, `ssh`), tar and Samba's `smbclient`.
  The pure-JS SMB clients are SMB2-only with
  NTLM, no encryption and no releases since 2022 or so. `ssh2` has an install script.
  `mount.cifs` needs root. Sources are in the [appendix](#appendix-sources).

## Integration kinds

| Group       | Kinds                                                                       | Backed by                           | Connect                                                                 |
| ----------- | --------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------- |
| Agent       | Claude Code, Codex, OpenCode, Grok, GitHub Copilot, Perplexity, Ollama, MLX | `services.accounts`, login sessions | API key, OAuth token, or Sign in (the existing flows)                   |
| Git host    | GitHub (and GHES), GitLab (and self-managed), Gitea/Forgejo, generic git    | Git accounts and profiles           | Token, GitHub App, `gh`/`glab` login, SSH key; generic git: URL and key |
| File remote | SFTP, SCP, Samba                                                            | `file_remotes` records              | Host, user, key or password, pinned host key; Samba: share, domain      |
| CI          | GitHub Actions runners                                                      | `src/runners/github/`               | Choose a credential, an organization or repository and a pool size      |
| Chat        | WhatsApp, Telegram, Discord, Slack                                          | messaging channels                  | The existing guided setup per platform                                  |

Adapters in `src/integrations/kinds/` report status, the last test and the records that use
each connection. The [CLI guide](../cli.md#integrations) lists the states and explains which
dependencies block removal even with `--force`.

A GitHub Actions pool can reuse a github.com GitHub App or token account with the required
permissions, or keep its own credential.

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
5. **Create.** Git imports map the repository to the account and chosen profile.
   File imports record the remote and folder.

### Listing repositories

| Host          | Repositories                                                         | Branches                                           |
| ------------- | -------------------------------------------------------------------- | -------------------------------------------------- |
| GitHub App    | `GET /installation/repositories` with an installation token          | `GET /repos/{owner}/{repo}/branches`               |
| GitHub token  | `GET /user/repos?affiliation=owner,collaborator,organization_member` | same                                               |
| GitLab        | `GET /api/v4/projects?membership=true&min_access_level=30`           | `GET /projects/:id/repository/branches`            |
| Gitea/Forgejo | `GET /api/v1/user/repos`                                             | `GET /api/v1/repos/{owner}/{repo}/branches`        |
| Generic git   | none: the URL is typed                                               | `git ls-remote --symref <url> HEAD 'refs/heads/*'` |

- **Permissions.** Only admins can browse the credential's repositories. The list can
  include push access information, such as GitHub's `permissions.push`.
- **Caching.** Cache repositories per account for ten minutes. Search filters that list.
  Use **Refresh** or `--refresh` to fetch it again. Branches are fetched on demand.
- **Limits.** Host API calls have a 15-second timeout. A listing stops at 2,000 repositories
  or 500 branches. SSH keys and generic hosts use `git ls-remote` on a supplied URL.

## File projects

A file project names a remote and a folder. Vespiary pulls that folder into a fresh directory
and commits changes on `vespiary/source` in `repos/<project>`. The job branches from that
snapshot. The [file project guide](../cli.md#projects-from-file-remotes) covers
`sync.maxAgeMin`, size, file count, timeouts and exclusion patterns.

- SFTP uses generated `sftp` batches.
- SCP works without the SFTP subsystem. Pulls stream tar over SSH because recursive SCP
  would follow links. Uploads use `scp -O`.
- Samba uses `smbclient` and a tar stream. Vespiary reads the archive itself.

**Write back.** The daemon compares the job's changes with the snapshot and requests a
`source.write` approval. After approval it locks writes for that project across the cluster.

1. Read the remote again and check the [conflict rules](../security.md#file-remotes).
   A conflict leaves the branch intact. Run a new job against a fresh snapshot.
2. Files are written over in place (sftp and smbclient `put`, `scp`), so a changed file keeps
   its owner, group, mode, ACLs and hard links, and needs write permission on itself only. A
   temporary name renamed into place would spare readers half a file, but the new file would be
   the login user's, with the folder's defaults: a 0600 secret could turn world-readable, and a
   file a group shares could leave the group. Deletes happen last, only once every upload went
   through, and only for files the approver saw listed.
3. A new snapshot is pulled and committed, so the next job starts from what is now there.

A denied or expired approval leaves the remote untouched and the branch in place. Read-only jobs
never push. "Rollback" for a file project is a job that writes the snapshot's
previous contents back, through the same approval.

## Credentials

- File-remote secrets (a private key, a password, a Samba password) are `secret:<id>` references,
  encrypted like every other secret. The host key pin is not secret and is shown.
- At run time the executor writes the key or the `smbclient -A` authentication file to a 0600 file
  under `$VESPIARY_HOME/sources/run/op-*`, deletes it when the pull or push ends, and never passes a password in
  argv or the environment of the agent. The agent never gets file-remote credentials: it works on
  the local snapshot only.
- SSH checks the pinned host key with `StrictHostKeyChecking=yes` and a private known-hosts
  file. Key authentication uses `BatchMode=yes`. Password authentication uses an askpass
  helper and `BatchMode=no`.
- Git hosts use the [Git account transport](git-profiles.md#grants).

## Nodes

File jobs run on standalone nodes or members with the `agents` capability. They need the
remote's secret to pull a snapshot and apply an approved write. A file remote can supply
labels for networks only some members reach. Git jobs can also run on satellites with
[Git grants](git-profiles.md#grants).

- **Deferred.** A member could pull and serve the snapshot commit to a satellite as a `git bundle` over
  the satellite's tunnel, scoped to the job it leased. The credential never leaves the member,
  and the satellite's job is an ordinary git worktree. Push back runs on the member after the
  approval.
- **Node folders.** [Node file sharing](../cluster.md#file-sharing) serves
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
- **Symlinks.** SFTP skips links. Tar entries for links are left out. Samba can follow links
  on the server, so the write check looks for them along each affected path. Jobs cannot
  push symlinks.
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
  setup command takes precedence and is how projects using pnpm, Yarn or Bun install
  dependencies. Parent review setup uses a private home and XDG directories, so default
  caches for npm, Yarn and Bun stay in scratch. Vespiary also sets pnpm's store to
  `$HOME/.pnpm-store` and gives its operation locks a private `XDG_RUNTIME_DIR`.
  Use pnpm 12.8.2 or later if using pnpm 12, since earlier 12.x releases put
  those locks in the read-only system temp directory. The store, locks and caches
  are discarded with the attempt. If a
  setup command passes an explicit cache or store path, point it inside the export
  or the setup home. Without a setup command, an opted-in read-only review with a package-lock.json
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

The [Integrations page](../dashboard.md#integrations) groups connections and runner pools.
**Add integration** opens Marketplace. People have their own page. Usage windows appear on
agent cards and the Usage page.

### CLI

`vespiary integrations` is an umbrella. Existing groups keep working unchanged, and the umbrella
calls the same services.

| Command                                                              | Does                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `integrations ls [--group <g>] [--json]`                             | Every integration with kind, status and users                                                           |
| `integrations add <kind> [...]`                                      | Dispatches to `accounts add`, the Git command, `messaging add`, `runners add`, or adds a file remote    |
| `integrations test <id>`                                             | The kind's test: `accounts test`, `git ls-remote`, an SFTP `ls`, an `smbclient` listing, a channel test |
| `integrations login <id>`                                            | `accounts login` or `gh`/`glab` sign-in, where the kind has one                                         |
| `integrations rm <id> [--force]`                                     | Detaches supported dependencies with `--force`                                                          |
| `integrations repos <id> [--search q] [--refresh]`                   | The repository or folder listing the import dialog shows                                                |
| `integrations pin <id> [--fingerprint f]`                            | Pins or re-pins a host key                                                                              |
| `projects import <integration> <repo\|path> [--branch] [--name] ...` | The import flow without prompts                                                                         |
| `projects pull <name>`                                               | Refresh a file project's snapshot                                                                       |

An integration's id is `<group>:<existing id>` (`agent:ac…`, `chat:<channel id>`, `ci:rn…`), so
the umbrella never renames anything and each id says which service owns it. REST mirrors it under
`/api/v1/integrations`, and MCP gets read-only `list_integrations` for the orchestrator (no secrets,
no repository listing).

## Store

- `file_remotes`: id, kind, name, host, port, user, share (Samba), root, secret reference, host key
  pin, protection (Samba), labels, created and updated times.
- `projects` stores the source kind, path, `remote_id` and `sync` options.
- `source_writes` records the approval, target, commits, changes, conflicts and outcome.
- `integration_cache` stores a body and fetch time per integration and cache key.

## Rejected or deferred

- **Mounting** (`mount.cifs`, `sshfs`): root or FUSE on every node, and the agent would write
  straight to the remote with no approval. Rejected.
- **Pure-JS SMB and `ssh2`:** above.
- **Two-way live sync** (Mutagen-style): conflicts would land in the middle of a job. Snapshots
  with a checked push are simpler and reviewable.
- **Bitbucket and Azure DevOps** listing: deferred; generic git covers them by URL.
- **Webhooks** that queue a job on a push: deferred.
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
