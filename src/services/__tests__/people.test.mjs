import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`people service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('concurrent identity changes to one person all survive', async () => {
      const bo = await t.services.people.create({ name: 'Bo' });
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          t.services.people.link(bo.id, 'telegram', `t${index}`)
        )
      );
      const person = await t.services.people.get(bo.id);
      assert.equal(person.identities.telegram?.length, 10);
    });

    it('lets only one of two concurrent creates claim a name', async () => {
      const results = await Promise.allSettled([
        t.services.people.create({ name: 'Dee' }),
        t.services.people.create({ name: 'dee' }),
        t.services.people.create({ name: 'Eve', aliases: ['DEE'] }),
      ]);
      const created = results.filter(entry => entry.status === 'fulfilled');
      assert.equal(created.length, 1);
    });

    it('stores aliases, a description and permissions of their own', async () => {
      await createProject(t.services, 'web');
      const bo = await t.services.people.create({
        name: 'Bo',
        aliases: ['Bobby', 'B', 'Bobby'],
        description: 'Designer; may ask about the web app only.',
        permissions: { actions: ['ask', 'request'], projects: ['web'] },
      });
      assert.deepEqual(bo.aliases, ['Bobby', 'B']);
      assert.equal(bo.description, 'Designer; may ask about the web app only.');
      assert.deepEqual(bo.permissions, {
        actions: ['ask', 'request'],
        projects: ['web'],
        chats: ['dm', 'group'],
        channels: null,
      });
      const byAlias = await t.services.people.get('bobby');
      assert.equal(byAlias.id, bo.id);
      const cleared = await t.services.people.update('B', {
        permissions: null,
      });
      assert.equal(cleared.permissions, null);
      assert.equal(cleared.description, bo.description);
    });

    it('ends open link codes when an owner is demoted or removed', async () => {
      const { people } = t.services;
      await people.create({ name: 'Olga', roles: ['owner'] });
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      const bo = await people.create({ name: 'Bo', roles: ['owner'] });
      const mo = await people.create({ name: 'Mo' });
      const kept = await people.createLinkCode('Olga');

      await people.remove(mo.id);
      await people.update(bo.id, { description: 'still an owner' });
      const linked = await people.redeemLinkCode(kept.code, 'telegram', '1');
      assert.equal(linked?.name, 'Olga');

      const demoted = await people.createLinkCode('Olga');
      await people.update(ana.id, { roles: ['member'] });
      const late = await people.redeemLinkCode(demoted.code, 'telegram', '2');
      assert.equal(late, null);

      const removed = await people.createLinkCode('Olga');
      await people.remove(bo.id);
      const gone = await people.redeemLinkCode(removed.code, 'telegram', '3');
      assert.equal(gone, null);
    });

    it('ends a link code shown in a group, however it is written', async () => {
      const { people } = t.services;
      await people.create({ name: 'Olga', roles: ['owner'] });
      /** @type {((code: string) => string)[]} */
      const shapes = [
        code => `${code.slice(0, 4)}-${code.slice(4)}`,
        code => `it is ${code.slice(0, 4)} ${code.slice(4).toLowerCase()}`,
        code => `${code.slice(0, 3)}\u200b${code.slice(3)}`,
        code => `/link${code}`,
        code => [...code].join('.'),
      ];
      for (const [index, shape] of shapes.entries()) {
        const { code } = await people.createLinkCode('Olga');
        const ended = await people.discardLinkCode(shape(code));
        assert.equal(ended, 1, shape(code));
        const linked = await people.redeemLinkCode(
          code,
          'telegram',
          String(index + 1)
        );
        assert.equal(linked, null);
      }

      const { code } = await people.createLinkCode('Olga');
      const ended = await people.discardLinkCode('lunch at noon, anybody?');
      assert.equal(ended, 0);
      const linked = await people.redeemLinkCode(code, 'telegram', '99');
      assert.equal(linked?.name, 'Olga');
    });

    it('redeems codes while an owner is demoted', async () => {
      const { people } = t.services;
      await people.create({ name: 'Olga', roles: ['owner'] });

      for (let round = 0; round < 10; round++) {
        const name = `Ana ${round}`;
        await people.create({ name, roles: ['owner'] });
        const { code } = await people.createLinkCode('Olga');

        // Either order will do; neither may wait for the other for good.
        await Promise.all([
          people.redeemLinkCode(code, 'telegram', String(100 + round)),
          people.update(name, { roles: ['member'] }),
        ]);
      }
    });

    it('ends the API tokens of whoever stops being an owner, for good', async () => {
      const { people, tokens } = t.services;
      /** @type {string[]} */
      const ended = [];
      t.events.onRevocation(key => ended.push(key));
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      const first = await tokens.create({
        label: 'first',
        role: 'admin',
        ownerId: ana.id,
      });

      await assert.rejects(people.update(ana.id, { roles: ['member'] }), {
        code: 'E_CONFLICT',
        message: /last owner/,
      });
      await assert.rejects(people.remove(ana.id), { code: 'E_CONFLICT' });
      await people.create({ name: 'Bo', roles: ['owner'] });
      await people.update(ana.id, {
        name: 'Anna',
        roles: ['approver', 'owner'],
      });
      const kept = await tokens.verify(first.token);
      assert.equal(kept?.id, first.id);
      assert.deepEqual(ended, []);

      await people.update(ana.id, { roles: ['approver'] });
      await people.update(ana.id, { roles: ['owner'] });
      const revived = await tokens.verify(first.token);
      assert.equal(revived, null);

      await tokens.create({ label: 'second', role: 'agent', ownerId: ana.id });
      await tokens.create({ label: 'third', role: 'agent', ownerId: ana.id });
      const removed = await people.remove(ana.id);
      assert.equal(removed.tokens, 2);
    });

    it('ends no token when the change is rolled back after them', async () => {
      const { people, tokens } = t.services;
      /** @type {string[]} */
      const ended = [];
      t.events.onRevocation(key => ended.push(key));
      await people.create({ name: 'Bo', roles: ['owner'] });
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      const input = { role: /** @type {const} */ ('admin'), ownerId: ana.id };
      const first = await tokens.create({ ...input, label: 'first' });
      const second = await tokens.create({ ...input, label: 'second' });
      const { run } = t.store;
      /** @type {string[]} */
      const statements = [];
      // The second audit row is the last statement: all else has run by then.
      t.store.run = async (sql, params) => {
        statements.push(sql.split(' ').slice(0, 3).join(' '));

        if (statements.slice(-2).every(text => text === 'INSERT INTO audit')) {
          throw new Error('disk full');
        }

        return run.call(t.store, sql, params);
      };
      await assert.rejects(people.remove(ana.id), /disk full/);
      t.store.run = run;

      // In this order, or postgres can deadlock with a decision on a job.
      assert.deepEqual(statements.slice(-5), [
        'DELETE FROM people',
        'UPDATE api_tokens SET',
        'UPDATE api_tokens SET',
        'INSERT INTO audit',
        'INSERT INTO audit',
      ]);
      const still = await people.get(ana.id);
      assert.deepEqual(still.roles, ['owner']);

      for (const { id, token } of [first, second]) {
        const kept = await tokens.verify(token);
        assert.equal(kept?.id, id);
      }

      assert.deepEqual(ended, []);
      const audit = await t.services.audit.list({ action: 'token.revoke' });
      assert.deepEqual(audit, []);
    });
  });
}

describe('trusted people', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  beforeEach(async () => {
    t = await createTestServices();
    await createProject(t.services, 'web');
    await createProject(t.services, 'api');
  });
  afterEach(() => t.cleanup());

  it('keeps every name and alias pointing at one person', async () => {
    await t.services.people.create({ name: 'Alice', aliases: ['Al'] });
    await assert.rejects(
      t.services.people.create({ name: 'Bob', aliases: ['al'] }),
      { code: 'E_CONFLICT', message: /Al already names Alice/ }
    );
    await assert.rejects(t.services.people.create({ name: 'alice' }), {
      code: 'E_CONFLICT',
    });
    const bob = await t.services.people.create({ name: 'Bob' });
    await assert.rejects(t.services.people.update(bob.id, { name: 'AL' }), {
      code: 'E_CONFLICT',
    });
    await assert.rejects(
      t.services.people.update(bob.id, { aliases: ['Rob', 'rob'] }),
      { code: 'E_INVALID' }
    );
    await assert.rejects(
      t.services.people.update(bob.id, { aliases: ['Bob'] }),
      { code: 'E_INVALID' }
    );
    await assert.rejects(t.services.people.get('Nobody'), {
      code: 'E_NOT_FOUND',
    });
  });

  it('refuses permissions naming an unknown project', async () => {
    await assert.rejects(
      t.services.people.create({
        name: 'Cy',
        permissions: { actions: ['request'], projects: ['typo'] },
      }),
      { code: 'E_INVALID', message: /unknown project typo/ }
    );
  });

  it('authorizes actions by permission and project on the server', async () => {
    const asker = await t.services.people.create({
      name: 'Asker',
      roles: ['member'],
      permissions: { actions: ['ask'] },
    });
    const webOnly = await t.services.people.create({
      name: 'Webby',
      roles: ['member'],
      permissions: { actions: ['ask', 'request'], projects: ['web'] },
    });
    await assert.rejects(
      t.services.people.authorize(asker.id, 'request', { project: 'web' }),
      { code: 'E_FORBIDDEN', message: /Asker may not request in web/ }
    );
    const allowed = await t.services.people.authorize(webOnly.id, 'request', {
      project: 'web',
    });
    assert.equal(allowed.id, webOnly.id);
    await assert.rejects(
      t.services.people.authorize(webOnly.id, 'request', { project: 'api' }),
      { code: 'E_FORBIDDEN' }
    );
    await assert.rejects(
      t.services.people.authorize(webOnly.id, 'request', { project: 'nope' }),
      { code: 'E_NOT_FOUND' }
    );
    const member = await t.services.people.create({ name: 'Mo' });
    const any = await t.services.people.authorize(member.id, 'request');
    assert.equal(any.id, member.id);
  });

  it('stores WhatsApp numbers as the digits WhatsApp reports', async () => {
    const pat = await t.services.people.create({
      name: 'Pat',
      identities: { whatsapp: ['+49 151 1234-567'], telegram: ['+12'] },
    });
    assert.deepEqual(pat.identities, {
      whatsapp: ['491511234567'],
      telegram: ['+12'],
    });
    const linked = await t.services.people.link(pat.id, 'whatsapp', '+351 9');
    assert.deepEqual(linked.identities.whatsapp, ['491511234567', '3519']);
    const found = await t.services.people.findByIdentity('whatsapp', '3519');
    assert.equal(found?.id, pat.id);
    const unlinked = await t.services.people.unlink(
      pat.id,
      'whatsapp',
      '+351 9'
    );
    assert.deepEqual(unlinked.identities.whatsapp, ['491511234567']);
  });

  it('compares WhatsApp numbers stored before normalization normalized', async () => {
    const al = await t.services.people.create({ name: 'Al' });
    const bo = await t.services.people.create({ name: 'Bo' });
    await t.store.run('UPDATE people SET identities = ? WHERE id = ?', [
      JSON.stringify({ whatsapp: ['+49 151 1234'] }),
      al.id,
    ]);
    await assert.rejects(
      t.services.people.link(bo.id, 'whatsapp', '491511234'),
      { code: 'E_CONFLICT', message: /already belongs to Al/ }
    );
    await assert.rejects(
      t.services.people.update(bo.id, {
        identities: { whatsapp: ['+49 (151) 1234'] },
      }),
      { code: 'E_CONFLICT' }
    );
    const unlinked = await t.services.people.unlink(
      al.id,
      'whatsapp',
      '+49 151 1234'
    );
    assert.deepEqual(unlinked.identities, {});
    const found = await t.services.people.findByIdentity(
      'whatsapp',
      '491511234'
    );
    assert.equal(found, null, 'the unlinked number is no longer trusted');
  });

  it('still edits people whose names clashed in case before the check', async () => {
    const lower = await t.services.people.create({ name: 'bob' });
    const upper = await t.services.people.create({ name: 'Rob' });
    await t.store.run('UPDATE people SET name = ? WHERE id = ?', [
      'Bob',
      upper.id,
    ]);
    const edited = await t.services.people.update(upper.id, {
      description: 'Ops',
    });
    assert.equal(edited.description, 'Ops');
    const renamed = await t.services.people.update(lower.id, {
      aliases: ['Bobby'],
    });
    assert.deepEqual(renamed.aliases, ['Bobby']);
    await assert.rejects(
      t.services.people.update(lower.id, { aliases: ['Bobby', 'BOB'] }),
      { code: 'E_INVALID' },
      'a held name given twice is still refused'
    );
    await assert.rejects(t.services.people.create({ name: 'Bobby' }), {
      code: 'E_CONFLICT',
    });
  });

  it('keeps a deleted project in scope through unrelated edits', async () => {
    const cy = await t.services.people.create({
      name: 'Cy',
      permissions: { actions: ['request'], projects: ['web', 'api'] },
    });
    const api = await t.services.projects.get('api');
    await t.services.projects.remove(api.id);
    const edited = await t.services.people.update(cy.id, {
      description: 'Backend',
      permissions: { actions: ['ask', 'request'], projects: ['web', 'api'] },
    });
    assert.deepEqual(edited.permissions?.projects, ['web', 'api']);
    await assert.rejects(
      t.services.people.update(cy.id, {
        permissions: { actions: ['request'], projects: ['web', 'gone'] },
      }),
      { code: 'E_INVALID', message: /unknown project gone/ }
    );
  });
});

describe('people service', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  beforeEach(async () => {
    t = await createTestServices();
  });
  afterEach(() => t.cleanup());

  it('creates people with roles and unique identities', async () => {
    const alice = await t.services.people.create({
      name: 'Alice',
      roles: ['owner'],
      identities: { whatsapp: ['+351', '351'] },
    });
    assert.deepEqual(alice.identities, { whatsapp: ['351'] });
    await assert.rejects(t.services.people.create({ name: 'Alice' }), {
      code: 'E_CONFLICT',
    });
    await assert.rejects(
      t.services.people.create({
        name: 'Bob',
        identities: { whatsapp: ['+351'] },
      }),
      {
        code: 'E_CONFLICT',
      }
    );
    await assert.rejects(
      t.services.people.create({
        name: 'Eve',
        roles: [/** @type {any} */ ('root')],
      }),
      {
        code: 'E_INVALID',
      }
    );
    const bob = await t.services.people.create({ name: 'Bob' });
    assert.deepEqual(bob.roles, ['member']);
    const found = await t.services.people.findByIdentity('whatsapp', '+351');
    assert.equal(found?.id, alice.id);
    const approvers = await t.services.people.withRoles(['owner', 'approver']);
    assert.deepEqual(
      approvers.map(person => person.name),
      ['Alice']
    );
    const renamed = await t.services.people.update('Bob', {
      name: 'Robert',
      preferDm: true,
    });
    assert.equal(renamed.preferDm, true);
    await t.services.people.remove(bob.id);
    const people = await t.services.people.list();
    assert.equal(people.length, 1);
  });

  it('links identities with one-time codes', async () => {
    const alice = await t.services.people.create({ name: 'Alice' });
    const { code, expiresAt } = await t.services.people.createLinkCode(
      alice.id
    );
    assert.match(code, /^[A-Z2-9]{8}$/);
    assert.equal(expiresAt, t.clock.now() + 15 * 60_000);
    const linked = await t.services.people.redeemLinkCode(
      code.toLowerCase(),
      'telegram',
      '42'
    );
    assert.deepEqual(linked?.identities, { telegram: ['42'] });
    const reused = await t.services.people.redeemLinkCode(
      code,
      'telegram',
      '43'
    );
    assert.equal(reused, null);
    const expiring = await t.services.people.createLinkCode(alice.id, {
      ttlMs: 1000,
    });
    t.clock.advance(1001);
    const expired = await t.services.people.redeemLinkCode(
      expiring.code,
      'slack',
      'U1'
    );
    assert.equal(expired, null);
    const unlinked = await t.services.people.unlink(alice.id, 'telegram', '42');
    assert.deepEqual(unlinked.identities, {});
  });
});
