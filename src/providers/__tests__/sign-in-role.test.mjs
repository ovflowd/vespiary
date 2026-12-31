import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createProvidersModule } from '#providers/index.mjs';
import { startPipeTerminal } from '#providers/login-terminal.mjs';
import { ownerSession, startTestDaemon } from '#test/daemon.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

const FAKE_LOGIN = fileURLToPath(import.meta.resolve('#test/fake-login.mjs'));

for (const driver of DRIVERS) {
  it(`stores no token of an owner who lost the role during the sign-in (${driver})`, async context => {
    await using resources = new AsyncDisposableStack();
    let env;
    if (driver === 'postgres') {
      const schema = await createTestSchema(String(PG_URL));
      resources.use(schema);
      env = { VESPIARY_STORE_URL: schema.url };
    }
    const d = await startTestDaemon({
      env,
      modules: [createProvidersModule({ terminals: startPipeTerminal })],
      seed: {
        projects: [],
        people: [],
        accounts: [],
        settings: { providers: { claude: { command: FAKE_LOGIN } } },
      },
    });
    resources.use(d);
    const { people, accounts, audit } = d.services;
    const { id } = await reviewedAccount(d.services, {
      provider: 'claude',
      label: 'shared',
      authKind: 'oauth_token',
      secret: 'made-up-old-token',
    });
    const home = join(d.home, 'accounts', id);
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'fake-login.json'), '{}');
    await people.create({ name: 'Ada', roles: ['owner'] });
    const olive = await people.create({ name: 'Olive', roles: ['owner'] });
    const { post } = await ownerSession(d, olive.id);
    const started = await post(`/accounts/${id}/login`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const { alone } = people;
    // The change commits right before the token is about to be stored.
    context.mock.method(
      people,
      'alone',
      async (/** @type {Parameters<typeof alone>[0]} */ work) => {
        await people.update(olive.id, { roles: ['member'] });
        return alone(work);
      },
      { times: 1 }
    );
    await waitUntil(async () => {
      const code = await post(`/login-sessions/${started.body.id}/code`, {
        code: 'good-code#state',
      });
      return code.status === 200;
    });
    const ended = () => audit.list({ action: 'account.login.fail' });
    await waitUntil(async () => {
      const entries = await ended();
      return entries.length === 1;
    });
    const secret = await accounts.credential(id);
    assert.equal(secret, 'made-up-old-token');
  });
}
