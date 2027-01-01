---
"vespiary": minor
---

A token guard now refuses some sensitive actions of API tokens, with `Held by the guard` and the
reason: from an address the token is not known at, backups or command changes with a token less than
an hour old, and after 20 sensitive or refused requests in a minute. No token can turn the
confirmation gate off any more. An owner, or the token's person, allows an address with their passkey
on **API tokens**, or with `vespiary tokens allow`. Owners are told of each refusal, and of a new
address at once, whatever the notification rules say. No token can remove, turn off or disconnect a
chat channel, change its secrets or dismiss an alert of the guard. It is not a security boundary.

**Upgrading:** for seven days an unknown address is only reported, so that programs already in use
become known; a token somebody else holds works from anywhere in that week, so read the alerts and
revoke what you don't recognize. After it, a script that moves to a new address is held at its first
sensitive action until someone allows it. IPv6 addresses count by their `/64`; a program whose
network changes each run, such as a hosted CI runner or a cloud MCP client, can no longer take
sensitive actions unattended. A script that used a token to manage chat channels needs
`vespiary` on the server instead. Upgrade every node of a cluster: an older one holds nothing.
