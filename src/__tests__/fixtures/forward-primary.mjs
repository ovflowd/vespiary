// A primary that holds SSH connections, as a process of its own, so that a test can kill it. Its arguments are its
// home, its admin socket and the port its nodes find it at. It says `up` once it answers.
import { mock } from 'node:test';

import * as constants from '#cluster/constants.mjs';

const [home = '', socket = '', port = ''] = process.argv.slice(2);

mock.module('#cluster/constants.mjs', {
  namedExports: { ...constants, FORWARD_PORT: Number(port) },
});

const { createClusterModule } = await import('#cluster/index.mjs');
const { createForwardsModule } = await import('#cluster/forwards.mjs');
const { createSourcesModule } = await import('#sources/index.mjs');
const { loadBootstrapConfig } = await import('#config/bootstrap.mjs');
const { createLogger } = await import('#core/logger.mjs');
const { startDaemon } = await import('#src/daemon.mjs');

const env = {
  VESPIARY_HOME: home,
  VESPIARY_LISTEN_HOST: '127.0.0.1',
  VESPIARY_LISTEN_PORT: '0',
};
const config = await loadBootstrapConfig({ env });

await startDaemon({
  env,
  config: { ...config, socket },
  log: createLogger({ level: 'silent' }),
  modules: [
    createClusterModule(),
    createForwardsModule(),
    // Removes the files that a crash left.
    createSourcesModule(),
  ],
});
process.stdout.write('up\n');
