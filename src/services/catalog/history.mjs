import { hash } from 'node:crypto';

import { conflict } from '#core/errors.mjs';

import { canonical } from './canonical.mjs';

/** @import {Catalog, Receipt} from './catalog.mjs' */
/** @import {Services} from './types.d.ts' */

/** @param {Services} services - Legacy installation audit
 * @param {Catalog} catalog - Atomic installation state */
export async function restoreHistory(services, catalog) {
  let previous = '';
  const latest = new Map();
  for (const { hash: expected, ...row } of catalog.history ?? []) {
    if (
      previous !== row.previous ||
      hash('sha256', canonical(row)) !== expected
    ) {
      throw conflict('Invalid catalog history');
    }
    previous = expected;
    if (row.kind === 'server') {
      latest.set(row.name, row);
    }
  }
  for (const [name, entry] of Object.entries(catalog.servers)) {
    const pin = latest.get(name);
    if (
      entry.checksum ||
      entry.hub === '' ||
      !pin ||
      entry.server.version !== pin.version ||
      (entry.hub && entry.hub !== pin.hub)
    ) {
      continue;
    }
    await recoverServerPin(services, entry, pin);
  }
}

/** Match the install's selected scope against the declaration it approved.
 * @param {Services} services - Legacy installation audit
 * @param {Catalog['servers'][string]} entry - Current declaration
 * @param {Receipt} pin - Latest server installation receipt */
async function recoverServerPin(services, entry, pin) {
  const installed = await services.audit.catalogInstall(
    pin.name,
    entry.approvalId
  );
  if (
    installed &&
    installed.data.hub === pin.hub &&
    installed.data.checksum === pin.checksum &&
    installed.data.global === entry.server.global &&
    canonical(installed.data.projects) === canonical(entry.server.projects)
  ) {
    entry.hub = pin.hub;
    entry.checksum = pin.checksum;
  }
}
