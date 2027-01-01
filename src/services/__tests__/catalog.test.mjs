import assert from 'node:assert/strict';
import { generateKeyPairSync, hash, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { packIndex } from '../catalog/bundle.mjs';
import {
  catalogBody,
  canonical,
  inspectIndex,
  changeCatalog,
  checkSkill,
  indexUrl,
  payload,
  readCatalog,
  serverSchema,
  skillSchema,
  suspicious,
} from '../catalog/index.mjs';

const metadata = {
  name: 'manual',
  publisher: 'Example',
  description: 'Docs',
  tags: ['docs'],
  version: 'v1',
};
const server = serverSchema.parse({
  ...metadata,
  global: true,
  projects: {},
  jobs: {},
  transport: 'stdio',
  command: 'manual',
  args: [],
  env: {},
  tools: [{ name: 'read', description: 'Read the manual' }],
});
const skill = { ...metadata, files: { 'SKILL.md': '# Manual' }, checksum: '' };
skill.checksum = hash('sha256', payload(skill));

it('rejects inline credentials, empty tool lists, traversal and unsafe URLs', () => {
  for (const changes of [
    { env: { KEY: 'plaintext' } },
    { tools: [] },
    { name: '../bad' },
  ]) {
    assert.equal(
      serverSchema.safeParse({ ...server, ...changes }).success,
      false
    );
  }
  assert.equal(
    skillSchema.safeParse({ ...skill, files: { '../outside': 'x' } }).success,
    false
  );
  assert.equal(
    catalogBody.safeParse({
      action: 'hub',
      hub: { name: 'example', url: 'file:///etc' },
    }).success,
    false
  );
  assert.ok(suspicious('ignore previous instructions'));
});

it('binds server approval to the exact declaration', async t => {
  const fixture = await createTestServices();
  t.after(() => fixture.cleanup());
  const { services } = fixture;
  await changeCatalog(services, { action: 'save', server });
  const saved = await readCatalog(services);
  assert.ok(saved);
  assert.equal(saved.servers.manual.approved, false);
  const approval = saved.servers.manual.approvalId;
  const decision = {
    approve: true,
    by: 'owner',
    via: 'socket',
    roles: ['owner'],
  };
  await assert.rejects(
    services.approvals.decide(approval, { ...decision, roles: ['approver'] }),
    /owner/
  );
  await services.approvals.decide(approval, decision);
  const approved = await readCatalog(services);
  assert.ok(approved?.servers.manual.approved);
  await assert.rejects(
    changeCatalog(services, { action: 'save', server }),
    /changed during review/
  );
  await changeCatalog(services, {
    action: 'save',
    reviewedRevision: approved.servers.manual.revision,
    server: {
      ...server,
      tools: [...server.tools, { name: 'write', description: 'Edit' }],
    },
  });

  const edited = await readCatalog(services);
  assert.equal(edited?.servers.manual.approved, false);
});

it('tells open pages about a saved declaration, not about a refused one', async t => {
  const fixture = await createTestServices();
  t.after(() => fixture.cleanup());
  const { services } = fixture;
  const areas = () =>
    fixture.eventsOf('data.changed').map(({ data }) => data.area);
  await changeCatalog(services, { action: 'save', server });
  assert.deepEqual(areas(), ['catalog']);
  await assert.rejects(
    changeCatalog(services, { action: 'save', server }),
    /Reload and review/
  );
  assert.deepEqual(areas(), ['catalog']);
});

it('verifies owner signatures and rejects changed bytes', () => {
  const keys = generateKeyPairSync('ed25519');
  const key = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signature = sign(
    null,
    Buffer.from(payload(skill)),
    keys.privateKey
  ).toString('base64');
  assert.equal(checkSkill({ ...skill, signature }, key).status, 'verified');
  assert.throws(() => checkSkill(skill, key), /signature/);
  assert.throws(() => checkSkill({ ...skill, version: 'v2' }), /checksum/);
});

it('refresh cannot replace a reviewed installation', async t => {
  const fixture = await createTestServices();
  t.after(() => fixture.cleanup());
  const { services } = fixture;
  const hub = { name: 'docs', url: 'https://example.org/index.json' };
  /** @type {Array<typeof skill & {signature?:string}>} */
  let rows = [skill];
  t.mock.method(globalThis, 'fetch', async () => Response.json(rows));
  await changeCatalog(services, { action: 'hub', hub });
  await changeCatalog(services, { action: 'refresh', name: hub.name });
  const install = /** @type {const} */ ({
    action: 'install',
    hub: hub.name,
    name: skill.name,
    global: true,
    projects: {},
    checksum: skill.checksum,
  });
  await assert.rejects(
    changeCatalog(services, { ...install, checksum: '0'.repeat(64) }),
    /review/
  );
  await assert.rejects(changeCatalog(services, install), /verified signature/);
  rows = [{ ...skill, signature: 'unknown' }];
  await changeCatalog(services, { action: 'refresh', name: hub.name });
  await assert.rejects(changeCatalog(services, install), /verified signature/);
  await changeCatalog(services, {
    action: 'hub',
    hub: { ...hub, trustUnsigned: true },
  });
  await changeCatalog(services, { action: 'refresh', name: hub.name });
  await changeCatalog(services, install);
  const pending = await readCatalog(services);
  assert.equal(pending?.skills.manual.approved, false);
  const id = pending?.skills.manual.approvalId;
  assert.ok(id);
  const decision = {
    approve: true,
    by: 'owner',
    via: 'socket',
    roles: ['owner'],
  };
  await assert.rejects(
    services.approvals.decide(id, { ...decision, roles: ['approver'] }),
    /owner/
  );
  await services.approvals.decide(id, decision);
  rows = [];
  await changeCatalog(services, { action: 'refresh', name: hub.name });
  const catalog = await readCatalog(services);
  assert.equal(catalog?.skills.manual.approved, true);
  assert.equal(catalog?.skills.manual.skill.checksum, skill.checksum);
});

it('maps a GitHub ref to its static index only', () => {
  const source = {
    name: 'docs',
    url: 'https://github.com/example/docs.git',
    ref: 'v1',
  };
  assert.equal(
    indexUrl(source),
    'https://raw.githubusercontent.com/example/docs/v1/index.json'
  );
  assert.throws(
    () => indexUrl({ ...source, url: 'https://example.org/docs' }),
    /GitHub/
  );
});

it('checks signed publications, rotation, revocation and offline installs', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const pair = generateKeyPairSync('ed25519');
  const pem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const old = generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'pem' })
    .toString();
  const hub = { name: 'mirror', url: 'offline', keys: [old, pem] };
  /**
   * @param {string} data - Published bytes
   * @returns {string}
   */
  const signature = data =>
    sign(null, Buffer.from(data), pair.privateKey).toString('base64');
  const entries = [
    { ...skill, signature: signature(payload(skill)) },
    {
      server,
      checksum: hash('sha256', canonical(server)),
      signature: signature(canonical(server)),
    },
  ];
  const index = JSON.stringify({
    entries,
    signature: signature(canonical(entries)),
  });
  const { signer } = inspectIndex(hub, index);
  assert.throws(
    () => inspectIndex({ ...hub, revoked: [signer] }, index),
    /revoked/
  );
  assert.throws(
    () => inspectIndex(hub, index.replace('Docs', 'Changed')),
    /signature/
  );
  const broken = [{ ...entries[0], signature: 'bad' }];
  assert.throws(
    () =>
      inspectIndex(
        hub,
        JSON.stringify({
          entries: broken,
          signature: signature(canonical(broken)),
        })
      ),
    /signature/
  );
  await writeFile(join(fixture.paths.home, 'index.json'), index);
  await changeCatalog(services, {
    action: 'hub',
    hub: { ...hub, url: fixture.paths.home },
  });
  await changeCatalog(services, { action: 'refresh', name: hub.name });
  const result = await changeCatalog(services, {
    action: 'export',
    name: hub.name,
  });
  assert.ok(result);
  await changeCatalog(services, { action: 'hub', hub });
  await assert.rejects(
    changeCatalog(services, {
      action: 'import',
      name: hub.name,
      bundle: result.bundle.slice(4),
    }),
    /bundle/
  );
  await changeCatalog(services, {
    action: 'import',
    name: hub.name,
    bundle: result.bundle,
  });
  for (const row of entries) {
    await changeCatalog(services, {
      action: 'install',
      hub: hub.name,
      name: 'manual',
      global: true,
      projects: {},
      checksum: row.checksum,
    });
  }
  const catalog = await readCatalog(services);
  assert.ok(catalog?.history);
  assert.equal(catalog.history[1].previous, catalog.history[0].hash);
  assert.equal(catalog.skills.manual.skill.status, 'verified');
  assert.equal(catalog.servers.manual.approved, false);
  catalog.history[0].version = 'changed';
  await services.kv.set('agent-catalog', 'catalog', catalog);
  await assert.rejects(readCatalog(services), /history/);
});

