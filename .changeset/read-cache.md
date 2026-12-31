---
"vespiary": patch
---

The dashboard keeps what it has just read from the database in memory, so pages that are open or opened again load with less work, most of all with PostgreSQL. A change shows at once, as before. Sign-ins, rights, tokens, secrets, accounts, approvals, settings and chats are always read from the database. With PostgreSQL the cache is on only while nothing else is connected to the database, so a second server or an open database tool turns it off. `store.cache: false` in `config.yaml`, or `VESPIARY_STORE_CACHE=false`, turns it off.
