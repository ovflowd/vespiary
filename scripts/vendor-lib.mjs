// What the vendoring scripts share: fetching a package version from the npm
// registry, checked against its integrity, and hashing what they write.
import { createHash } from 'node:crypto';

const TIMEOUT_MS = 60_000;

/**
 * The hex SHA-256 of some text or bytes.
 *
 * @param {Buffer | string} bytes - What to hash
 * @returns {string} Its digest
 */
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Fetches a URL, failing on any status but 2xx.
 *
 * @param {string} url - The URL
 * @returns {Promise<Response>} The response
 */
const fetchOk = async url => {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }

  return response;
};

/**
 * Downloads a version's tarball and checks it against its integrity.
 *
 * @param {string} registry - The package's registry URL
 * @param {string} version - An exact version
 * @returns {Promise<{ tarball: Buffer, integrity: string }>} The checked
 * tarball and its integrity
 */
export const downloadTarball = async (registry, version) => {
  const metaResponse = await fetchOk(`${registry}/${version}`);
  const meta = await metaResponse.json();
  const { integrity, tarball: url } = meta.dist;
  const [algorithm, expected] = String(integrity).split('-');

  if (algorithm !== 'sha512') {
    throw new Error(`unexpected integrity ${integrity}`);
  }

  const tarballResponse = await fetchOk(url);
  const body = await tarballResponse.arrayBuffer();
  const tarball = Buffer.from(body);
  const actual = createHash('sha512').update(tarball).digest('base64');

  if (actual !== expected) {
    throw new Error(`${url} does not match its integrity ${integrity}`);
  }

  return { tarball, integrity };
};
