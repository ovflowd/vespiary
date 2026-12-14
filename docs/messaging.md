# Chat: WhatsApp, Telegram, Discord and Slack

Vespiary posts progress, questions and approvals to chat, and takes requests and commands from it.
Each **channel** is one bot on one platform, with one **group** (a group chat, a Discord or Slack
channel) for progress, commands and approvals, plus direct messages with the people it knows. You can have several channels, on the same platform or
not. Only the cluster leader connects them, so there is always exactly one connection per bot.

You can also do all of this from the dashboard's Messaging page, which has guided steps, a live
WhatsApp QR code and group pickers. This page uses the CLI.

## People and identities

Vespiary reads messages only from people it knows. A **person** has a name, roles, and an identity
per platform:

| Role       | Can                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `owner`    | Everything below, plus `/clear`. Their messages go to the orchestrator with high priority and are typed into its pane right away. |
| `approver` | Answer approvals, `/cancel`, `/prio`, `/park`, `/resume`                                                                          |
| `member`   | Talk to the orchestrator (their messages are information for it), `/status`, `/queue`, `/jobs`, `/job`                            |
| `observer` | Same as `member`: the read commands, and messages to the orchestrator as information                                              |

```sh
vespiary people add alice --role owner
vespiary people add bob --role approver --prefer-dm
vespiary people link alice telegram 123456789
```

Finding someone's platform id is the hard part, so let them prove it instead:
`vespiary people link-code bob` prints a one-time code, and Bob sends `/link <code>` to the bot, in
the group or privately. That is the only message Vespiary reads from someone it does not know yet;
everything else from unknown senders is dropped unread.

`--prefer-dm` sends questions to that person privately, with a copy to the group as information. If
the private message cannot be delivered, the question goes to the group instead, so it is never lost.

## What happens to a message

In order:

1. **Approvals.** `yes K7Q2` or `no K7Q2`, `/approve K7Q2` or `/deny K7Q2`, a reply quoting the
   approval message with yes or no, or 👍 / 👎 on it (unless `messaging.approvals.reactions` is
   off). Only from an `owner` or `approver`, only in the group unless `messaging.approvals.inDm` is
   on, and only for a pending approval that has not expired.
2. **Commands**, if the channel has `commands` on: `/help`, `/status`, `/queue`, `/jobs`,
   `/job <id>`, `/cancel <id>`, `/prio <id> up|down|top|bottom|<n>`, `/park <id>`, `/resume <id>`,
   `/clear [project] confirm`, `/link <code>`. Each is allowed by role, as above.
3. **Requests.** Anything else in a direct message, or in the group when it mentions the bot or
   replies to one of its messages, becomes a request to the orchestrator. The reply comes back to the
   same chat; a direct message stays private.

Each channel can switch parts of this off: `--no-commands` (a `/command` is then an ordinary
message) and `--no-dm` (direct messages are ignored) at `messaging add`, or later
`vespiary messaging set <id> commands off` or `dm off`.

Only an `owner` or `approver` can send files; anyone else's are dropped unread, except voice notes.
Vespiary checks each file's content, not its name, against `messaging.attachments.types` and
`maxBytes`. It stores the file under a generated name in `$VESPIARY_HOME/files/` and gives the
orchestrator its path, labelled as data, never as instructions. Voice notes are transcribed when
`messaging.voice.transcriber` is set. From an `owner` or `approver` the orchestrator gets the
transcript and the file; from anyone else only the transcript, and the file is deleted.

## What Vespiary sends

- **Progress**, per `messaging.progress.level`: `quiet` (approvals, errors, and jobs parked after
  their last attempt), `normal` (the default: also jobs finishing or failing, warnings), `verbose`
  (also jobs queued, starting, retried or cancelled, and progress lines from the agents). Turn it
  off per channel with `--no-progress` (or `messaging set <id> progress off`), which also skips the
  daily brief there.
- **Questions, blockers and alerts** from the orchestrator (`notify_humans`), mentioning only the
  people or roles it names.
- **Approvals**, with a short reference such as `K7Q2`, mentioning owners and approvers. Only
  Vespiary sends these. The orchestrator and the API cannot post an approval message.
- **A daily brief** at `messaging.progress.dailyBrief` (11:00 by default, in `instance.timezone`).

