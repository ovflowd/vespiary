# Licenses and credits

Vespiary is source-available under the [Business Source License 1.1](../LICENSE) (`BUSL-1.1`).
This page describes engineering safeguards. It is not legal advice. Ask a lawyer to review
the release, distribution rights and integration flows before wide promotion.

## Responsibility and terms of use

Vespiary runs your accounts and CLIs. You are responsible for the content you process,
permissions, service terms, usage policies and rate limits. Check the rules for each plan,
region, API, model and host before connecting. A subscription may limit automated use.
For example, read [Anthropic’s credential rules](https://code.claude.com/docs/en/legal-and-compliance)
before choosing a login method. Use an API key where required. Stop if permission is unclear.

The optional [ACP adapter](providers.md#jobs-through-the-acp-adapter) is not part of Vespiary and
is not distributed with it: `vespiary install acp claude` downloads it from the npm registry.
The adapter is under Apache-2.0, and Anthropic's Agent SDK that it uses is under Anthropic's own
terms. [Anthropic's credential rules](https://code.claude.com/docs/en/legal-and-compliance) say
how programs built on the Agent SDK may sign in. The adapter starts your installed Claude Code,
but whether those rules allow a subscription login through it is yours to check. Use an API key
where in doubt, and always for an instance that several people use.

Vespiary has no affiliation with or endorsement from Anthropic, OpenAI, xAI, GitHub, GitLab,
Perplexity, Telegram, Discord or other providers. Names and marks belong to their owners and
identify compatibility only (nominative use). The software comes as is, without warranty,
under its license.

## Acknowledgement

Review the links and check the box when connecting a service. Ask the administrator of a
private server for its rules. An owner can review an existing connection in **Integrations**
or run `vespiary integrations accept <id>`. The integration card shows whether the receipt
matches the
[reviewed table](../web/js/lib/terms.mjs). These versions identify the wording in this
repository. Providers can change their terms independently.

Owners can also open a pending review from the notification center. Terms notices stay unread
until someone acknowledges that version. Keep the category
**Terms** on under **Profile → Notifications** to include them in private digests. On Overview,
**Review all** opens one dialog with a separate checkbox for each
connection. Each acknowledgement uses its own challenge.

The CLI prompts interactively. For unattended creation and first installs, including through
`init`, the operator must explicitly pass `--accept-terms` after reviewing the selected services.
Choosing another Ollama or MLX model needs it too. Upgrades reuse the target installation's
receipts. Updating software and restarting a service leave changed terms pending without accepting
them. When a job or orchestrator selects the
account, or an enabled chat channel connects, the dashboard shows one notice per connection and
version. An owner can choose **Review terms** in notifications. Queued jobs and held replies
resume after review. Disabled channels and unused accounts do not generate notices.
Never let an agent supply consent. The local administrative socket represents the local
operator and logs the CLI actor. Keep it away from jobs and untrusted users. For named
personal attribution, use a dashboard session of your own. Request a challenge with
`vespiary terms <kind>` or POST `{ "kind": "<kind>" }` to
`/api/v1/integrations/terms/challenge`. Send its `challengeId`, the reviewed `termsVersion`
and `accepted: true` together from the same session within ten minutes. Each challenge
works once. For several kinds, put each review under its kind in `termsByKind`.
Bearer tokens cannot acknowledge. Without a daemon, `vespiary terms` shows the catalogue
only. Standalone installs need the daemon to record consent. Initial setup with
`vespiary init` can record consent directly in the new store.
Audit entries use `integration.terms`. Receipts survive audit pruning.

The default image includes no provider CLIs. For custom builds, check redistribution rights
separately before using `ACCEPT_AGENT_TERMS=true` with pinned CLI versions. The Coder VM
operator must enable acceptance for agent and runner installs.

## Credits and release checks

Thanks to Node.js, SQLite, PostgreSQL, Fastify, Zod, Preact, htm, SimpleWebAuthn, Redoc,
libphonenumber and Simple Icons, and the contributors to WebAuthn, OAuth device authorization,
OpenAPI, Model Context Protocol and SPDX. Release assets include an SPDX software bill of
materials. The image build also emits an SBOM.

Follow the [npm dependency update steps](../CONTRIBUTING.md#updating-npm-dependencies) to refresh
and verify the [third-party notices](../THIRD_PARTY_NOTICES) after each lockfile change. CI compares
the generated file, checks lockfile licenses and checks assets against the
[review manifest](../scripts/licenses.json).
Review each new license and its obligations before extending that list. Preserve copyright
and license texts. NOTICE, ATTRIBUTION, AUTHORS and PATENTS are supplemental. For packages
lacking a standalone license the script looks for an embedded MIT grant, then uses reviewed, version-specific credits with the MIT grant. For abstract-logging and baileys-core the published packages identify authors but omit the copyright line.
Confirm missing copyright statements upstream before redistribution.

## Repository review

| Area                           | Finding and action                                                                                                                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Marks and fonts                | Kept the Simple Icons CC0 subset with its [source records](../web/js/vendor/simple-icons/vendor.json) and disclaimer. Other kinds use generic icons. No standalone font files found.                                                               |
| Artwork and screenshots        | Recorded the project logo, favicon and dashboard screenshots in the manifest. Demo accounts and placeholder data appear in the dashboard. Review replacements for private data and third-party UI.                                                 |
| Bundled code                   | Included Redoc, Simple Icons and libphonenumber license files and runtime npm notices. Node release public keys are verification data. Review embedded bundle dependencies separately when updating vendors.                                       |
| Catalogue                      | Replaced provider descriptions with family and runtime facts. Refresh keeps curated descriptions. Sources are [Ollama](https://ollama.com/library) and [MLX Community](https://huggingface.co/mlx-community). Check each model license before use. |
| Marketplace and skills         | Review the publisher’s license before installing MCP servers or pinning skills from configured hubs. If no license is shown, ask the publisher for permission.                                                                                     |
| Prompts, examples and fixtures | Checked the project prompt files and synthetic Claude and Codex event samples. No vendor terms text is needed for review. Keep fixtures synthetic.                                                                                                 |
| Secrets                        | A history search for common token prefixes and private key markers found test values, redaction cases and input placeholders. It cannot rule out every credential. Report suspected exposures privately.                                           |
