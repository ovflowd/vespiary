---
"vespiary": patch
---

Keep queued GitHub Actions runs when required checks may use external credentials or another
project on the same repository still needs the commit over SSH. Require a recent browser
passkey to allow CI write on an existing managed GitHub App. Disabling CI write remains immediate.
