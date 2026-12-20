# Skills and hubs

Use the [catalog CLI](mcp-servers.md) or Integrations → Marketplace → Add hub.
Enter a name and a URL, select Skills, MCP servers or both, and paste the publisher's
Ed25519 public key. Under **Manage hubs**, refresh and verify before selecting a pin.
Vespiary ships a signed collection with a review-notes skill. Use **Disable** to hide
a default source or apply `{"action":"source","name":"vespiary","enabled":false}`.
The other default source names are `ollama` and `registry`.

For custom hubs, the CLI accepts the same settings.
Submit `{"action":"hub","hub":{"name":"manuals","url":"https://example.org/index.json"}}`.
For a GitHub repository, use its HTTPS repository URL and include a ref field
with a branch, commit or tag. Vespiary reads index.json at that revision.
Refresh the index with `{"action":"refresh","name":"manuals"}`. Inspect the
publisher, signature status and files before installing. The action
`{"action":"install","hub":"manuals","name":"guide","checksum":"...","global":false,"projects":{"p_example":true}}`
pins the reviewed version and checksum. Refreshing only changes previews. Updates shows
other indexed versions. Removing a source leaves its pins in place. Use the same fields with
`"action":"scope"` to change access to an existing pin offline. Both actions preserve the global
setting and every project override you omit. A new skill starts disabled.
To remove a skill, supply the installed hub and checksum from `vespiary mcp-servers ls`
in `{"action":"remove","kind":"skills","name":"guide","hub":"manuals","checksum":"..."}`.
If the pin has changed, the request returns HTTP 409.

## Trusting a skill

By default, installs and updates require a **verified** signature from a
trusted hub key. A checksum alone cannot authenticate a publisher.
You can preview an unsigned index without enabling installs.

For a hub without keys, an owner signed in with a passkey can select
**Trust unsigned content** on that hub (`trustUnsigned` in the hub action).
This audited exception starts off for every hub. Changing it keeps the cached
index and also applies to signatures without a trusted key.
The dashboard still warns you at install time. Skills are instructions an
agent will follow, and nobody vouches for unsigned content. Review the
files, then approve the exact pin before jobs can use it. Each unsigned
update requires fresh owner approval. Disabling trust blocks future
unsigned installs. Remove unwanted existing pins separately.

## Publishing an HTTPS index

For unsigned hubs, serve a JSON array up to 512 KiB with at most 100 records. Each record has
name, version (commit or tag), publisher, description, tags (strings), files
(a map of relative paths to UTF-8 text including SKILL.md), checksum and
optional signature. Use at most 64 files and 128 KiB per bundle. Use relative
ASCII paths with no links, traversal, case-insensitive duplicates or files
that double as directories. If a skill cannot be written, the job continues
without it and shows a warning under **Tools & skills**.

Compute the lowercase hex SHA-256 checksum over the UTF-8 bytes of
`JSON.stringify([name,version,publisher,description,tags,entries])`, where
entries are path and text pairs sorted by ascending ASCII path. Sign the
same bytes with Ed25519 and encode the signature as base64. An unsigned hub has no authenticated publisher.
The marketplace warns about this even when individual signatures are present.
No install hooks run.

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

Obtain publisher public keys separately. In **Edit trust and source**, set
`keys` to an array of trusted SPKI public PEM strings or use `key` for one.
A configured key requires the signed envelope, including for previously
configured hubs. Add the new key before rotating. To revoke a key, add its
lowercase SHA-256 fingerprint of SPKI DER to the hub's `revoked` array.
The verified hub displays this fingerprint. Saving trust rechecks the preview.
Refresh or import again if the preview fails verification. Revocation blocks
new installs and updates signed by that key. Remove existing pins separately if needed.

Every install rechecks the reviewed index, signatures and checksums.
**Installed → Activity** shows the hub, version, checksum, signer and
SHA-256 chain. Each hash covers the sorted JSON receipt without its hash,
including the previous hash (empty at the start). The daemon checks the
chain on read and appends atomically with the pin. Removing a hub or pin
keeps history. Save the latest hash separately to detect a database rollback.

## Offline mirrors

For a local directory, set the hub URL to an absolute directory on the
daemon containing a regular `index.json`. Refresh reads that file.

To transfer a snapshot, refresh the online hub and choose **Export bundle**.
On the destination create a hub with URL `offline`, configure its trust
independently, then choose **Import bundle**. Review and pin as usual.
The same steps work from the CLI after configuring each hub with
`mcp-servers apply`.

```sh
vespiary mcp-servers export manuals manuals.tar
vespiary mcp-servers import manuals manuals.tar
```

The uncompressed tar contains one index.json with embedded signatures
and files. Transfer it unchanged. Import accepts the exported layout only,
never extracts paths and never contacts the source.
