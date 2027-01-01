---
"vespiary": minor
---

Cluster updates, `install.sh`, `install.ps1`, the node setup script and the Coder template for Azure
VMs now install a release only with proof that the release workflow built it for its tag, not just
a matching `SHA256SUMS`
([release verification](docs/security.md#release-verification)). They need `api.github.com`, and
install nothing when they cannot check, for example offline from it or past GitHub's anonymous rate
limit. The update that brings you this version still checks `SHA256SUMS` only. After it, run
`sudo vespiary install system-updates` again on every machine that has the update helper, and pull
the new image for containers: until then those nodes take no further cluster update.
