# Skills and hubs

Add a hub under **Integrations → Marketplace → Add hub**, or with the [catalog CLI](mcp-servers.md).
Give it a name and URL, select Skills, MCP servers or both and paste the publisher's Ed25519 public
key. Under **Manage hubs**, refresh and verify before you select a pin. Vespiary ships a signed
collection with a review-notes skill. **Disable** hides a default source, as does
`{"action":"source","name":"vespiary","enabled":false}`. The other default sources are `ollama` and
`registry`.

The CLI takes the same settings as
`{"action":"hub","hub":{"name":"manuals","url":"https://example.org/index.json"}}`. For a GitHub
repository, use its HTTPS URL with a `ref` field (branch, commit or tag), and Vespiary reads
`index.json` at that revision. `{"action":"refresh","name":"manuals"}` refreshes the index. Check
publisher, signature status and files before you install.
`{"action":"install","hub":"manuals","name":"guide","checksum":"...","global":false,"projects":{"p_example":true}}`
pins the reviewed version and checksum. A refresh only changes previews, and **Updates** shows other
indexed versions. Removing a source keeps its pins. `"action":"scope"` with the same fields changes
who gets an existing pin, offline. Both actions preserve the global setting and every project
override you omit. A new skill starts disabled. To remove one, take hub and checksum from `vespiary
mcp-servers ls` into
`{"action":"remove","kind":"skills","name":"guide","hub":"manuals","checksum":"..."}`. A changed pin
returns HTTP 409.

## Trusting a skill

By default, installs and updates require a **verified** signature from a trusted hub key, since a
checksum alone cannot authenticate a publisher. You can preview an unsigned index without enabling
installs.

For a hub without keys, an owner signed in with a passkey can select **Trust unsigned content**
(`trustUnsigned` in the hub action). This audited exception is off by default for every hub. It also
applies to signatures without a trusted key, and changing it keeps the cached index. The dashboard
still warns you at install time: skills are instructions an agent will follow, and nobody vouches
for unsigned content. Review the files, then approve the exact pin before jobs can use it. Each
unsigned update needs a fresh owner approval. Disabling trust blocks future unsigned installs.
Remove unwanted existing pins yourself.

## Publishing an HTTPS index

For an unsigned hub, serve a JSON array of up to 512 KiB and 100 records. A record has `name`,
`version` (commit or tag), `publisher`, `description`, `tags` (strings), `files` (relative paths to
UTF-8 text, `SKILL.md` included), `checksum` and an optional `signature`. A bundle has at most 64
files and 128 KiB. Use relative ASCII paths with no links, traversal, case-insensitive duplicates or
files that double as directories. If a skill cannot be written, the job continues without it and
warns under **Tools & skills**.

Compute the lowercase hex SHA-256 checksum over the UTF-8 bytes of
`JSON.stringify([name,version,publisher,description,tags,entries])`, where `entries` are path and
text pairs sorted by ascending ASCII path. Sign the same bytes with Ed25519 and encode the signature
as base64. An unsigned hub has no authenticated publisher, and the marketplace warns so even when
entries are signed. No install hooks run.

## Signing and rotating publishers

For a signed hub, serve `{"entries":[...],"signature":"..."}` within the same
size limit. Sign every entry and the complete entries array with the same
Ed25519 key. The index signature covers the UTF-8 bytes of compact
`JSON.stringify` of the array, including entry signatures. Before serializing,
rebuild every object recursively in ascending JavaScript key order with
`Object.keys(value).toSorted()`. Keep arrays in order. Encode signatures as
base64. Sign skills using the path-pair format above.

For an MCP entry use `{"server":{...},"checksum":"...","signature":"..."}`.
Use the [server declaration](mcp-servers.md), including empty scope maps.
Compute the SHA-256 digest and signature of the server object using the
same sorted JSON encoding as the index. Installation replaces scope with
the owner's selections, clears job overrides and requests server approval.

Obtain publisher public keys separately. In **Edit trust and source**, set `keys` to an array of
trusted SPKI public PEM strings, or `key` for one. A configured key requires the signed envelope,
also for hubs configured earlier. To rotate, add the new key first. To revoke a key, add the
lowercase SHA-256 fingerprint of its SPKI DER, which a verified hub displays, to the hub's `revoked`
array. Saving trust rechecks the preview. Refresh or import again if it fails. Revocation blocks new
installs and updates signed by that key. Remove existing pins yourself if needed.

Every install rechecks the reviewed index, signatures and checksums. **Installed → Activity** shows
hub, version, checksum, signer and SHA-256 chain. Each hash covers the receipt as sorted JSON
without its hash, with the previous hash (empty at the start). The daemon checks the chain on read
and appends with the pin atomically. Removing a hub or pin keeps history. Save the latest hash
elsewhere to detect a database rollback.

## Offline mirrors

For a local directory, set the hub URL to an absolute directory on the
daemon containing a regular `index.json`. Refresh reads that file.

To move a snapshot, refresh the online hub and choose **Export bundle**. On the destination, create
a hub with URL `offline`, configure its trust separately, choose **Import bundle**, then review and
pin as usual. With the CLI, configure each hub with `mcp-servers apply` first:

```sh
vespiary mcp-servers export manuals manuals.tar
vespiary mcp-servers import manuals manuals.tar
```

The uncompressed tar holds one `index.json` with embedded signatures and files. Transfer it
unchanged. Import accepts only this layout, never extracts paths and never contacts the source.
