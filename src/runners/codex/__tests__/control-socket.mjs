import { join } from 'node:path';

import { isAccessible } from '#core/fs.mjs';
/** @import {codexLayout} from '../manifest.mjs' */

/** The pairing client can connect once the instance has created its socket.
 * @param {ReturnType<typeof codexLayout>} layout - Test installation
 * @param {number} n - Instance number
 * @returns {Promise<boolean>}
 */
export const hasControlSocket = (layout, n) =>
  isAccessible(
    join(layout.codexHome(n), 'app-server-control', 'app-server-control.sock')
  );
