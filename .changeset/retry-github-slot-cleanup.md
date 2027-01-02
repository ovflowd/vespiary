---
"vespiary": patch
---

GitHub Actions pools retry failed or missing cleanup with increasing waits and repeat the
warning while the pool should run. Even a manual restart now waits for root to confirm cleanup
before reusing a slot. Upgrade satellites before the primary so they accept cleanup retries.
