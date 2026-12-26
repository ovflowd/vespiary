import { spawn } from 'node:child_process';

/** @import {RequestListener} from 'node:http' */
/**
 * @param {string} root - Repository directory
 * @returns {RequestListener} Authenticated smart HTTP endpoint
 */
export const backend = root => (req, res) => {
  if (
    req.headers.authorization !==
    `Basic ${Buffer.from('demo:secret').toString('base64')}`
  ) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' }).end();
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const child = spawn('git', ['http-backend'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      GIT_HTTP_EXPORT_ALL: '1',
      GIT_PROJECT_ROOT: root,
      REMOTE_USER: 'demo',
      REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname.replace('/acme/demo.git', '/.git'),
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers['content-type'],
      CONTENT_LENGTH: req.headers['content-length'],
    },
  });
  child.stdin.on('error', () => req.resume());
  req.pipe(child.stdin);
  /** @type {Buffer[]} */
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.on('close', () => {
    const data = Buffer.concat(chunks);
    const end = data.indexOf('\r\n\r\n');
    for (const header of data.toString('utf8', 0, end).split('\r\n')) {
      const colon = header.indexOf(':');
      res.setHeader(header.slice(0, colon), header.slice(colon + 1).trim());
    }
    res.end(data.subarray(end + 4));
  });
};
