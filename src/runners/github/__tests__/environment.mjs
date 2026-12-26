import { readFile, stat } from 'node:fs/promises';

import { runnerLayout } from '#runners/manifest.mjs';
/** @import {RunnerManifest} from '#runners/types.d.ts' */
/** @import {createCiDriver} from '#test/ci-driver.mjs' */

/** Observe each unit's environment before the fake driver consumes it.
 * @param {ReturnType<typeof createCiDriver>} driver - Test driver
 * @param {RunnerManifest} manifest - Slot layout
 * @param {string[]} files - Captured contents
 * @param {(mode:string)=>void} observeMode - Suite-specific mode check
 */
export const captureEnvironment = (driver, manifest, files, observeMode) => {
  const start = driver.start.bind(driver);
  driver.start = async unit => {
    const n = Number(/@(\d+)/.exec(unit)?.[1]);
    const file = runnerLayout(manifest).ciEnv(n);
    const info = await stat(file);
    observeMode((info.mode & 0o777).toString(8));

    const text = await readFile(file, 'utf8');
    files.push(text);
    await start(unit);
  };
};
