import { once } from 'node:events';
import { connect, createServer } from 'node:net';

/** @import { AddressInfo, Socket } from 'node:net' */
/** @import { PgFate, PgProxy } from '#test/types.d.ts' */

/**
 * An error as PostgreSQL sends it before it ends a connection.
 *
 * @param {{ code: string, message: string, detail?: string }} error - What it
 * says
 * @returns {Buffer} The message
 */
const fatal = ({ code, message, detail }) => {
  const fields = Buffer.from(
    `SFATAL\0VFATAL\0C${code}\0M${message}\0${detail ? `D${detail}\0` : ''}\0`
  );
  const head = Buffer.alloc(5);
  head.write('E');
  head.writeInt32BE(fields.length + 4, 1);

  return Buffer.concat([head, fields]);
};

/**
 * A way to PostgreSQL that a test can break as networks do: refuse new
 * connections, end the open ones, or say nothing any more.
 *
 * @param {string} url - The database
 * @returns {Promise<PgProxy>} The proxy, which passes everything on at first
 */
export const openPgProxy = async url => {
  const target = new URL(url);
  /** @type {'open' | 'refusing' | 'silent'} */
  let state = 'open';
  /** @type {Buffer | null} */
  let answer = null;
  /** @type {{ text: string, fate: PgFate } | null} */
  let armed = null;
  /** @type {Set<{ client: Socket, server: Socket, silent: boolean }>} */
  const lines = new Set();
  /** @type {Buffer[]} */
  const startups = [];

  const { promise: turnedAway, resolve: turnAway } = Promise.withResolvers();

  const proxy = createServer(client => {
    if (state === 'refusing') {
      turnAway(undefined);
      client.destroy();
      return;
    }

    if (answer) {
      const said = answer;
      client.on('error', () => {});
      client.once('data', () => {
        turnAway(undefined);
        client.end(said);
      });
      return;
    }

    const server = connect(Number(target.port || 5432), target.hostname);
    const line = { client, server, silent: state === 'silent' };
    lines.add(line);
    client.once('data', chunk => startups.push(Buffer.from(chunk)));
    let cutNext = false;
    client.on('data', chunk => {
      const fate = armed && chunk.includes(armed.text) ? armed.fate : null;

      if (fate) {
        armed = null;
      }

      if (fate === 'late') {
        client.removeAllListeners('close');
        lines.delete(line);
        client.destroy();
        setTimeout(() => server.end(chunk), 500);
      } else if (fate === 'drop') {
        client.destroy();
      } else if (!line.silent) {
        server.write(chunk);
      }

      cutNext = fate === 'cut';
      line.silent ||= fate === 'silence';
    });
    server.on('data', chunk => {
      if (cutNext) {
        client.destroy();
      } else if (!line.silent) {
        client.write(chunk);
      }
    });

    for (const socket of [client, server]) {
      socket.on('error', () => {});
      socket.on('close', () => {
        lines.delete(line);
        client.destroy();
        server.destroy();
      });
    }
  });

  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  const through = new URL(url);
  through.hostname = '127.0.0.1';
  through.port = String(/** @type {AddressInfo} */ (proxy.address()).port);

  /** Ends every open connection, as a stopping server does. */
  const cut = () => {
    for (const { client } of lines) {
      client.destroy();
    }
  };

  return {
    url: through.href,
    cut,
    /** Once a new connection was refused or answered with an error. */
    turnedAway,

    /** Ends every connection and takes no new one. */
    refuse() {
      state = 'refusing';
      cut();
    },

    /** Loses what is sent from now on, without telling either end. */
    silence() {
      state = 'silent';

      for (const line of lines) {
        line.silent = true;
      }
    },

    /** Serves new connections again. Those that went silent stay so. */
    restore() {
      state = 'open';
      answer = null;
    },

    /**
     * Ends every connection, and each new one, with an error of the server.
     *
     * @param {Parameters<typeof fatal>[0]} error - What it says
     */
    fail(error) {
      answer = fatal(error);

      for (const { client } of lines) {
        client.end(answer);
      }
    },

    /**
     * Breaks the connection of the next request with a text in it.
     *
     * @param {string} text - The text
     * @param {PgFate} fate - What becomes of the request and its answer
     */
    breakAt(text, fate) {
      armed = { text, fate };
    },

    startups: () => startups.map(chunk => chunk.toString('latin1')),

    async [Symbol.asyncDispose]() {
      cut();
      proxy.close();
      await once(proxy, 'close');
    },
  };
};
