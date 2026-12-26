import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';

/** @import {AddressInfo} from 'node:net' */
/** @import { IncomingMessage, ServerResponse } from 'node:http' */
/** @import { TestContext } from 'node:test' */

const LOGIN = `Basic ${Buffer.from('demo:secret').toString('base64')}`;

/**
 * Answers Git LFS: where the files are, and the files.
 *
 * @param {IncomingMessage} req - The request
 * @param {ServerResponse} res - The answer
 * @param {Map<string, Buffer>} files - The files, by id
 */
const answerLfs = async (req, res, files) => {
  if (req.method === 'GET') {
    res.end(files.get(String(req.url).split('/').at(-1) ?? ''));
    return;
  }
  const { objects } = /** @type {any} */ (await json(req));
  const base = `http://${req.headers.host}/demo.git/info/lfs/files`;
  res.setHeader('Content-Type', 'application/vnd.git-lfs+json');
  res.end(
    JSON.stringify({
      transfer: 'basic',
      objects: objects.map((/** @type {any} */ { oid, size }) => ({
        oid,
        size,
        authenticated: true,
        actions: {
          download: {
            href: `${base}/${oid}`,
            header: { Authorization: req.headers.authorization },
          },
        },
      })),
    })
  );
};

/**
 * A Git host that wants a login.
 *
 * @param {TestContext} t - Cleanup
 * @param {string} root - Its repository
 * @param {Map<string, Buffer>} [lfs] - Its Git LFS files, by id
 * @returns {Promise<string>} The address
 */
export const serveGit = async (t, root, lfs = new Map()) => {
  const server = createServer((req, res) => {
    if (req.headers.authorization !== LOGIN) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' }).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname.includes('/info/lfs/')) {
      void answerLfs(req, res, lfs);
      return;
    }
    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_HTTP_EXPORT_ALL: '1',
        GIT_PROJECT_ROOT: root,
        REMOTE_USER: 'demo',
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname.replace('/demo.git', '/.git'),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'],
        CONTENT_LENGTH: req.headers['content-length'],
      },
    });
    req.pipe(child.stdin);
    /** @type {Buffer[]} */
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('close', () => {
      const data = Buffer.concat(chunks);
      const end = data.indexOf('\r\n\r\n');
      for (const header of data.toString('utf8', 0, end).split('\r\n')) {
        const [name, value] = header.split(': ');
        res.setHeader(name, value);
      }
      res.end(data.subarray(end + 4));
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  return `http://127.0.0.1:${port}/demo.git`;
};
