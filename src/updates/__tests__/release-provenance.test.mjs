import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readText, ROOT } from '#test/repo.mjs';
import { fakeSigstore, snappy } from '#test/sigstore.mjs';

import { attestationsUrl, verifyProvenance } from '../release-provenance.mjs';

/** @import { SpawnSyncReturns } from 'node:child_process' */
/** @import { Forgery } from '#test/sigstore.mjs' */

const MODULE = 'src/updates/release-provenance.mjs';
const FIXTURE = 'src/updates/__tests__/fixtures/attestations-v0.3.0.json';
/** The tarball of the published release 0.3.0. */
const PUBLISHED =
  'c5936d861ef8dc8a4134035b7323a4a40f9a516eba8c904a29670b2bf881e3a2';
/** That release's bundle, as the file GitHub gives the address of. */
const BUNDLE = 'src/updates/__tests__/fixtures/attestation-v0.3.0.json.sn';
const ADDRESS = 'https://storage.example.com/bundle.json.sn';
const DIGEST = 'a'.repeat(64);
const VERSION = '9.9.9';

describe('the build provenance of a release', () => {
  const sigstore = fakeSigstore();
  const release = { version: VERSION, digest: DIGEST };

  /**
   * @param {any} listed - What GitHub answers
   * @param {RegExp} reason - Why it is refused
   */
  const refuses = async (listed, reason) => {
    await assert.rejects(
      verifyProvenance(release, listed, sigstore.trust),
      reason
    );
  };

  it('accepts what GitHub lists for the published release 0.3.0, with the pinned keys', async () => {
    const text = await readText(FIXTURE);
    const listed = JSON.parse(text);

    await verifyProvenance({ version: '0.3.0', digest: PUBLISHED }, listed);
    await assert.rejects(
      verifyProvenance({ version: '0.4.0', digest: PUBLISHED }, listed),
      /release\.yml at tag v0\.4\.0 did not sign it/
    );
    await assert.rejects(
      verifyProvenance({ version: '0.3.0', digest: DIGEST }, listed),
      /not the provenance of this file/
    );
  });

  it('fetches the published bundle where GitHub lists only its address', async t => {
    const block = await readFile(join(ROOT, BUNDLE));
    const fetched = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(block)
    );
    const listed = { attestations: [{ bundle_url: ADDRESS }] };

    await verifyProvenance({ version: '0.3.0', digest: PUBLISHED }, listed);
    assert.equal(fetched.mock.calls[0]?.arguments[0], ADDRESS);
    assert.ok('bundle' in (listed.attestations[0] ?? {}));
  });

  it('refuses a bundle it cannot fetch or read', async t => {
    const whole = snappy(
      JSON.stringify(sigstore.attest(DIGEST, VERSION).attestations[0].bundle)
    );
    /** @type {[Response, RegExp][]} */
    const answers = [
      [
        new Response('gone', { status: 404 }),
        /Cannot fetch the attestation from GitHub \(HTTP 404\)/,
      ],
      [new Response(whole.subarray(0, -1)), /attestation is damaged/],
      [
        new Response(new Uint8Array([255, 255, 255, 127])),
        /attestation is too large/,
      ],
      [
        new Response(new Uint8Array(5 * 1024 * 1024)),
        /the attestation from GitHub is too large/,
      ],
    ];
    const fetched = t.mock.method(globalThis, 'fetch', async () => null);

    for (const [answer, reason] of answers) {
      fetched.mock.mockImplementation(async () => answer);
      await refuses({ attestations: [{ bundle_url: ADDRESS }] }, reason);
    }
    fetched.mock.mockImplementation(async () => new Response(whole));
    await verifyProvenance(
      release,
      { attestations: [{ bundle_url: ADDRESS }] },
      sigstore.trust
    );
  });

  it('accepts a release that release.yml built for its tag', async () => {
    const listed = sigstore.attest(DIGEST, VERSION);

    await verifyProvenance(release, listed, sigstore.trust);
  });

  it('refuses another signer, another statement and another time', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    /** @type {[Forgery, RegExp][]} */
    const forgeries = [
      [{ ref: 'refs/heads/main' }, /did not sign it/],
      [{ ref: 'refs/tags/v9.9.8' }, /did not sign it/],
      [{ workflow: '.github/workflows/ci.yml' }, /did not sign it/],
      [{ source: 'refs/heads/main' }, /did not sign it/],
      [{ issuer: 'https://example.com' }, /did not sign it/],
      [
        { repository: 'https://github.com/someone/vespiary' },
        /did not sign it/,
      ],
      [{ predicateType: 'https://spdx.dev/Document/v2.3' }, /provenance of/],
      [{ subject: 'b'.repeat(64) }, /provenance of this file/],
      [{ signedBy: other.privateKey }, /signature does not match/],
      [{ loggedBy: other.privateKey }, /log did not sign/],
      [{ loggedAfter: -60_000 }, /certificate was not valid/],
      [{ loggedAfter: 3_600_000 }, /certificate was not valid/],
    ];

    for (const [forgery, reason] of forgeries) {
      await refuses(sigstore.attest(DIGEST, VERSION, forgery), reason);
    }
  });

  it('refuses a certificate that Sigstore did not issue', async () => {
    const listed = sigstore.attest(DIGEST, VERSION);

    await assert.rejects(
      verifyProvenance(release, listed),
      /certificate is not from Sigstore/
    );
  });

  it('refuses a log entry that differs from the signature in any one part', async () => {
    const other = sigstore.attest(DIGEST, VERSION).attestations[0].bundle;
    const raw = other.verificationMaterial.certificate.rawBytes;
    /** @type {Forgery[]} */
    const forgeries = [
      { loggedKind: 'intoto' },
      { loggedHash: 'b'.repeat(64) },
      { loggedSignature: other.dsseEnvelope.signatures[0].sig },
      {
        loggedVerifier: `-----BEGIN CERTIFICATE-----\n${raw}\n-----END CERTIFICATE-----\n`,
      },
    ];

    for (const forgery of forgeries) {
      await refuses(
        sigstore.attest(DIGEST, VERSION, forgery),
        /for another signature/
      );
    }
  });

  it('refuses when nothing is listed, or an attestation without bundle or address', async () => {
    for (const listed of [null, {}, { attestations: [] }]) {
      await refuses(listed, /no valid build provenance: GitHub lists none/);
    }
    for (const bundle_url of [undefined, 'file:///etc/hostname']) {
      await refuses(
        { attestations: [{ bundle: null, bundle_url }] },
        /did not send the attestation/
      );
    }
  });

  it('takes one valid attestation among others', async () => {
    const forged = sigstore.attest(DIGEST, VERSION, { ref: 'refs/heads/x' });
    const valid = sigstore.attest(DIGEST, VERSION);

    await verifyProvenance(
      release,
      { attestations: [...forged.attestations, ...valid.attestations] },
      sigstore.trust
    );
  });

  it('asks GitHub for the provenance of one digest only', () => {
    assert.equal(
      attestationsUrl(DIGEST),
      `https://api.github.com/repos/ovflowd/vespiary/attestations/sha256:${DIGEST}?predicate_type=provenance`
    );
  });

  it('runs on its own for the install scripts, and fails for a file it has no proof of', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-proof-'));
    const tarball = join(dir.path, 'vespiary-0.3.0.tgz');

    await writeFile(tarball, 'not the published tarball');
    const result = spawnSync(
      process.execPath,
      [join(ROOT, MODULE), tarball, '0.3.0', join(ROOT, FIXTURE)],
      { encoding: 'utf8', timeout: 30_000 }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /not the provenance of this file/);
    assert.equal(result.stdout, '');
  });

  it('saves a bundle it fetched with the list, which then checks on its own', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-proof-'));
    const tarball = join(dir.path, 'vespiary-9.9.9.tgz');
    const list = join(dir.path, 'attestations.json');
    const bundle = join(dir.path, 'bundle.sn');
    const preload = join(dir.path, 'github.mjs');
    const checker = join(dir.path, 'check.mjs');
    const digest = createHash('sha256').update('release').digest('hex');
    const listed = sigstore.attest(digest, VERSION);
    const source = await readText(MODULE);

    await writeFile(tarball, 'release');
    await writeFile(checker, sigstore.pin(source));
    await writeFile(
      bundle,
      snappy(JSON.stringify(listed.attestations[0].bundle))
    );
    await writeFile(
      preload,
      `import { readFile } from 'node:fs/promises';
globalThis.fetch = async () => new Response(await readFile(${JSON.stringify(bundle)}));`
    );
    await writeFile(
      list,
      JSON.stringify({ attestations: [{ bundle_url: ADDRESS }] })
    );
    /**
     * @param {string[]} flags - Node.js's own
     * @returns {SpawnSyncReturns<string>} The run of the check
     */
    const check = (...flags) =>
      spawnSync(process.execPath, [...flags, checker, tarball, VERSION, list], {
        encoding: 'utf8',
        timeout: 30_000,
      });
    const first = check('--import', preload);

    assert.equal(first.status, 0, first.stderr);
    await writeFile(preload, 'globalThis.fetch = undefined;');
    const again = check('--import', preload);

    assert.equal(again.status, 0, again.stderr);
  });

  it('imports only Node.js and stays ASCII, as the scripts carry it', async () => {
    const source = await readText(MODULE);
    const imports = [...source.matchAll(/ from '([^']+)';$/gm)];

    assert.ok(imports.length > 0);
    for (const [, specifier = ''] of imports) {
      assert.match(specifier, /^node:/);
    }
    assert.match(source, /^[\t\n -~]+$/);
  });
});