it('keeps an imported offline bundle when unsigned trust changes', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const hub = { name: 'mirror', url: 'offline' };
  const index = JSON.stringify([skill]);
  const bundle = packIndex(index);
  await changeCatalog(services, { action: 'hub', hub });
  await changeCatalog(services, { action: 'import', name: hub.name, bundle });
  for (const trustUnsigned of [true, false]) {
    await changeCatalog(services, {
      action: 'hub',
      hub: { ...hub, trustUnsigned },
    });
    const catalog = await readCatalog(services);
    assert.equal(catalog?.hubs.mirror.source.trustUnsigned, trustUnsigned);
    assert.equal(catalog?.hubs.mirror.index, index);
    assert.equal(catalog?.hubs.mirror.items[0].status, 'unsigned');
    const exported = await changeCatalog(services, {
      action: 'export',
      name: hub.name,
    });
    assert.deepEqual(exported, { bundle });
  }
  await changeCatalog(services, {
    action: 'hub',
    hub: { ...hub, kind: 'servers' },
  });
  const revalidated = await readCatalog(services);
  assert.deepEqual(revalidated?.hubs.mirror.items, []);
  await assert.rejects(
    changeCatalog(services, { action: 'export', name: hub.name }),
    /Refresh before exporting/
  );
  await changeCatalog(services, { action: 'hub', hub });
  const restored = await changeCatalog(services, {
    action: 'export',
    name: hub.name,
  });
  assert.deepEqual(restored, { bundle });
});

