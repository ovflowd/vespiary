import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createBrowser } from '#api/auth/__tests__/fixtures/browser.mjs';
import { createAuthModule } from '#api/auth/index.mjs';
import { apiIdentity } from '#git/hosts.mjs';
import { createGitModule } from '#git/index.mjs';
import { writerOfHostAccount } from '#services/git-links.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { withStore } from '#test/sessions.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const FAKE_CLI = fileURLToPath(import.meta.resolve('#test/fake-git-cli.mjs'));
const GIT = '/api/v1/auth/profile/git';
const LINKS = `${GIT}/links`;
const FORGE = 'https://git.example.com';
const LAB = 'git.lab.example';

/** Who each token is. */
const USERS = /** @type {Record<string, any>} */ ({
  gho_octocat: { id: 583231, login: 'octocat' },
  gho_mona: { id: 11, login: 'mona' },
  gho_nameless: { login: 'nameless' },
});

/** The application each Gitea and self-managed GitLab host links through. */
const APPS = Object.freeze({
  'git.example.com': 'link-app',
  'tea.example.net': 'shared-app',
  [LAB]: 'lab-app',
});

/** What happens while a host is asked whose a token is. */
let meanwhile = async () => {};

const host = createFakeHost({
  'GET https://api.github.com/user': async ({ headers }) => {
    await meanwhile();
    const token = String(headers.authorization).replace(/^\S+ /, '');

    return { body: USERS[token] };
  },
  [`GET ${FORGE}/api/v1/version`]: { body: { version: '1.24.0' } },
  [`GET ${FORGE}/api/v1/user`]: ({ headers }) =>
    headers.authorization === 'Bearer forge-access'
      ? { body: { id: 7, login: 'bob' } }
      : { status: 401 },
  [`POST ${FORGE}/login/oauth/access_token`]: ({ body }) =>
    body.code === 'forge-code' && body.code_verifier
      ? { body: { access_token: 'forge-access', refresh_token: 'forge-keep' } }
      : { status: 400, body: { error: 'invalid_grant' } },
  [`GET https://${LAB}/api/v4/user`]: { body: { id: 42, username: 'rae' } },
  [`GET https://${LAB}/oauth/token/info`]: { status: 404 },
  [`GET https://${LAB}/api/v4/personal_access_tokens/self`]: { status: 404 },
});

/** @type {TestDaemon} */
let d;

/**
 * A new person, signed in to a browser of their own.
 *
 * @param {string} name - Their name
 * @param {any[]} [roles] - What they are
 * @returns {Promise<{ id: string, browser: ReturnType<typeof createBrowser> }>}
 * The person and their browser
 */
const enter = async (name, roles = ['member']) => {
  const person = await d.services.people.create({ name, roles });
  const browser = createBrowser(d.url);
  const session = await signIn(d, person.id);
  const [cookie = '', value = ''] = session.headers.cookie.split('=');
  browser.jar.set(cookie, value);
  browser.key = session.headers['x-vespiary-key'];

  return { id: person.id, browser };
};

/** @typedef {Awaited<ReturnType<typeof enter>>} Entered */

/**
 * @param {Entered} who - Whose browser
 * @returns {Promise<any>} Their links and the hosts
 */
const linksOf = async who => {
  const answer = await who.browser.json(LINKS);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));

  return answer.body;
};

/**
 * Starts a sign-in with a code and follows it until it ends.
 *
 * @param {Entered} who - Whose browser
 * @param {string} token - What gh or glab will hold
 * @param {string} [name] - The host
 * @returns {Promise<any>} How it ended
 */
const signedIn = async (who, token, name = 'github.com') => {
  await writeFile(
    join(d.home, 'git', 'fake-git-cli.json'),
    JSON.stringify({ token })
  );
  const started = await who.browser.json(LINKS, { body: { host: name } });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  /** @type {any} */
  let view;
  await waitUntil(
    async () => {
      const answer = await who.browser.json(
        `${GIT}/device/${started.body.id}/poll`,
        { body: {} }
      );
      view = answer.body;

      return view.state !== 'waiting';
    },
    { what: 'gh to sign in', intervalMs: 50 }
  );

  return view;
};

