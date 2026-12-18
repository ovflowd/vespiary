# Git accounts and profiles

Status: implemented, including [device sign-in with gh or glab](../cli.md#git). User documentation lives in
[security.md](../security.md#git-accounts-and-signing), [cli.md](../cli.md#git),
[api.md](../api.md#git) and [dashboard.md](../dashboard.md).

## Why

Before this, clone, fetch and push used whatever the daemon's user had (an SSH agent, a credential
helper), and the commit author and signing key were `executor.gitUser` and `executor.signing`,
settings kept per node. A satellite joined with only a node token committed as
`vespiary@localhost`, so signed commits were unverified and GitHub refused the push (GH013). There
was one signing key per node, no way to use different identities for different repositories, and
`gh`/`glab` were not signed in inside jobs.

## Shape

- **Account**: how Vespiary reaches a git host. A host (`github.com`, `gitlab.com` or any other,
  with a type `github`, `gitlab`, `gitea` or `generic` and an API URL), and a method:
  - `github-app`: a GitHub App's id and private key. Each use mints a one-hour installation token
    for the one repository, with only the permissions needed. The recommended GitHub method.
  - `token`: a personal access token (GitHub fine-grained or classic, GitLab, Gitea) or any HTTPS
    password, with an optional username.
  - `oauth`: a token from the OAuth device flow (RFC 8628), run by Vespiary against the host with
    the client id of an App the owner registered. Refreshed when the host gave a refresh token
    and a client secret is stored.
  - `ssh`: an SSH private key (a deploy key or a user key), generated or imported.
    One account per host can be that host's default.
- **Profile**: who commits. `user.name`, `user.email` and signing: `none`, `signer` (the existing
  signer socket, which holds a key no Vespiary process can read), `ssh` or `gpg` (a key generated
  or imported, kept encrypted in the store). A profile can be the global default and the default
  for a list of hosts. It names an account, or a GitHub user, to check its key against.
- **Mapping**: per project, an account, a profile and whether the job gets `gh`/`glab`. Without a
  mapping, the host's default account and profile apply, then the global default profile, then the
  node's `executor.gitUser`/`executor.signing` (old behaviour). A project without any account keeps
  using the daemon's own git credentials.

Secrets live in the `secrets` table (`secret:<id>`), referenced from `git_accounts.secret_ref` and
`git_profiles.secret_ref`. The API never returns them; responses carry public keys, fingerprints,
expiry and the last check.

## Grants

The executor asks for a **grant** before it clones (purpose `job`) and before it pushes (`push`):
identity, signing descriptor, transport credential, and optional CLI token. A standalone or
member node builds it from the store (`src/git/grant.mjs`). A satellite asks the primary with
`POST /cluster/git/grant`, fenced by the job's lease, so it uses the primary's accounts and
profiles; that fixes the GH013 case.

- GitHub App accounts give a freshly minted installation token in every grant. Tokens minted for a
  job are recorded (encrypted) and revoked when the job ends (`/cluster/git/release` for
  satellites).
- `token`, `oauth` and `ssh` accounts have no short-lived form. The daemon (and a satellite's
  daemon) gets the stored credential for its own git commands, never the agent.
- `gh`/`glab` in a read-write job get only a short-lived token of their own: a second installation
  token (GitHub App) with Contents read, Metadata read and Pull requests write, so gh opens pull
  requests but cannot push, or a GitLab project access token (`api`, Developer) minted for the job,
  expiring at the end of the next UTC day and revoked at its end. Read-only jobs get none. A token
  the host refuses to mint leaves the job without gh/glab and adds a note, instead of failing it.
  `git map set --tools` is refused unless the account the project resolves to can mint one.
- A satellite asks for grants only when its primary lists the `git-grants` feature in its join and
  heartbeat answers; an older primary keeps the satellite on its own executor settings. Any other
  grant failure fails the job rather than commit with the wrong identity.

In the daemon, an HTTPS credential reaches git through a credential helper scoped to the account's
host (a script that prints two environment variables), with every other helper cleared, and an SSH
key through
`GIT_SSH_COMMAND` with a 0600 key file in a daemon-only directory, removed after the call. A
project URL of the other transport is rewritten with `url.<base>.insteadOf` for that call.

## Signing

`ssh` and `gpg` profiles sign on the node that holds the store. Jobs point git at
`vespiary git-sign` (`gpg.ssh.program` or `gpg.program`), which posts the payload to
`POST /api/v1/git/sign` with the job's own agent token; the daemon signs with the profile of the
job's project and returns the signature (and, for OpenPGP, the status lines git expects). The
executor's own final commit does the same: locally with a short-lived job token, on a satellite
with the job's agent token, so satellites sign with the primary's keys and never hold them. Only a
leased or running read-write job can sign. Each signature is audited. `signer` profiles keep using
a signer socket on the node itself, so every node that runs the project's jobs needs the same key
in its signer; a node whose signer answers with another key logs a warning.

## Checks

`vespiary git accounts test` and the dashboard ask the host who the credential is, its scopes and
expiry, and whether it can write each mapped repository, listing the permissions missing for the
host and method. `vespiary git profiles check` looks the public key up in what the host lists for
the user who signs (`/users/<login>/ssh_signing_keys`, `/gpg_keys`, GitLab's `/users/:id/keys`),
without a token, so commits will show as verified. With an account on GitHub, or none, that user is
the profile's GitHub user, else the one a github.com noreply email names, else the account's (a
token's owner, an SSH account's username), on the account's host or, without one, github.com. The
id in a noreply email (`<id>+<login>@`) is resolved with `/user/<id>`, as GitHub attributes such
commits by the id whatever the login in the email says. An account on GitLab or Gitea is checked as
its own user, and the check says that it left the profile's GitHub user aside. A GitHub App or an
SSH account without a username is no user: the check then cannot run (on GitHub, unless the profile
has a GitHub user or a noreply email) and says so as `info`, since signing works either way, and so
does a host that shows keys only to signed-in users (401, or a 403 that is no rate limit). Listings
that have the key, and the logins of ids, are cached for 10 minutes per daemon, and a host's rate
limit (`x-ratelimit-*`, `retry-after`) stops lookups until it resets. Results are stored, and
`vespiary doctor` reports them with the identity and expiry checks (`GET /git/doctor`); a profile
nothing can check is `info` there whatever its last check found. Migration 009 drops the warnings
older checks stored, which all said no account could tell whose key it is.

## Migration

On a standalone or member node with no profiles yet, the `git` module creates a `default` profile
from `executor.gitUser` and `executor.signing` once, when `executor.gitUser.email` is set, as the
global default. The executor settings stay as the fallback, so nothing changes for a node that
never configures git accounts.

## Left out

- OIDC: there is no issuer a self-hosted daemon has that GitHub or GitLab would trust; a GitHub App
  is the short-lived, least-privilege equivalent.
- Signing keys in the signer per profile: the signer still holds one key per socket; a second
  signer instance (another socket) serves another key.
- Device-flow sessions live in the memory of the node that started them, like provider sign-ins.
- Refreshing gh's one-hour installation token in long jobs: gh stops working after the hour.
