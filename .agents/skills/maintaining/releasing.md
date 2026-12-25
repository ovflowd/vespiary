# Releasing

Follow [Releasing](../../../CONTRIBUTING.md#releasing). This page adds what is easy to miss.

## Table of Contents

- [Version](#version)
- [Release notes](#release-notes)
- [Before the tag](#before-the-tag)
- [Updating an install](#updating-an-install)

## Version

- Write the version's section of `CHANGELOG.md`: the release takes it as its notes.

- The container tests name the version. Update them with the release.

## Release notes

- Upgrade steps, and what the owner must run.
- Mixed versions: update the primary first, then every node.

- Whether service units, settings keys or the database schema changed. If not, say that
  `vespiary install service` is not needed.
- Known limits that remain, as [docs/security.md](../../../docs/security.md) describes them. Do not
  disclose an unfixed vulnerability, and describe security fixes neutrally.

## Before the tag

- Once there is an earlier release, upgrade from it by the notes' own steps, with and without an
  agent user.
- Test a package built with `npm pack`, not the branch.
- Wait for all checks on the release commit to pass.

## Updating an install

Use the documented paths: [Cluster update](../../../docs/updates.md#cluster-update), or by hand
[Several nodes](../../../docs/deployment/bare-metal.md#several-nodes). Verify version and health
afterwards, and check the released tarball against its `SHA256SUMS`.
