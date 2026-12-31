---
"vespiary": patch
---

New text of private chats is encrypted with the master key in the database and so in its backups: what somebody writes and the answers on their requests, the names of their conversations and uploaded files, and the last private message sent to them on a chat platform. Chats written before the upgrade stay in plain text, and so do the uploaded files themselves, the answers to commands, and what Vespiary or the orchestrator sends somebody in the dashboard chat outside a request. Upgrade every cluster member together: an older version shows encrypted text as a notice, and can send that notice in place of an answer. A node whose master key is not the one for private chats raises an alert and does not encrypt ([configuration.md](docs/configuration.md#the-master-key)).
