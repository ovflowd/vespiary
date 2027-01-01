import assert from 'node:assert/strict';
import {
  mkdtempDisposable,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { writeAgentUnits } from '../service-units.mjs';
import { renderAgentUnits } from '../systemd.mjs';

const NAME = 'vespiary.slice';
const units = renderAgentUnits({
  home: '/var/lib/vespiary',
  user: 'vespiary',
  group: 'vespiary',
  userHome: '/var/lib/vespiary',
  port: 7700,
});
const ours = units[NAME] ?? '';
const LIMITED = '[Slice]\nMemoryMax=20G\n';

/**
 * Installs the units in a folder and says what became of the slice.
 *
 * @param {string} dir - The folder
 * @returns {Promise<{ text: string, hints: string[] }>} The slice and the hints
 */
const install = async dir => {
  const hints = await writeAgentUnits(dir, units);
  const text = await readFile(join(dir, NAME), 'utf8');
  const socket = await readFile(join(dir, 'vespiary-agent.socket'), 'utf8');
  assert.equal(socket, units['vespiary-agent.socket'], 'the others are ours');

  return { text, hints };
};

it('writes the slice of all jobs, and leaves it alone the next time', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-slice-'));
  for (const _ of ['none', 'ours']) {
    const { text, hints } = await install(dir.path);
    assert.equal(text, ours);
    assert.deepEqual(hints, []);
  }
});

it('keeps a slice the admin wrote and says which line is missing', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-slice-'));
  const path = join(dir.path, NAME);
  await writeFile(path, LIMITED);
  const first = await install(dir.path);
  assert.equal(first.text, LIMITED);
  assert.deepEqual(first.hints, [
    `kept your ${path}. For jobs to give way to other programs, add this line below [Slice]: CPUWeight=10`,
  ]);

  const weighted = `${LIMITED}CPUWeight=50\n`;
  await writeFile(path, weighted);
  const second = await install(dir.path);
  assert.equal(second.text, weighted);
  assert.deepEqual(second.hints, []);
});

it('keeps a link in place of the slice, also one that leads nowhere', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-slice-'));
  const path = join(dir.path, NAME);
  const target = join(dir.path, 'elsewhere');
  await symlink(target, path);
  const dangling = await writeAgentUnits(dir.path, units);
  assert.equal(dangling.length, 1);
  await assert.rejects(readFile(target), { code: 'ENOENT' });

  await writeFile(target, LIMITED);
  const { text, hints } = await install(dir.path);
  assert.equal(text, LIMITED);
  assert.equal(hints.length, 1);
  const link = await readlink(path);
  assert.equal(link, target);
});
