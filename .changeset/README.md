# Pending release notes

Add one Markdown file per change using the [changeset format](../CONTRIBUTING.md#changesets).
Reviewers should flag direct edits to `CHANGELOG.md` outside release preparation.
After the version bump, `node scripts/changesets.mjs --release` collects these notes into
the versioned section and removes the consumed files.