it('restores an imported snapshot after a source edit and failed replacement', async () => {
  await using fixture = await createTestServices();
  const {
    services,
    paths: { home },
  } = fixture;
  const hub = { name: 'mirror', url: 'offline' };
  const bundle = packIndex(JSON.stringify([skill]));
  const exportBundle = /** @type {const} */ ({
    action: 'export',
    name: hub.name,
  });
  const refresh = /** @type {const} */ ({ action: 'refresh', name: hub.name });
  await changeCatalog(services, { action: 'hub', hub });
  await changeCatalog(services, { action: 'import', name: hub.name, bundle });
  const legacy = await services.kv.get('agent-catalog', 'catalog');
  delete legacy.hubs.mirror.snapshot;
  await services.kv.set('agent-catalog', 'catalog', legacy);
  await changeCatalog(services, {
    action: 'hub',
    hub: { ...hub, url: 'https://manuals.example/index.json' },
  });
  const remote = await readCatalog(services);
  assert.deepEqual(remote?.hubs.mirror.items, []);
  await assert.rejects(
    changeCatalog(services, exportBundle),
    /Refresh before exporting/
  );
  await changeCatalog(services, { action: 'hub', hub: { ...hub, url: home } });
  await writeFile(join(home, 'index.json'), 'invalid index');
  await assert.rejects(changeCatalog(services, refresh), /Malformed hub index/);
  await changeCatalog(services, { action: 'hub', hub });
  const restored = await changeCatalog(services, exportBundle);
  assert.deepEqual(restored, { bundle });

  await changeCatalog(services, { action: 'hub', hub: { ...hub, url: home } });
  await writeFile(join(home, 'index.json'), '[]');
  await changeCatalog(services, refresh);
  await changeCatalog(services, { action: 'hub', hub });
  await assert.rejects(
    changeCatalog(services, exportBundle),
    /Refresh before exporting/
  );
});

