#!/bin/sh
# Installs Vespiary from its GitHub release and runs `vespiary init`. Vespiary is not on npm: the script downloads the
# release's tarball, checks it against the release's SHA256SUMS and its build provenance and installs it with npm. It
# never runs sudo: without a writable global npm prefix it installs under ~/.local.
#
#   curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
#   sh install.sh --version 0.1.0 -- --orchestrator claude --swarm codex --project web=https://github.com/me/web.git
#
# Everything after `--` goes to `vespiary init`.
set -eu

MIN_NODE_MAJOR=26
MIN_NODE_MINOR=13

usage() {
  cat <<'USAGE'
Usage: install.sh [options] [-- <vespiary init options>]

For a package update, use --no-init. To reapply setup, run vespiary init as
the user the service runs as, with the service home (for example, --home
/var/lib/vespiary). Current owner reviews are reused. Changed terms appear in
the dashboard on the next use.

Options:
  --version <version>   install this release (default: latest)
  --package <spec>      install this npm spec instead, unchecked, e.g. a tarball you packed or github:ovflowd/vespiary#main
  --prefix <dir>        npm prefix to install into (default: npm's global prefix if writable, else ~/.local)
  --no-init             install only, do not run `vespiary init`
  -h, --help            show this help
USAGE
}

RELEASES=https://github.com/ovflowd/vespiary/releases

fail() {
  printf 'install.sh: %s\n' "$1" >&2
  exit 1
}

# Prints the SHA-256 of a file: sha256sum on Linux, shasum on macOS.
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Downloads a release's tarball into $work and checks it, setting $package to it. The latest release's SHA256SUMS
# names its version, so both files come from the same release even if a newer one lands in between.
download() {
  command -v curl >/dev/null 2>&1 || fail "curl is needed to download the release"
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || fail "sha256sum or shasum is needed"
  if [ "$version" = latest ]; then
    sums_url="$RELEASES/latest/download/SHA256SUMS"
  else
    sums_url="$RELEASES/download/v$version/SHA256SUMS"
  fi
  curl -fsSL -o "$work/SHA256SUMS" "$sums_url" || fail "cannot download $sums_url"
  tarball=$(sed -n 's/^[0-9a-f]\{64\}  \(vespiary-[0-9][0-9A-Za-z.+-]*\.tgz\)$/\1/p' "$work/SHA256SUMS" | head -n 1)
  [ -n "$tarball" ] || fail "$sums_url lists no vespiary tarball"
  release=${tarball#vespiary-}
  release=${release%.tgz}
  [ "$version" = latest ] || [ "$release" = "$version" ] || fail "$sums_url lists $tarball, not vespiary-$version.tgz"
  curl -fsSL -o "$work/$tarball" "$RELEASES/download/v$release/$tarball" || fail "cannot download $tarball"
  expected=$(grep "  $tarball\$" "$work/SHA256SUMS" | cut -d ' ' -f 1)
  actual=$(sha256 "$work/$tarball")
  [ "$actual" = "$expected" ] || fail "$tarball does not match SHA256SUMS: got $actual, expected $expected"
  printf 'Checked %s against SHA256SUMS\n' "$tarball"
  provenance
  package="$work/$tarball"
}

# Fails unless release.yml built the tarball for its tag: whoever can replace it in the release can replace the sums
# too. GitHub's API lists the proof to anyone, and the check needs only Node.js. Its code is a copy of
# src/updates/release-provenance.mjs.
provenance() {
  curl -fsSL -o "$work/attestations.json" \
    "https://api.github.com/repos/ovflowd/vespiary/attestations/sha256:$actual?predicate_type=provenance" ||
    fail "cannot fetch the build provenance of $tarball from api.github.com, so nothing was installed. Try again later: GitHub limits how often one address may ask"
  cat >"$work/release-provenance.mjs" <<'PROVENANCE'
// Checks that release.yml built a release's tarball at its tag, from the build
// provenance GitHub keeps for it: a Sigstore bundle. SHA256SUMS comes from the
// same release as the tarball, so whoever can replace one can replace both.
//
// The update helper and the install scripts run copies of this file, so it
// imports only Node.js and stays ASCII. After a change, run
// `node scripts/sync-release-provenance.mjs`.

import {
  createHash,
  createPublicKey,
  verify,
  X509Certificate,
} from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

/** @import { SigstoreKeys } from './types.d.ts' */

const REPOSITORY = 'ovflowd/vespiary';

const WORKFLOW = `https://github.com/${REPOSITORY}/.github/workflows/release.yml`;

const ISSUER = 'https://token.actions.githubusercontent.com';

/** The most GitHub's list of attestations, or one bundle, may take. */
const LIMIT = 4 * 1024 * 1024;

/**
 * The public keys of Sigstore's public instance, from its trusted_root.json:
 * Fulcio's intermediate, which signs the certificates of workflows and lasts
 * until 2031, and the key of the Rekor transparency log. When Sigstore or
 * GitHub moves to other ones, every check fails until these follow.
 *
 * @type {Readonly<SigstoreKeys>}
 */
export const SIGSTORE = Object.freeze({
  ca: `-----BEGIN CERTIFICATE-----
MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMw
KjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0y
MjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2NThaMDcxFTATBgNVBAoTDHNpZ3N0b3Jl
LmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRlMHYwEAYHKoZIzj0C
AQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV7
7LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS
0N/RgBJz/9jWCiXno3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYB
BQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjp
KFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi0CrFxfowCgYIKoZI
zj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJR
nZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsP
mygUY7Ii2zbdCdliiow=
-----END CERTIFICATE-----
`,
  log: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwr
kBbmLSGtks4L3qX6yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw==
-----END PUBLIC KEY-----
`,
});

/**
 * Where GitHub lists the provenance of a file to anyone, for a public
 * repository.
 *
 * @param {string} digest - The file's hex SHA-256
 * @returns {string} The address
 */
export const attestationsUrl = digest =>
  `https://api.github.com/repos/${REPOSITORY}/attestations/sha256:${digest}?predicate_type=provenance`;

/**
 * The hex SHA-256 of some bytes.
 *
 * @param {Buffer} data - The bytes
 * @returns {string} The digest
 */
const sha256 = data => createHash('sha256').update(data).digest('hex');

/**
 * Fetches a bounded file.
 *
 * @param {string} url - Address
 * @param {string} name - What errors call it
 * @param {number} [limit] - Byte limit
 * @returns {Promise<Buffer<ArrayBuffer>>} The complete bytes
 */
export const download = async (url, name, limit = LIMIT) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });

  if (!response.ok || !response.body) {
    throw new Error(`Cannot fetch ${name} (HTTP ${response.status})`);
  }

  const chunks = [];
  let size = 0;

  for await (const chunk of response.body) {
    size += chunk.length;

    if (size > limit) {
      throw new Error(`${name} is too large`);
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
};

/**
 * Decompresses a Snappy block, the form of GitHub's bundle files. What it
 * makes of a damaged one fails the checks that follow.
 *
 * @param {Buffer} block - The compressed bytes
 * @returns {Buffer} The bytes
 */
const unsnappy = block => {
  let at = 0;
  let length = 0;

  for (let shift = 0, more = true; more; shift += 7) {
    const byte = block[at++] ?? 0;

    length += (byte & 127) * 2 ** shift;
    more = byte > 127;
  }

  if (length > LIMIT) {
    throw new Error('the attestation is too large');
  }

  const out = Buffer.alloc(length);
  let size = 0;

  while (at < block.length) {
    const tag = block[at++] ?? 0;
    const kind = tag & 3;

    if (kind === 0) {
      let count = tag >> 2;

      if (count >= 60) {
        const bytes = count - 59;

        count = block.readUIntLE(at, bytes);
        at += bytes;
      }

      size += block.copy(out, size, at, at + count + 1);
      at += count + 1;

      continue;
    }

    const bytes = [0, 1, 2, 4][kind] ?? 0;
    const count = kind === 1 ? 4 + ((tag >> 2) & 7) : (tag >> 2) + 1;
    const offset =
      block.readUIntLE(at, bytes) + (kind === 1 ? (tag >> 5) * 256 : 0);

    at += bytes;

    // Byte by byte: a copy may overlap what it writes.
    for (let left = count; left > 0; left--, size++) {
      out[size] = out[size - offset] ?? 0;
    }
  }

  if (size !== length) {
    throw new Error('the attestation is damaged');
  }

  return out;
};

/**
 * Fetches the bundle of an attestation GitHub lists by its address only, as
 * its REST API does from version 2026-03-10 on.
 *
 * @param {unknown} url - The `bundle_url`
 * @returns {Promise<any>} The bundle
 */
const fetchBundle = async url => {
  if (!String(url).startsWith('https://')) {
    throw new Error('GitHub did not send the attestation');
  }

  const block = await download(String(url), 'the attestation from GitHub');

  return JSON.parse(unsnappy(block).toString());
};

/**
 * One of Fulcio's certificate extensions as DER, to look for whole: Node.js
 * reads none of them, and no name a person picks can hold these bytes.
 *
 * @param {number} arc - The last number of its id, under 1.3.6.1.4.1.57264.1
 * @param {string} value - What it says, at most 100 characters
 * @returns {Buffer} The extension
 */
const extension = (arc, value) => {
  const text = Buffer.from(value);
  const id = [6, 10, 43, 6, 1, 4, 1, 131, 191, 48, 1, arc];
  const head = [48, id.length + text.length + 4, ...id];

  return Buffer.concat([
    Buffer.from([...head, 4, text.length + 2, 12, text.length]),
    text,
  ]);
};

/**
 * Checks the transparency log signed for this very signature while the
 * certificate, which lasts minutes, was valid.
 *
 * @param {any} entry - The bundle's log entry
 * @param {{ leaf: X509Certificate, payload: Buffer, signature: string }}
 * signed - What was signed, and by which certificate
 * @param {string} key - The log's public key
 * @returns {void}
 */
const checkLogged = (entry, { leaf, payload, signature }, key) => {
  const log = createPublicKey(key);
  const time = Number(entry.integratedTime);
  // The log signs this JSON, its keys in this order.
  const promised = JSON.stringify({
    body: entry.canonicalizedBody,
    integratedTime: time,
    logID: sha256(log.export({ type: 'spki', format: 'der' })),
    logIndex: Number(entry.logIndex),
  });
  const promise = Buffer.from(
    entry.inclusionPromise.signedEntryTimestamp,
    'base64'
  );

  if (!verify('sha256', Buffer.from(promised), log, promise)) {
    throw new Error('the transparency log did not sign its entry');
  }

  if (
    !(time * 1000 >= Date.parse(leaf.validFrom)) ||
    !(time * 1000 <= Date.parse(leaf.validTo))
  ) {
    throw new Error('it was signed while the certificate was not valid');
  }

  const body = JSON.parse(
    Buffer.from(entry.canonicalizedBody, 'base64').toString()
  );
  const [logged] = body.spec.signatures;
  const signer = new X509Certificate(Buffer.from(logged.verifier, 'base64'));

  if (
    body.kind !== 'dsse' ||
    body.spec.payloadHash.value !== sha256(payload) ||
    logged.signature !== signature ||
    !signer.raw.equals(leaf.raw)
  ) {
    throw new Error('the transparency log entry is for another signature');
  }
};

/**
 * Checks one Sigstore bundle, throwing on anything that does not hold.
 *
 * @param {any} bundle - The bundle
 * @param {{ version: string, digest: string }} release - The release and its
 * tarball's hex SHA-256
 * @param {Readonly<SigstoreKeys>} trust - Sigstore's keys
 * @returns {void}
 */
const checkBundle = (bundle, { version, digest }, trust) => {
  const { dsseEnvelope: envelope, verificationMaterial: material } = bundle;
  const leaf = new X509Certificate(
    Buffer.from(material.certificate.rawBytes, 'base64')
  );
  const ca = new X509Certificate(trust.ca);

  if (!leaf.verify(ca.publicKey)) {
    throw new Error('the certificate is not from Sigstore');
  }

  const ref = `refs/tags/v${version}`;

  if (
    leaf.subjectAltName !== `URI:${WORKFLOW}@${ref}` ||
    !leaf.raw.includes(extension(8, ISSUER)) ||
    !leaf.raw.includes(extension(12, `https://github.com/${REPOSITORY}`)) ||
    !leaf.raw.includes(extension(14, ref))
  ) {
    throw new Error(`release.yml at tag v${version} did not sign it`);
  }

  const payload = Buffer.from(envelope.payload, 'base64');
  const signature = envelope.signatures[0].sig;
  const type = envelope.payloadType;
  const signed = Buffer.concat([
    Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${payload.length} `),
    payload,
  ]);

  if (
    !verify('sha256', signed, leaf.publicKey, Buffer.from(signature, 'base64'))
  ) {
    throw new Error('the signature does not match');
  }

  const statement = JSON.parse(payload.toString());

  if (
    statement.predicateType !== 'https://slsa.dev/provenance/v1' ||
    !statement.subject.some(
      (/** @type {any} */ subject) => subject.digest.sha256 === digest
    )
  ) {
    throw new Error('it is not the provenance of this file');
  }

  checkLogged(material.tlogEntries[0], { leaf, payload, signature }, trust.log);
};

/**
 * Throws unless one of the attestations GitHub lists proves that release.yml,
 * run for the tag of this version, built the tarball. A bundle it has to fetch
 * goes into the list, which then holds all it takes to check it again.
 *
 * @param {{ version: string, digest: string }} release - The release and its
 * tarball's hex SHA-256
 * @param {any} listed - What `attestationsUrl` answered
 * @param {Readonly<SigstoreKeys>} [trust] - Sigstore's keys; tests pass their
 * own
 * @returns {Promise<void>}
 */
export const verifyProvenance = async (release, listed, trust = SIGSTORE) => {
  let reason = 'GitHub lists none';

  for (const attestation of listed?.attestations ?? []) {
    try {
      if (!attestation.bundle) {
        const fetched = await fetchBundle(attestation.bundle_url);

        attestation.bundle = fetched;
      }

      checkBundle(attestation.bundle, release, trust);

      return;
    } catch (error) {
      reason = /** @type {Error} */ (error).message;
    }
  }

  throw new Error(
    `vespiary-${release.version}.tgz has no valid build provenance: ${reason}`
  );
};

/**
 * What the install scripts run: `<tarball> <version> <attestations.json>`.
 *
 * @param {string[]} argv - `process.argv`
 * @returns {Promise<number>} The exit code
 */
const main = async argv => {
  const [tarball = '', version = '', list = ''] = argv.slice(2);

  try {
    const data = await readFile(tarball);
    const text = await readFile(list, 'utf8');
    const listed = JSON.parse(text);
    const before = JSON.stringify(listed);

    await verifyProvenance({ version, digest: sha256(data) }, listed);
    const after = JSON.stringify(listed);

    // A fetched bundle is saved with the list: its address soon expires.
    if (after !== before) {
      await writeFile(list, after);
    }
  } catch (error) {
    process.stderr.write(`${/** @type {Error} */ (error).message}\n`);

    return 1;
  }

  process.stdout.write(
    `Checked the build provenance of vespiary-${version}.tgz: built by release.yml at tag v${version}\n`
  );

  return 0;
};

if (import.meta.main) {
  process.exitCode = await main(process.argv);
}
PROVENANCE
  node --use-env-proxy "$work/release-provenance.mjs" "$work/$tarball" "$release" "$work/attestations.json" ||
    fail "$tarball was not installed"
}

# Everything runs from main, called on the last line, so a download cut short runs nothing.
main() {
  export NODE_DISABLE_COMPILE_CACHE=1
  version=latest
  package=
  work=
  prefix=
  run_init=1

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        [ "$#" -ge 2 ] || fail "--version needs a value"
        version=$2
        shift 2
        ;;
      --package)
        [ "$#" -ge 2 ] || fail "--package needs a value"
        package=$2
        shift 2
        ;;
      --prefix)
        [ "$#" -ge 2 ] || fail "--prefix needs a value"
        prefix=$2
        shift 2
        ;;
      --no-init)
        run_init=0
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      --)
        shift
        break
        ;;
      *)
        usage >&2
        fail "unknown option: $1"
        ;;
    esac
  done

  case "$version" in
    *[!0-9A-Za-z.+-]*) fail "--version must be a version number or latest, not $version" ;;
    latest | [0-9]*) ;;
    *) fail "--version must be a version number or latest, not $version" ;;
  esac

  command -v node >/dev/null 2>&1 || fail "Node.js $MIN_NODE_MAJOR.$MIN_NODE_MINOR or later is needed: https://nodejs.org/en/download"
  command -v npm >/dev/null 2>&1 || fail "npm is needed; it ships with Node.js"

  node_version=$(node -p 'process.versions.node')
  node_major=${node_version%%.*}
  node_rest=${node_version#*.}
  node_minor=${node_rest%%.*}
  case "$node_major$node_minor" in
    *[!0-9]* | '') fail "cannot read the Node.js version ($node_version)" ;;
  esac
  if [ "$node_major" -lt "$MIN_NODE_MAJOR" ] || { [ "$node_major" -eq "$MIN_NODE_MAJOR" ] && [ "$node_minor" -lt "$MIN_NODE_MINOR" ]; }; then
    fail "Node.js $node_version is too old: Vespiary needs $MIN_NODE_MAJOR.$MIN_NODE_MINOR or later. Nothing was changed. Install a newer one and run this again: https://nodejs.org/en/download"
  fi

  if [ -z "$prefix" ]; then
    global_prefix=$(npm prefix --global)
    if [ -w "$global_prefix/lib" ] || { [ ! -e "$global_prefix/lib" ] && [ -w "$global_prefix" ]; }; then
      prefix=$global_prefix
    else
      prefix="${HOME:?HOME is not set}/.local"
    fi
  fi

  if [ -z "$package" ]; then
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    download
  fi

  printf 'Installing %s into %s\n' "$package" "$prefix"
  # Keep stricter masks and leave init's mask alone.
  (
    umask go-w
    npm install --global --prefix "$prefix" --no-fund --no-audit "$package"
  )
  if [ -n "$work" ]; then
    rm -rf "$work"
    trap - EXIT
  fi

  bin="$prefix/bin/vespiary"
  [ -x "$bin" ] || fail "npm finished, but $bin is missing"

  root="$prefix/lib/node_modules/vespiary"
  node -e '
    const { statSync } = require("node:fs");
    for (const path of process.argv.slice(1)) {
      if (statSync(path).mode & 0o022) {
        console.error("install.sh: " + path + " is writable by group or others. Remove group and other write access before running Vespiary.");
        process.exitCode = 1;
      }
    }
  ' -- "$root" "$root/bin" "$root/bin/vespiary.mjs"

  # npm keeps the mode of folders that were there before, and Vespiary refuses its hooks below one that others can write.
  for dir in "$prefix" "$prefix/lib" "$prefix/lib/node_modules"; do
    if [ -n "$(find -H "$dir" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ]; then
      printf "Warning: group or others can write to %s, so Claude jobs will fail. Fix it with:\n  chmod go-w '%s'\n" "$dir" "$dir" >&2
    fi
  done

  case ":$PATH:" in
    *":$prefix/bin:"*) ;;
    *) printf "Note: %s is not on your PATH. Add it, for example in ~/.profile:\n  export PATH=\"%s:\$PATH\"\n" "$prefix/bin" "$prefix/bin" ;;
  esac

  if [ "$run_init" -eq 0 ]; then
    printf 'Installed. Set it up with: %s init\n' "$bin"
    exit 0
  fi

  # Under `curl ... | sh` the standard input is the script itself, and init asks nothing without a terminal there.
  # The probe runs in a subshell: a failed redirection on a shell builtin would end the whole script.
  if [ ! -t 0 ] && (true </dev/tty) 2>/dev/null; then
    exec "$bin" init "$@" </dev/tty
  fi
  if [ "$#" -eq 0 ] && [ ! -t 0 ]; then
    printf 'No terminal to ask on, so init asks nothing. Run %s init in a terminal to answer its questions.\n' "$bin"
  fi
  exec "$bin" init "$@"
}

main "$@"
