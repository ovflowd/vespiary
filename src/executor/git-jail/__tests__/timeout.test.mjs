import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { leadGroups } from '#core/process-group.mjs';
import { runCommand } from '#core/process.mjs';
import { waitUntil } from '#test/wait.mjs';

import { jailHome, runInside } from '../../__tests__/fixtures/jail-home.mjs';
import { pinnedEnv } from '../../workspace-context.mjs';
import { jailed } from '../index.mjs';

/**
 * @param {string} marker - An argument only this test's processes have
 * @returns {Promise<string[]>} The command lines that still name it, bubblewrap
 * and what it started included
 */
const running = async marker => {
  const ids = await readdir('/proc');
  const lines = await Promise.all(
    ids
      .filter(id => /^\d+$/.test(id))
      .map(id => readFile(`/proc/${id}/cmdline`, 'utf8').catch(() => ''))
  );

  return lines.filter(line => line.includes(marker));
};

/**
 * @param {string} marker - See `running`
 * @returns {Promise<void>} Settles once no marked process is left.
 */
const allGone = marker =>
  waitUntil(
    async () => {
      const left = await running(marker);
      return left.length === 0;
    },
    { what: 'the jailed processes to end', timeoutMs: 5000 }
  );

describe('the time limit of a command in the Git jail', () => {
  it('ends all of it, whether the jail or the daemon notices', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    leadGroups();
    const mine = await h.prepare('j_mine');
    const nap = `sleep 61.${process.pid}`;
    const script = `trap '' TERM; ${nap} & wait`;

    const inside = await runInside(h.deps, mine, script, 1000);
    assert.equal(inside.errorCode, 'ETIMEDOUT', JSON.stringify(inside));
    assert.equal(inside.error, 'timed out after 1000 ms');
    await allGone(`61.${process.pid}`);

    // The daemon's limit on bubblewrap itself, which normally comes later.
    const jail = await jailed(['-c', `alias.inside=!${script}`, 'inside'], {
      cwd: mine.root,
      env: pinnedEnv(mine, h.deps.env),
      timeoutMs: 60_000,
    });
    assert.ok(jail);
    const outside = await runCommand(jail.command, jail.args, {
      cwd: jail.cwd,
      env: jail.env,
      timeoutMs: 1000,
    });
    await jail.close();
    assert.equal(outside.errorCode, 'ETIMEDOUT', JSON.stringify(outside));
    await allGone(`61.${process.pid}`);
  });
});
