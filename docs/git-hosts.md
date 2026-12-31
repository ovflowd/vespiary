# Git host connections

Open **Integrations → Git → Add account** and choose a host. The server check reports
API reachability, TLS verification and the version when the host returns one before
sign-in. Some GitLab installations only report their version after authentication.
GitHub has a cloud API origin and uses `/api/v3` on GitHub Enterprise Server.
GitLab uses `/api/v4` and accepts nested group paths. Gitea and compatible Forgejo
instances use `/api/v1`. Include the installation path in the base URL when
the service lives below a path.

Choose **Full development lifecycle** or **Read only** and adjust individual
capabilities. Some providers bundle permissions. For example, GitHub's classic
`repo` permission includes writes to private repositories, and GitLab's `api`
allows API writes within the token's reach. For read-only private GitHub access
choose a fine-grained token. Select the repositories or organization in the
provider's token form. Gitea and Forgejo display the scopes to select in their
token settings.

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

GitHub and GitLab device sign-in needs an OAuth application configured for the
device authorization grant. GitLab requires 17.9 or later for generally
available device sign-in. For browser authorization on Gitea 1.23 or later,
register a public OAuth application and add `/integrations/git` to the configured
HTTPS `instance.publicUrl` as its redirect URI. Use its client ID in Vespiary.
Organization Projects endpoints and Actions are
subject to server versions and repository settings. Gitea and Forgejo use
milestones for the Projects capability.

