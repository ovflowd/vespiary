import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';

/**
 * A software WebAuthn authenticator (ES256, "none" attestation) that produces
 * real attestation and assertion responses in the JSON shape
 * @simplewebauthn/browser hands to the server, so the server-side verification
 * runs unmodified in tests.
 */

/** @import { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server' */
/** @import { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server' */

/** @typedef {(options: PublicKeyCredentialCreationOptionsJSON, origin: string) => RegistrationResponseJSON} RegisterCredential */
/** @typedef {(options: PublicKeyCredentialRequestOptionsJSON, origin: string) => AuthenticationResponseJSON} AssertCredential */

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

/**
 * @param {number} major
 * @param {number} value
 * @returns {Buffer<ArrayBuffer>}
 */
function head(major, value) {
  if (value < 24) {
    return Buffer.from([(major << 5) | value]);
  }
  if (value < 0x100) {
    return Buffer.from([(major << 5) | 24, value]);
  }
  if (value < 0x10000) {
    const out = Buffer.alloc(3);
    out[0] = (major << 5) | 25;
    out.writeUInt16BE(value, 1);
    return out;
  }
  const out = Buffer.alloc(5);
  out[0] = (major << 5) | 26;
  out.writeUInt32BE(value, 1);
  return out;
}

/**
 * Minimal CBOR encoder: integers, byte and text strings, arrays and Maps
 * (enough for COSE keys and attestation objects).
 * @param {unknown} value
 * @returns {Buffer}
 */
export function cbor(value) {
  if (typeof value === 'number') {
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) {
    return Buffer.concat([head(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  }
  if (value instanceof Map) {
    /** @type {Buffer[]} */
    const parts = [head(5, value.size)];
    for (const [key, item] of value) {
      parts.push(cbor(key), cbor(item));
    }
    return Buffer.concat(parts);
  }
  throw new TypeError(`cannot CBOR-encode ${typeof value}`);
}

/**
 * @param {Buffer | Uint8Array | string} value
 * @returns {string}
 */
const b64url = value => Buffer.from(value).toString('base64url');
/**
 * @param {Buffer | string} value
 * @returns {Buffer<ArrayBuffer>}
 */
const sha256 = value => createHash('sha256').update(value).digest();

/**
 * @param {number} counter
 * @returns {Buffer<ArrayBuffer>}
 */
const counterBytes = counter => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(counter, 0);
  return out;
};

/**
 * @param {{ userVerification?: boolean }} [options]
 * @returns {{ id: string, rewind: () => void, register: RegisterCredential, assert: AssertCredential }}
 */
export function createAuthenticator(options = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = randomBytes(32);
  const userVerification = options.userVerification ?? true;
  let counter = 0;

  const flags = () => FLAG_UP | (userVerification ? FLAG_UV : 0);

  return {
    id: b64url(credentialId),

    /** Rewinds the signature counter, like a cloned authenticator would. */
    rewind() {
      counter = Math.max(0, counter - 1);
    },

    /**
     * Answers `navigator.credentials.create()` for the given options.
     * @param {any} creationOptions PublicKeyCredentialCreationOptionsJSON from
     * the server
     * @param {string} origin origin the browser reports in clientDataJSON
     * @returns {RegistrationResponseJSON}
     */
    register(creationOptions, origin) {
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.create',
          challenge: creationOptions.challenge,
          origin,
          crossOrigin: false,
        })
      );
      const coseKey = new Map(
        /** @type {[number, unknown][]} */ ([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(/** @type {string} */ (jwk.x), 'base64url')],
          [-3, Buffer.from(/** @type {string} */ (jwk.y), 'base64url')],
        ])
      );
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length, 0);
      counter += 1;
      const authData = Buffer.concat([
        sha256(creationOptions.rp.id),
        Buffer.from([flags() | FLAG_AT]),
        counterBytes(counter),
        Buffer.alloc(16),
        idLength,
        credentialId,
        cbor(coseKey),
      ]);
      const attestationObject = cbor(
        new Map(
          /** @type {[string, unknown][]} */ ([
            ['fmt', 'none'],
            ['attStmt', new Map()],
            ['authData', authData],
          ])
        )
      );
      return {
        id: b64url(credentialId),
        rawId: b64url(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64url(clientDataJSON),
          attestationObject: b64url(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },

    /**
     * Answers `navigator.credentials.get()` for the given options.
     * @param {any} requestOptions PublicKeyCredentialRequestOptionsJSON from
     * the server
     * @param {string} origin
     * @returns {AuthenticationResponseJSON}
     */
    assert(requestOptions, origin) {
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: requestOptions.challenge,
          origin,
          crossOrigin: false,
        })
      );
      counter += 1;
      const authenticatorData = Buffer.concat([
        sha256(requestOptions.rpId),
        Buffer.from([flags()]),
        counterBytes(counter),
      ]);
      const signature = sign(
        'sha256',
        Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
        privateKey
      );
      return {
        id: b64url(credentialId),
        rawId: b64url(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authenticatorData),
          signature: b64url(signature),
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
  };
}

/** @typedef {ReturnType<typeof createAuthenticator>} SoftAuthenticator */
