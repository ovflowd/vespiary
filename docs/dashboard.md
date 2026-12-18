# Dashboard

The dashboard is served by the daemon at `/`, on the same port as the API. Sign-in is by passkey
only. It updates live over server-sent events, works on a phone, and follows the system's light or
dark theme unless you pick one. Everything it does, the CLI does too
([cli.md](cli.md#the-dashboard-in-commands)). A status badge with a dotted underline has more to
say: hover, focus or tap it to read it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
  <img src="assets/screenshots/overview-light.png" alt="The Overview page: counts of running, queued, parked and failed jobs, open requests, pending approvals and tokens today, the running orchestrator with its usage limits, the running jobs, a timeline of the live activity and the nodes">
</picture>

## Pages

| Page         | What it is for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview     | Running, queued, parked and failed jobs, open requests and approvals, a live timeline of jobs, requests, approvals and alerts, and what is left to set up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Queue        | Active jobs and a paged history, filters, queue a job, move up, down, to the top or bottom, set priority, cancel, park, resume, retry, rerun, clear, delete history                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Job          | Live log, stderr and result, timeline, tokens and cost, CPU and memory, the job it reviews or reruns, the approvals it waits for, why its branch was not pushed; rerun, delete                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Orchestrator | A tab per orchestrator (`#/orchestrator/<id>`): its state, holds, tokens and usage limits, start, stop, restart, nudge, provider and model, its part of the board and its pane; add, remove                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Requests     | Requests from people and agents, replies, message the orchestrator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Approvals    | Pending approvals, the soonest to expire first: what is asked and who wrote it, what approving does, the project, job and node, the deadline, and every file of a write back; approve (asked first), deny, withdraw. The history of decisions with who decided, how and when, filtered by decision or text. One approval on its own at `#/approvals?ref=<ref>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Usage        | Tokens and cost per day, provider, account, model, job, node or role, and each account's 5-hour and weekly usage limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Nodes        | Nodes with health, capabilities, capacity, jobs, CPU, memory, disk and the leader. Each node's Info (who it is and every component's version), Update (its available updates), Housekeeping (its disk and janitor passes: dry run, clean up), Files (its shared folders: browse, download, drop, the approvals they wait on, drops queued while it sleeps, the orchestrator's access, and on the node's own dashboard the drops and fetches that wait for you to accept), drain and remove, a satellite's through its tunnel. Add node creates a node token and shows the command that joins a machine, once                                                                                                                                                                                                                                                                                                                                                                                                   |
| Updates      | The updates available on every node, by node: agent CLI updates, and the commands for system packages, runtimes such as Ollama, and Vespiary. Every installed version is in each node's Info, on the Nodes page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Projects     | Import a project: one search over the repositories of every Git account and the file remotes, narrowed to one account with its chip, then the branch or folder and the settings; or type a git URL or local folder. Each project shows its source's icon. Edit, pull and remove projects; a file project's edit form has its sync options and last snapshot. The File remotes tab adds SFTP, SCP and Samba servers, pins host keys and tests them; the Write-backs tab shows each write back, every file it changes, and how it ended                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Integrations | Every connection to something outside, by section: All (each integration's status, what uses it, Test, Sign in, Disconnect), Agents (provider accounts: add, test, weight, enable, remove, usage limits left, and Sign in, which runs the provider's login on the node and shows its link and code), Git (accounts, commit profiles, whether the node reaches the commit signer, each repository's account and profile, the checks), File remotes (SFTP, SCP, Samba), Runners (runner pools of every kind on your nodes: Add pool (Claude Code, Codex, GitHub Actions) and Configure (size, label, MCP access, the kind's options, its secret or GitHub credential); start, stop, drain, restart, remove; each pool's slots, runners or instances and their live work, a GitHub pool's recent jobs, Codex sign-in and pairing, and the runner checks of this node) and Chat (channels with guided setup per platform, the WhatsApp QR, groups, test messages). Add integration picks a kind and opens its form |
| People       | People, roles, permissions, identities, link codes; each person's passkeys (rename, move, remove) and invite links, and Invite a person, new or listed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Settings     | Every settings section as a form generated from its schema, with reset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Security     | Sessions, API tokens, the command gate, the audit log; passkeys and invites are on People, commit signing under Integrations → Git                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Setup wizard | The first-run wizard: your passkey and who you are (the owner), agents, accounts (with Sign in for CLI-login accounts), first project, chat channel, people                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## What each person sees

What the dashboard lets you do follows your roles on the People page, as in chat
([security.md](security.md#the-dashboard)). An owner sees and does everything. Anyone else sees
Overview, Queue and its jobs, Orchestrators (state and board), Requests, Approvals, Usage, Nodes
(their Info) and Projects, and takes the actions their roles or own permissions give:

- **`queue`** (approvers, by default): queue a job, and move, reprioritize, park, resume, retry,
  rerun and cancel jobs, in the projects their permissions name.
- **`approve`** (approvers): approve and deny approvals.
- **`request`** (approvers and members): message the orchestrator.

A control they may not use is disabled, and its tooltip says why; one that is only ever an owner's,
such as clearing the queue, deleting jobs, draining a node or editing a project, is not shown. The
sidebar leaves out Updates, Integrations, People, Settings, Security and the setup wizard,
and a link to one of them shows that you don't have access. `GET /api/v1/auth/state` returns what
the signed-in person may do as `user.rights`.

When their permissions limit them to some projects, the dashboard shows them those only, as chat
does: the Queue and its history, job pages, Approvals, Usage, Projects and the Overview's counters
and live activity leave every other project out, and its jobs and approvals open as not found.
Requests shows their own requests only, since the orchestrator's answers may mention any project.
The Orchestrator page, with its board, covers every project, so the sidebar leaves it out for them
and a link to it shows that they have no access, and they can't connect an MCP client. Someone whose permissions name no project reads
every project's jobs, approvals and requests. The Queue job dialog offers only the projects they may
queue in. They can't see or manage their own passkeys and sessions, or add a passkey for a new
device: an owner sends them an invite for that
([security](security.md#the-dashboard)).

## Integrations

The Integrations page (`#/integrations`) lists everything Vespiary connects to, each a connection
with a credential: provider accounts and the local model runtimes in use (Agents), git accounts
(Git), SFTP, SCP and Samba remotes (File remotes), runner pools of every kind, the GitHub Actions
ones listed as CI integrations (Runners), and chat channels (Chat). The All section shows each one as a box: its kind's icon, its name, what it is (the
kind, then its credential, host or group, with any command in it as code), its status
(**Connected**, **Error**, **Needs pairing**, **Needs setup**, **Not tested** or **Disabled**, which
the API and `integrations ls` call `ok`, `failing`, `needs_pairing`, `needs_setup`, `untested` and
`disabled`, each with an icon of its own) and category as tags, what uses it, an agent account's
usage windows, and **Test**, **Sign in** (an agent's login, or a device sign-in git account's code,
its host and client id filled in), **Manage** and **Disconnect**. Needs pairing and needs setup are
steps left to do, not errors: a WhatsApp channel with no phone linked yet has **Pair**, which shows
its QR code in a dialog right there, and the others **Set up**, which opens their section. Each
group lists its boxes by name, so a box never moves when its status changes, and on a wider screen
every box of a group is as tall as the tallest, its buttons lined up. A group with nothing in it yet
is one box too, with **Connect**, which opens Add integration at that group's kinds. A local model
runtime has no record to disconnect: its card links to Settings → Providers, where it is turned off.
Each other section is that group's own management, with the forms and sign-ins it had on its own
page. Add integration shows every kind as the same kind of box, with how many of it are connected,
and picking one opens its form.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-dark.png">
  <img src="assets/screenshots/integrations-light.png" alt="The Integrations page: tabs for all, agents, git, file remotes, CI and chat, then boxes by name for an OpenAI Codex, a Perplexity and a Claude Code account and a GitHub, a GitLab and a Gitea account, each with its kind's icon, its name, what it is, its status (with an icon) and category as tags, what uses it, and Test, Manage and Disconnect; the two subscription accounts also show their usage limits and Sign in, and the Gitea account reads Error with its whole reason, a refused token">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-add-dark.png">
  <img src="assets/screenshots/integrations-add-light.png" alt="The Add an integration dialog scrolled to its file remotes, CI and chat: each kind as a box with its icon, its name, a line on what it connects, and tags for how many are connected and its category, for SFTP, SCP and Samba, GitHub Actions runners, and WhatsApp, Telegram, Discord and Slack">
</picture>

The icons are brand marks from [Simple Icons](https://simpleicons.org), whose data names no license
for them but the project's own CC0; the marks remain trademarks of their owners. A kind with no
such mark (OpenAI Codex, Grok, MLX, Slack, SFTP, SCP, Samba and other git hosts) gets one of the
dashboard's own icons, in the same tile, and no two kinds share an icon.

A test runs the group's own check (the provider's account test, the git host, a listing of the
remote's root, the GitHub runner pool's credential and permissions, a test message to the chat
group) and the card keeps its outcome until what it checked changes. Disconnect is refused while
something uses the integration;
the dialog then offers to detach what can be detached (projects and profiles from a git account,
orchestrators pinned to an account) and disconnect. Projects importing from a file remote and runner
pools using a git account must be removed first. Runner pools appear only to owners, as in the
Runners section, which keeps their slots, jobs and logs.

The pages that moved keep working: `#/accounts` opens Integrations → Agents, `#/git` opens
Integrations → Git (with its `?tab=`), and `#/runners` and the old CI section (`#/integrations/ci`)
open Integrations → Runners. Messaging & people became People (`#/people`, and
`#/messaging` still opens it), and its old Channels tab opens Integrations → Chat. Security's old
Passkeys and Invites tabs open People, and its old Commit signing tab (`#/security?tab=signer`)
opens Integrations → Git → Commit signing (`#/integrations/git?tab=signing`).

The board, requests and replies, approval summaries and job results show their Markdown formatted:
paragraphs, headings, bold, italic, strikethrough, code, lists, links, quotes, rules and tables.
Agents write this text after reading untrusted input, so it never becomes HTML. Raw HTML shows as
text, links work only for `http`, `https`, `mailto` and the dashboard's own `#/` pages and open in a
new tab, hovering a link shows where it goes, and images become links, so nothing loads by itself. Logs, the pane and job prompts stay
plain text.

The same session opens the [API reference](api.md#the-reference) at `/api/docs`: every route of
the REST API with its parameters, body and the roles that may call it.

## Screenshots

Every page, with fictional demo data. The pictures follow your light or dark theme.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
        <img src="assets/screenshots/overview-light.png" alt="The Overview page: job, request, approval and token counts, the running orchestrator with its usage limits, running jobs, a timeline of the live activity and the nodes">
      </picture>
      <p align="center">Overview</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/orchestrator-dark.png">
        <img src="assets/screenshots/orchestrator-light.png" alt="The Orchestrators page: a tab for main on Claude and one for east on Codex, each with its state, and main's tab open with its state, usage limits and provider settings">
      </picture>
      <p align="center">Orchestrators</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/orchestrator-board-dark.png">
        <img src="assets/screenshots/orchestrator-board-light.png" alt="The main orchestrator's tab further down: its part of the Markdown board, with what it is doing now, what waits on people and what is next, above its read-only terminal pane">
      </picture>
      <p align="center">Board and pane</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/queue-dark.png">
        <img src="assets/screenshots/queue-light.png" alt="The Queue page's Active tab: running jobs, queued jobs in order with their priority and actions, and a parked job">
      </picture>
      <p align="center">Queue</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/queue-history-dark.png">
        <img src="assets/screenshots/queue-history-light.png" alt="The Queue page's History tab: succeeded, failed and cancelled jobs with Retry, Rerun and Delete, paged">
      </picture>
      <p align="center">Queue history</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/job-dark.png">
        <img src="assets/screenshots/job-light.png" alt="A job page: its project, agent, branch, node and attempts, its timeline and result summary, tokens and cost, and CPU and memory charts">
      </picture>
      <p align="center">Job</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/requests-dark.png">
        <img src="assets/screenshots/requests-light.png" alt="The Requests page: open requests from people in chat, and one conversation with the orchestrator's reply">
      </picture>
      <p align="center">Requests</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/approvals-dark.png">
        <img src="assets/screenshots/approvals-light.png" alt="The Approvals page: a queue clear an MCP client asked for, under an hour from its deadline, and a write-back to a file remote listing every file it changes or deletes, each saying what approving does">
      </picture>
      <p align="center">Approvals</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/usage-dark.png">
        <img src="assets/screenshots/usage-light.png" alt="The Usage page: token and cost totals for the last seven days and each account's 5-hour and weekly usage limits">
      </picture>
      <p align="center">Usage</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/nodes-dark.png">
        <img src="assets/screenshots/nodes-light.png" alt="The Nodes page: the leader and satellites with CPU, memory, disk, tunnel, labels, running jobs, CPU history, capabilities, and each node's Info, Update, Housekeeping, Files and Drain, plus Remove on satellites">
      </picture>
      <p align="center">Nodes</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/runners-dark.png">
        <img src="assets/screenshots/runners-light.png" alt="The Runners page: a claude.ai runner pool with busy and idle slots, and a GitHub Actions pool with its scope, group and labels">
      </picture>
      <p align="center">Runners</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/updates-dark.png">
        <img src="assets/screenshots/updates-light.png" alt="The Updates page: the updates available on each node, with an Update button for agent CLIs and the apt commands for system tools, and the system packages apt can upgrade on this node, with Apply, which asks for an approval, and the last system upgrade on another node">
      </picture>
      <p align="center">Updates</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/projects-import-dark.png">
        <img src="assets/screenshots/projects-import-light.png" alt="The Import a project dialog: one search box, chips for each GitHub, GitLab and Gitea account and the file remotes, a notice that the Gitea account could not list its repositories (its token was refused) with Fix in Integrations and Try again, and the repositories of the other accounts in one list, each with its host's icon, visibility, account, default branch and last update">
      </picture>
      <p align="center">Import a project</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-dark.png">
        <img src="assets/screenshots/integrations-light.png" alt="The Integrations page: tabs for all, agents, git, file remotes, CI and chat, then boxes by name for an OpenAI Codex, a Perplexity and a Claude Code account and a GitHub, a GitLab and a Gitea account, each with its kind's icon, its name, what it is, its status (with an icon) and category as tags, what uses it, and Test, Manage and Disconnect; the two subscription accounts also show their usage limits and Sign in, and the Gitea account reads Error with its whole reason, a refused token">
      </picture>
      <p align="center">Integrations</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-add-dark.png">
        <img src="assets/screenshots/integrations-add-light.png" alt="The Add an integration dialog scrolled to its file remotes, CI and chat: each kind as a box with its icon, its name, a line on what it connects, and tags for how many are connected and its category, for SFTP, SCP and Samba, GitHub Actions runners, and WhatsApp, Telegram, Discord and Slack">
      </picture>
      <p align="center">Add an integration</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/integrations-chat-dark.png">
        <img src="assets/screenshots/integrations-chat-light.png" alt="Integrations, Chat tab: a Telegram group, a Slack channel and a paired WhatsApp group, each connected with its account, group, what it does and since when, and their actions, next to a disabled Discord server with Enable">
      </picture>
      <p align="center">Chat channels</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/people-dark.png">
        <img src="assets/screenshots/people-light.png" alt="The People page: a card for each person with their roles, aliases, description, permissions and chat identities, and under Dashboard passkeys each passkey with when it was last used, or an invite link still waiting">
      </picture>
      <p align="center">People</p>
    </td>
    <td width="50%"></td>
  </tr>
</table>

## First sign-in

Once the daemon runs, `vespiary setup-code` prints a setup code (valid 30 minutes). The daemon also
logs one when it starts, and `vespiary init` prints one when it starts the daemon itself. Open the
dashboard and enter the code. The first passkey is the owner's, so the wizard asks who you are: the
owner `vespiary init` added, or your name, and your chat account on a platform that already has a
channel, which adds you to People as the owner. Name the passkey and confirm with your device. The
setup wizard then walks through the rest; every step can be skipped and done later.

## People and passkeys

Every passkey belongs to a person, and the People page shows each person's passkeys, when each was
last used, and their open invites. The person's roles decide what a passkey may do
([what each person sees](#what-each-person-sees)): only an owner's can do everything, and only
owners open this page.

- **More devices of yours:** Add a passkey here, on your own card, registers one on this device.
- **Someone else, or your other device:** Invite a person picks someone listed, or adds someone new
  with a name and roles, and makes a link that adds one passkey for them, once, within 1 hour to 7
  days. It is shown once. `vespiary people invite <name>` does the same, `--role` adds them first.
- **Edit** renames a passkey or moves it to another person, whose roles then decide what it may do;
  the trash button removes it and ends its sessions. Removing a person removes their passkeys and
  open invites too.

There is always an owner: the last one can't lose the role or be removed, from anywhere. The
dashboard also never removes the last passkey, or the person holding every passkey left, and never
leaves no owner with a passkey, whether by removing or moving the owner's last passkey or by taking
the owner role from them: nobody could sign in, or manage the dashboard, afterwards.
`vespiary auth revoke`, `vespiary auth move` and `vespiary people` on the server can, as can an
owner in chat or an admin MCP client, and `vespiary people invite` lets you back in.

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
