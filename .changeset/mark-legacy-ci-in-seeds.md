---
"vespiary": patch
---

Validate unmarked CI settings in project seeds and preserve inactive CI values
under `legacyCi` in administrator exports. Upgrade the daemon and CLI before
restoring these exports. In older seeds, move a known inactive value from
`providerOverrides.ci` to the project's `legacyCi` field before restoring.