/** @returns {Promise<number[]>} The people's accounts and the secrets stored */
const credentials = () =>
  withStore(d, async store => {
    const row = await store.get(
      `SELECT (SELECT COUNT(*) FROM git_accounts WHERE person_id IS NOT NULL) AS accounts,
        (SELECT COUNT(*) FROM secrets) AS secrets`
    );

    return [Number(row?.accounts), Number(row?.secrets)];
  });

/**
 * @param {string} name - The host
 * @returns {Promise<string[]>} The client ids glab was given in the sign-ins
 * on disk
 */
const clientIds = async name => {
  const names = await logins();
  const given = [];

  for (const login of names) {
    const file = join(d.home, 'git', 'cli-logins', login, 'glab', 'client_id');
    const line = await readFile(file, 'utf8').catch(() => '');

    if (line.endsWith(` ${name}`)) {
      given.push(String(line.split(' ')[1]));
    }
  }

  return given;
};

/** @returns {Promise<string[]>} The gh and glab logins on disk */
const logins = async () => {
  try {
    const names = await readdir(join(d.home, 'git', 'cli-logins'));

    return names;
  } catch {
    return [];
  }
};

before(async () => {
  d = await startTestDaemon({
    modules: [
      createAuthModule(),
      createGitModule({ fetch: host.fetch, gh: FAKE_CLI, glab: FAKE_CLI }),
    ],
  });
  const git = d.services.git;
  const token = /** @type {const} */ ({ method: 'token', secret: 'shared' });
  await git.createAccount({
    ...token,
    label: 'github',
    host: 'github.com',
    hostType: 'github',
  });
  // Its own application is the one named for linking, which Gitea cannot
  // serve both with.
  await git.createAccount({
    ...token,
    label: 'no-app',
    host: 'tea.example.net',
    hostType: 'gitea',
    clientId: 'shared-app',
  });
  await git.createAccount({
    ...token,
    label: 'lab',
    host: LAB,
    hostType: 'gitlab',
  });
  await git.createAccount({
    ...token,
    label: 'plain',
    host: 'git.plain.example',
    hostType: 'generic',
  });
  await git.createAccount(
    {
      label: 'forge',
      host: 'git.example.com',
      hostType: 'gitea',
      method: 'oauth',
      clientId: 'vespiary-app',
      secret:
        '{"accessToken":"shared","refreshToken":null,"clientSecret":null}',
    },
    /** @type {any} */ ({
      baseUrl: FORGE,
      auth: 'oauth',
      selection: {},
      needs: {},
      inspection: {},
      requestedAt: null,
    })
  );
  await mkdir(join(d.home, 'git'), { recursive: true });
  await d.services.settings.update(
    'instance',
    { gitLinkApps: APPS },
    { by: 'test' }
  );
});

after(() => d.stop());

