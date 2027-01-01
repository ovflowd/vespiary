---
"vespiary": minor
---

API tokens now show where they are used from: the source address and client name of each, on
**System → API tokens**, **Profile → API tokens** and in `GET /api/v1/tokens`. Behind a reverse
proxy, set `VESPIARY_TRUST_PROXY` to the proxy's address, or every caller shows the proxy's. The
database gets two new tables on the first start.
