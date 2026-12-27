import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { writeBootstrapConfig } from '#config/bootstrap.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { checkProjectFolder } from '../project-folders.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Register a local folder through REST.
 * @param {TestDaemon} d - Daemon
 * @param {string} name - Project
 * @param {string} source - Local path
 * @param {number} status - Expected response
 * @returns {Promise<any>} The response body
 */
async function add(d, name, source, status = 201) {
  const response = await d.adminFetch('/api/v1/projects', {
    method: 'POST',
    body: { name, sourceKind: 'path', source },
  });
  return expectJson(response, status);
}

it('protects data and separate config folders in both directions through links', async () => {
  await using root = await tempDirectory('folders-');
  const config = join(root.path, 'config');
  await mkdir(config);
  // The daemon won't read the short socket path from its usual config.
  const file = join(config, 'config.yaml');
  await writeBootstrapConfig(file, { socket: socketPath(root.path, 's') });
  await using d = await startTestDaemon({
    env: { VESPIARY_CONFIG: file },
  });
  for (const own of [d.home, config]) {
    const child = join(own, 'child');
    await mkdir(child);
    for (const source of [own, dirname(own), child]) {
      await using links = await tempDirectory('links-');
      const alias = join(links.path, 'alias');
      await symlink(source, alias, 'junction');
      for (const path of [source, alias]) {
        const refused = await add(d, 'bad', path, 400);
        assert.match(refused.error.message, /Vespiary's data or config folder/);
      }
    }
  }
  const projects = await d.services.projects.list();
  assert.deepEqual(projects, []);
  const sibling = join(root.path, 'config-backup');
  await mkdir(sibling);
  await add(d, 'safe', sibling);
  const changed = await d.adminFetch('/api/v1/projects/safe', {
    method: 'PATCH',
    body: { source: d.home },
  });
  await expectJson(changed, 400);
});

it('allows equal, nested and enclosing projects and warns only on creation', async () => {
  await using root = await tempDirectory('folders-');
  await using d = await startTestDaemon();
  const site = join(root.path, 'site');
  const alias = join(root.path, 'alias');
  const sibling = join(root.path, 'site-old');
  await mkdir(join(site, 'docs'), { recursive: true });
  await mkdir(sibling);
  await symlink(site, alias, 'junction');
  const first = await add(d, 'original', alias);
  assert.equal(first.warning, undefined);
  const separate = await add(d, 'separate', sibling);
  assert.equal(separate.warning, undefined);
  for (const [name, path] of [
    ['same', site],
    ['nested', join(alias, 'docs')],
    ['outer', root.path],
  ]) {
    const added = await add(d, name, path);
    assert.match(added.warning, /original/);
    assert.match(added.warning, /limited to one project/);
    const response = await d.adminFetch(`/api/v1/projects/${name}`);
    const saved = await expectJson(response, 200);
    assert.equal(saved.warning, undefined);
  }
});

it('checks existing links even when the final folder is on another node', async () => {
  await using root = await tempDirectory('folders-');
  await using d = await startTestDaemon();
  const config = {
    ...d.daemon.ctx.config,
    cluster: {
      ...d.daemon.ctx.config.cluster,
      mode: /** @type {const} */ ('member'),
    },
  };
  const link = join(root.path, 'link');
  await symlink(d.home, link, 'junction');
  await assert.rejects(
    checkProjectFolder(config, join(link, 'missing')),
    /Vespiary's data or config folder/
  );
  const remote = join(root.path, 'remote');
  const resolved = await checkProjectFolder(config, remote);
  assert.equal(resolved, remote);
});

it('reads `..` after a link both ways', async () => {
  await using root = await tempDirectory('folders-');
  await using d = await startTestDaemon();
  const deep = join(root.path, 'elsewhere', 'deep');
  await mkdir(deep, { recursive: true });
  await symlink(deep, join(d.home, 'out'), 'junction');
  // The system follows the link first; a joined path drops it with the `..`.
  const source = `${d.home}/out/..`;
  const refused = await add(d, 'dots', source, 400);
  assert.match(refused.error.message, /Vespiary's data or config folder/);
});

it('lets a project keep a folder it already has', async () => {
  await using d = await startTestDaemon();
  await d.services.projects.create({
    name: 'old',
    sourceKind: 'path',
    source: d.home,
  });
  const response = await d.adminFetch('/api/v1/projects/old', {
    method: 'PATCH',
    body: { source: d.home, labels: ['kept'] },
  });
  const saved = await expectJson(response, 200);
  assert.deepEqual(saved.labels, ['kept']);
});

it('refuses a seeded folder of its own when the daemon starts', async () => {
  await using home = await tempDirectory('folders-');
  const project = { name: 'own', sourceKind: 'path', source: home.path };
  await assert.rejects(
    startTestDaemon({
      env: { VESPIARY_CONFIG: join(home.path, 'config.yaml') },
      seed: { settings: {}, projects: [project], people: [], accounts: [] },
    }),
    /Vespiary's data or config folder/
  );
});
