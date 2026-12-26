import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { generateSshKey, keyTools } from '../../keys.mjs';
import { control } from '../control.mjs';
import { lab, submitAll } from './queue-lab.mjs';

it("refuses a candidate without the project's signature before its checks", async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    requireSignature: true,
    checks: [['npm', 'test']],
    queueFixOnFailure: true,
  });
  const { ctx, hooks, drain, run } = repo;
  /** @param {string} name - Whose key
   * @returns {Promise<{ publicKey: string; signing: string[][]; }>} Git settings that sign with it */
  const signer = async name => {
    const pair = await generateSshKey(keyTools(), name);
    const file = join(t.paths.home, name);
    await writeFile(file, pair.privateKey, { mode: 0o600 });
    return {
      publicKey: pair.publicKey,
      signing: [
        ['gpg.format', 'ssh'],
        ['user.signingkey', file],
        ['commit.gpgsign', 'true'],
      ],
    };
  };
  const project = await signer('project');
  const satellite = await signer('satellite');
  t.services.nodes.get = async () => /** @type {any} */ ({ name: 'build-2' });
  let checked = 0;
  hooks.check = async () => {
    checked++;
    return 'ok';
  };
  const { a: id } = await submitAll(repo, ['a']);
  await t.services.settings.update('executor', {
    signing: { publicKey: null },
  });
  const keyless = await drain(id);
  assert.match(String(keyless.entry.reason), /has no signing key/);
  assert.equal(keyless.entry.fix, undefined, 'a fix cannot add the key');
  await control(ctx, { action: 'retry', id }, 'owner', true);
  await t.services.settings.update('executor', {
    signing: { publicKey: project.publicKey },
  });
  for (const { signing } of [{ signing: undefined }, satellite]) {
    hooks.signing = signing;
    const { entry } = await drain(id);
    assert.equal(entry.needsPerson, true);
    assert.equal(entry.fix, undefined);
    assert.equal(entry.state, 'failed');
    assert.match(
      String(entry.reason),
      /The commit made on build-2 does not have the signature of the project's key/
    );
    await control(ctx, { action: 'retry', id }, 'owner', true);
  }
  assert.equal(checked, 0);
  hooks.signing = project.signing;
  const { entry } = await drain(id);
  assert.equal(entry.state, 'landed', entry.reason);
  const integration = await t.services.jobs.get(String(entry.integration));
  assert.equal(integration.metadata.requireSignature, true);
  const main = await run('rev-parse', 'main');
  assert.equal(main, entry.checkedHead, 'what was tested lands');
});