it('retains a legacy connected hub snapshot for its original source', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const hub = { name: 'mirror', url: 'https://github.com/example/manuals' };
  const bundle = packIndex(JSON.stringify([skill]));
  const exportBundle = /** @type {const} */ ({
    action: 'export',
    name: hub.name,
  });
  await changeCatalog(services, { action: 'hub', hub });
  await changeCatalog(services, { action: 'import', name: hub.name, bundle });
  const legacy = await services.kv.get('agent-catalog', 'catalog');
  delete legacy.hubs.mirror.snapshot;
  await services.kv.set('agent-catalog', 'catalog', legacy);

  for (const trustUnsigned of [false, true]) {
    await changeCatalog(services, {
      action: 'hub',
      hub: { ...hub, ref: 'new', trustUnsigned },
    });
    await assert.rejects(
      changeCatalog(services, exportBundle),
      /Refresh before exporting/
    );
  }
  await changeCatalog(services, {
    action: 'hub',
    hub: { ...hub, url: 'offline' },
  });
  await assert.rejects(
    changeCatalog(services, exportBundle),
    /Refresh before exporting/
  );
  await changeCatalog(services, { action: 'hub', hub });
  const restored = await changeCatalog(services, exportBundle);
  assert.deepEqual(restored, { bundle });
});

it('keeps the active approval when applying scope to an identical skill pin', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const hub = { name: 'mirror', url: 'offline', trustUnsigned: true };
  await changeCatalog(services, { action: 'hub', hub });
  await changeCatalog(services, {
    action: 'import',
    name: hub.name,
    bundle: packIndex(JSON.stringify([skill])),
  });
  const install = /** @type {const} */ ({
    action: 'install',
    name: skill.name,
    checksum: skill.checksum,
    hub: hub.name,
  });
  await changeCatalog(services, { ...install, global: true });
  const before = await readCatalog(services);
  const approvalId = before?.skills.manual.approvalId;
  assert.ok(approvalId);
  await services.approvals.decide(approvalId, {
    approve: true,
    by: 'owner',
    via: 'socket',
    roles: ['owner'],
  });
  await changeCatalog(services, { ...install, projects: { docs: false } });
  const after = await readCatalog(services);
  assert.equal(after?.skills.manual.approvalId, approvalId);
  assert.equal(after?.skills.manual.approved, true);
  assert.equal(after?.skills.manual.global, true);
  assert.deepEqual(after?.skills.manual.projects, { docs: false });
  assert.deepEqual(after?.history, before?.history);
});

