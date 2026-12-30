/**
 * Loaded with `--import` before `bin/vespiary.mjs`, to look at how the commands
 * agents run start. The environment says what to do:
 *
 * - `TEST_WHOLE_CLI`: runs them with the whole CLI, as every other command.
 * - `TEST_AS_ROOT`: lets the process take itself for root's.
 * - `TEST_BROKEN`: the end of the name of a module that cannot be loaded.
 * - `TEST_LOADED`: a file to list the loaded modules in.
 */
import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const { TEST_AS_ROOT, TEST_BROKEN, TEST_LOADED, TEST_WHOLE_CLI } = process.env;
/** @type {string[]} */
const loaded = [];

registerHooks({
  load(url, context, nextLoad) {
    loaded.push(url);

    if (TEST_BROKEN && url.endsWith(TEST_BROKEN)) {
      throw new Error('this module is broken');
    }

    return TEST_WHOLE_CLI && url.endsWith('/src/cli/agent-commands.mjs')
      ? {
          format: 'module',
          shortCircuit: true,
          source: "export { run as runAgentCommand } from './index.mjs';",
        }
      : nextLoad(url, context);
  },
});

if (TEST_AS_ROOT) {
  process.getuid = () => 0;
}

if (TEST_LOADED) {
  process.on('exit', () => {
    writeFileSync(TEST_LOADED, JSON.stringify(loaded));
  });
}
