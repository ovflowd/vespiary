import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseRemote,
  repositoryOf,
  repoWebUrl,
  rewriteConfig,
  safeRemote,
} from '#git/remote.mjs';

describe('git remotes', () => {
  it('names one repository the same however its address is written', () => {
    for (const source of [
      'https://git.example.com/Team/Repo.git',
      'http://git.example.com:8080//team/repo/',
      'git@git.example.com:team/repo',
      'ssh://git@git.example.com.:2222/team/repo.git',
    ]) {
      assert.equal(repositoryOf(source), 'git.example.com/team/repo', source);
    }
    assert.equal(
      repositoryOf('file:///srv/repo.git/'),
      repositoryOf('file:///srv/repo')
    );
    assert.notEqual(
      repositoryOf('https://git.example.com/team/repo'),
      repositoryOf('https://mirror.example.com/team/repo')
    );
  });

  it('recognises the GitHub web and SSH aliases as the same repository', () => {
    for (const source of [
      'https://www.github.com/Acme/Web.git',
      'ssh://git@ssh.github.com:443/Acme/Web.git',
      'git@ssh.github.com:Acme/Web.git',
    ]) {
      assert.equal(repositoryOf(source), 'github.com/acme/web');
      const repo = parseRemote(source);
      assert.ok(repo);
      assert.equal(repoWebUrl(repo), 'https://github.com/Acme/Web');
    }
    assert.equal(
      repositoryOf('https://www.github.com.example.org/acme/web'),
      'www.github.com.example.org/acme/web'
    );
  });

  it('finds the host and path of every source form', () => {
    assert.deepEqual(parseRemote('git@github.com:acme/web.git'), {
      host: 'github.com',
      path: 'acme/web',
      transport: 'ssh',
    });
    assert.deepEqual(parseRemote('https://GitLab.com/group/sub/repo.git/'), {
      host: 'gitlab.com',
      path: 'group/sub/repo',
      transport: 'https',
    });
    assert.deepEqual(parseRemote('ssh://git@git.example.com:2222/team/repo'), {
      host: 'git.example.com:2222',
      path: 'team/repo',
      transport: 'ssh',
    });
    assert.deepEqual(parseRemote('git://example.com/repo.git'), {
      host: 'example.com',
      path: 'repo',
      transport: 'other',
    });
    assert.equal(parseRemote('file:///srv/repo'), null);
    assert.equal(parseRemote('/srv/repo'), null);
    assert.equal(
      repoWebUrl({ host: 'github.com', path: 'acme/web', transport: 'ssh' }),
      'https://github.com/acme/web'
    );
  });

  it('rewrites the other transport to the account one', () => {
    assert.deepEqual(rewriteConfig('github.com', 'https'), [
      ['url.https://github.com/.insteadOf', 'git@github.com:'],
      ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
    ]);
    assert.deepEqual(rewriteConfig('github.com', 'ssh'), [
      ['url.git@github.com:.insteadOf', 'https://github.com/'],
    ]);
  });
});

for (const [scheme, suffix] of [
  ['ssh://', ':2222/t/r.git'],
  ['', ':t/r.git'],
]) {
  it(`checks ${scheme || 'SCP'} usernames before storage`, () => {
    for (const login of [
      'ghp_fakeOtherSecret123456',
      'gho_fake',
      'ghs_fake',
      'github_pat_fake',
      'glpat-fake',
      'glptt-fake',
      'eyJfake.abc.def',
      'aB9mzT4QxW8rDvJ2Lc0P',
      '-option',
      'a'.repeat(33),
      'a+b',
    ]) {
      assert.equal(safeRemote(`${scheme + login}@host${suffix}`), false, login);
    }
    for (const login of ['git', 'alice.dev-2', 'build_bot']) {
      assert.ok(safeRemote(`${scheme + login}@host${suffix}`));
    }
  });
}
