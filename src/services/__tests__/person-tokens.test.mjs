import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { can } from '#access/index.mjs';
import { createOAuthStore } from '#api/auth/oauth/store.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { MAX_OPEN_ASKS, PERSON_TOKEN_TTL_MS } from '../constants.mjs';
import { inboxOf } from '../notifications.mjs';

/** @import { TokenPermission } from '../types.d.ts' */

for (const driver of DRIVERS) {
  describe(`a person's tokens (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let s;
    /** Two owners, so that one can stop being one. */
    let ana = '';
    let rui = '';
    /** Somebody in a group, for one project only. */
    let lea = '';
    let crew = '';

    beforeEach(async () => {
      s = await createTestServices({ driver });
      await createProject(s.services, 'alpha');
      await createProject(s.services, 'bravo');
      const { people, groups } = s.services;
      ({ id: ana } = await people.create({ name: 'Ana', roles: ['owner'] }));
      ({ id: rui } = await people.create({ name: 'Rui', roles: ['owner'] }));
      ({ id: crew } = await groups.create({
        name: 'Crew',
        permissions: ['approve'],
      }));
      ({ id: lea } = await people.create({
        name: 'Lea',
        groups: [{ group: crew, projects: ['alpha'] }],
      }));
    });
    afterEach(() => s.cleanup());

    /**
     * Makes a token.
     *
     * @param {string} personId - Whose
     * @param {TokenPermission[]} permissions - What it may do
     * @returns {ReturnType<typeof s.services.tokens.createFor>} The token
     */
    const make = (personId, permissions) =>
      s.services.tokens.createFor({ personId, label: 'phone', permissions });

    /**
     * What a token's person may do through it, by action.
     *
     * @param {string} token - The token
     * @returns {Promise<string[][] | null>} The permissions of each group, or
     * null once the token ended
     */
    const allowed = async token => {
      const verified = await s.services.tokens.verify(token);

      return (
        verified &&
        (verified.person?.groups ?? []).map(group =>
          group.permissions.filter(item =>
            verified.permissions?.some(one => one === item)
          )
        )
      );
    };

    /**
     * Files an approval for a job of a project.
     *
     * @param {string} requesterId - Who asks
     * @param {{ project?: string, escalatedBy?: string }} [options] - Where,
     * and who passed it on
     * @returns {Promise<string>} Its ref
     */
    const ask = async (
      requesterId,
      { project = 'alpha', escalatedBy } = {}
    ) => {
      const job = await s.services.queue.enqueue(
        { project, title: 'Work', prompt: 'p' },
        { by: 'cli' }
      );
      const { ref } = await s.services.approvals.create(
        {
          kind: 'git.push',
          summary: 'Push',
          requestedBy: 'token:phone',
          requesterId,
          jobId: job.id,
        },
        { escalatedBy }
      );

      return ref;
    };

    /**
     * Approves as a token's caller: with rights read before, which the
     * service must not trust.
     *
     * @param {string} ref - The approval
     * @param {string} principal - The token, or a person
     * @returns {ReturnType<typeof s.services.approvals.decide>} The approval
     */
    const approve = (ref, principal) =>
      s.services.approvals.decide(ref, {
        approve: true,
        by: 'token:phone',
        via: principal.startsWith('pe_') ? 'web' : 'token',
        principal,
        roles: ['owner'],
      });

    it('are refused what their person may not do', async () => {
      for (const [personId, permissions, wrong] of /** @type {const} */ ([
        [lea, ['approve', 'queue'], /Lea does not have: queue\./],
        [lea, ['owner'], /Lea does not have: owner\./],
      ])) {
        await assert.rejects(make(personId, [...permissions]), wrong);
      }

      await assert.rejects(make('pe_gone', []), { code: 'E_NOT_FOUND' });
      const left = await s.services.tokens.list();
      assert.deepEqual(left, []);
    });

    it('end after 90 days unless told otherwise', async () => {
      const { expiresAt } = await make(lea, []);
      assert.equal(expiresAt, s.clock.now() + PERSON_TOKEN_TTL_MS);
      const kept = await s.services.tokens.createFor({
        personId: lea,
        label: 'kept',
        permissions: [],
        ttl: null,
      });
      assert.equal(kept.expiresAt, null);
    });

    it('gain nothing with a group, and lose with it at once', async () => {
      const { token } = await make(lea, ['approve']);
      const { groups } = s.services;
      await groups.update(crew, { permissions: ['approve', 'queue'] });
      const wider = await allowed(token);
      assert.deepEqual(wider, [['approve']]);
      await groups.update(crew, { permissions: ['queue'] });
      const narrower = await allowed(token);
      assert.deepEqual(narrower, [[]]);
    });

    it('with everything an owner can do end when their person is none, for good', async () => {
      const full = await make(ana, ['owner']);
      const some = await make(ana, ['approve']);
      /** @type {string[]} */
      const ended = [];
      s.events.onRevocation(key => ended.push(key));
      await s.services.people.update(ana, { roles: ['member'] });
      const gone = await s.services.tokens.verify(full.token);
      assert.equal(gone, null);
      assert.ok(ended.includes(`token:${full.id}`), ended.join());
      const [entry] = await s.services.audit.list({ action: 'token.revoke' });
      assert.deepEqual(entry?.data, {
        label: 'phone',
        permissions: ['owner'],
        personId: ana,
        reason: 'its person is no longer an owner',
      });
      const left = await allowed(some.token);
      assert.deepEqual(left, [[]], 'the short list is left with nothing');
      await s.services.people.update(ana, { roles: ['owner'] });
      const back = await s.services.tokens.verify(full.token);
      assert.equal(back, null, 'it does not come back with the role');
    });

    it('end with their person, also when an older version removed them', async () => {
      const removed = await make(lea, []);
      await s.services.people.remove(lea);
      const first = await s.services.tokens.verify(removed.token);
      assert.equal(first, null);

      const full = await make(ana, ['owner']);
      const orphan = await make(rui, ['approve']);
      // As a version without these tokens does it: it knows none of them.
      await s.store.run(
        `UPDATE people SET roles = '["observer"]', member_of = NULL WHERE id = ?`,
        [ana]
      );
      await s.store.run('DELETE FROM people WHERE id = ?', [rui]);

      for (const { token } of [full, orphan]) {
        const verified = await s.services.tokens.verify(token);
        assert.equal(verified, null);
      }

      const swept = await s.services.tokens.revokeOrphans();
      assert.equal(swept, 2);
    });

    it('open nothing in 0.3, whose hourly sweep leaves them alone', async () => {
      const { id, token } = await make(lea, ['approve']);
      const secret = token.slice(token.lastIndexOf(id) + id.length + 1);
      const row = await s.store.get(
        'SELECT token_hash, owner_id, person_id FROM api_tokens WHERE id = ?',
        [id]
      );
      // 0.3 compares this digest, and answers 401 when it differs.
      assert.notEqual(row?.token_hash, hash('sha256', secret));
      // Its sweep ends the tokens whose owner is no owner of Vespiary.
      assert.equal(row?.owner_id, null);
      assert.equal(row?.person_id, lea);
    });

    it('are listed with whose they are, and to somebody else than an owner only their own', async () => {
      const hers = await make(lea, ['approve']);
      await make(ana, ['owner']);
      const old = await s.services.tokens.create({
        label: 'old',
        role: 'admin',
        ownerId: ana,
      });
      await s.services.tokens.create({ label: 'script', role: 'observer' });
      const own = await s.services.tokens.list({ personId: lea });
      assert.deepEqual(
        own.map(({ id, person, permissions, role }) => ({
          id,
          person,
          permissions,
          role,
        })),
        [
          {
            id: hers.id,
            person: { id: lea, name: 'Lea' },
            permissions: ['approve'],
            role: null,
          },
        ]
      );
      const all = await s.services.tokens.list();
      assert.deepEqual(
        all.map(({ label, person }) => [label, person?.name]).toSorted(),
        [
          ['old', 'Ana'],
          ['phone', 'Ana'],
          ['phone', 'Lea'],
          ['script', undefined],
        ]
      );
      // What she let in for a machine or an MCP client is no token of hers.
      for (const machine of /** @type {const} */ ([
        { label: 'gpu-box', role: 'node' },
        { label: 'desk', role: 'operator', scope: 'oauth:oc_1' },
      ])) {
        await s.services.tokens.create({ ...machine, ownerId: ana });
      }

      const anas = await s.services.tokens.list({ personId: ana });
      assert.deepEqual(anas.map(({ label }) => label).toSorted(), [
        old.label,
        'phone',
      ]);
    });

    it('are announced to their person a week before they end', async () => {
      const { id } = await make(lea, []);
      await s.services.tokens.createFor({
        personId: lea,
        label: 'short',
        permissions: [],
        ttl: 2 * DAY_MS,
      });
      const person = await s.services.people.get(lea);
      const other = await s.services.people.get(ana);

      /**
       * The notices about tokens somebody gets now.
       *
       * @param {typeof person} reader - Who
       * @returns {Promise<string[]>} Their titles
       */
      const notices = async reader => {
        const { items } = await inboxOf(s.services, reader, s.clock.now());

        return items
          .filter(({ path }) => path === '/profile/tokens')
          .map(({ title }) => title);
      };

      const early = await notices(person);
      assert.deepEqual(early, []);
      s.clock.advance(PERSON_TOKEN_TTL_MS - 6 * DAY_MS);
      const due = await notices(person);
      assert.equal(due.length, 1);
      assert.match(due[0] ?? '', /^Your token “phone” ends on \d{4}-/);
      const elsewhere = await notices(other);
      assert.deepEqual(elsewhere, []);
      await s.services.tokens.revoke(id);
      const over = await notices(person);
      assert.deepEqual(over, []);
    });

    it('leave it to their person to answer what a program of theirs asked', async () => {
      const person = await s.services.people.get(ana);

      for (const source of /** @type {const} */ (['cli', 'web'])) {
        const { id } = await s.services.requests.post({
          title: `From ${source}`,
          text: 'Which one?',
          source,
          fromLabel: 'phone',
          personId: ana,
        });
        await s.store.run(
          "UPDATE requests SET waiting_on = 'human' WHERE id = ?",
          [id]
        );
      }

      const { items } = await inboxOf(s.services, person, s.clock.now());
      assert.deepEqual(
        items.filter(({ kind }) => kind === 'request').map(row => row.title),
        ['From cli']
      );
    });

    describe('and approvals', () => {
      it('answer what somebody else, an agent or the orchestrator asked', async () => {
        const phone = await make(lea, ['approve']);
        const others = await make(ana, []);
        const agent = await s.services.tokens.create({
          label: 'job',
          role: 'agent',
          scope: 'job:j_1',
        });
        const orchestrator = await s.services.tokens.create({
          label: 'orchestrator',
          role: 'orchestrator',
          scope: 'orchestrator:main',
        });

        for (const asker of [
          ana,
          others.id,
          agent.id,
          orchestrator.id,
          'cli',
        ]) {
          const ref = await ask(asker);
          const { state, deciderPersonId } = await approve(ref, phone.id);
          assert.equal(state, 'approved', asker);
          assert.equal(deciderPersonId, lea);
        }
      });

      it('never answer their person, themselves or another program of theirs', async () => {
        const phone = await make(lea, ['approve']);
        const script = await make(lea, []);
        const refs = [];

        for (const [asker, reason] of /** @type {const} */ ([
          // Answering in person, which the others are told, is refused too.
          [lea, /^you asked for this yourself, so no program/],
          [phone.id, /cannot decide their own/],
          [script.id, /^another of your programs .* answer in person/],
        ])) {
          const ref = await ask(asker);
          refs.push(ref);
          await assert.rejects(approve(ref, phone.id), {
            code: 'E_FORBIDDEN',
            message: reason,
          });
        }

        const passedOn = await ask(ana, { escalatedBy: script.id });
        await assert.rejects(approve(passedOn, phone.id), {
          code: 'E_FORBIDDEN',
        });
        const [mine, ...programs] = refs;
        await assert.rejects(approve(String(mine), lea), {
          code: 'E_FORBIDDEN',
        });

        // In person they answer their own programs.
        for (const ref of [...programs, passedOn]) {
          const { state } = await approve(ref, lea);
          assert.equal(state, 'approved');
        }
      });

      it('answer nothing once the token that asked is gone, while a person may', async () => {
        const phone = await make(lea, ['approve']);
        const script = await make(ana, []);
        const ref = await ask(script.id);
        await s.services.tokens.revoke(script.id);
        await s.services.tokens.prune();
        await assert.rejects(approve(ref, phone.id), /answer in person/);
        const { state } = await approve(ref, lea);
        assert.equal(state, 'approved');
      });

      it('count an MCP client as whoever signed it in', async () => {
        const phone = await make(ana, ['approve']);
        const store = createOAuthStore({
          services: s.services,
          clock: s.clock,
        });

        for (const [clientId, approvedById] of /** @type {const} */ ([
          ['oc_mine', ana],
          ['oc_theirs', rui],
        ])) {
          await store.putRefresh(`refresh-${clientId}`, {
            grantId: `g_${clientId}`,
            clientId,
            role: 'operator',
            resource: 'https://hive.example/mcp',
            approvedBy: 'passkey:laptop',
            approvedById,
            createdAt: s.clock.now(),
            expiresAt: s.clock.now() + DAY_MS,
            accessTokenId: `t_${clientId}`,
          });
        }

        const mine = await ask('oauth:oc_mine');
        await assert.rejects(approve(mine, phone.id), /your programs/);
        const theirs = await ask('oauth:oc_theirs');
        const { state } = await approve(theirs, phone.id);
        assert.equal(state, 'approved');
        const unknown = await ask('oauth:oc_gone');
        await assert.rejects(approve(unknown, phone.id), /is gone/);
      });

      it('are held to what the token and its person may at that moment', async () => {
        const reads = await make(lea, []);
        const phone = await make(lea, ['approve']);
        const inside = await ask('cli');
        const outside = await ask('cli', { project: 'bravo' });

        for (const [ref, principal] of [
          [inside, reads.id],
          [outside, phone.id],
        ]) {
          await assert.rejects(approve(String(ref), String(principal)), {
            code: 'E_FORBIDDEN',
          });
        }

        await s.services.tokens.revoke(phone.id);
        await assert.rejects(approve(inside, phone.id), /has ended/);
      });

      it(`are asked for ${MAX_OPEN_ASKS} at a time by one job's agent or one token`, async () => {
        const script = await make(lea, []);
        const first = await s.services.tokens.create({
          label: 'job',
          role: 'agent',
          scope: 'job:j_1',
        });
        // A second run of the job, which must not get ten more.
        const second = await s.services.tokens.create({
          label: 'job',
          role: 'agent',
          scope: 'job:j_1',
        });
        const other = await s.services.tokens.create({
          label: 'job',
          role: 'agent',
          scope: 'job:j_2',
        });

        for (const [asker, last] of [
          [script.id, script.id],
          [first.id, second.id],
        ]) {
          // One that nobody could judge is refused, and takes no place.
          await assert.rejects(
            s.services.approvals.create({
              kind: 'gate',
              summary: 'Deploy',
              detail: { command: 'deploy basic site && rm -rf x' },
              requestedBy: 'x',
              requesterId: asker,
            }),
            /whole command/
          );
          const refs = [];

          for (let n = 0; n < MAX_OPEN_ASKS; n++) {
            const ref = await ask(String(asker));
            refs.push(ref);
          }

          await assert.rejects(ask(String(last)), { code: 'E_CONFLICT' });
          await s.services.approvals.cancel(String(refs[0]), { by: 'cli' });
          await ask(String(last));
        }

        await ask(other.id);
      });

      it('are not counted when Vespiary files them, the orchestrator asks or passes one on', async () => {
        const orchestrator = await s.services.tokens.create({
          label: 'orchestrator',
          role: 'orchestrator',
          scope: 'orchestrator:main',
        });
        const agent = await s.services.tokens.create({
          label: 'job',
          role: 'agent',
          scope: 'job:j_1',
        });

        for (let n = 0; n <= MAX_OPEN_ASKS; n++) {
          await s.services.approvals.create(
            {
              kind: 'land',
              summary: `Land ${n}`,
              detail: { queue: true },
              requestedBy: 'vespiary',
              requesterId: agent.id,
            },
            { system: true }
          );
          await ask(orchestrator.id);
          await ask(agent.id, { escalatedBy: orchestrator.id });
        }

        // None of those counts against the agent itself.
        for (let n = 0; n < MAX_OPEN_ASKS; n++) {
          await ask(agent.id);
        }

        await assert.rejects(ask(agent.id), { code: 'E_CONFLICT' });
        // What it has open keeps none of its questions from being passed on.
        await ask(agent.id, { escalatedBy: orchestrator.id });
      });
    });

    it('leave their person an owner in no check of rights', async () => {
      const { token } = await make(ana, ['approve']);
      const verified = await s.services.tokens.verify(token);
      assert.ok(verified?.person && can(verified.person, 'instance.owner'));
      const { limitTo } = await import('../person-tokens.mjs');
      const held = limitTo(verified.person, verified.permissions ?? []);
      assert.equal(can(held, 'instance.owner'), false);
      assert.equal(can(held, 'job.approve', { scope: 'system' }), true);
      assert.equal(can(held, 'chat.ask', { scope: 'system' }), false);
    });
  });
}
