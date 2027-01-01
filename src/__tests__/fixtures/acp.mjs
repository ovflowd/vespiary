// What the ACP tests share: a fake Claude Code for the guard and the fallback
// to start, and an installation that holds the fake adapter.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ADAPTER_PACKAGE, ADAPTER_VERSION } from '#providers/acp/constants.mjs';
import { adapterFolder } from '#providers/acp/install.mjs';

export const FAKE_ADAPTER = join(import.meta.dirname, 'fake-acp-adapter.mjs');

/**
 * Writes a Claude Code that logs how it was started to FAKE_CLI_LOG, and with
 * `-p` answers with the prompt it read.
 *
 * @param {string} command - Where to write it
 * @param {string} [version] - What it says it is
 * @returns {Promise<void>}
 */
export const writeAcpCli = async (command, version = '2.1.353') => {
  await writeFile(
    command,
    [
      '#!/bin/sh',
      `if [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi`,
      'if [ "$1 $2" = "auth status" ] && [ -z "$FAKE_CLI_AUTH" ]; then exit 0; fi',
      'printf \'%s|\' "$@" >> "$FAKE_CLI_LOG"',
      'printf \'guard=%s node=%s\\n\' "${VESPIARY_ACP_GUARD:+set}" "$NODE_OPTIONS" >> "$FAKE_CLI_LOG"',
      'if [ "$1" = "-p" ]; then',
      "  prompt=$(tr -d '\"\\\\\\n')",
      '  printf \'{"type":"result","subtype":"success","is_error":false,"result":"cli: %s","session_id":"sess-cli"}\\n\' "$prompt"',
      'fi',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
};

/**
 * Puts the fake adapter where `vespiary install acp claude` puts the real one.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {string} [version] - The version its package says it is
 * @returns {Promise<string>} Its entry point
 */
export const installFakeAdapter = async (home, version = ADAPTER_VERSION) => {
  const pack = join(adapterFolder(home), 'node_modules', ADAPTER_PACKAGE);
  await mkdir(join(pack, 'dist'), { recursive: true, mode: 0o755 });
  await writeFile(
    join(pack, 'package.json'),
    JSON.stringify({ version, type: 'module' })
  );
  const entry = join(pack, 'dist', 'index.js');
  await writeFile(
    entry,
    `import ${JSON.stringify(pathToFileURL(FAKE_ADAPTER).href)};\n`
  );

  return entry;
};

/**
 * @param {string} file - A log of the fakes
 * @returns {Promise<string[]>} Its lines, none if nothing wrote it
 */
export const logLines = async file => {
  const text = await readFile(file, 'utf8').catch(() => '');

  return text.split('\n').filter(Boolean);
};
