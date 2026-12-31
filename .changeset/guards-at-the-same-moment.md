---
"vespiary": patch
---

More checks hold when requests arrive at the same moment. A setting that was just saved can no longer
be replaced in memory by its old value until the next save, and a change of the gate rules while the
daemon starts is not missed, also when another server saves it. Every Git token minted for a job is
revoked when the job ends, also when two were minted at once. Guesses of the setup code that are sent
together count before they are checked. With PostgreSQL, two servers can start for the first time
with the same seed, two new default Git accounts or profiles leave one default, and two servers no
longer use the refresh token of one Git sign-in twice.
