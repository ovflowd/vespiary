import { rm } from 'node:fs/promises';
/** @import {TestServices} from '#test/types.d.ts' */

/** Let simulated workers exit before removing their services and files.
 * @param {{stopAll():Promise<void>}} driver - Fake service manager
 * @param {TestServices} services - Harness
 * @param {string} dir - Temporary installation
 */
export const cleanupRunner = async (driver, services, dir) => {
  await driver.stopAll();
  await services.cleanup();
  await rm(dir, { recursive: true, force: true });
};
