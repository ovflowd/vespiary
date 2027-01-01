import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

/**
 * A folder where a machine may have agent CLIs, as a test writes it into a
 * PATH: in a list, alone, or as Node.js's own. A fallback after `??` is none,
 * since a test always has a PATH.
 */
const SYSTEM_FOLDER = [
  /(?<=[:'"`])(?:\/usr(?:\/local)?)?\/bin:/,
  /:(?:\/usr(?:\/local)?)?\/bin(?=['"`])/,
  /\bPATH: (?:\[[^\]]*)?['"`](?:\/usr(?:\/local)?)?\/bin['"`]/,
  /\$\{dirname\(process\.execPath\)\}:/,
];

/**
 * @param {string} line - One line of a test
 * @returns {boolean} Whether it names such a folder ahead of the stand-ins
 */
const findsTheMachines = line => {
  const code = line.replaceAll(/\?\? '[^']*'/g, '');
  const at = SYSTEM_FOLDER.map(pattern => code.search(pattern)).filter(
    index => index >= 0
  );

  return (
    at.length > 0 && !code.slice(0, Math.min(...at)).includes('AGENT_CLIS')
  );
};

/**
 * How many such lines a file may have, where the PATH starts no program: it
 * describes a made-up machine or is only compared.
 */
const ALLOWED = {
  'src/cli/__tests__/gpu.test.mjs': 4,
  'src/cli/__tests__/node-provision.test.mjs': 1,
  'src/cli/__tests__/root-guard.test.mjs': 2,
  'src/cli/__tests__/runtime-installers.test.mjs': 1,
  'src/cli/__tests__/tool-installers.test.mjs': 1,
  'src/core/__tests__/activation.test.mjs': 2,
  'src/core/__tests__/process.test.mjs': 2,
  'src/executor/__tests__/git.test.mjs': 2,
  'src/executor/__tests__/gpu.test.mjs': 1,
  'src/executor/__tests__/home-writes.test.mjs': 1,
  'src/executor/__tests__/launcher.test.mjs': 3,
  'src/providers/__tests__/login-sessions.test.mjs': 1,
  'src/updates/__tests__/fake-system.mjs': 1,
  'src/updates/__tests__/package-release.test.mjs': 5,
  'src/updates/__tests__/system-helper.test.mjs': 1,
};

it('tests put the stand-ins before every folder that may have an agent CLI', async () => {
  /** @type {Record<string, number>} */
  const found = {};
  const files = glob('**/__tests__/**/*.mjs', {
    cwd: root,
    exclude: ['**/node_modules/**'],
  });

  for await (const file of files) {
    const path = file.replaceAll('\\', '/');
    // This file writes the patterns down.
    if (path === 'src/__tests__/test-paths.test.mjs') {
      continue;
    }

    const text = await readFile(join(root, path), 'utf8');
    const count = text.split('\n').filter(findsTheMachines).length;
    if (count > 0) {
      found[path] = count;
    }
  }

  assert.deepEqual(
    found,
    ALLOWED,
    'build the PATH from SYSTEM_PATH of #test/constants.mjs, or list the file in ALLOWED if its PATH starts no program'
  );
});
