import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { describe, it, mock } from 'node:test';

import { invalid } from '#core/errors.mjs';

import { createOutput } from '../output.mjs';
import { CliExit } from '../prompts.mjs';

/** What the next code prompt does: answer, or throw as Ctrl-C does. */
let prompt = async () => 'good-code#state';

mock.module('../input.mjs', {
  namedExports: {
    /**
     * Stands in for the hidden code prompt.
     *
     * @returns {Promise<string>} The code
     */
    readSecret: () => prompt(),
  },
});

const { runGuidedLogin } = await import('../login.mjs');

/**
 * A command context on a terminal, printing into `printed` when given.
 *
 * @param {string[]} [printed] - Collects what the command prints
 * @returns {any} The context
 */
const context = (printed = []) => {
  const sink = new Writable({
    write: (chunk, _encoding, callback) => {
      printed.push(String(chunk));
      callback();
    },
  });
  const io = {
    stdin: Object.assign(Readable.from([]), { isTTY: true }),
    stdout: Object.assign(sink, { isTTY: true }),
    stderr: sink,
    env: {},
    cwd: '/',
    interactive: true,
  };

  return { io, out: createOutput(io), opts: {} };
};

/**
 * A daemon whose sign-in waits for a pasted code, and records every request.
 *
 * @param {(code: string) => any} onCode - Answers POST /code
 * @returns {{ client: any, calls: string[] }} The client and its requests
 */
const daemon = onCode => {
  /** @type {string[]} */
  const calls = [];
  const waiting = {
    id: 'login_1',
    state: 'waiting_for_code',
    method: 'claudeai',
    url: 'https://claude.com/cai/oauth/authorize?x=1',
    userCode: null,
  };
  const client = {
    describe: () => 'the test daemon',
    /**
     * @param {string} path - The path
     * @param {any} body - The body
     */
    post: async (path, body) => {
      calls.push(`POST ${path}`);

      return path.endsWith('/code') ? onCode(body.code) : waiting;
    },
    /** @param {string} path - The path */
    get: async path => {
      calls.push(`GET ${path}`);

      return { ...waiting, state: 'done', url: null };
    },
    /** @param {string} path - The path */
    delete: async path => {
      calls.push(`DELETE ${path}`);

      return { ...waiting, state: 'cancelled' };
    },
  };

  return { client, calls };
};

describe('runGuidedLogin', () => {
  it('cancels the sign-in when the code prompt is cancelled', async () => {
    prompt = async () => {
      throw new CliExit(130, 'cancelled');
    };
    const { client, calls } = daemon(() => assert.fail('no code was sent'));
    await assert.rejects(
      runGuidedLogin(context(), client, { id: 'acc_1' }),
      CliExit
    );
    assert.deepEqual(calls, [
      'POST /accounts/acc_1/login',
      'DELETE /login-sessions/login_1',
    ]);
  });

  it('asks again for a code the daemon rejects, then finishes', async () => {
    const codes = ['not a code', 'good-code#state'];
    prompt = async () => /** @type {string} */ (codes.shift());
    let tries = 0;
    const { client, calls } = daemon(code => {
      tries += 1;

      if (code === 'not a code') {
        throw invalid('that does not look like the code');
      }

      return { id: 'login_1', state: 'verifying', url: null };
    });
    await runGuidedLogin(context(), client, { id: 'acc_1' });
    assert.equal(tries, 2);
    assert.ok(!calls.some(call => call.startsWith('DELETE')));
  });

  it('asks for the code once a sign-in that showed its link wants it', async () => {
    prompt = async () => 'good-code#state';
    const url = 'https://claude.com/cai/oauth/authorize?x=1';
    // The link shows first, and the code box only once the CLI drew its
    // input field.
    const states = ['waiting_for_user', 'waiting_for_code', 'done'];
    /** @type {string[]} */
    const codes = [];
    /** @type {any} */
    const client = {
      describe: () => 'the test daemon',
      /**
       * @param {string} path - The path
       * @param {any} body - The body
       */
      post: async (path, body) => {
        if (path.endsWith('/code')) {
          codes.push(body.code);

          return { id: 'login_1', state: 'verifying', url };
        }

        return { id: 'login_1', state: states.shift(), method: 'x', url };
      },
      get: async () => ({ id: 'login_1', state: states.shift(), url }),
      delete: async () => assert.fail('nothing is cancelled'),
    };
    /** @type {string[]} */
    const printed = [];

    await runGuidedLogin(context(printed), client, { id: 'acc_1' });
    const text = printed.join('');
    assert.equal(text.split(url).length, 2, 'the link shows once');
    assert.match(
      text,
      /Waiting for you to finish there[\s\S]*paste the code the page shows/
    );
    assert.deepEqual(codes, ['good-code#state']);
  });

  it('cancels the sign-in when sending the code fails otherwise', async () => {
    prompt = async () => 'good-code#state';
    const { client, calls } = daemon(() => {
      throw new Error('socket hang up');
    });
    await assert.rejects(
      runGuidedLogin(context(), client, { id: 'acc_1' }),
      /socket hang up/
    );
    assert.equal(calls.at(-1), 'DELETE /login-sessions/login_1');
  });
});
