import { createHash } from 'node:crypto';
import { mock } from 'node:test';

/** @import { Mock } from 'node:test' */

/**
 * Answers the registry's metadata and tarball requests.
 *
 * @param {Buffer} tarball - The tarball to serve
 * @param {string} integrity - The integrity the metadata claims
 * @param {string} archive - The fake registry tarball name
 * @returns {Mock<typeof fetch | ((url: string) => Promise<Response>)>}
 */
export const registry = (tarball, integrity, archive) =>
  mock.method(globalThis, 'fetch', async (/** @type {string} */ url) =>
    url.endsWith('.tgz')
      ? new Response(new Uint8Array(tarball))
      : Response.json({
          dist: { integrity, tarball: `https://registry.test/${archive}` },
        })
  );

/**
 * The integrity the registry states for a tarball.
 *
 * @param {Buffer} tarball - The tarball
 * @returns {string} Its `sha512-` integrity
 */
export const integrityOf = tarball =>
  `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
