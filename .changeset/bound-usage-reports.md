---
"vespiary": patch
---

An oversized usage record from a node no longer makes status and usage answer `500`. A record now
counts for at most a trillion tokens of each kind and 1,000,000 USD, and a node cannot date it in
the future. Records stored before no longer break the reports. Their token counts stay as stored,
and one dated days ahead is left out of today's and other recent totals. Upgrading the primary is
enough.
