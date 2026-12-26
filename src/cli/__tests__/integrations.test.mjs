import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createGitModule } from '#git/index.mjs';
import { integrationKind } from '#integrations/catalog.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { createSourcesModule } from '#sources/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createFakeRemote, FAKE_PRIVATE_KEY } from '#test/remote.mjs';

import { addArgv } from '../commands/integrations-dispatch.mjs';
import { cli } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Awaited<ReturnType<typeof createFakeRemote>>} */
let remote;

const host = createFakeHost({
  'GET https://api.github.com/user': { body: { login: 'octo', id: 1 } },
  'POST https://github.com/login/device/code': {
    body: {
      device_code: 'dev-123',
      user_code: 'ABCD-1234',
      verification_uri: 'https://github.com/login/device',
      expires_in: 900,
      interval: 5,
    },
  },
  'POST https://github.com/login/oauth/access_token': {
    body: {
      access_token: 'ghu_new',
      refresh_token: 'ghr_new',
      expires_in: 28_800,
    },
  },
});

/**
 * Runs a command against the test daemon.
 *
 * @param {string[]} args - The arguments
 * @param {{ stdin?: string, code?: number }} [options] - Standard input, and
 * the exit code it must end with (0)
 * @returns {Promise<CliResult>} The result
 */
const run = async (args, options = {}) => {
  const result = await cli(args, {
    env: { VESPIARY_SOCKET: d.socket },
    stdin: options.stdin,
    cwd: d.home,
  });
  assert.equal(
    result.code,
    options.code ?? 0,
    `vespiary ${args.join(' ')}\n${result.stdout}\n${result.stderr}`
  );

  return result;
};

before(async () => {
  remote = await createFakeRemote();
  const fetcher = /** @type {typeof fetch} */ (
    /** @type {unknown} */ (host.fetch)
  );
  d = await startTestDaemon({
    modules: [
      createGitModule({ fetch: host.fetch }),
      createSourcesModule({ tools: remote.tools, intervalMs: 3_600_000 }),
      createIntegrationsModule({ fetch: fetcher, sourceTools: remote.tools }),
    ],
  });
});

after(async () => {
  await d.stop();
  await remote[Symbol.asyncDispose]();
});

describe('integrations add', () => {
  it("adds the kind's defaults only where the arguments leave them out", () => {
    const github = integrationKind('github');
    assert.deepEqual(addArgv(github, ['work', '--secret', '-']), [
      'git',
      'accounts',
      'add',
      'work',
      '--secret',
      '-',
      '--host',
      'github.com',
      '--type',
      'github',
    ]);
    assert.deepEqual(
      addArgv(github, ['ghes', '--host=git.corp.example', '--secret', '-']),
      [
        'git',
        'accounts',
        'add',
        'ghes',
        '--host=git.corp.example',
        '--secret',
        '-',
        '--type',
        'github',
      ]
    );
    assert.deepEqual(addArgv(integrationKind('ollama'), ['qwen3']), [
      'config',
      'set',
      'providers.ollama.model',
      'qwen3',
    ]);
    assert.throws(() => integrationKind('ftp'), /unknown integration kind/);
  });
});

