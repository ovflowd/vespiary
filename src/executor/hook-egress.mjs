/**
 * The only way out of the sandbox of a push hook that may reach listed hosts: an
 * HTTP proxy on a socket, which `hook-relay.mjs` offers inside. The sandbox has
 * no network of its own, so a program that ignores the proxy reaches nothing.
 */
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream';

/** @import { IncomingMessage, ServerResponse } from 'node:http' */
/** @import { Socket } from 'node:net' */

/** The path of a socket holds about 100 bytes, and the folder adds to it. */
const LONGEST_FOLDER = 80;

/** @typedef {{ host: string, port: number, authority: string, path: string }} Target */

/** @typedef {(url: string) => Target | null} Reach */

/**
 * @param {string[]} hosts - Exact host names
 * @param {(host: string) => void} refused - Told of a host that is not listed
 * @returns {Reach} Where an address leads, or null if it may not be reached
 */
const reachOnly = (hosts, refused) => {
  const listed = new Set(hosts.map(host => host.toLowerCase()));
  return url => {
    const parsed = URL.parse(url);
    if (parsed?.protocol !== 'http:') {
      return null;
    }
    // The name that is checked is the name that is connected to.
    const host = parsed.hostname.replace(/\.$/, '');
    if (!listed.has(host)) {
      refused(host);
      return null;
    }
    const port = Number(parsed.port || 80);
    const path = `${parsed.pathname}${parsed.search}`;
    return { host, port, authority: parsed.host, path };
  };
};

/**
 * @param {Reach} reach - What may be reached
 * @returns {(request: IncomingMessage, client: Socket, head: Buffer) => void}
 * Opens a tunnel, as HTTPS asks for one
 */
const tunnel = reach => (incoming, client, head) => {
  client.on('error', () => client.destroy());
  const target = reach(`http://${incoming.url}`);
  if (!target) {
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  let open = false;
  const upstream = connect(target.port, target.host, () => {
    open = true;
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.write(head);
    upstream.pipe(client).pipe(upstream);
  });
  upstream.on('error', () => {
    if (open) {
      client.destroy();
    } else {
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  });
  client.on('close', () => upstream.destroy());
};

/**
 * @param {Reach} reach - What may be reached
 * @returns {(incoming: IncomingMessage, outgoing: ServerResponse) => void}
 * Passes a plain HTTP request on
 */
const forward = reach => (incoming, outgoing) => {
  const target = reach(incoming.url ?? '');
  if (!target) {
    outgoing.writeHead(403).end();
    return;
  }
  const { host, port, path, authority } = target;
  // Node throws later, outside any handler, where it cannot send a trailer.
  const { trailer: _, ...headers } = incoming.headers;
  const upstream = request(
    {
      host,
      port,
      path,
      method: incoming.method,
      headers: { ...headers, host: authority },
      agent: false,
    },
    answer => {
      try {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      } catch {
        // A status or header that cannot be passed on.
        outgoing.writeHead(502).end();
        return;
      }
      // Cut short on one side, it ends on the other too.
      pipeline(answer, outgoing, () => {});
    }
  );
  outgoing.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (outgoing.headersSent) {
      outgoing.destroy();
    } else {
      outgoing.writeHead(502).end();
    }
  });
  incoming.pipe(upstream);
};

/**
 * @param {string[]} hosts - Exact host names that may be reached
 * @param {(host: string) => void} refused - Told of each other host once
 * @returns {Promise<{ socket: string, close: () => Promise<void> }>} The proxy
 */
export const startEgress = async (hosts, refused) => {
  const told = new Set();
  const reach = reachOnly(hosts, host => {
    if (!told.has(host)) {
      told.add(host);
      refused(host);
    }
  });
  const base = Buffer.byteLength(tmpdir()) > LONGEST_FOLDER ? '/tmp' : tmpdir();
  const folder = await mkdtemp(join(base, 'vsp-egress-'));
  const socket = join(folder, 'proxy.sock');
  const server = createServer(forward(reach));
  const clients = new Set();
  server.on('connect', tunnel(reach));
  server.on('connection', client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
  });
  /** @returns {Promise<void>} Ends the proxy and its connections */
  const close = async () => {
    clients.forEach(client => client.destroy());
    server.close();
    await rm(folder, { recursive: true, force: true });
  };
  try {
    server.listen(socket);
    await once(server, 'listening');
  } catch (error) {
    await close();
    throw error;
  }
  return { socket, close };
};
