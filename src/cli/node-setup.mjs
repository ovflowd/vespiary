import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isLoopbackHost, parsePrimaryUrl } from '#cluster/primary.mjs';
import { invalid } from '#core/errors.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

/** What nobody expects of a rented machine. Drop it once nodes need no login. */
export const GIT_LOGIN_WARNING =
  'This machine gets the Git login of each project it works on. Until nodes work without one, use a GitHub App for projects that run on other machines.';

/**
 * The primary's address for a script, as `init` writes it to the config. The
 * script has no `--insecure`, so what `init` would refuse is refused here.
 *
 * @param {string} value - The address
 * @returns {string} The address
 */
export const setupUrl = value => {
  const url = parsePrimaryUrl(value, { allowInsecure: true });

  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw invalid(
      `a setup script needs an https:// address of this primary, not ${url.origin}: set instance.publicUrl or give --join-url`
    );
  }

  return url.href.replace(/\/+$/, '');
};

/**
 * The options of `init` for a machine that the setup script joins.
 *
 * @param {string | undefined} name - The node's name, if given
 * @param {string[]} [capabilities] - What it does
 * @returns {string[]} The options
 */
export const setupOptions = (name, capabilities = ['agents']) => [
  ...(name ? ['--node-name', name] : []),
  '--capabilities',
  capabilities.length ? capabilities.join(',') : 'none',
];

/**
 * The provenance check the script carries, without comments, empty lines and
 * indentation: user data is small.
 *
 * @returns {Promise<string>} Its source
 */
const provenanceCheck = async () => {
  const source = await readFile(
    join(import.meta.dirname, '../updates/release-provenance.mjs'),
    'utf8'
  );

  return source
    .replaceAll(/^ *\/\*\*[\s\S]*?\*\/\n/gm, '')
    .replaceAll(/^ *(\/\/( .*)?)?\n/gm, '')
    .replaceAll(/^ +/gm, '')
    .trimEnd();
};

/**
 * The script that turns a new machine into a node, for its first boot or a
 * root shell. One script for every cloud: each runs such a script, and AWS
 * takes at most 16 KB.
 *
 * @param {{ url: string, code: string, version: string, options: string[] }}
 * node - The primary's address, the join code, the release to install and
 * more options for `init`
 * @returns {Promise<string>} The script
 */
export const nodeSetupScript = async ({ url, code, version, options }) => {
  const script = await readFile(
    join(import.meta.dirname, 'node-setup.sh'),
    'utf8'
  );
  const provenance = await provenanceCheck();
  /** @type {Record<string, string>} */
  const values = {
    PROVENANCE: provenance,
    URL: shellQuote(url),
    CODE: shellQuote(code),
    VERSION: shellQuote(version),
    OPTIONS: shellJoin(options),
  };

  return script.replaceAll(/@([A-Z]+)@/g, (mark, name) => values[name] ?? mark);
};
