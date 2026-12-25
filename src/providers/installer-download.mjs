import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { INSTALL_TIMEOUT_MS } from '#cli/constants.mjs';
import { runCommand } from '#core/process.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */

/**
 * A failed install outcome that never ran a command.
 *
 * @param {string} error - What went wrong
 * @returns {CommandResult} The outcome
 */
const failedDownload = error => ({ code: -1, stdout: '', stderr: '', error });

/**
 * Whether a URL is https: a script that crossed plain http could be anyone's.
 *
 * @param {string | null} url - The URL
 * @returns {boolean} True for an https URL
 */
const isHttps = url => URL.parse(String(url))?.protocol === 'https:';

/**
 * How many redirects an install script download may take. Vendor CDNs use one
 * or two; a longer chain is more likely a loop than a mirror.
 */
const MAX_INSTALLER_REDIRECTS = 5;

/**
 * Downloads a file over https, following redirects by hand. fetch's own
 * `redirect: 'follow'` reports only the last URL, so a chain that dipped
 * through plain http and came back to https would pass a check of the start
 * and final URLs; here every hop is checked before it is requested.
 *
 * @param {string} url - The URL
 * @returns {Promise<{ bytes: Buffer } | { error: string }>} The file, or why
 * it was refused
 */
export const downloadHttps = async url => {
  // A download that hangs must not hold the install (and a drained node)
  // forever, so one deadline covers the whole redirect chain.
  const signal = AbortSignal.timeout(INSTALL_TIMEOUT_MS);
  let current = url;

  for (let hop = 0; hop <= MAX_INSTALLER_REDIRECTS; hop++) {
    if (!isHttps(current)) {
      return {
        error:
          current === url
            ? `${url} is not an https URL`
            : `${url} redirected off https to ${current}`,
      };
    }

    const response = await fetch(current, { redirect: 'manual', signal });
    const location = response.headers.get('location');

    if (response.status < 300 || response.status >= 400 || !location) {
      if (!response.ok) {
        return { error: `download ${url}: ${response.status}` };
      }

      const body = await response.arrayBuffer();

      return { bytes: Buffer.from(body) };
    }

    await response.body?.cancel();
    current = new URL(location, current).href;
  }

  return {
    error: `${url} redirected more than ${MAX_INSTALLER_REDIRECTS} times`,
  };
};

/**
 * Downloads a vendor install script to a private temp file and runs it with
 * bash (no `curl | bash` pipe). Vendors publish no checksum for these
 * scripts, which change with every release, so what is checked is the
 * transport: https on every hop, redirects included.
 *
 * @param {string} url - The script URL
 * @param {string[]} args - Arguments for the script
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<CommandResult>} The outcome of the script
 */
export const runInstallerScript = async (url, args, env) => {
  const download = await downloadHttps(url);

  if ('error' in download) {
    return failedDownload(download.error);
  }

  const script = download.bytes.toString('utf8');

  if (!script.startsWith('#!')) {
    return failedDownload(`${url} did not return a shell script`);
  }

  await using dir = await mkdtempDisposable(
    join(tmpdir(), 'vespiary-install-')
  );
  const file = join(dir.path, 'install.sh');

  await writeFile(file, script, { mode: 0o700, flag: 'wx' });

  const result = await runCommand('bash', [file, ...args], {
    env,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });

  return result;
};
