import { minimalEnv } from '#core/process.mjs';

import { QUERY_TIMEOUT_MS } from '../constants.mjs';

/** @import { UpdatesDeps } from '../types.d.ts' */

/** Where the distribution names itself. */
export const OS_RELEASE = '/etc/os-release';

/**
 * The fields of an os-release file.
 *
 * @param {string} text - Its contents
 * @returns {Record<string, string>} Key → unquoted value
 */
export const parseOsRelease = text => {
  /** @type {Record<string, string>} */
  const fields = {};

  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());

    if (match?.[1]) {
      fields[match[1]] = (match[2] ?? '').replace(/^(["'])(.*)\1$/, '$2');
    }
  }

  return fields;
};

/**
 * OSV's ecosystem for a Debian or Ubuntu release, as its advisories name it:
 * `Debian:12`, `Ubuntu:24.04:LTS`, `Ubuntu:24.10`. Ubuntu's LTS releases are
 * the April ones of even years. Anything else, a derivative or Debian's
 * testing without a version, has none.
 *
 * @param {Record<string, string>} release - The os-release fields
 * @returns {string | null} The ecosystem
 */
export const osvEcosystem = release => {
  const id = release.ID;
  const version = release.VERSION_ID ?? '';

  if (id === 'debian' && /^\d+$/.test(version)) {
    return `Debian:${version}`;
  }

  const ubuntu = /^(\d{2})\.(\d{2})$/.exec(version);

  if (id === 'ubuntu' && ubuntu) {
    const lts = Number(ubuntu[1]) % 2 === 0 && ubuntu[2] === '04';

    return `Ubuntu:${version}${lts ? ':LTS' : ''}`;
  }

  return null;
};

/**
 * This host's OSV ecosystem, from `/etc/os-release`.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {Promise<string | null>} The ecosystem, or null
 */
export const hostEcosystem = async deps => {
  try {
    const text = await deps.readText(OS_RELEASE);

    return osvEcosystem(parseOsRelease(text));
  } catch {
    return null;
  }
};

/** What dpkg says of an installed binary package, tab separated. */
const DPKG_FORMAT =
  '${db:Status-Abbrev}\t${Version}\t${source:Package}\t${source:Version}\n';

/**
 * The source package and version of the binary package that is installed at
 * a given version, among a tool's package names. Debian and Ubuntu file
 * advisories under source packages (`openssh`, not `openssh-client`), and a
 * binNMU's source version differs from the binary's.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {readonly string[]} names - The tool's binary package names
 * @param {string} installed - The version apt reported installed
 * @returns {Promise<{ name: string, version: string } | null>} The source
 * package, or null when dpkg does not know it
 */
export const debSource = async (deps, names, installed) => {
  for (const name of names) {
    const result = await deps.run(
      'dpkg-query',
      ['-W', `-f=${DPKG_FORMAT}`, name],
      {
        env: { ...minimalEnv(deps.env), LC_ALL: 'C' },
        timeoutMs: QUERY_TIMEOUT_MS,
      }
    );

    if (result.code !== 0) {
      continue;
    }

    for (const line of result.stdout.split('\n')) {
      const [status = '', version, source, sourceVersion] = line.split('\t');

      if (/^[ih]i/.test(status) && version === installed && source) {
        return { name: source, version: sourceVersion || version };
      }
    }
  }

  return null;
};
