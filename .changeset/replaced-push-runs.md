---
"vespiary": patch
---

With GitHub CI write access, the leader now cancels eligible running workflows as well as queued
ones for replaced job and integration commits. It also checks older pushes and retries after a
rate limit. Existing required checks, scans and approval rules stay in force. Update the leader
first to start cleanup. No satellite change is needed.
