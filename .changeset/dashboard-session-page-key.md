---
"vespiary": minor
---

The dashboard's session now needs a key that the page keeps for its own address, beside its cookie,
so another port of the same host name cannot use it. **Everybody signs in once more on each browser
and installed app after the update; reload tabs left open.** A script or CLI call that acts as a
passkey session gives `--session` as `<cookie>~<key>`, and sends the `x-vespiary-key` header. Update
every member of a cluster together: one still on the old version does not hand out the key.
