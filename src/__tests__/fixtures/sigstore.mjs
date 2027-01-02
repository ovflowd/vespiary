// A Sigstore of the tests' own: a certificate authority for workflows and a
// transparency log, with which a made-up release gets the build provenance
// GitHub would list for it. Only a verifier given these keys accepts it.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import { readText } from '#test/repo.mjs';
import { attestationsUrl, SIGSTORE } from '#updates/release-provenance.mjs';

/** @import { KeyObject } from 'node:crypto' */
/** @import { SigstoreKeys } from '#updates/types.d.ts' */

const REPOSITORY = 'https://github.com/ovflowd/vespiary';

/**
 * One DER value.
 *
 * @param {number} tag - Its tag
 * @param {...(Buffer | number[])} parts - Its content
 * @returns {Buffer} The value
 */
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map(part => Buffer.from(part)));
  const length = body.length;
  let size = [length];

  if (length > 255) {
    size = [130, length >> 8, length & 255];
  } else if (length > 127) {
    size = [129, length];
  }

  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};

const ECDSA_SHA256 = der(48, der(6, [42, 134, 72, 206, 61, 4, 3, 2]));

/**
 * A certificate's name with one common name, or none.
 *
 * @param {string} [common] - The common name
 * @returns {Buffer} The name
 */
const named = common =>
  common
    ? der(
        48,
        der(49, der(48, der(6, [85, 4, 3]), der(12, Buffer.from(common))))
      )
    : der(48);

/**
 * A certificate that expires minutes from now.
 *
 * @param {{ subject?: string, key: KeyObject, signer: KeyObject,
 * extensions?: Buffer[], from: Date }} fields - What it holds and who signs it
 * @returns {string} The certificate as PEM
 */
