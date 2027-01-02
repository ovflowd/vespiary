# Git host connections

Under **Integrations → Git → Add account**, choose a host. A server check reports API reachability,
TLS verification and, where the host tells before sign-in, its version. GitHub.com has a cloud API
origin, and GitHub Enterprise Server uses `/api/v3`. GitLab uses `/api/v4` and accepts nested group
paths. Gitea and Forgejo use `/api/v1`. Include the path in the base URL when the service lives
below one.

Choose **Full development lifecycle** or **Read only** and adjust single capabilities. Some
providers bundle permissions: GitHub's classic `repo` includes writes to private repositories, and
GitLab's `api` allows API writes within the token's reach. For read-only access to private GitHub
repositories, choose a fine-grained token and select repositories or the organization in the
provider's form. Gitea and Forgejo show the scopes to select in their token settings.

## Capability and permission matrix

Permissions below are for API operations and Git over HTTPS where applicable.
Hosts also enforce repository access, organization policies and resource roles.
GitHub metadata read access is included automatically with fine-grained tokens.

| Capability                    | GitHub classic PAT and OAuth app                                 | GitHub fine-grained PAT and GitHub App                                            | GitLab PAT and OAuth                                                       | Gitea and Forgejo                                              |
| ----------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Code                          | `repo`                                                           | Contents read or write                                                            | `read_api read_repository` for read, `read_api write_repository` for write | `read:repository` or `write:repository`                        |
| Issues, labels and milestones | `repo`                                                           | Issues read or write                                                              | `read_api` or `api`                                                        | `read:issue` or `write:issue`                                  |
| Projects and boards           | `read:project` or `project`                                      | Organization projects read or write                                               | Issue boards with `read_api` or `api`                                      | Milestones with `read:issue` or `write:issue`                  |
| Pull or merge requests        | `repo`                                                           | Pull requests read or write                                                       | `read_api` or `api`                                                        | `read:repository read:issue` or `write:repository write:issue` |
| CI                            | `repo`                                                           | Actions, Checks, Commit statuses, and Administration read (for branch protection) | Pipelines with `read_api`                                                  | Actions with `read:repository`                                 |
| Repository webhooks           | `read:repo_hook` or `admin:repo_hook`; `repo` also grants access | Repository webhooks read or write                                                 | `read_api` or `api` with the required project role                         | `read:repository` or `write:repository`                        |
| Profile and organizations     | `read:org`                                                       | Members read                                                                      | `read_api`                                                                 | `read:user read:organization`                                  |
| Packages, optional            | `read:packages`                                                  | Use a classic token for this catalogue entry                                      | `read_api`                                                                 | `read:package`                                                 |

GitHub and GitLab device sign-in needs an OAuth application set up for the device authorization
grant, on GitLab 17.9 or later. For browser authorization on Gitea 1.23 or later, register a public
OAuth application with `/integrations/git` on the HTTPS `instance.publicUrl` as redirect URI, and
give Vespiary its client ID. Organization Projects endpoints and Actions depend on server version
and repository settings. Gitea and Forgejo use milestones for Projects.

