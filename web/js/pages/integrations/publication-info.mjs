import { bytes } from '../../lib/format.mjs';
import { parseChangelog } from '../../lib/release-notes.mjs';

/** @param {any} value - Declaration
 * @param {any} data - Catalogue
 * @returns {{
 * updatedAt: string | undefined;
 * mirror: string | null;
 * hubSigner: string | undefined;
 * size: number | undefined
 * }} The publication date, mirror, signer, and size when available
 */
export function publicationInfo(value, data) {
  const { hub } = value;
  const notes = value.changelog ?? value.files?.['CHANGELOG.md'] ?? '';
  const index = data.hubs?.[hub];
  let mirror = null;
  if (index) {
    mirror = index.index ? 'Cached' : 'No cached index';
    if (index.source?.url === 'offline') {
      mirror = 'Offline';
    }
  }
  return {
    updatedAt:
      value.updatedAt ??
      parseChangelog(notes).find(release => release.version === value.version)
        ?.date,
    mirror,
    hubSigner: index?.signer,
    size: value.files
      ? bytes(
          Object.values(value.files).reduce(
            (sum, text) => sum + new TextEncoder().encode(String(text)).length,
            0
          )
        )
      : value.size,
  };
}