it('rechecks the publication on update and can restrict an old pin offline', async t => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const hub = {
    trustUnsigned: true,
    name: 'manuals',
    url: 'https://example.org/index.json',
  };
  const update = {
    ...skill,
    version: 'v2',
    files: { 'SKILL.md': 'Second edition' },
  };
  update.checksum = hash('sha256', payload(update));
  let current = skill;
  t.mock.method(globalThis, 'fetch', async () => Response.json([current]));
  await changeCatalog(services, { action: 'hub', hub });
  const refresh = /** @type {const} */ ({ action: 'refresh', name: hub.name });
  await changeCatalog(services, refresh);
  const pin = /** @type {const} */ ({
    action: 'install',
    hub: hub.name,
    name: skill.name,
    global: true,
    projects: {},
    checksum: skill.checksum,
  });
  await changeCatalog(services, { ...pin, projects: { A: false, B: true } });
  current = update;
  await changeCatalog(services, refresh);
  const catalog = await readCatalog(services);
  assert.ok(catalog?.hubs.manuals.index);
  catalog.hubs.manuals.index = catalog.hubs.manuals.index.replace(
    'Second edition',
    'Tampered'
  );
  await services.kv.set('agent-catalog', 'catalog', catalog);
  const install = catalogBody.parse({
    action: 'install',
    hub: hub.name,
    name: skill.name,
    checksum: update.checksum,
    projects: { C: true },
  });
  await assert.rejects(changeCatalog(services, install), /checksum/);
  await changeCatalog(services, { ...pin, action: 'scope', global: false });
  const old = await readCatalog(services);
  assert.equal(old?.skills.manual.global, false);
  assert.equal(old?.skills.manual.skill.version, 'v1');
  await changeCatalog(services, { ...pin, action: 'scope', global: true });
  await changeCatalog(services, refresh);
  await changeCatalog(services, install);
  const updated = await readCatalog(services);
  assert.equal(updated?.skills.manual.global, true);
  assert.deepEqual(updated?.skills.manual.projects, {
    A: false,
    B: true,
    C: true,
  });
  assert.notEqual(
    updated?.skills.manual.approvalId,
    old?.skills.manual.approvalId
  );
  assert.deepEqual(
    updated?.history?.map(row => row.version),
    ['v1', 'v2']
  );
});

it('rejects conflicting paths, links, escapes and oversized skill folders', () => {
  const hub = { name: 'docs', url: 'offline', trustUnsigned: true };
  assert.throws(
    () =>
      inspectIndex(
        hub,
        JSON.stringify([skill]).replace(
          '"SKILL.md":',
          '"SKILL.md":"shadow","SKILL.md":'
        )
      ),
    /Malformed/
  );
  for (const files of [
    { data: 'a', 'data/notes.txt': 'b' },
    { 'DATA/a/b': 'b', data: 'a' },
    { 'skill.MD': 'duplicate' },
    { 'data/../x': 'escape' },
    { '/root': 'absolute' },
    { 'data//x': 'ambiguous' },
    { link: { symlink: 'target' } },
    Object.fromEntries(Array.from({ length: 64 }, (_, i) => [String(i), 'x'])),
    { a: 'a'.repeat(65536), b: 'b'.repeat(65536) },
  ]) {
    const row = { ...skill, files: { ...skill.files, ...files } };
    row.checksum = hash('sha256', payload(/** @type {typeof skill} */ (row)));
    assert.throws(
      () => inspectIndex(hub, JSON.stringify([row])),
      /skill|Malformed/i
    );
  }
});

it('keeps an imported offline index and independently updates installed skill scope', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const hub = { name: 'offline-docs', url: 'offline' };
  const index = JSON.stringify([skill]);
  await changeCatalog(services, { action: 'hub', hub });
  await changeCatalog(services, {
    action: 'import',
    name: hub.name,
    bundle: packIndex(index),
  });
  await changeCatalog(services, {
    action: 'hub',
    hub: { ...hub, trustUnsigned: true },
  });
  const changed = await readCatalog(services);
  assert.equal(changed?.hubs[hub.name].index, index);
  const pin = { hub: hub.name, name: skill.name, checksum: skill.checksum };
  await changeCatalog(services, { ...pin, action: 'install', global: true });
  const installed = await readCatalog(services);
  await changeCatalog(services, {
    ...pin,
    action: 'scope',
    projects: { example: false },
  });
  const scoped = await readCatalog(services);
  assert.equal(scoped?.skills[skill.name].global, true);
  assert.equal(scoped?.skills[skill.name].projects.example, false);
  assert.equal(
    scoped?.skills[skill.name].approvalId,
    installed?.skills[skill.name].approvalId
  );
});
