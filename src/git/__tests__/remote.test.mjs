import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseRemote, repoWebUrl, rewriteConfig } from '#git/remote.mjs';

describe('git remotes', () => {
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
