---
"vespiary": patch
---

Keep a recovery rerun's selected checkout and reviewed range even after its
first attempt is deleted. Match lockfile regeneration to the setup directory and
retry exhausted reviews when the setup used by the failed attempt has changed.
Use the verified target branch when checking whether work is stale. Update the
primary first so it can store recovery provenance and accept setup fingerprints.
