import { secretPaths } from '#config/settings.mjs';
import { invalid } from '#core/errors.mjs';
import { getAt, setAt } from '#core/value-path.mjs';
import { TELEGRAM_API_ROOT, VOICE_OPENAI_BASE } from '#messaging/constants.mjs';

import { assertUnowned, isOwned, isSecretRef, refToId } from './secrets.mjs';

/** @import { SettingsSection, ValuePath } from '#config/types.d.ts' */
/** @import { SecretsService } from './types.d.ts' */

/**
 * The secret refs a section's value points to.
 *
 * @param {SettingsSection} section - The section
 * @param {any} value - The section's value
 * @returns {Set<string>} The refs
 */
const collectRefs = (section, value) =>
  new Set(
    secretPaths(section, value)
      .map(path => getAt(value, path))
      .filter(isSecretRef)
  );

/**
 * What a messaging secret is for and where it is sent. A default address
 * written out, or a trailing slash, is still the same one.
 *
 * @param {any} messaging - The messaging settings
 * @param {ValuePath} path - The secret's path in them
 * @returns {string} `voice` or the platform, with the address it can change
 */
const secretTarget = ({ voice, channels }, [area, index]) => {
  let owner = 'voice';
  let url = voice?.openai?.baseUrl ?? VOICE_OPENAI_BASE;

  if (area === 'channels') {
    const { platform, options } = channels[Number(index)];

    owner = platform;
    url =
      platform === 'telegram' ? (options?.apiRoot ?? TELEGRAM_API_ROOT) : '';
  }

  return `${owner} ${String(url).replace(/\/+$/, '')}`;
};

/**
 * Checks a ref in a secret field. One the section already used may only stay
 * where it was sent before; any other must not be another record's.
 *
 * @param {SecretsService} secrets - The secrets service
 * @param {SettingsSection} section - The section
 * @param {{ previous: any, next: any }} values - The stored value and the
 * value being written
 * @param {ValuePath} path - The field's path
 * @returns {Promise<void>}
 */
const checkRef = async (secrets, section, { previous, next }, path) => {
  const ref = String(getAt(next, path));
  const meta = await secrets.get(refToId(ref));
  const used = secretPaths(section, previous).filter(
    before => getAt(previous, before) === ref
  );

  if (used.length === 0) {
    assertUnowned(meta);

    return;
  }

  const target = secretTarget(next, path);

  if (used.some(before => secretTarget(previous, before) === target)) {
    return;
  }

  const key = path.at(-1);

  throw invalid(
    path[0] === 'voice'
      ? 'voice transcription: enter its API key again (API: voice.openai.apiKey, CLI: vespiary messaging voice openai --base-url <url> --api-key -) to use it with a new base URL. If the new server needs no key, clear the stored one first: vespiary config set messaging.voice.openai.apiKey null'
      : `messaging channel ${getAt(next, ['channels', path[1], 'id'])}: enter its ${key} again (API: secrets.${key}, CLI: vespiary config edit messaging) to use it with a new platform or apiRoot`
  );
};

/**
 * Moves plaintext in a section's secret fields to the secrets table,
 * replacing it with a ref, checks the refs it already has, and deletes the
 * secrets the previous value used that the next one does not, unless they
 * belong to another record.
 *
 * @param {SecretsService} secrets - The secrets service
 * @param {SettingsSection} section - The section
 * @param {{ previous: any, next: any }} values - The stored value and the
 * value being written, which is changed in place
 * @returns {Promise<void>}
 */
export const storeSecrets = async (secrets, section, { previous, next }) => {
  const ownKind = `settings.${section}`;

  for (const path of secretPaths(section, next)) {
    const item = getAt(next, path);

    if (typeof item !== 'string' || item === '') {
      continue;
    }

    if (isSecretRef(item)) {
      await checkRef(secrets, section, { previous, next }, path);
      continue;
    }

    const ref = await secrets.toRef(item, {
      kind: ownKind,
      label: path.join('.'),
    });

    setAt(next, path, ref);
  }

  const keep = collectRefs(section, next);

  for (const ref of collectRefs(section, previous)) {
    if (!keep.has(ref)) {
      try {
        const { kind } = await secrets.get(refToId(ref));

        // Older versions let a setting borrow another record's secret.
        if (kind === ownKind || !isOwned(kind)) {
          await secrets.remove(refToId(ref));
        }
      } catch {
        // Already gone: nothing left to clean up.
      }
    }
  }
};