See the upstream permission references for
[GitHub](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens),
[GitLab](https://docs.gitlab.com/security/tokens/access_token_scopes/), and
[Gitea](https://docs.gitea.com/development/oauth2-provider/#scopes).

## Delivery and CI

A managed GitLab or Gitea connection can open a merge or pull request when the project selects
`pull-request` delivery. Vespiary verifies the published branch and looks for an existing request
first. GitLab delivery takes labels and drafts. Set reviewers and assignees, and Gitea drafts and
labels, on the host. GitHub also supports rule-based delivery.

The merge queue reads required checks of a protected branch from GitHub.com and configured GitHub
Enterprise Server connections. GitLab pipelines and Gitea Actions can be read, but they do not
replace GitHub's required contexts.

For [cancellation of queued and running workflows](git.md#queued-github-actions-runs), select **Allow write access for
CI** on a managed GitHub connection. It adds Actions write and Contents read to CI read access, and
Vespiary reads branch protection with Administration read. Existing read-only selections stay. For a
GitHub App, Vespiary verifies the permissions with a token scoped to the repository's installation.
An account without access gets one warning per repository from the leader, which leaves the runs
alone. After granting access, update the account in Vespiary to resume cancellation.

For an existing managed App, choose **Allow CI write** on its account card with a [recent
passkey](security.md#sensitive-actions), or run `vespiary git hosts enable-ci-write <id>` on the
server. This keeps the current key, even when installations have different grants. Before it cancels
runs, Vespiary requests a token with Actions write, Contents read and Administration read for the
repository.

To stop cancellation for a managed GitHub App, personal access token or device sign-in connection,
choose **Disable CI write** or run `vespiary git hosts disable-ci-write <id>`. The credential stays.
An App enabled with **Allow CI write** returns to its earlier CI selection, which can be unset.
Replacing a key still verifies all selected and pending permissions.

## Inspect and renew a connection

The account card shows the identity, grants, listing counts, last verification and expiry where
reported. Counts are missing when the host denies the listing or it exceeds the verification limit.
GitHub classic and OAuth tokens can report scopes in a response header, and GitLab exposes token
information. Without scopes, Vespiary probes with reads. A read probe cannot establish write access,
so the card marks writes unverified.

**Verify now** refreshes the report. **Edit permissions** starts a new authorization with the
selected and previously requested permissions, or explains how to replace a PAT. Vespiary validates
the new credential before it replaces the encrypted one. For fine-grained GitHub tokens, check the
write permissions on GitHub and confirm them in the form, or pass `--confirm-writes` to `git hosts
replace`. Renewal needs successful read probes and keeps those writes unverified. An administrator
can **Re-authorize** from the account notification when a permission is missing. With the MCP tool
`request_permission`, a job or the orchestrator asks for a capability on its project's connection.
The daemon holds the connection's credentials, and the tool has no credential fields.

## CLI

```sh
vespiary git hosts discover gitlab https://gitlab.example.com
vespiary git hosts permissions gitlab https://gitlab.example.com --auth pat --selection '{"code":"read","profile":"read"}'
vespiary git hosts verify ga_example
vespiary git hosts replace ga_example '{"code":"write","profile":"read"}'
vespiary git hosts enable-ci-write ga_app
```

`connect` takes host kind, base URL and account label, then `--auth` and `--selection`. PATs and app
keys come from standard input or an `@file` with `--secret`. For Gitea OAuth, open the returned
link, then pipe the callback URL to `git hosts oauth-finish` with the same CLI identity.

## Private hosts and TLS

Most on-premises hosts resolve to private addresses. An administrator can
allow exact hostnames or CIDRs in `security.gitHostAllowList`. For example:

```sh
vespiary config set security.gitHostAllowList '["git.example.internal", "10.20.40.0/24"]'
```

Vespiary checks resolved addresses before it connects, connects only to a checked one and rejects
redirects. Link-local and known metadata addresses stay blocked. The hostname still has to match the
certificate. For a private or self-signed CA, start the daemon with `NODE_EXTRA_CA_CERTS` pointing
to the PEM file, and install the CA on each node that runs Git, in the system trust store that Git
uses.

A push to a host whose certificate Git does not trust sends nothing. The job still succeeds, flagged
**Not pushed** with `certificate not trusted`, and its commit stays saved on the node that ran it.
Add the CA on that node as this section describes, then use **Push again** on the job's page or
`vespiary jobs push <id>`. Signing in again does not help. For work saved on a satellite, install
the CA on the primary too and keep the satellite connected while you retry. Do not push with Git in
the clone yourself ([why](security.md#your-own-commands-where-jobs-write)).

With an [agent user](security.md#agent-user), Git runs in a sandbox without the files of the daemon's
user. It gets the certificates that these name:

- `http.sslCAInfo`, `http.sslCAPath` and `http.proxySSLCAInfo` in the Git settings of that user
- `SSL_CERT_FILE` and `SSL_CERT_DIR` for Git LFS, and `NODE_EXTRA_CA_CERTS` for signing a commit

Give a full path. In Git settings, `~/` works too. Only the certificates get in, not a key in the
same file. A push does not read these Git settings, so the CA has to be in the system's trust store.

From a folder, Git gets every file with a certificate, and a Git with OpenSSL finds them only under
the names that `openssl rehash` gives. Vespiary reads up to 1,000 files of the first 50,000 entries,
those named like certificates first. A certificate changed in place counts within five seconds. A
certificate file can have up to 4 MiB.

Jobs must not be able to change any of it: neither the file nor its folders may belong to the agent
user, or be writable for everybody or for a group of the daemon's user. In that user's home,
Vespiary takes such access away from folders and from `.pem`, `.crt`, `.cer` and `.cert` files. A
folder that others can write to with the sticky bit, such as `/tmp`, is refused: name the file
itself there.

If a clone or fetch fails, its message says what is missing and why.

If the daemon needs a proxy, start it with `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`, and with
`NO_PROXY=localhost,127.0.0.1` so that local requests don't go through it. Put no login in the
proxy's address, because jobs get these variables too.

Gitea and Forgejo publication checks the repository's branch protection rules
before creating a job branch. Use an account with repository administrator access
to read those rules.

### Changing an account's API URL

An HTTP API URL is refused. Run `vespiary git accounts set <account> --api-url <https-url> --secret
-` and enter the token or key again, which keeps the project mappings. A stored token or key is
never sent to an API URL it was not entered for, so a new URL without it is refused. An SSH account
needs no `--secret`. An account added by signing in (`git accounts login`) keeps its API URL: sign
in to a new account for the new one and map its projects to it.

Configure the private host allow-list and install the server CA on each daemon that uses it before
you test accounts or publish.
