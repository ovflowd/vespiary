---
"vespiary": minor
---

No API token changes people or how somebody signs in any more (breaking). This holds for every token, also one with **Everything an owner can do**, and for the CLI with `--token`: adding, changing and removing people, roles, groups, memberships, chat identities, link codes, invites and passkeys, the setup code and wizard, another person's Git account, and the settings `instance.publicUrl`, `dashboard.origins`, `dashboard.rpId`, `dashboard.sessionTtlHours` and the server or other unreviewed options of a chat bot. Those requests answer 403. Do them on the dashboard or with the CLI on the server; a linked owner also has the chat commands. So a script that ran `vespiary people`, `groups` or `auth` changes over `--url`, or imported new people with `config import`, has to run on the server. Reading them works as before, and a token can still revoke a token and end sessions.
