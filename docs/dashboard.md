# Dashboard

The dashboard is served by the daemon at `/`, on the same port as the API. Sign-in is by passkey
only. It updates live over server-sent events, works on a phone, and follows the system's light or
dark theme unless you pick one. Everything it does, the CLI does too
([cli.md](cli.md#the-dashboard-in-commands)).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
  <img src="assets/screenshots/overview-light.png" alt="The Overview page: job and approval counts, the orchestrator, the running jobs and live activity">
</picture>

## Pages

| Page         | What it is for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Overview     | Running, queued, parked and failed jobs, open requests and approvals, live activity, and what is left to set up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Queue        | Active jobs and a paged history, filters, queue a job, move up, down, to the top or bottom, set priority, cancel, park, resume, retry, rerun, clear, delete history                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Job          | Live log, stderr and result, timeline, tokens and cost, CPU and memory, the job it reviews or reruns, why its branch was not pushed; rerun, delete                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Orchestrator | Each orchestrator's state, claims and tokens; add, remove; per one: start, stop, restart, nudge, model, pane; the board                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Requests     | Requests from people and agents, replies, message the orchestrator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Approvals    | Pending approvals to approve or deny, and history                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Usage        | Tokens and cost per day, provider, account, model, job, node or role, and each account's 5-hour and weekly usage limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Nodes        | Nodes with health, capabilities, capacity, jobs, CPU, memory, disk, the leader, drain, remove, shared files (browse, download, drop, policy), disk cleanup, adding one                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Runners      | Runner pools of every kind on your nodes: Add pool (Claude Code, Codex, GitHub Actions) and Configure (size, label, MCP access, the kind's options, its secret or GitHub credential); start, stop, drain, restart, remove; each pool's slots, runners or instances and their live work, a GitHub pool's recent jobs, Codex sign-in and pairing, and the runner checks of this node                                                                                                                                                                                                                     |
| Updates      | Versions of the agent CLIs, system tools and Vespiary per node, agent CLI updates, and the commands for the rest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Projects     | Import a project: pick a Git account and search its repositories and branches, pick a file remote and browse to a folder, or type a git URL or local folder. Edit, pull and remove projects; a file project's edit form has its sync options and last snapshot. The File remotes tab adds SFTP, SCP and Samba servers, pins host keys and tests them; the Write-backs tab shows each write back, every file it changes, and how it ended                                                                                                                                                               |
| Integrations | Every connection to something outside, by section: All (each integration's status, what uses it, Test, Sign in, Disconnect), Agents (provider accounts: add, test, weight, enable, remove, usage limits left, and Sign in, which runs the provider's login on the node and shows its link and code), Git (accounts, commit profiles, each repository's account and profile, the checks), File remotes (SFTP, SCP, Samba), CI (GitHub Actions runner pools) and Chat (channels with guided setup per platform, the WhatsApp QR, groups, test messages). Add integration picks a kind and opens its form |
| People       | People, roles, permissions, identities, link codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Settings     | Every settings section as a form generated from its schema, with reset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Security     | Passkeys, invites, sessions, API tokens, the command gate, the commit signer, the audit log                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Setup wizard | The first-run wizard: passkey, agents, accounts (with Sign in for CLI-login accounts), first project, chat channel, people                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Integrations

The Integrations page (`#/integrations`) lists everything Vespiary connects to, each a connection
with a credential: provider accounts and the local model runtimes in use (Agents), git accounts
(Git), SFTP, SCP and Samba remotes (File remotes), GitHub Actions runner pools (CI) and chat
channels (Chat). The All section shows each one as a card with its status (`ok`, `failing`,
`untested` or `disabled`), what uses it, an agent account's usage windows, and **Test**, **Sign
in** (an agent's login, or a device sign-in git account's code, its host and client id filled
in), **Manage** and **Disconnect**. A local model runtime has no record to disconnect: its card
links to Settings → Providers, where it is turned off. Each other section is that group's own
management, with the forms and sign-ins it had on its own page; Add integration picks a kind and
opens that form.

A test runs the group's own check (the provider's account test, the git host, a listing of the
remote's root, the GitHub runner pool's credential and permissions, a test message to the chat
group) and the card keeps its outcome until what it checked changes. Disconnect is refused while
something uses the integration;
the dialog then offers to detach what can be detached (projects and profiles from a git account,
orchestrators pinned to an account) and disconnect. Projects importing from a file remote and runner
pools using a git account must be removed first. Runner pools appear only to admins, as on the
Runners page, which keeps their slots, jobs and logs.

The pages that moved keep working: `#/accounts` opens Integrations → Agents and `#/git` opens
Integrations → Git (with its `?tab=`). Messaging & people became People (`#/messaging`), and its
old Channels tab opens Integrations → Chat.

The board, requests and replies, approval summaries and job results show their Markdown formatted:
paragraphs, headings, bold, italic, strikethrough, code, lists, links, quotes, rules and tables.
Agents write this text after reading untrusted input, so it never becomes HTML. Raw HTML shows as
text, links work only for `http`, `https`, `mailto` and the dashboard's own `#/` pages and open in a
new tab, hovering a link shows where it goes, and images become links, so nothing loads by itself. Logs, the pane and job prompts stay
plain text.

## First sign-in

Once the daemon runs, `vespiary setup-code` prints a setup code (valid 30 minutes). The daemon also
logs one when it starts, and `vespiary init` prints one when it starts the daemon itself. Open the
dashboard, enter the code, name the passkey, and confirm with your device. The setup wizard then
walks through the rest; every step can be skipped and done later.

More devices: from a signed-in session, Security → Passkeys → Add a passkey on this device, or
Security → Invites, which gives a link valid for one passkey (`vespiary auth invite` does the same).

## Reaching it

Passkeys work only on HTTPS origins and on `localhost`, and the browser binds each passkey to a
domain (`dashboard.rpId`). An IP address does not work. Pick one way and stay with it, because a
passkey made on one domain does not work on another.

**On the same machine:** `http://localhost:7700`.

**From another machine, without exposing anything:** an SSH tunnel, then `http://localhost:7700`.

```sh
ssh -N -L 7700:127.0.0.1:7700 you@server
```

`kubectl port-forward` and `coder port-forward` work the same way. Docker's port mapping does not
count as loopback for Vespiary, so the Compose files set `dashboard.origins` for you
([deployment/docker.md](deployment/docker.md)).

**A permanent address:** a reverse proxy with TLS in front of `127.0.0.1:7700`. Tell Vespiary its
address and that it is behind a proxy:

```sh
vespiary config set instance.publicUrl https://vespiary.example.com
vespiary config add dashboard.origins https://vespiary.example.com
```

Then set `listen.trustProxy` in `config.yaml` (or `VESPIARY_TRUST_PROXY`) to the proxy's address,
`127.0.0.1` here, and restart the daemon.

With [Caddy](https://caddyserver.com):

```caddyfile
vespiary.example.com {
	reverse_proxy 127.0.0.1:7700
}
```

Live updates are server-sent events: the proxy must not buffer them. Vespiary sends
`X-Accel-Buffering: no`, which nginx honours, and Caddy streams them as is.

On a private network, `tailscale serve --bg 7700` gives an HTTPS name with no open port. It is a
reverse proxy too: set `instance.publicUrl`, `dashboard.origins` and `listen.trustProxy` for that
name as above.

`dashboard.rpId` defaults to the host of the request. Set it to a parent domain
(`example.com`) only if you want passkeys to work across its subdomains.

`vespiary doctor` checks these settings and says what is wrong.
