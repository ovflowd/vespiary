import { open } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';

/** @param {string} root - Job catalog
 * @param {string} server - Declaration name
 * @param {string} name - Tool
 * @param {unknown} args - Exact arguments to forward
 * @returns {Promise<boolean>} Whether the exact tool call is authorized.
 */
export async function authorize(root, server, name, args) {
  await using dir = await open(root);
  const socket = createConnection(join(`/proc/self/fd/${dir.fd}`, 'gate'));
  socket.setTimeout(55000, () => socket.destroy());
  socket.write(`${JSON.stringify({ server, name, arguments: args })}\n`);
  let result = '';
  for await (const chunk of socket) {
    result += chunk;
  }
  return result === 'yes';
}
