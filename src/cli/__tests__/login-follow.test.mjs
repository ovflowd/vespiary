import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { describe, it, mock } from 'node:test';

import { invalid, unavailable } from '#core/errors.mjs';

import { createOutput } from '../output.mjs';
import { CliExit } from '../prompts.mjs';

/**
 * What the next code prompt does: answer, or throw as Ctrl-C does.
 * @returns {Promise<string>}
 */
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
     * @returns {Promise<any>}
     */
    post: async (path, body) => {
      calls.push(`POST ${path}`);

      return path.endsWith('/code') ? onCode(body.code) : waiting;
    },
    /**
     * @param {string} path - The path
     * @returns {Promise<{ state: string; url: null; id: string; method: string; userCode: null; }>}
     */
    get: async path => {
      calls.push(`GET ${path}`);

      return { ...waiting, state: 'done', url: null };
    },
    /**
     * @param {string} path - The path
     * @returns {Promise<{ state: string; id: string; method: string; url: string; userCode: null; }>}
     */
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

  it('says when the sign-in on a node could not be stopped', async () => {
    const waiting = {
      id: 'login_1',
      state: 'waiting_for_user',
      method: 'device',
      url: 'https://auth.openai.com/codex/device',
      node: { id: 'n_1', name: 'gpu-box' },
    };
    /** @type {any} */
    const client = {
      post: async () => waiting,
      get: async () => waiting,
      delete: async () => {
        throw unavailable('gpu-box: node n_1 has no tunnel to this node');
      },
    };
    /** @type {string[]} */
    const printed = [];
    const run = runGuidedLogin(context(printed), client, {
      id: 'acc_1',
      node: 'gpu-box',
    });
    setImmediate(() => process.emit('SIGINT'));
    await assert.rejects(run, CliExit);
    const text = printed.join('');
    assert.match(text, /gpu-box could not be stopped.*15 minutes/);
    assert.doesNotMatch(text, /Sign-in cancelled/);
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
       * @returns
       * {Promise<{ id: string; state: string; url: string; method?: undefined; } | { id: string; state: string | undefined; method: string; url: string; }>}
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

  it('draws the link as a QR code with --qr, only on a terminal wide enough', async () => {
    const url = 'https://auth.openai.com/codex/device';
    const waiting = {
      id: 'login_1',
      state: 'waiting_for_user',
      method: 'device',
      url,
      userCode: 'ABCD-12345',
    };

    /**
     * Follows a device sign-in with --qr in a terminal that wide, or off a
     * terminal.
     *
     * @param {number} columns - The terminal's width
     * @param {boolean} [tty] - Whether stdout is a terminal
     * @returns {Promise<{ text: string, asked: string[] }>} What it printed
     * and the QR codes it asked for
     */
    const follow = async (columns, tty = true) => {
      /** @type {string[]} */
      const asked = [];
      /** @type {any} */
      const client = {
        describe: () => 'the test daemon',
        post: async () => waiting,
        /**
         * @param {string} path - The path
         * @param {any} query - The query
         * @returns
         * {Promise<{ url: string; terminal: string; } | { state: string; url: null; userCode: null; id: string; method: string; terminal?: undefined; }>}
         */
        get: async (path, query) => {
          if (path.endsWith('/qr')) {
            asked.push(`${path} ${query.format}`);

            return { url, terminal: '\u001b[47m ▄▄ \u001b[0m\n' };
          }

          return { ...waiting, state: 'done', url: null, userCode: null };
        },
        delete: async () => assert.fail('nothing is cancelled'),
      };
      /** @type {string[]} */
      const printed = [];
      const ctx = context(printed);
      ctx.opts.qr = true;
      ctx.io.stdout.columns = columns;
      ctx.io.stdout.isTTY = tty;
      await runGuidedLogin(ctx, client, { id: 'acc_1' });

      return { text: printed.join(''), asked };
    };

    const wide = await follow(80);
    assert.deepEqual(wide.asked, ['/login-sessions/login_1/qr terminal']);
    assert.match(
      wide.text,
      /ABCD-12345[\s\S]*Or scan the link with a phone:\n.*▄▄/
    );
    const narrow = await follow(3);
    assert.doesNotMatch(narrow.text, /▄/);
    assert.match(narrow.text, /needs a terminal 4 columns wide/);
    // ANSI colours are noise in a file or a pipe: nothing is drawn there.
    const piped = await follow(80, false);
    assert.deepEqual(piped.asked, []);
    assert.doesNotMatch(piped.text, /▄/);
    assert.ok(!piped.text.includes('\u001b'));
    assert.match(piped.text, /ABCD-12345[\s\S]*no QR code: it is drawn only/);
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
