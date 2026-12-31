import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { expectJson, signIn, startTestDaemon } from '#test/daemon.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */

/** @type {TestDaemon} */
let d;

/** The headers of each caller that may approve elsewhere.
 * @type {Record<string, Record<string, string>>} */
const callers = {};

before(async () => {
  d = await startTestDaemon();
  const olive = await d.services.people.create({
    name: 'Olive',
    roles: ['owner'],
  });
  const session = await signIn(d, olive.id);
  callers["an owner's session"] = session.headers;
  const { token } = await d.services.tokens.create({
    label: 'ops',
    role: 'admin',
  });
  callers['an admin token'] = { authorization: `Bearer ${token}` };
});

after(() => d.stop());

/**
 * @param {string} scope - Who edits; the orchestrator asks owners
 * @param {unknown} [change] - The change, none from the hook of an old release
 * @returns {Promise<Approval>}
 */
const ask = (scope, change) =>
  d.services.approvals.create({
    kind: 'gate',
    summary: 'editing a security file: Edit /w/ci.yml',
    detail: {
      scope,
      tool: 'Edit',
      why: 'editing a security or system configuration file',
      command: 'Edit /w/ci.yml',
      ...(change !== undefined && { change }),
    },
    requestedBy: 'token:job',
  });

/**
 * Sends a request as one caller, or over the server's own socket.
 *
 * @param {Record<string, string> | null} headers - The caller
 * @param {string} path - Below `/api/v1`
 * @param {object} [body] - A POST's body
 * @returns {Promise<Response>}
 */
const send = (headers, path, body) => {
  const init = {
    method: body ? 'POST' : 'GET',
    headers: { ...headers, 'content-type': 'application/json' },
  };
  const url = `/api/v1${path}`;

  return headers
    ? d.httpFetch(url, { ...init, ...(body && { body: JSON.stringify(body) }) })
    : d.adminFetch(url, { method: init.method, ...(body && { body }) });
};

/** @returns {[string, Record<string, string> | null][]} Everybody, by name */
const everybody = () => [...Object.entries(callers), ['the CLI', null]];

describe('an approval of a file edit', () => {
  for (const scope of ['job', 'orchestrator']) {
    it(`can only be denied over the API if the edit of a ${scope} shows no change`, async () => {
      for (const [name, headers] of everybody()) {
        const { ref } = await ask(scope);
        const read = await send(headers, `/approvals/${ref}`);
        const shown = await expectJson(read, 200);
        assert.match(shown.approveDenied, /can only be denied/, name);
        assert.equal(shown.may.approve, false, name);
        assert.equal(shown.may.deny, true, name);

        const yes = await send(headers, `/approvals/${ref}/approve`, {});
        // Not E_CONFIRM: a passkey would not help.
        const refused = await expectJson(yes, 403);
        assert.equal(refused.error.code, 'E_FORBIDDEN', name);
        assert.match(refused.error.message, /can only be denied/, name);

        const no = await send(headers, `/approvals/${ref}/deny`, {});
        const denied = await expectJson(no, 200);
        assert.equal(denied.state, 'denied', name);
      }
    });
  }

  it('is skipped with its reason when many are approved at once', async () => {
    const old = await ask('job');
    const whole = await ask('job', [{ before: 'a', after: 'b' }]);
    const answer = await send(null, '/approvals/bulk-approve', {
      ids: [old.id, whole.id],
    });
    const { approved, skipped } = await expectJson(answer, 200);
    assert.deepEqual(approved, [whole.ref]);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].reason, /can only be denied/);
  });

  it('is approved like any other once it shows its change', async () => {
    const { ref } = await ask('job', [{ before: 'a', after: 'b' }]);
    const read = await send(callers['an admin token'], `/approvals/${ref}`);
    const shown = await expectJson(read, 200);
    assert.equal(shown.approveDenied, undefined);
    assert.equal(shown.may.approve, true);
    const yes = await send(
      callers['an admin token'],
      `/approvals/${ref}/approve`,
      {}
    );
    const approved = await expectJson(yes, 200);
    assert.equal(approved.state, 'approved');
  });

  it('names a change that a list leaves out, and still takes a yes', async () => {
    const { ref } = await ask('job', [{ content: 'x'.repeat(5000) }]);
    const listed = await send(null, '/approvals?state=pending&view=summary');
    const { approvals } = await expectJson(listed, 200);
    const row = approvals.find(
      (/** @type {{ ref: string }} */ item) => item.ref === ref
    );
    assert.deepEqual(row.omitted, ['change']);
    assert.equal(row.approveDenied, undefined);
    assert.equal(row.may.approve, true);
  });

  it("needs an owner's passkey when the orchestrator asks", async () => {
    const { ref, kind } = await ask('orchestrator', [{ content: 'x' }]);
    assert.equal(kind, 'gate.owner');
    const token = await send(
      callers['an admin token'],
      `/approvals/${ref}/approve`,
      {}
    );
    const refused = await expectJson(token, 403);
    assert.match(refused.error.message, /this needs your passkey/);
    assert.match(
      refused.error.message,
      /“Edit \/w\/ci\.yml” \(read the change in the details first\)/
    );
  });

  it('is refused if an approver would not see all of its change', async () => {
    const { token } = await d.services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    for (const [content, why] of /** @type {const} */ ([
      ['x'.repeat(16_000), /make smaller edits/],
      ['password: hunter2hunter2', /whole change/],
    ])) {
      const answer = await send(
        { authorization: `Bearer ${token}` },
        '/approvals',
        {
          kind: 'gate',
          summary: 'editing a file',
          detail: {
            tool: 'Write',
            command: 'Write /w/ci.yml',
            change: [{ content }],
          },
        }
      );
      const refused = await expectJson(answer, 400);
      assert.match(refused.error.message, why);
      assert.doesNotMatch(refused.error.message, /hunter2/);
    }
  });
});