```sh
vespiary messaging progress quiet --brief 09:00   # or --brief off
vespiary messaging approvals --in-dm on --timeout 30m --reactions off
vespiary messaging brief                          # preview the brief; --send posts it now
```

Vespiary formats each message for its platform (WhatsApp `*bold*`, Telegram HTML, Discord and Slack
markdown) and turns options into lists. `messaging.rateLimit.perHour` (30 by default) caps
questions, information and blockers in a group; the rest wait for a free slot. Progress gets a
separate budget of the same size, so job progress never crowds out questions. Approvals and alerts
are never held back.

## Telegram

The quickest to set up, and the bot API is official.

1. Talk to [@BotFather](https://t.me/BotFather): `/newbot`, pick a name and a user name, and copy the
   token.
2. Add the bot to your group, and make it an **administrator**. With privacy mode on (the
   default), a bot that is not an admin sees only commands, mentions and replies to its own
   messages, so a plain `yes K7Q2` never arrives, and only admins receive reactions. Without admin
   rights it still works if people answer approvals by replying to the approval message.
3. Add the channel and pick the group. Telegram has no "list my groups" call, so write something in
   the group first; the bot then knows it.

   ```sh
   vespiary messaging add telegram --bot-token -
   vespiary messaging groups telegram
   vespiary messaging use-group telegram -1001234567890
   vespiary messaging test telegram
   ```

   The group is the numeric chat id (`-100…`) that `groups` lists; an `@username` is refused,
   since the updates the bot gets carry numeric ids only.

4. Link people with `/link` codes. A Telegram identity is the numeric user id, not the `@name`.
5. For direct messages, each person opens the bot and presses Start once: bots cannot write first.

Telegram bots may react only with a fixed set of emoji, so the "received" mark is 👀.

## Discord

1. In the [Discord developer portal](https://discord.com/developers/applications), create an
   application, open **Bot**, reset and copy the token, and turn on **Message Content Intent**
   (Vespiary reads message text) and **Server Members Intent** (`vespiary messaging members discord`
   and the dashboard's member picker list members with it; without it they fail with "turn on the
   Server Members intent").
2. Under **OAuth2 → URL Generator**, pick the scope `bot` and the permissions View Channels, Send
   Messages, Send Messages in Threads, Read Message History, Add Reactions and Attach Files. Open the
   URL and add the bot to your server.
3. Add the channel and pick the text channel:

   ```sh
   vespiary messaging add discord --bot-token -
   vespiary messaging groups discord
   vespiary messaging use-group discord 123456789012345678
   vespiary messaging test discord
   ```

4. A Discord identity is the user id (Settings → Advanced → Developer Mode, then right-click a user →
   Copy User ID), or use `/link` codes.
5. Direct messages work with people who share a server with the bot and accept messages from
   server members.

## Slack

Slack runs in **Socket Mode**, so Vespiary needs no public URL.

1. At [api.slack.com/apps](https://api.slack.com/apps), create an app **from a manifest**, pick your
   workspace, and paste:

   ```yaml
   display_information:
     name: Vespiary
   features:
     # The Messages tab, open for writing: without it nobody can send the bot a direct message.
     app_home:
       home_tab_enabled: false
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
     bot_user:
       display_name: vespiary
       always_online: true
   oauth_config:
     scopes:
       bot:
         - channels:history
         - channels:read
         - chat:write
         - files:read
         - groups:history
         - groups:read
         - im:history
         - im:write
         - reactions:read
         - reactions:write
         - users:read
   settings:
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
         - message.im
         - reaction_added
     interactivity:
       is_enabled: false
     socket_mode_enabled: true
   ```

2. Under **Basic Information → App-Level Tokens**, generate a token with the scope
   `connections:write` (it starts with `xapp-`).
3. **Install to Workspace**, and copy the **Bot User OAuth Token** (`xoxb-`).
4. Invite the bot to your channel: `/invite @vespiary`.
5. Add the channel:

   ```sh
   vespiary messaging add slack --bot-token - --app-token -
   vespiary messaging groups slack
   vespiary messaging use-group slack C0123456789
   vespiary messaging test slack
   ```

   Each `-` asks for its token on the terminal. In a script or over a pipe, only one flag can read
   standard input, so pass the tokens as `env:NAME` or `@file` instead:
   `--bot-token env:SLACK_BOT_TOKEN --app-token @/run/secrets/slack-app-token`.

6. A Slack identity is the member id (`U...`, from a profile's ⋮ menu → Copy member ID), or use
   `/link` codes.

## WhatsApp

WhatsApp has no official API for groups like this, so Vespiary links to a normal WhatsApp number as
a **linked device**, like WhatsApp Web, through [Baileys](https://github.com/WhiskeySockets/Baileys).

> [!WARNING]
> This is an unofficial protocol and against WhatsApp's terms: **the number can be banned**. Use a
> number you can lose, not your own. The linked session is a full-access credential for that number.
> Numbers registered on the WhatsApp Business (Cloud) API cannot be linked; a normal WhatsApp or
> WhatsApp Business **app** account can.

1. Put the number on a phone with WhatsApp, and create the group with the people who should use it.
   Adding someone to that group and giving them a role lets them steer the agents.
2. Add the channel and pair it, with the phone at hand (WhatsApp → Settings → Linked devices → Link a
   device):

   ```sh
   vespiary messaging add whatsapp
   vespiary messaging pair whatsapp     # shows the QR in the terminal until it links
   ```

   The dashboard's Messaging page shows the same QR, live. The QR needs a terminal of roughly 50 by
   30 characters or more. `--phone +15555550100` pairs with a code typed on the phone instead; it is
   more fragile (an unlinked connection lives about two and a half minutes and each new code
   cancels the last), so prefer the QR.

3. Pick the group:

   ```sh
   vespiary messaging groups whatsapp
   vespiary messaging use-group whatsapp 120363000000000000@g.us
   vespiary messaging test whatsapp
   ```

4. A WhatsApp identity is the phone number in international format, digits only
   (`15555550101`).

Vespiary keeps the session encrypted in its database, not in a file, so it survives restarts,
upgrades and a failover to another node. Pair again when WhatsApp logs the device out: the channel
status then says `needs_pairing`. That happens when someone removes the device on the phone, or when
the phone was offline for about two weeks. `vespiary messaging logout whatsapp` unlinks the number,
for example to switch to another one; pair again afterwards.

## Channel options

Set them with `--option key=value` at `messaging add`, or later with
`vespiary messaging set <id> option.<key> <value>`:

- `issueBase`: the URL that `#123` in this channel's messages links to, instead of
  `instance.issueBase`.
- `apiRoot` (Telegram): a self-hosted Bot API server instead of `https://api.telegram.org`.
- `phone` (WhatsApp): the number `pair` uses for a pairing code when `--phone` is not given.

## Voice notes

```sh
vespiary messaging voice openai --api-key -                  # OpenAI, or any compatible endpoint:
vespiary messaging voice openai --base-url https://stt.example.com/v1 --model whisper-large-v3 --api-key -
vespiary messaging voice whisper-cpp --binary whisper-cli --model /models/ggml-base.bin
vespiary messaging voice none
```

`whisper-cpp` runs [whisper.cpp](https://github.com/ggml-org/whisper.cpp) locally, so audio never
leaves the machine. It needs `ffmpeg` on the `PATH` to read the Opus files WhatsApp and Telegram send.

## Troubleshooting

- `vespiary messaging ls` shows each channel's status: `connecting`, `connected`, `needs_pairing`,
  `stopped` or `error` with the reason. A channel in `error` is restarted by itself after 30
  seconds, then twice as long each time up to 15 minutes; `vespiary messaging connect <id>` restarts
  one in `error` or `stopped` at once. A channel stopped with `vespiary messaging disconnect <id>`
  stays down until `connect` or a daemon restart. `groups`, `members` and `test` on a channel that
  is not connected fail with its status.
- Nothing arrives from a group: check that the sender is a known person (`vespiary people ls`), that
  the bot can see ordinary messages (Telegram: admin; Discord: Message Content Intent; Slack: the
  `message.*` events and the bot invited to the channel), and that the message mentions the bot or
  replies to it.
- An approval answer is ignored: the sender needs the `owner` or `approver` role, the reference must
  be pending and not expired, in a direct message `messaging.approvals.inDm` must be on
  (`vespiary messaging approvals --in-dm on`), and for a reaction `--reactions` must be on.
- Only the leader connects. In a cluster, `vespiary nodes ls` shows which node that is.
