import { STATUS_CODES } from 'node:http';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */

/**
 * Answers a refused upgrade with a plain HTTP error. Destroyed once sent: a
 * client that never closes its side would keep the connection, and the
 * daemon waits for each one before it stops.
 *
 * @param {Duplex} socket - The raw connection
 * @param {number} status - The status
 * @param {unknown} [body] - What to say, as JSON. A browser shows a page
 * neither that nor the status
 * @returns {void}
 */
export const refuseUpgrade = (socket, status, body) => {
  const text = body === undefined ? '' : JSON.stringify(body);
  const type = text ? 'Content-Type: application/json\r\n' : '';

  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n${type}Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`
  );
};

/**
 * The upgrade's headers that requests made on its behalf keep.
 *
 * @param {IncomingMessage} req - The upgrade request
 * @param {readonly string[]} names - Which ones
 * @returns {Record<string, string>} The headers it has
 */
export const forwardedHeaders = (req, names) =>
  Object.fromEntries(
    names.flatMap(name => {
      const value = req.headers[name];

      return typeof value === 'string' ? [[name, value]] : [];
    })
  );
