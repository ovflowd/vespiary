import assert from 'node:assert/strict';
import { generateKeyPairSync, hash, sign } from 'node:crypto';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import {
  catalogBody,
  changeCatalog,
  checkSkill,
  indexUrl,
  payload,
  readCatalog,
  serverSchema,
  skillSchema,
  suspicious,
} from '../catalog.mjs';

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
  const decision = { approve: true, by: 'owner', via: 'cli', roles: ['owner'] };
  await assert.rejects(
    services.approvals.decide(approval, { ...decision, roles: ['approver'] }),
    /owner/
  );
  await services.approvals.decide(approval, decision);
  const approved = await readCatalog(services);
  assert.ok(approved?.servers.manual.approved);
  await changeCatalog(services, {
    action: 'save',
    server: {
      ...server,
      tools: [...server.tools, { name: 'write', description: 'Edit' }],
    },
  });

  const edited = await readCatalog(services);
  assert.equal(edited?.servers.manual.approved, false);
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
  await changeCatalog(services, install);
  rows = [];
  await changeCatalog(services, { action: 'refresh', name: hub.name });
  const catalog = await readCatalog(services);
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