describe('vespiary integrations', () => {
  it('rejects unattended creation without explicit consent', async () => {
    const result = await run(
      ['integrations', 'add', 'codex', '--cli-login', '--json'],
      { code: 1 }
    );
    assert.match(result.stderr, /--accept-terms/);
  });

  it('adds through the group command, lists, tests and removes', async () => {
    await run(
      [
        'integrations',
        'add',
        'github',
        '--accept-terms',
        'work',
        '--secret',
        '-',
      ],
      {
        stdin: 'github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAA\n',
      }
    );
    const accounts = await d.services.git.listAccounts();
    assert.deepEqual(
      accounts.map(account => [account.label, account.host, account.hostType]),
      [['work', 'github.com', 'github']]
    );

    const listed = await run([
      'integrations',
      'ls',
      '--group',
      'git',
      '--json',
    ]);
    const [work] = listed.json().integrations;
    assert.equal(work.id, `git:${accounts[0]?.id}`);
    assert.equal(work.status, 'untested');
    const table = await run(['integrations', 'ls']);
    assert.match(table.stdout, /git:ga_\S+\s+github\s+work\s+untested/);

    const tested = await run(['integrations', 'test', 'git:work']);
    assert.match(tested.stdout, /work/);

    const kinds = await run(['integrations', 'kinds']);
    assert.match(kinds.stdout, /github-actions/);

    const noSignIn = await run(['integrations', 'login', 'git:work'], {
      code: 1,
    });
    assert.match(noSignIn.stderr, /has no sign-in/);
    const notFiles = await run(['integrations', 'pin', 'git:work'], {
      code: 1,
    });
    assert.match(notFiles.stderr, /pin works for file integrations/);

    await d.services.git.createProfile({
      name: 'bot',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      accountId: accounts[0]?.id,
    });
    const asked = await run(['integrations', 'rm', 'git:work'], { code: 1 });
    assert.match(asked.stderr, /\(github\/work\) and its credential\?/);
    const refused = await run(['integrations', 'rm', 'git:work', '--yes'], {
      code: 1,
    });
    assert.match(refused.stderr, /used by profile bot: --force detaches them/);
    const removed = await run([
      'integrations',
      'rm',
      'git:work',
      '--force',
      '--yes',
    ]);
    assert.match(removed.stdout, /detached profile bot/);
    const left = await d.services.git.listAccounts();
    assert.deepEqual(left, []);
  });

  it('hands file remotes to the project sources commands', async () => {
    await d.services.fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
    const unpinned = await run(['integrations', 'repos', 'file:web'], {
      code: 1,
    });
    assert.match(unpinned.stderr, /host key/);
    const refused = await run(
      ['integrations', 'pin', 'file:web', '--fingerprint', 'SHA256:nope'],
      { code: 1 }
    );
    assert.match(refused.stderr, /SHA256:nope/);
    await run(['projects', 'import', 'file:web', 'www', '--name', 'site']);
    const project = await d.services.projects.get('site');
    const web = await d.services.fileRemotes.get('web');
    assert.equal(project.remoteId, web.id);

    const admin = await d.services.tokens.create({
      label: 'cli',
      role: 'admin',
    });
    const viaUrl = await run(
      [
        'integrations',
        'pin',
        'file:web',
        '--fingerprint',
        'SHA256:nope',
        '--url',
        d.url,
        '--token',
        '-',
      ],
      { stdin: `${admin.token}\n`, code: 1 }
    );
    assert.doesNotMatch(viaUrl.stderr, /nothing on stdin/);
    assert.match(
      viaUrl.stderr,
      /SHA256:nope/,
      'the hand-off reached the daemon with the token read once'
    );
  });

  it('signs a device sign-in git account in again, keeping its client secret', async () => {
    const account = await d.services.git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'oauth',
      clientId: 'Iv1.abc',
      secret: JSON.stringify({
        accessToken: 'ghu_old',
        refreshToken: 'ghr_old',
        clientSecret: 'shh',
      }),
    });
    const listed = await run(['integrations', 'show', 'git:app', '--json']);
    assert.equal(listed.json().signIn, true);

    const signed = await run([
      'integrations',
      'login',
      'git:app',
      '--accept-terms',
      '--scope',
      'repo read:org',
    ]);
    assert.match(signed.stdout, /ABCD-1234/);
    const started = host.calls.find(call =>
      call.url.endsWith('/login/device/code')
    );
    assert.deepEqual(started?.body, {
      client_id: 'Iv1.abc',
      scope: 'repo read:org',
    });
    const signedIn = await d.services.git.getAccount(account.id);
    const stored = await d.services.secrets.resolve(signedIn.secretRef);
    assert.deepEqual(JSON.parse(String(stored)), {
      accessToken: 'ghu_new',
      refreshToken: 'ghr_new',
      clientSecret: 'shh',
    });
    await d.services.git.removeAccount(account.id);
  });

  it('names agents by kind where labels repeat, and says which one goes', async () => {
    const claude = await d.services.accounts.create({
      provider: 'claude',
      label: 'default',
      authKind: 'api_key',
      secret: 'sk-ant-api03-test',
    });
    const codex = await d.services.accounts.create({
      provider: 'codex',
      label: 'default',
      authKind: 'cli_login',
    });

    const ambiguous = await run(['integrations', 'rm', 'agent:default'], {
      code: 1,
    });
    assert.match(ambiguous.stderr, /could be any of/);
    const asked = await run(['integrations', 'rm', 'agent:codex/default'], {
      code: 1,
    });
    assert.match(
      asked.stderr,
      new RegExp(
        `Remove agent:${codex.id} \\(codex/default\\) and its credential \\(kept if`
      )
    );
    const wrong = await run(
      ['integrations', 'login', 'agent:codex/default', '--scope', 'repo'],
      { code: 1 }
    );
    assert.match(wrong.stderr, /--scope are for git accounts/);

    await run(['integrations', 'rm', 'agent:claude/default', '--yes']);
    const left = await d.services.accounts.list();
    assert.deepEqual(
      left.map(item => item.id),
      [codex.id]
    );
    assert.notEqual(claude.id, codex.id);
    await d.services.accounts.remove(codex.id);
  });
});
