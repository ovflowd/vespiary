import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';

const identityRule = existsSync(
  new URL('../../services/approval-decision.mjs', import.meta.url)
);

for (const role of /** @type {const} */ (['orchestrator', 'socket', 'admin'])) {
  for (const action of ['approve', 'deny']) {
    it(
      `notification inline ${action} rejects the ${role} requester`,
      {
        todo:
          role !== 'orchestrator' &&
          !identityRule &&
          'pending the shared approvals identity rule',
      },
      async () => {
        const d = await startTestDaemon();
        try {
          /** @type {{token:string}|undefined} */
          let credentials;
          if (role !== 'socket') {
            credentials = await d.services.tokens.create({
              label: 'requester',
              role,
            });
          }
          /**
           * Use the same caller for the request, inbox and SingleView decision.
           * @param {string} path - API route
           * @param {object} [body] - POST body
           */
          const send = (path, body) =>
            credentials
              ? d.httpFetch(path, {
                  token: credentials.token,
                  method: body ? 'POST' : 'GET',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(body),
                })
              : d.adminFetch(path, { method: body ? 'POST' : 'GET', body });
          const created = await send('/api/v1/approvals', {
            kind: 'shell',
            summary: 'confirm',
            timeoutSec: 60,
          });
          const approval = await expectJson(created, 201);
          const inbox = await send('/api/v1/notifications');
          const page = await expectJson(inbox, 200);
          const row = page.items.find(
            (/** @type {{ref?:string}} */ item) => item.ref === approval.ref
          );
          assert.ok(row);
          const decision = await send(
            `/api/v1/approvals/${row.ref}/${action}`,
            {}
          );
          await expectJson(decision, 403);
          const pending = await d.services.approvals.get(row.ref);
          assert.equal(pending.state, 'pending');
        } finally {
          await d.stop();
        }
      }
    );
  }
}