describe("linking one's own Git accounts", () => {
  it('offers only the hosts Vespiary is set up for', async () => {
    const ann = await enter('Ann');
    const own = await linksOf(ann);
    assert.deepEqual(own, {
      links: [],
      hosts: [
        { host: 'github.com', hostType: 'github', via: 'code' },
        { host: 'git.example.com', hostType: 'gitea', via: 'redirect' },
        { host: LAB, hostType: 'gitlab', via: 'code' },
      ],
    });

    for (const name of ['gitlab.com', 'tea.example.net', 'evil.example']) {
      const refused = await ann.browser.json(LINKS, { body: { host: name } });
      assert.equal(refused.status, 400, name);
    }
  });

  it('needs an application for a self-managed GitLab and gives it to glab', async () => {
    const jan = await enter('Jan');
    const git = d.services.git;
    await d.services.settings.update(
      'instance',
      { gitLinkApps: { [LAB]: null } },
      { by: 'test' }
    );
    const without = await linksOf(jan);
    assert.equal(
      without.hosts.some((/** @type {any} */ item) => item.host === LAB),
      false
    );
    const refused = await jan.browser.json(LINKS, { body: { host: LAB } });
    assert.equal(refused.status, 400);

    // A device sign-in of Vespiary's keeps a client id, which serves too.
    const device = await git.createAccount({
      label: 'lab-device',
      host: LAB,
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'device-app',
      secret: '{"accessToken":"shared","refreshToken":null}',
    });
    await writeFile(
      join(d.home, 'git', 'fake-git-cli.json'),
      JSON.stringify({ mode: 'hang' })
    );
    const first = await jan.browser.json(LINKS, { body: { host: LAB } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const fromAccount = await clientIds(LAB);
    assert.deepEqual(fromAccount, ['device-app']);
    await git.removeAccount(device.id);
    await d.services.settings.update(
      'instance',
      { gitLinkApps: { [LAB]: APPS[LAB] } },
      { by: 'test' }
    );
    const cancelled = await jan.browser.fetch(
      `${GIT}/device/${first.body.id}`,
      { method: 'DELETE' }
    );
    assert.equal(cancelled.status, 200);

    const done = await signedIn(jan, 'glpat-jan-token', LAB);
    assert.equal(done.state, 'done', done.detail);
    const person = await git.personOfHostAccount({ host: LAB, accountId: 42 });
    assert.equal(person, jan.id);
    await git.of(jan.id).removeGitLink(done.accountId);
  });

  it('counts only on the server that proved it', async () => {
    const kim = await enter('Kim');
    const git = d.services.git;
    const who = { host: LAB, accountId: 42 };
    const accounts = await git.listAccounts();
    const account = accounts.find(item => item.host === LAB);
    assert.ok(account);
    /**
     * @returns {Promise<string[]>} Kim's linked hosts
     */
    const held = async () => {
      const own = await linksOf(kim);

      return own.links.map((/** @type {any} */ link) => link.host);
    };
    const done = await signedIn(kim, 'glpat-kim-token', LAB);
    assert.equal(done.state, 'done', done.detail);
    await git.updateAccount(account.id, { label: 'lab-renamed' });
    const kept = await held();
    assert.deepEqual(kept, [LAB]);

    await git.updateAccount(account.id, {
      apiUrl: 'https://elsewhere.example/api/v4',
      secret: 'another',
    });
    const moved = await git.personOfHostAccount(who);
    assert.equal(moved, null);
    // Moved back: the link went with the move.
    await git.updateAccount(account.id, { apiUrl: null, secret: 'shared' });
    const back = await held();
    assert.deepEqual(back, []);

    const again = await signedIn(kim, 'glpat-kim-token', LAB);
    assert.equal(again.state, 'done', again.detail);
    await git.removeAccount(account.id);
    await git.createAccount({
      label: 'lab',
      host: LAB,
      hostType: 'gitlab',
      method: 'token',
      secret: 'shared',
    });
    const anew = await git.personOfHostAccount(who);
    assert.equal(anew, null);
    const none = await held();
    assert.deepEqual(none, []);
  });

  it('proves the account by a sign-in and keeps no token', async () => {
    const carl = await enter('Carl');
    const dora = await enter('Dora');
    const held = await credentials();
    const done = await signedIn(carl, 'gho_octocat');
    assert.equal(done.state, 'done', done.detail);

    const own = await linksOf(carl);
    assert.deepEqual(
      own.links.map((/** @type {any} */ link) => [
        link.id,
        link.host,
        link.login,
        link.accountId,
      ]),
      [[done.accountId, 'github.com', 'octocat', '583231']]
    );
    const person = await d.services.git.personOfHostAccount({
      host: 'github.com',
      accountId: 583231,
    });
    assert.equal(person, carl.id);
    const afterwards = await credentials();
    assert.deepEqual(afterwards, held);
    const left = await logins();
    assert.deepEqual(left, []);

    const taken = await signedIn(dora, 'gho_octocat');
    assert.equal(taken.state, 'failed');
    assert.match(taken.detail, /linked to somebody else/);
    const nameless = await signedIn(dora, 'gho_nameless');
    assert.equal(nameless.state, 'failed');
    assert.match(nameless.detail, /which number/);
    const kept = await logins();
    assert.deepEqual(kept, []);
    const none = await linksOf(dora);
    assert.deepEqual(none.links, []);

    const entries = await d.services.audit.list({ actor: 'passkey:Laptop' });
    assert.deepEqual(
      entries
        .filter(entry => entry.target === done.accountId)
        .map(entry => [entry.action, entry.actorPersonId, entry.data]),
      [
        [
          'git.link.add',
          carl.id,
          { host: 'github.com', login: 'octocat', accountId: '583231' },
        ],
      ]
    );

    // A sign-in with a code makes what the account writes count as theirs.
    const writer = await withStore(d, store =>
      writerOfHostAccount(
        /** @type {any} */ ({ store }),
        {
          host: 'github.com',
          endpoint: apiIdentity('https://api.github.com'),
          accountId: '583231',
        }
      )
    );
    assert.equal(writer, carl.id);
    assert.equal(done.login, 'octocat');
  });

  it('signs in where nothing of the machine is, for five minutes', async () => {
    const lou = await enter('Lou');
    /** @type {any[]} */
    const seen = [];
    process.env.GH_TOKEN = 'gho_machine';
    meanwhile = async () => {
      meanwhile = async () => {};
      const [name = ''] = await logins();
      const dir = join(d.home, 'git', 'cli-logins', name);
      const text = await readFile(join(dir, 'env.json'), 'utf8');
      seen.push({ dir, env: JSON.parse(text) });
    };
    const asked = Date.now();
    const done = await signedIn(lou, 'gho_mona').finally(
      () => delete process.env.GH_TOKEN
    );
    assert.equal(done.state, 'done', done.detail);
    const [{ dir, env }] = seen;
    assert.equal(env.HOME, dir);
    assert.equal(env.GH_CONFIG_DIR, join(dir, 'gh'));
    assert.equal(env.XDG_CONFIG_DIRS, join(dir, '.config-system'));
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_CEILING_DIRECTORIES, dirname(dir));
    assert.equal(env.GH_TOKEN, undefined);
    const left = await logins();
    assert.deepEqual(left, []);
    const lasted = done.expiresAt - asked;
    assert.ok(lasted > 0 && lasted <= 5 * 60_000 + 5000, String(lasted));
    await d.services.git.of(lou.id).removeGitLink(done.accountId);
  });

  it('is nobody else’s to do, and an owner’s only to undo', async () => {
    const eve = await enter('Eve');
    const olga = await enter('Olga', ['owner']);
    const done = await signedIn(eve, 'gho_mona');
    assert.equal(done.state, 'done', done.detail);

    // The command on the server has no person, and no route takes one.
    const socket = await d.adminFetch('/api/v1/auth/profile/git/links', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'github.com' }),
    });
    assert.equal(socket.status, 403);
    const named = await olga.browser.json(LINKS, {
      body: { host: 'github.com', personId: eve.id },
    });
    assert.equal(named.status, 400);
    const mistaken = await olga.browser.fetch(`${LINKS}/${done.accountId}`, {
      method: 'DELETE',
    });
    assert.equal(mistaken.status, 404);

    const linked = [{ id: done.accountId, host: 'github.com', login: 'mona' }];
    const seen = await olga.browser.json(`/api/v1/people/${eve.id}`);
    assert.deepEqual(seen.body.links, linked);
    /**
     * @param {Entered} who - Whose browser
     * @returns {Promise<any>} Eve as the list of people shows her to them
     */
    const listed = async who => {
      const answer = await who.browser.json('/api/v1/people');

      return answer.body.people.find(
        (/** @type {any} */ item) => item.id === eve.id
      );
    };
    const toOwner = await listed(olga);
    assert.deepEqual(toOwner.links, linked);
    const toMember = await listed(eve);
    assert.equal(toMember.links, undefined);
    const removed = await olga.browser.fetch(
      `/api/v1/people/${eve.id}/git-links/${done.accountId}`,
      { method: 'DELETE' }
    );
    assert.equal(removed.status, 204);
    const left = await linksOf(eve);
    assert.deepEqual(left.links, []);
  });

  it('is not stored once somebody else gave them a passkey', async () => {
    const finn = await enter('Finn');
    const gail = await enter('Gail', ['owner']);
    meanwhile = async () => {
      meanwhile = async () => {};
      await d.services.webSessions.addPasskeyFor({
        credential: {
          id: 'another',
          userLabel: 'Another',
          publicKey: new Uint8Array([1]),
        },
        person: finn.id,
        by: gail.id,
      });
    };
    const ended = await signedIn(finn, 'gho_mona');
    assert.equal(ended.state, 'failed');
    assert.match(ended.detail, /passkey meanwhile/);
    const person = await d.services.git.personOfHostAccount({
      host: 'github.com',
      accountId: 11,
    });
    assert.equal(person, null);
  });

  it('goes to a Gitea host and back, once, in the same session', async () => {
    const hugo = await enter('Hugo');
    const ida = await enter('Ida');
    const without = await hugo.browser.json(LINKS, {
      body: { host: 'git.example.com' },
    });
    assert.equal(without.status, 400);
    assert.match(without.body.error.message, /public URL/);

    await d.services.settings.update(
      'instance',
      { publicUrl: 'https://hive.example' },
      { by: 'test' }
    );
    const started = await hugo.browser.json(LINKS, {
      body: { host: 'git.example.com' },
    });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const url = new URL(started.body.url);
    assert.equal(url.origin + url.pathname, `${FORGE}/login/oauth/authorize`);
    assert.equal(url.searchParams.get('client_id'), 'link-app');
    assert.equal(url.searchParams.get('scope'), 'read:user');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const state = String(url.searchParams.get('state'));
    const held = await credentials();

    const back = await fetch(
      `${d.url}/integrations/git?code=forge-code&state=${state}`,
      { redirect: 'manual' }
    );
    assert.match(String(back.headers.get('location')), /^\/#\/profile\?/);
    const refused = await fetch(
      `${d.url}/integrations/git?state=${state}&error=server_error&error_description=a+grant+exists+with+different+scope`,
      { redirect: 'manual' }
    );
    const why = new URL(String(refused.headers.get('location')).slice(2), d.url)
      .searchParams;
    assert.equal(why.get('error'), 'server_error');
    assert.equal(
      why.get('error_description'),
      'a grant exists with different scope'
    );

    const body = { code: 'forge-code', state };
    const theirs = await ida.browser.json(`${LINKS}/finish`, { body });
    assert.equal(theirs.status, 404);
    const finished = await hugo.browser.json(`${LINKS}/finish`, { body });
    assert.equal(finished.status, 201, JSON.stringify(finished.body));
    assert.deepEqual(
      finished.body.links.map((/** @type {any} */ link) => [
        link.host,
        link.accountId,
      ]),
      [['git.example.com', '7']]
    );
    assert.doesNotMatch(JSON.stringify(finished.body), /forge-(access|keep)/);
    assert.equal(finished.body.linked, finished.body.links[0].id);
    const again = await hugo.browser.json(`${LINKS}/finish`, { body });
    assert.equal(again.status, 404);
    const afterwards = await credentials();
    assert.deepEqual(afterwards, held);

    const id = finished.body.links[0].id;
    const removed = await hugo.browser.fetch(`${LINKS}/${id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
    const person = await d.services.git.personOfHostAccount({
      host: 'git.example.com',
      accountId: 7,
    });
    assert.equal(person, null);
  });
});
