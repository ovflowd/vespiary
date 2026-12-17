import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { clearListenEnv, takeListenFds } from '../activation.mjs';

describe('sd_listen_fds', () => {
  it('takes the sockets passed to this process and clears the variables', () => {
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      LISTEN_PID: '4242',
      LISTEN_FDS: '2',
      LISTEN_FDNAMES: 'vespiary.socket:vespiary.socket',
      PATH: '/usr/bin',
    };
    assert.deepEqual(takeListenFds(env, 4242), [3, 4]);
    assert.deepEqual(env, { PATH: '/usr/bin' });
  });

  it("ignores a list meant for another process, but still clears it so it won't reach children", () => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { LISTEN_PID: '1', LISTEN_FDS: '1' };
    assert.deepEqual(takeListenFds(env, 4242), []);
    assert.deepEqual(env, {});
  });

  it('returns nothing without the variables (Docker, Kubernetes, a shell)', () => {
    assert.deepEqual(takeListenFds({}, 4242), []);
    assert.deepEqual(takeListenFds({ LISTEN_FDS: '1' }, 4242), []);
    assert.deepEqual(takeListenFds({ LISTEN_PID: '4242' }, 4242), []);
    assert.deepEqual(
      takeListenFds({ LISTEN_PID: '4242', LISTEN_FDS: '0' }, 4242),
      []
    );
  });

  it('rejects an unreadable list', () => {
    for (const env of [
      { LISTEN_PID: 'me', LISTEN_FDS: '1' },
      { LISTEN_PID: '4242', LISTEN_FDS: '-1' },
      { LISTEN_PID: '4242', LISTEN_FDS: '1.5' },
      { LISTEN_PID: '4242', LISTEN_FDS: '1000' },
    ]) {
      assert.throws(() => takeListenFds({ ...env }, 4242), {
        code: 'E_INVALID',
      });
    }
  });

  it('clears the variables alone', () => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { LISTEN_PID: '1', LISTEN_FDS: '1', HOME: '/h' };
    clearListenEnv(env);
    assert.deepEqual(env, { HOME: '/h' });
  });
});
