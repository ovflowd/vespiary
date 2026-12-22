import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGitModule } from '#git/index.mjs';
import { createSourcesModule } from '#sources/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const FAKE_CLI = fileURLToPath(import.meta.resolve('#test/fake-git-cli.mjs'));

const APP_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

/** @type {TestDaemon} */
let d;

/**
 * Runs a command against the test daemon.
 *
 * @param {string[]} args - The arguments
 * @param {{ code?: number, stdin?: string }} [options] - The exit code it must
 * end with (0), and what it reads
 * @returns {Promise<import('./fixtures/cli.mjs').CliResult>} The result
 */
const run = async (args, options = {}) => {
  const result = await cli(args, {
    env: { VESPIARY_SOCKET: d.socket },
    cwd: d.home,
    stdin: options.stdin,
  });
  assert.equal(
    result.code,
    options.code ?? 0,
    `vespiary ${args.join(' ')}\n${result.stdout}\n${result.stderr}`
  );

  return result;
};

before(async () => {
  const host = createFakeHost({
    'GET https://api.github.com/user': { body: { login: 'octocat' } },
  });
  d = await startTestDaemon({
    modules: [
      createGitModule({ fetch: host.fetch, gh: FAKE_CLI }),
      createSourcesModule({ fetch: host.fetch, intervalMs: 3_600_000 }),
    ],
  });
  const { git, projects } = d.services;
  await git.createAccount({
    label: 'pat',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'github_pat_x',
  });
  await git.createAccount({
    label: 'app',
    host: 'github.com',
    hostType: 'github',
    method: 'github-app',
    appId: '1',
    secret: APP_KEY,
  });
  await git.createAccount({
    label: 'lab',
    host: 'gitlab.com',
    hostType: 'gitlab',
    method: 'token',
    secret: 'glpat-x',
  });
  await git.createAccount({
    label: 'signin',
    host: 'gitlab.com',
    hostType: 'gitlab',
    method: 'oauth',
    clientId: 'c',
    secret: JSON.stringify({
      accessToken: 'gloas-x',
      refreshToken: null,
      clientSecret: null,
    }),
  });
  await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
});

after(async () => {
  await d.stop();
});

