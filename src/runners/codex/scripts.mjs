import { CREDENTIAL_FUNCTIONS, FLAG_READER } from '../credential-shell.mjs';
import { CODEX_UNIT, MCP_TOKEN_ENV } from './constants.mjs';
import { codexLayout } from './manifest.mjs';

/** @import { CodexManifest } from '../types.d.ts' */

/**
 * Where root puts each instance's MCP token for systemd to load: a
 * directory only root reads and writes.
 */
export const CODEX_CREDENTIALS_DIR = '/run/vespiary-codex';

/** The largest token file root accepts: one line of a few hundred bytes. */
export const CODEX_TOKEN_MAX_BYTES = 4096;

/**
 * Runs as root first (ExecStartPre=+) and gives systemd the instance's MCP
 * token from a file only root writes, instead of the daemon's `mcp.env`,
 * which systemd would read as root, following links. Root enters the
 * instance's config directory once it checked it is the daemon's (named at
 * install), reads `mcp.env` as the daemon (`fetch`), accepting only a
 * regular, single-link 0600 file of the daemon's, and passes on its token
 * line and nothing else: systemd hands the file to every command of the
 * unit, this one as root included, so another variable such as LD_PRELOAD
 * never gets through. Without `mcp.env`, the instance runs without
 * Vespiary's MCP server.
 *
 * @param {CodexManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The script
 */
export const renderCodexCredential = (manifest, vespiaryUser) => {
  const layout = codexLayout(manifest);

  return `#!/bin/bash
# codex-credential <instance>: ExecStartPre=+ of ${CODEX_UNIT}@.service, as root. Written by
# \`vespiary install runners --kind codex\`.
set -euo pipefail
n=\${1:?instance}
[[ $n =~ ^[0-9]+$ ]] || exit 2
subject="instance $n MCP token"
writer=$(id -u -- ${vespiaryUser})
max=${CODEX_TOKEN_MAX_BYTES}
out=${CODEX_CREDENTIALS_DIR}
held=
umask 077
install -d -m 0700 -o root -g root -- "$out"
rm -rf -- "$out/$n.env" "$out/$n.held"
${CREDENTIAL_FUNCTIONS}enter ${layout.root}/config/"$n"
[ -e mcp.env ] || [ -L mcp.env ] || exit 0
held=$out/$n.held
install -d -m 0700 -o root -g root -- "$held"
fetch mcp.env
line=
IFS= read -r line <"$held/copy" || [ -n "$line" ] || refuse "empty"
[[ $line =~ ^${MCP_TOKEN_ENV}=[A-Za-z0-9_.-]{1,512}$ ]] || refuse "not a token"
printf '%s\\n' "$line" >"$out/$n.env"
rm -rf -- "$held"
`;
};

/**
 * Runs as the instance's user (ExecStart=) and starts Codex with the flags
 * the daemon wrote, read word by word (`FLAG_READER`), never loaded by
 * systemd. The MCP token comes from root's file, through the unit's
 * environment.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {string} The script
 */
export const renderCodexRun = manifest => {
  const layout = codexLayout(manifest);

  return `#!/bin/bash
# codex-run <instance>: ExecStart= of ${CODEX_UNIT}@.service, as the instance's user. Written by
# \`vespiary install runners --kind codex\`.
set -euo pipefail
n=\${1:?instance}
[[ $n =~ ^[0-9]+$ ]] || exit 2
file=${layout.root}/config/"$n"/codex.env
var=CODEX_ARGS
set -- ${layout.binary}
${FLAG_READER}`;
};
