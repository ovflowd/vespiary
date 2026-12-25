# Vespiary agent guides

Guides for AI agents, and anyone else, who change, maintain or audit Vespiary. They add to
[CONTRIBUTING.md](../CONTRIBUTING.md), [SECURITY.md](../SECURITY.md) and the
[docs](../docs/README.md) and do not repeat them.

## Contributing

- **[Contributing](skills/contributing/SKILL.md)**: how to work on a change, from reading to
  handing over
- **[Testing](skills/contributing/testing.md)**: which tests to run and what trips them up
- **[Dashboard](skills/contributing/dashboard.md)**: rules for changes people can see

## Maintaining

- **[Maintaining](skills/maintaining/SKILL.md)**: reviewing changes and keeping knowledge
- **[Jobs and landing](skills/maintaining/jobs-and-landing.md)**: Vespiary jobs and the merge queue
- **[Releasing](skills/maintaining/releasing.md)**: what a release needs beyond the usual steps

## Security

- **[Security audit](skills/security-audit/SKILL.md)**: ground rules, attackers, questions and method

## Writing these guides

Each folder in `skills/` is a skill: `SKILL.md` says when to use it, and any pages beside it cover
one topic each.

- Write for a reader who is new to the project: short sentences, plain words, one rule per bullet.
- Link to the docs instead of repeating them.
- Name commands and behavior, not source file paths, which move.
- The repository is public. Leave out secrets, personal or machine details, session notes and
  anything about a security problem that is not fixed in a release.
