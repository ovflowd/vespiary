import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  conflict,
  invalid,
  unavailable,
  VespiaryError,
} from '#core/errors.mjs';
import { checkProtection } from '#executor/push.mjs';

import { HostHttpError } from '../../http.mjs';
import { forPerson, needsPerson } from '../failure-cause.mjs';
import { transient } from '../retry.mjs';

/**
 * @param {number} status - Answer of the host
 * @returns {HostHttpError}
 */
const answered = status =>
  new HostHttpError(
    { status, body: null, headers: new Headers() },
    'GitHub request'
  );
/**
 * @param {string} text - What Git printed
 * @returns {VespiaryError}
 */
const fetched = text =>
  new VespiaryError('E_INTERNAL', `git fetch failed: ${text}`);

for (const [name, error, expected] of /** @type {const} */ ([
  ['no answer', unavailable('api.github.com did not answer'), true],
  ['a broken host', answered(502), true],
  ['a refused token', answered(401), false],
  [
    'an address the settings block',
    unavailable('git.test did not answer', invalid('blocked')),
    false,
  ],
  [
    'a fetch the host could not answer',
    fetched(
      "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 502"
    ),
    true,
  ],
  [
    'a fetch without a connection',
    fetched(
      "fatal: unable to access 'https://github.com/a/b/': Failed to connect to github.com port 443"
    ),
    true,
  ],
  [
    'a fetch that broke off',
    fetched('error: RPC failed\nfatal: the remote end hung up unexpectedly'),
    true,
  ],
  ['a fetch that took too long', fetched('git timed out'), true],
  [
    'a fetch the host refused',
    fetched(
      "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403"
    ),
    false,
  ],
  [
    'a missing branch',
    fetched("fatal: couldn't find remote ref refs/heads/x"),
    false,
  ],
  [
    'a login the host did not hand out to the worker',
    conflict('api.github.com did not answer'),
    true,
  ],
  [
    'a login the host failed to renew for the worker',
    conflict('refresh the OAuth token failed: HTTP 503'),
    true,
  ],
  [
    'a full disk of the daemon',
    Object.assign(new Error('write failed'), { code: 'ENOSPC' }),
    true,
  ],
  [
    'a push to a host whose certificate Git does not trust',
    conflict('git transport failed: certificate not trusted'),
    true,
  ],
  [
    'a failure for a person that quotes a network error',
    forPerson('The job cannot run: HTTP 502. Fix that, then retry'),
    false,
  ],
  ['a conflict', conflict('Conflicts with main in a.mjs'), false],
  ['a bug', new TypeError('e is undefined'), false],
])) {
  it(`${expected ? 'tries again' : 'stops'} after ${name}`, () => {
    assert.equal(transient(error), expected);
  });
}

for (const [name, answer, expected] of /** @type {const} */ ([
  ['does not answer', () => Promise.reject(new Error('timeout')), true],
  ['answers 502', async () => new Response(null, { status: 502 }), true],
  [
    'limits requests',
    async () =>
      new Response(null, { status: 403, headers: { 'retry-after': '60' } }),
    true,
  ],
  ['refuses the login', async () => new Response(null, { status: 401 }), false],
  ['refuses access', async () => new Response(null, { status: 403 }), false],
])) {
  /** Check the worker message and how the queue classifies it.
   * @param {Error} error - Protection failure
   * @returns {boolean}
   */
  const verifyFailure = error => {
    assert.match(error.message, /cannot verify branch protection/);
    // The queue sees only the text that the worker stored.
    assert.equal(transient(conflict(error.message)), expected);
    return true;
  };

  it(`${expected ? 'tries again' : 'stops'} if the host ${name} before a worker pushes`, async () => {
    await assert.rejects(
      checkProtection(
        {
          url: 'https://github.com/acme/demo.git',
          branch: 'vespiary/j',
          exists: true,
          protection: { api: 'https://api.github.com', type: 'github' },
          account: {
            kind: 'https',
            host: 'github.com',
            password: 'fake',
            username: 'x',
            expiresAt: null,
          },
        },
        answer
      ),
      verifyFailure
    );
  });
}

it('leaves a fetch that Git refused to a person', () => {
  const refused = fetched("fatal: couldn't find remote ref refs/heads/x");
  assert.equal(needsPerson(refused), true);
  const replayed = new VespiaryError('E_INTERNAL', 'git cherry-pick failed: x');
  assert.equal(needsPerson(replayed), false);
});
