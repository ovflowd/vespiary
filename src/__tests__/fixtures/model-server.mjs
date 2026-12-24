import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before } from 'node:test';

import { skipUnless } from '#test/host.mjs';
import { tempDirectory } from '#test/temp.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { TestContext } from 'node:test' */

/** What an Ollama with one embedding model answers, by path. */
const ANSWERS = {
  '/api/tags': { models: [{ name: 'nomic-embed-text:v1.5' }] },
  '/api/version': { version: '0.13.5' },
  '/api/show': { modelfile: 'FROM /models/blobs/sha256-example' },
};

/**
 * Makes this process's own servers somebody else's: the daemon sees itself
 * run as another user, while the system still names the real one.
 *
 * @param {TestContext} t - The test, which ends it
 * @returns {{ restore: () => void }} Ends it earlier
 */
export const runAsOtherUser = t => {
  const other = (process.getuid?.() ?? 0) + 1;

  return t.mock.method(/** @type {any} */ (process), 'getuid', () => other)
    .mock;
};

/** A name for this process's user, which no job or runner has. */
export const OWN_NAME = 'anna';

/**
 * Names this process's user OWN_NAME for the tests of a file or suite: inside a
 * job it has a name whose servers are never used.
 */
export const useOwnName = () => {
  /** @type {Awaited<ReturnType<typeof tempDirectory>>} */
  let bin;
  /** @type {string | undefined} */
  let path;
  before(async () => {
    bin = await tempDirectory('vsp-getent-');
    const { uid, gid } = userInfo();
    await writeFile(
      join(bin.path, 'getent'),
      `#!/bin/sh
if [ "$1 $2" = "passwd ${uid}" ]; then
  echo '${OWN_NAME}:x:${uid}:${gid}::/nonexistent:/bin/sh'
else
  exec /usr/bin/getent "$@"
fi
`,
      { mode: 0o700 }
    );
    path = process.env.PATH;
    process.env.PATH = `${bin.path}${delimiter}${path}`;
  });
  after(async () => {
    process.env.PATH = path;
    await bin.remove();
  });
};

/**
 * Why the server's owner cannot be told apart here, if so: `/proc` names it
 * on Linux only, and root's servers are always used.
 *
 * @returns {false | string} The test's skip option
 */
export const requiresServerOwner = () =>
  skipUnless(
    process.platform === 'linux' && process.getuid?.() !== 0,
    'requires Linux and a user other than root'
  );

/**
 * A model server run by this process's user, on a free port.
 *
 * @param {string} [host] - The address it listens on
 * @returns {Promise<{ port: number, url: string, requests: { path: string, body: string }[], [Symbol.asyncDispose]: () => Promise<void> }>}
 * Its origin and what it was sent
 */
export const createModelServer = async (host = '127.0.0.1') => {
  /** @type {{ path: string, body: string }[]} */
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
    }
    const path = String(request.url);
    requests.push({ path, body });
    /** @type {string[]} */
    const input = JSON.parse(body || '{}').input ?? [];
    const answer =
      path === '/api/embed'
        ? { embeddings: input.map(() => [1, 0]) }
        : ANSWERS[/** @type {keyof typeof ANSWERS} */ (path)];
    if (!answer) {
      response.writeHead(307, { location: '/api/tags' }).end();
      return;
    }
    response
      .setHeader('content-type', 'application/json')
      .end(JSON.stringify(answer));
  });
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());

  return {
    port,
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    requests,
    /** Stops the server. */
    async [Symbol.asyncDispose]() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
};