describe('--tools in the CLI', () => {
  it('lists what gh or glab each account gives jobs', async () => {
    const accounts = await run(['git', 'accounts', 'ls']);
    // Columns: label, host, method, default, tools.
    assert.match(
      accounts.stdout,
      /\bapp\s+github\.com\s+github-app\s+-\s+gh\s/
    );
    assert.match(accounts.stdout, /\blab\s+gitlab\.com\s+token\s+-\s+glab\s/);
    assert.match(accounts.stdout, /\bpat\s+github\.com\s+token\s+-\s+-\s/);
    assert.match(
      accounts.stdout,
      /\bsignin\s+gitlab\.com\s+oauth\s+-\s+-\s/,
      'an untested sign-in may lack api'
    );
    const sources = await run(['projects', 'repos']);
    assert.match(sources.stdout, /\blab\s.*\sglab\b/);
  });

  it('refuses gh/glab on a project mapped to an account that mints no token', async () => {
    const refused = await run(
      ['git', 'map', 'set', 'web', '--account', 'pat', '--tools'],
      { code: 1 }
    );
    assert.match(
      refused.stderr,
      /GitHub App, or a GitLab token .*: pat is a personal access token/
    );
    const web = await d.services.projects.get('web');
    const none = await d.services.git.getMapping(web.id);
    assert.equal(none, null, 'nothing was mapped');

    const elsewhere = await run(
      ['git', 'map', 'set', 'web', '--account', 'lab', '--tools'],
      { code: 1 }
    );
    assert.match(
      elsewhere.stderr,
      /lab is an account on gitlab\.com, and the repository is on github\.com/
    );

    await run(['git', 'map', 'set', 'web', '--account', 'app', '--tools']);
    const mapped = await run(['git', 'map', 'ls']);
    assert.match(mapped.stdout, /web\s.*\sgh\/glab off\n/);
    const show = await run(['git', 'show']);
    assert.match(show.stdout, /web\s.*\sgh\/glab off\n/);
  });

  it('marks a stored tick its account can no longer honour as the dashboard does', async () => {
    const web = await d.services.projects.get('web');
    const pat = await d.services.git.getAccount('pat');
    await d.services.git.setMapping(web.id, { accountId: pat.id, tools: true });
    const listed = await run(['git', 'map', 'ls']);
    assert.match(listed.stdout, /web\s.*\sgh\/glab off\n/);
    const json = await run(['git', 'map', 'ls', '--json']);
    const row = JSON.parse(json.stdout).projects[0];
    assert.match(row.jobTools.reason, /pat is a personal access token/);
    await d.services.git.removeMapping(web.id);
  });

  it('refuses gh/glab on an import whose account mints no token, and creates nothing', async () => {
    const refused = await run(
      [
        'projects',
        'import',
        'git:pat',
        'https://github.com/octo/site.git',
        '--name',
        'site',
        '--tools',
      ],
      { code: 1 }
    );
    assert.match(refused.stderr, /pat is a personal access token/);
    const left = await d.services.projects.list();
    assert.deepEqual(
      left.map(item => item.name),
      ['web']
    );

    const untested = await run(
      [
        'projects',
        'import',
        'git:signin',
        'https://gitlab.com/group/site.git',
        '--name',
        'site',
        '--tools',
      ],
      { code: 1 }
    );
    assert.match(
      untested.stderr,
      /signin is a GitLab sign-in, and no test has shown it/
    );

    await run([
      'projects',
      'import',
      'git:lab',
      'https://gitlab.com/group/site.git',
      '--name',
      'site',
      '--tools',
    ]);
    const site = await d.services.projects.get('site');
    const mapping = await d.services.git.getMapping(site.id);
    assert.equal(mapping?.tools, true, 'a GitLab token gives jobs glab');
  });

  it('signs an account in with gh on the daemon', async () => {
    const clash = await run(
      [
        'git',
        'accounts',
        'add',
        '--accept-terms',
        'mine',
        '--type',
        'github',
        '--cli-login',
        '--from-gh',
      ],
      { code: 1 }
    );
    assert.match(clash.stderr, /--cli-login takes no --from-gh/);
    const added = await run([
      'git',
      'accounts',
      'add',
      '--accept-terms',
      'mine',
      '--type',
      'github',
      '--cli-login',
    ]);
    assert.match(
      added.stdout + added.stderr,
      /Open https:\/\/github\.com\/login\/device and enter DC28-BD97/
    );
    assert.match(added.stdout, /signed in: account /);
    const accounts = await run(['git', 'accounts', 'ls']);
    assert.match(accounts.stdout, /\bmine\s+github\.com\s+cli\s/);
    await run(['git', 'accounts', 'rm', 'mine', '--yes']);
  });
});

describe('a new host in the CLI', () => {
  it('needs the token again for a new API URL', async () => {
    const { git } = d.services;
    const apiUrl = 'https://new.example.net/api/v4';
    const move = ['git', 'accounts', 'set', 'lab', '--api-url', apiUrl];
    const refused = await run(move, { code: 1 });
    assert.match(refused.stderr, /enter its token or key again .*--secret -/);
    const kept = await git.getAccount('lab');
    assert.equal(kept.apiUrl, null);

    await run([...move, '--secret', '-'], { stdin: 'glpat-new\n' });
    const moved = await git.getAccount('lab');
    assert.equal(moved.apiUrl, apiUrl);
  });

  it('needs the password again for a new server', async () => {
    const { fileRemotes } = d.services;
    await fileRemotes.create({
      name: 'nas',
      kind: 'smb',
      host: 'nas.example',
      user: 'me',
      share: 'docs',
      password: 'old',
    });
    const update = ['projects', 'sources', 'update', 'nas'];
    const refused = await run([...update, '--host', 'new.example'], {
      code: 1,
    });
    assert.match(refused.stderr, /enter its password again .*--password -/);
    const kept = await fileRemotes.get('nas');
    assert.equal(kept.host, 'nas.example');

    await run([...update, '--share', 'music']);
    await run([...update, '--host', 'new.example', '--password', '-'], {
      stdin: 'new\n',
    });
    const moved = await fileRemotes.get('nas');
    assert.equal(moved.host, 'new.example');
    const credentials = await fileRemotes.revealCredentials('nas');
    assert.deepEqual(credentials, { password: 'new' });
  });
});
