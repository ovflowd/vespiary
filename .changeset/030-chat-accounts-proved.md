---
"vespiary": minor
---

**The upgrade removes chat accounts.** Every account that nothing shows to be its person's own is
deleted: ids typed on the dashboard, with the CLI or in the config file, accounts linked with another
owner's code, and links older than the audit log keeps (365 days unless changed). **Chat notices and
approvals from them stop until they are linked again.** To relink, press **Link code** under Profile
and send `/link <code>` from the account, in a private message to the bot; for somebody with no
passkey an owner makes the code under People. An account stays when the audit log shows a link code
sent from it, made by its person on the dashboard or on the server. Link codes made before the
upgrade end, and requests still open from a removed account are closed. People read which accounts
went in their dashboard notifications and on any account they keep, and owners see who is affected.

Chat accounts are linked only by their own person. Before, an owner could type any WhatsApp number
or chat id onto anybody, another owner included, and be taken for them in chat, and a typo gave a
stranger that person's rights. Now the dashboard, the HTTP API, MCP, chat commands and every token
refuse a typed id, and no token removes an account. Whoever can sign in makes their own code, and an
owner makes one only for somebody with no passkey. A person's first passkey ends their open codes
and removes every account that somebody else linked to them. The CLI on the server
(`vespiary people link`, `--identity`) and a seed still write ids, only for people with no passkey:
such an account is unproven and **cannot approve from chat**. The CLI on the server still makes a
link code for anybody, a passkey holder included, and that account is proven. Agents, the
orchestrator asked in chat included, are denied `vespiary people link`, `link-code` and
`--identity` by the confirmation gate, quoted or not. People are told when a chat account is
connected to them.

Also for existing installations: with a token, as a CLI on another machine uses,
`vespiary people link`, `unlink`, `people add --identity` and a `config import` that adds or removes
ids are refused. A seeded person with a passkey keeps the accounts they have, and the import names
them under `chatAccountsLeftOut`. The setup wizard no longer asks for your chat account,
`POST /auth/register/options` refuses `identities`, and `POST /auth/setup/check` no longer answers
with `platforms`.