const certificate = ({ subject, key, signer, extensions = [], from }) => {
  const time = (/** @type {number} */ offset) =>
    der(
      23,
      Buffer.from(
        `${new Date(from.getTime() + offset)
          .toISOString()
          .replaceAll(/[-:T]|\.\d+/g, '')
          .slice(2)}`
      )
    );
  const body = der(
    48,
    der(160, der(2, [2])),
    der(2, [1]),
    ECDSA_SHA256,
    named('test authority'),
    der(48, time(0), time(600_000)),
    named(subject),
    key.export({ type: 'spki', format: 'der' }),
    ...(extensions.length ? [der(163, der(48, ...extensions))] : [])
  );
  const signature = sign('sha256', body, signer);
  const whole = der(48, body, ECDSA_SHA256, der(3, [0], signature));

  return `-----BEGIN CERTIFICATE-----\n${whole.toString('base64').replaceAll(/.{64}(?=.)/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
};

/**
 * One of Fulcio's extensions.
 *
 * @param {number} arc - The last number of its id
 * @param {string} value - What it says
 * @returns {Buffer} The extension
 */
const fulcio = (arc, value) =>
  der(
    48,
    der(6, [43, 6, 1, 4, 1, 131, 191, 48, 1, arc]),
    der(4, der(12, Buffer.from(value)))
  );

/**
 * Bytes as a Snappy block of literals only, as a bundle's file at an address.
 *
 * @param {string} text - What it holds
 * @returns {Buffer<ArrayBuffer>} The block
 */
export const snappy = text => {
  const data = Buffer.from(text);
  const parts = [];
  const length = [];
  let rest = data.length;

  for (; rest > 127; rest = Math.floor(rest / 128)) {
    length.push((rest % 128) + 128);
  }

  parts.push(Buffer.from([...length, rest]));

  for (let at = 0; at < data.length; at += 65536) {
    const literal = data.subarray(at, at + 65536);
    const size = literal.length - 1;

    parts.push(Buffer.from([61 << 2, size & 255, size >> 8]), literal);
  }

  return Buffer.concat(parts);
};

/**
 * A P-256 key pair.
 *
 * @returns {{ publicKey: KeyObject, privateKey: KeyObject }} The pair
 */
const keys = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

/**
 * What differs from the provenance release.yml makes.
 *
 * @typedef {object} Forgery
 * @property {string} [workflow] - The workflow that signed
 * @property {string} [ref] - The ref it ran for
 * @property {string} [source] - The ref the certificate names as the source
 * @property {string} [repository] - The repository it names as the source
 * @property {string} [issuer] - Who vouched for the workflow
 * @property {string} [predicateType] - What the statement says of the file
 * @property {string} [subject] - The digest the statement names
 * @property {number} [loggedAfter] - Milliseconds from the certificate's start
 * to the log entry
 * @property {KeyObject} [signedBy] - Signs the statement instead of the
 * certificate's key
 * @property {KeyObject} [loggedBy] - Signs the log entry instead of the log
 * @property {string} [loggedKind] - The kind of entry the log holds
 * @property {string} [loggedHash] - The payload hash it holds
 * @property {string} [loggedSignature] - The signature it holds
 * @property {string} [loggedVerifier] - The certificate it holds, as PEM
 */

/**
 * @returns {{
 *   trust: Readonly<SigstoreKeys>,
 *   attest: (digest: string, version: string, forgery?: Forgery) => any,
 *   pin: (text: string) => string,
 * }} Its public keys, its attestations as GitHub lists them, and a way to put
 * the keys into a script in place of Sigstore's
 */
export const fakeSigstore = () => {
  const authority = keys();
  const log = keys();
  const now = new Date();
  const trust = Object.freeze({
    ca: certificate({
      subject: 'test authority',
      key: authority.publicKey,
      signer: authority.privateKey,
      from: now,
    }),
    log: String(log.publicKey.export({ type: 'spki', format: 'pem' })),
  });
  const logID = createHash('sha256')
    .update(log.publicKey.export({ type: 'spki', format: 'der' }))
    .digest();

  return {
    trust,

    pin: text => {
      let pinned = text;

      for (const name of /** @type {const} */ (['ca', 'log'])) {
        if (!pinned.includes(SIGSTORE[name])) {
          throw new Error(`the text does not pin Sigstore's ${name}`);
        }

        pinned = pinned.replace(SIGSTORE[name], trust[name]);
      }

      return pinned;
    },

    attest: (digest, version, forgery = {}) => {
      const {
        workflow,
        ref,
        source = ref,
        repository,
        issuer,
        predicateType,
        subject,
        loggedAfter,
      } = {
        workflow: '.github/workflows/release.yml',
        ref: `refs/tags/v${version}`,
        repository: 'https://github.com/ovflowd/vespiary',
        issuer: 'https://token.actions.githubusercontent.com',
        predicateType: 'https://slsa.dev/provenance/v1',
        subject: digest,
        loggedAfter: 1000,
        ...forgery,
      };
      const own = keys();
      const leaf = certificate({
        key: own.publicKey,
        signer: authority.privateKey,
        from: now,
        extensions: [
          der(
            48,
            der(6, [85, 29, 17]),
            der(
              4,
              der(48, der(134, Buffer.from(`${REPOSITORY}/${workflow}@${ref}`)))
            )
          ),
          fulcio(8, issuer),
          fulcio(12, repository),
          fulcio(14, source),
        ],
      });
      const type = 'application/vnd.in-toto+json';
      const payload = Buffer.from(
        JSON.stringify({
          _type: 'https://in-toto.io/Statement/v1',
          subject: [
            { name: `vespiary-${version}.tgz`, digest: { sha256: subject } },
          ],
          predicateType,
          predicate: {},
        })
      );
      const signature = sign(
        'sha256',
        Buffer.concat([
          Buffer.from(`DSSEv1 ${type.length} ${type} ${payload.length} `),
          payload,
        ]),
        forgery.signedBy ?? own.privateKey
      ).toString('base64');
      const body = Buffer.from(
        JSON.stringify({
          apiVersion: '0.0.1',
          kind: forgery.loggedKind ?? 'dsse',
          spec: {
            payloadHash: {
              algorithm: 'sha256',
              value:
                forgery.loggedHash ??
                createHash('sha256').update(payload).digest('hex'),
            },
            signatures: [
              {
                signature: forgery.loggedSignature ?? signature,
                verifier: Buffer.from(forgery.loggedVerifier ?? leaf).toString(
                  'base64'
                ),
              },
            ],
          },
        })
      ).toString('base64');
      const integratedTime = Math.floor((now.getTime() + loggedAfter) / 1000);
      const promised = JSON.stringify({
        body,
        integratedTime,
        logID: logID.toString('hex'),
        logIndex: 7,
      });

      return {
        attestations: [
          {
            bundle: {
              dsseEnvelope: {
                payload: payload.toString('base64'),
                payloadType: type,
                signatures: [{ sig: signature }],
              },
              verificationMaterial: {
                certificate: {
                  rawBytes: leaf.replaceAll(/-----[A-Z ]+-----|\n/g, ''),
                },
                tlogEntries: [
                  {
                    logIndex: '7',
                    logId: { keyId: logID.toString('base64') },
                    integratedTime: String(integratedTime),
                    inclusionPromise: {
                      signedEntryTimestamp: sign(
                        'sha256',
                        Buffer.from(promised),
                        forgery.loggedBy ?? log.privateKey
                      ).toString('base64'),
                    },
                    canonicalizedBody: body,
                  },
                ],
              },
            },
          },
        ],
      };
    },
  };
};

/**
 * Provenance for a tarball that `scripts/try-node-vm.mjs` serves itself, with
 * the machine's two checks made to take it: the setup script's and the update
 * helper's.
 *
 * @param {Buffer} tarball - The package
 * @param {string} url - Where the machine reaches what is served
 * @returns {Promise<{ files: Record<string, string>,
 * script: (text: string) => string }>} What to serve, and the setup script
 * with this Sigstore's keys and address
 */
export const trialProvenance = async (tarball, url) => {
  const sigstore = fakeSigstore();
  const digest = createHash('sha256').update(tarball).digest('hex');
  const manifest = await readText('package.json');
  const version = JSON.parse(manifest).version;
  const proof = `${url}/attestations`;
  const check = await readText('src/updates/release-provenance.mjs');
  // Where the module builds the address it asks.
  const address = /`https:\/\/api\.github\.com\/[^`]*`/;

  if (!address.test(check)) {
    throw new Error('release-provenance.mjs asks no address to replace');
  }

  /**
   * @param {string} text - The setup script
   * @returns {string} It, trusting this Sigstore and asking for its proof here
   */
  const script = text =>
    sigstore.pin(text).replace(attestationsUrl('$digest'), proof);

  return {
    files: {
      '/attestations': JSON.stringify(sigstore.attest(digest, version)),
      '/release-provenance.mjs': sigstore
        .pin(check)
        .replace(address, JSON.stringify(proof)),
    },
    script,
  };
};
