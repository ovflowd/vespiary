import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';

/**
 * A job can see unmapped owners all the way to / and a group-writable
 * scratch folder. Model only the host above our private temporary directory.
 * Every path in the fixture retains its real type, owner and permissions.
 */
export function mockScratchParents() {
  const parents = new Set();
  for (let dir = dirname(realpathSync(tmpdir())); ; dir = dirname(dir)) {
    parents.add(dir);
    if (dir === dirname(dir)) {
      break;
    }
  }

  fs.lstat = new Proxy(fs.lstat, {
    async apply(lstat, receiver, args) {
      const [path] = args;
      const info = await Reflect.apply(lstat, receiver, args);
      if (parents.has(path) && info.isDirectory()) {
        info.uid = 0;
        info.mode &= ~0o022;
      }
      // The host's root-owned null device can also have an unmapped uid.
      if (path === '/dev/null' && info.isCharacterDevice()) {
        info.uid = 0;
      }
      return info;
    },
  });
  syncBuiltinESMExports();
}
