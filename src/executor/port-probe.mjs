import { once } from 'node:events';
import { createServer } from 'node:net';

/** What the system says to a user or a unit that may not take a port. */
const REFUSED = new Set(['EACCES', 'EPERM']);

/**
 * Whether the unit of this process keeps it from a port. It tries the address
 * that the daemon listens on, so it never listens there itself: where nothing
 * keeps it from the port, the address is in use.
 *
 * @param {{ host: string, port: number }} address - The daemon's address
 * @returns {Promise<boolean | null>} Null when that says neither
 */
export const isPortRefused = async ({ host, port }) => {
  const server = createServer();
  try {
    server.listen(port, host);
    await once(server, 'listening');

    return null;
  } catch (error) {
    const { code = '' } = /** @type {NodeJS.ErrnoException} */ (error);
    if (REFUSED.has(code)) {
      return true;
    }

    return code === 'EADDRINUSE' ? false : null;
  } finally {
    server.close();
  }
};
