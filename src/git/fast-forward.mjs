import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { git, gitTry } from '#executor/git.mjs';

/** @import {GitOptions} from '#executor/types.d.ts' */

/**
 * Rejects unsigned commits and incomplete revision listings.
 * @param {GitOptions & {cwd:string}} options - Private repo
 * @param {string} range - Entire incoming range
 * @param {string|null|undefined} publicKey - SSH signer
 */
const verifyRange = async (options, range, publicKey) => {
  const config = [];
  if (publicKey?.startsWith('ssh-')) {
    const file = join(options.cwd, 'allowed');
    await writeFile(file, `vespiary ${publicKey}\n`);
    config.push('-c', `gpg.ssh.allowedSignersFile=${file}`);
  }
  const commits = await git(['rev-list', range], options);
  const count = await git(['rev-list', '--count', range], options);
  if (Number(count) !== commits.trim().split('\n').length) {
    throw conflict('Incomplete revision list');
  }
  for (const sha of commits.trim().split('\n')) {
    const valid = await gitTry([...config, 'verify-commit', sha], options);
    if (valid === null) {
      throw conflict(`Unsigned or unverifiable commit ${sha}`);
    }
  }
};

/**
 * Fetches two exact refs into a fresh private repository. The pre-push hook
 * also rejects deletion or movement between fetch and receive-pack.
 * @param {GitOptions & {cwd:string}} options - Private directory and transport
 * @param {{source:string,base:string,branch:string,head:string,expected:string,method?:string,reviewed?:string,verify:boolean,publicKey?:string|null}} target - Approved refs
 * @param {()=>Promise<void>} authorize - Last check before push
 * @returns {Promise<string|null>} Old base or null for a divergent branch
 */
export const fastForward = async (
  options,
  { source, base, branch, head, expected, verify, publicKey, method, reviewed },
  authorize
) => {
  if (!/^[a-f0-9]{40}$/.test(head)) {
    throw conflict('Invalid commit');
  }
  const ref = `refs/heads/${base}`;
  const topic = `refs/heads/${branch}`;
  await git(['init', '--bare', '--quiet'], options);
  await git(['check-ref-format', ref], options);
  await git(['check-ref-format', topic], options);
  await git(
    [
      'fetch',
      '--no-tags',
      source,
      `${ref}:refs/heads/base`,
      `${topic}:refs/heads/topic`,
    ],
    options
  );
  const old = await git(['rev-parse', 'refs/heads/base'], options);
  const pushed = await git(['rev-parse', 'refs/heads/topic'], options);
  if (old.trim() !== expected) {
    return null;
  }
  await checkParents(options, { expected, head, method, reviewed });
  if (pushed.trim() !== head || old.trim() === head) {
    throw conflict('Job head changed or already landed');
  }
  if (verify) {
    await verifyRange(options, `${old.trim()}..${head}`, publicKey);
  }
  await writeFile(
    join(options.cwd, 'pre-push'),
    `#!/bin/sh
read -r local_ref local_sha remote_ref remote_sha &&
[ "$remote_sha" = "${old.trim()}" ] && [ "$local_sha" = "${head}" ]
`,
    { mode: 0o700 }
  );
  await authorize();
  await git(
    [
      '-c',
      `core.hooksPath=${options.cwd}`,
      'push',
      '--no-follow-tags',
      source,
      `${head}:${ref}`,
    ],
    options
  );
  return old.trim();
};

/** @param {GitOptions} options - Private repository
 * @param {{expected:string,head:string,method?:string,reviewed?:string}} target - Approved history */
async function checkParents(options, { expected, head, method, reviewed }) {
  const parents = await git(['show', '-s', '--format=%P', head], options);
  if (method === 'rebase') {
    const mergeBase = await git(['merge-base', expected, head], options);
    const merges = await git(
      ['rev-list', '--merges', `${expected}..${head}`],
      options
    );
    if (mergeBase.trim() !== expected || merges.trim()) {
      throw conflict('Expected a linear range on the tested base');
    }
  } else if (method === 'keep') {
    if (parents.trim() !== `${expected} ${reviewed}`) {
      throw conflict('Expected the tested base and reviewed head as parents');
    }
  } else if (parents.trim() !== expected) {
    throw conflict('Expected exactly one commit on the tested base');
  }
}
