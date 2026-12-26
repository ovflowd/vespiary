import { requestSignature } from '#security/signer.mjs';

/** What the signer key check asks the local signer to sign. */
const SIGNER_PROBE = Buffer.from('vespiary signer key probe\n');

/** The magic an SSH signature blob starts with. */
const SSHSIG_MAGIC = 'SSHSIG';

/**
 * The public key an SSH signature (SSHSIG) was made with, as the base64 blob
 * an `ssh-ed25519 AAAA…` line carries.
 *
 * @param {Buffer | string} armored - The armored signature
 * @returns {string | null} The key blob, or null for anything else
 */
export const sshsigKey = armored => {
  const body = String(armored)
    .replaceAll(/-----[A-Z ]+-----/g, '')
    .replaceAll(/\s+/g, '');
  const raw = Buffer.from(body, 'base64');
  // "SSHSIG", a uint32 version, then the public key as a length-prefixed
  // string.
  const keyStart = SSHSIG_MAGIC.length + 8;
  if (
    raw.length < keyStart ||
    raw.subarray(0, SSHSIG_MAGIC.length).toString('latin1') !== SSHSIG_MAGIC
  ) {
    return null;
  }

  const length = raw.readUInt32BE(SSHSIG_MAGIC.length + 4);
  if (raw.length < keyStart + length) {
    return null;
  }

  return raw.subarray(keyStart, keyStart + length).toString('base64');
};

/**
 * The key this node's signer signs with.
 *
 * @param {string} socket - The signer socket
 * @returns {Promise<string | null>} The key blob, or null without an answer
 */
export const signerKey = async socket => {
  try {
    const signature = await requestSignature(socket, SIGNER_PROBE);

    return sshsigKey(signature);
  } catch {
    return null;
  }
};

/**
 * The key of a public key line, as {@link sshsigKey} finds it in a signature.
 *
 * @param {string | null} publicKey - The profile's public key
 * @returns {string | undefined} The key blob
 */
export const keyBlob = publicKey => publicKey?.trim().split(/\s+/)[1];