See the upstream permission references for
[GitHub](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens),
[GitLab](https://docs.gitlab.com/security/tokens/access_token_scopes/), and
[Gitea](https://docs.gitea.com/development/oauth2-provider/#scopes).

## Delivery and CI

A managed GitLab or Gitea connection can publish a native merge request or pull
request when the project selects `pull-request` delivery. Vespiary verifies
the published branch and checks for an existing request before creating one.
GitLab delivery accepts labels and drafts. Configure GitLab and Gitea reviewers
and assignees on the host. Open Gitea drafts and apply Gitea labels on the host. GitHub delivery
also supports rule-based delivery.

GitHub.com and configured GitHub Enterprise Server connections can read the
protected branch's required checks for the merge queue. GitLab pipelines and
Gitea Actions can be read through the host adapters. The merge queue does not
use them as substitutes for GitHub's protected-branch context requirements.

For [queued run cancellation](git.md#queued-github-actions-runs), select **Allow write access for CI**
on a managed GitHub connection. This adds Actions write and Contents read to CI read access.
Vespiary reads branch protection with Administration read. Existing read-only selections stay
read-only. For a GitHub App, Vespiary verifies these permissions by requesting a token scoped
to the repository's installation. When the account lacks access, the leader logs one warning
for that account and repository and leaves runs alone. After granting access, update the account
in Vespiary to resume cancellation on future branch changes.

For an existing managed App, choose **Allow CI write** on its account card and
confirm with a [recent passkey](security.md#sensitive-actions). You can also run
`vespiary git hosts enable-ci-write <id>` through the CLI on the server.
This saves the opt-in with the current key even when installations have different grants. Before
cancelling any runs, Vespiary requests a token with Actions write, Contents
read and Administration read for the target repository.

To stop cancellation for a managed GitHub App, personal access token or
device sign-in connection, choose **Disable CI write** or run
`vespiary git hosts disable-ci-write <id>`. The existing credential stays
in use. An App enabled with **Allow CI write** returns to its previous CI
selection, which can be unset.
Key replacement still verifies all selected and pending permissions.

## Inspect and renew a connection

The git account card shows the signed-in identity, current grants, counts from
the account listings, the last verification time and expiry when reported.
Counts can be unavailable if a host denies the listing or the listing exceeds
the verification limit. GitHub classic tokens and OAuth tokens can report scopes
in a response header. GitLab exposes token information. When scopes are
unavailable, Vespiary probes with read requests. A read probe cannot establish
write access. The card marks it unverified until Vespiary has sufficient evidence.

Use **Verify now** to refresh the report. **Edit permissions** starts a new
authorization flow with the union of selected and previously requested permissions or
opens instructions for a replacement PAT. Vespiary validates the candidate
before replacing the encrypted credential. For fine-grained GitHub tokens,
check the selected write permissions on GitHub and confirm them in the form
or pass `--confirm-writes` to `git hosts replace`. Renewal requires successful
read probes and keeps those writes marked unverified. An administrator can open
**Re-authorize** from the account notification when a permission is missing.
The MCP tool `request_permission` lets a job or the orchestrator ask for a
specific capability on its project's connection. Lifecycle connection
credentials are held by the daemon and the request tool has no credential fields.

## CLI

```sh
vespiary git hosts discover gitlab https://gitlab.example.com
vespiary git hosts permissions gitlab https://gitlab.example.com --auth pat --selection '{"code":"read","profile":"read"}'
vespiary git hosts verify ga_example
vespiary git hosts replace ga_example '{"code":"write","profile":"read"}'
vespiary git hosts enable-ci-write ga_app
```

`connect` takes the host kind, base URL and account label, followed by
`--auth` and `--selection`. PATs and app keys are read from standard input
or an `@file` supplied with `--secret`. For Gitea OAuth, open the returned
authorization link, then pipe the callback URL to `git hosts oauth-finish`
using the same CLI identity.

## Private hosts and TLS

Most on-premises hosts resolve to private addresses. An administrator can
allow exact hostnames or CIDRs in `security.gitHostAllowList`. For example:

```sh
vespiary config set security.gitHostAllowList '["git.example.internal", "10.20.40.0/24"]'
```

Vespiary checks resolved addresses before connecting, connects only to a checked
address, and rejects redirects. Link-local and known metadata destinations
remain blocked. The hostname still has to match the server's certificate. For a
private or self-signed CA, start the daemon with Node's existing
`NODE_EXTRA_CA_CERTS` pointing to the PEM trust file. Install the CA on each node that performs git operations and include it in
the system trust store used by Git.

A push to a host whose certificate Git does not trust sends nothing. The job still succeeds, flagged
**Not pushed**, with its commit saved on the node that ran it and `certificate not trusted` as the
reason. Add the CA on that node as described here, then use **Push again** on the job's page or
`vespiary jobs push <id>`. Signing in again does not help. For work saved on a satellite,
install the CA on the primary too and keep the satellite connected while you retry. Do not push
with Git in the clone yourself ([why](security.md#your-own-commands-where-jobs-write)).

With an [agent user](security.md#agent-user), Git runs in a sandbox without the files of the daemon's
user. It gets the certificates that these name:

- `http.sslCAInfo`, `http.sslCAPath` and `http.proxySSLCAInfo` in the Git settings of that user
- `SSL_CERT_FILE` and `SSL_CERT_DIR` for Git LFS, and `NODE_EXTRA_CA_CERTS` for signing a commit

Give a full path. In Git settings, `~/` works too. Only the certificates get in, not a key in the same
file. A push does not read these Git settings: for it, the CA has to be in the system's trust store.

From a folder, Git gets every file with a certificate. A Git with OpenSSL finds them only under the names
that `openssl rehash` gives. Vespiary reads up to 1,000 files out of the first 50,000 entries of a folder,
those named like certificates first. A certificate that you change in place counts after at most five
seconds. A file with certificates can have up to 4 MiB.

Jobs must not be able to change any of it: neither the file nor a folder it is in may belong to the agent
user, or be writable for everybody or for a group of the daemon's user. In the home of that user, Vespiary
takes such access away from folders, and from files called `.pem`, `.crt`, `.cer` or `.cert`. A folder that
others can write to with the sticky bit, such as `/tmp`, is refused everywhere: name the file itself there.

If a clone or fetch fails, its message says what is missing and why.

If the daemon needs a proxy, start it with `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`, and with
`NO_PROXY=localhost,127.0.0.1` so that local requests don't go through it. Put no login in the
proxy's address, because jobs get these variables too.

Gitea and Forgejo publication checks the repository's branch protection rules
before creating a job branch. Use an account with repository administrator access
to read those rules.

### Changing an account's API URL

An HTTP API URL is refused: use HTTPS. Run
`vespiary git accounts set <account> --api-url <https-url> --secret -` and enter the account's token
or key again to update the API URL in place and preserve existing project mappings.
A stored token or key is never sent to an API URL it was not entered for, so a new URL without it is
refused. An SSH account needs no `--secret`. An account added by signing in
(`git accounts login`) keeps its API URL: sign in to a new account for the new URL and map its
projects to it.

Configure the private host allow-list before
running account tests or publishing, and install the server CA
on each daemon that uses it.
