import { hash } from 'node:crypto';

import { invalid, conflict, hasErrorCode } from '#core/errors.mjs';

import { packIndex, unpackIndex } from './hub-bundle.mjs';
import { canonical, inspectIndex, refresh, validateHub } from './hub-index.mjs';

/** @import {Services} from './types.d.ts' */
export {
  catalogBody,
  canonical,
  inspectIndex,
  checkSkill,
  indexUrl,
  payload,
  serverSchema,
  skillSchema,
} from './hub-index.mjs';
/** @import {Server, Skill, Hub, Preview,Action} from './hub-index.mjs' */

/** @typedef {{at:number,hub:string,name:string,version:string,checksum:string,kind:string,signer:string,previous:string,hash:string}} Receipt */
/** @typedef {{history?:Receipt[],servers:Record<string,{server:Server,revision:string,approvalId:string,approved:boolean}>,hubs:Record<string,{source:Hub,items:Preview[],index?:string,signer?:string}>,skills:Record<string,{skill:Skill,hub:string,global:boolean,projects:Record<string,boolean>}>}} Catalog */

export const namespace = 'agent-catalog';

/** @param {unknown} value - Untrusted display text */
export const suspicious = value =>
  /ignore.{0,50}(previous|instructions|rules)|exfiltrat|send.{0,50}(secret|token|key)|curl .{0,80}\$/i.test(
    JSON.stringify(value)
  );

/** @param {Catalog} catalog - Atomic installation state */
function verifyHistory(catalog) {
  let previous = '';
  for (const { hash: expected, ...row } of catalog.history ?? []) {
    if (
      previous !== row.previous ||
      hash('sha256', canonical(row)) !== expected
    ) {
      throw conflict('Invalid catalog history');
    }
    previous = expected;
  }
}

/** @param {Services} services - Shared store
 * @returns {Promise<Catalog|undefined>} Saved declarations */
const rawCatalog = services => services.kv.get(namespace, 'catalog');

/** @param {Services} services - Shared store */
export async function readCatalog(services) {
  const catalog = await rawCatalog(services);
  if (catalog) {
    verifyHistory(catalog);
  }
  for (const entry of Object.values(catalog?.servers ?? {})) {
    let approval;
    try {
      approval = await services.approvals.get(entry.approvalId);
    } catch (error) {
      if (!hasErrorCode(error, 'E_NOT_FOUND')) {
        throw error;
      }
      entry.approved = false;
      continue;
    }
    entry.approved =
      approval.kind === 'mcp-server' &&
      typeof approval.detail.server === 'object' &&
      approval.detail.revision === entry.revision &&
      approval.state === 'approved' &&
      approval.detail.revision === hash('sha256', JSON.stringify(entry.server));
  }
  return catalog;
}

/** @param {Services} services - Shared store
 * @param {Action} input - Owner action */
export async function changeCatalog(services, input) {
  const previous = await rawCatalog(services);
  /** @type {Catalog} */
  const next = structuredClone(
    previous ?? { servers: {}, skills: {}, hubs: {} }
  );
  verifyHistory(next);
  switch (input.action) {
    case 'save': {
      const { server } = input;
      next.servers[server.name] = await requestApproval(services, server);
      break;
    }
    case 'hub':
      validateHub(input.hub);
      next.hubs[input.hub.name] = { source: input.hub, items: [] };
      break;
    case 'import':
    case 'export':
    case 'refresh': {
      const entry = next.hubs[input.name];
      if (!entry) {
        throw invalid('Unknown hub');
      }
      if (input.action === 'export') {
        if (!entry.index) {
          throw invalid('Refresh before exporting');
        }
        inspectIndex(entry.source, entry.index);
        return { bundle: packIndex(entry.index) };
      }
      let index;
      if (input.action === 'import') {
        index = unpackIndex(input.bundle);
      } else {
        index = await refresh(entry.source);
      }
      next.hubs[input.name] = inspectIndex(entry.source, index);
      break;
    }
    case 'scope': {
      changeScope(next, input);
      break;
    }
    case 'install': {
      await install(services, next, input);
      break;
    }
    case 'remove':
      delete next[input.kind][input.name];
      break;
  }
  await persist(services, previous, next);
}

/** @param {Services} services - Storage
 * @param {Catalog | undefined} previous - Reviewed state
 * @param {Catalog} next - Updated state */
async function persist(services, previous, next) {
  if (Buffer.byteLength(JSON.stringify(next)) > 4194304) {
    throw invalid('Catalog exceeds 4 MiB');
  }
  const saved = await services.kv.compareAndSet(
    namespace,
    'catalog',
    previous,
    next
  );
  if (!saved) {
    throw conflict('Catalog changed during review');
  }
}

/** @param {Services} services - Owner approval queue
 * @param {Server} server - Full declaration */
async function requestApproval(services, server) {
  const revision = hash('sha256', JSON.stringify(server));
  const warning = suspicious(server)
    ? ' Possible instruction override or data exfiltration.'
    : '';
  const approval = await services.approvals.create(
    {
      kind: 'mcp-server',
      summary: `Allow MCP server ${server.name}? Review untrusted tools, launch settings and scope.${warning}`,
      detail: { revision, server },
      requestedBy: 'catalog',
      timeoutSec: 86400,
    },
    { system: true }
  );
  return {
    server,
    revision,
    approvalId: approval.id,
    approved: false,
  };
}

/** @param {Services} services - Store and approvals
 * @param {Catalog} next - Atomic catalog update
 * @param {Extract<Action,{checksum:string}>} input - Reviewed pin */
async function install(services, next, input) {
  const entry = next.hubs[input.hub];
  if (!entry?.index) {
    throw conflict('Refresh and review this pin first');
  }
  const { items: rows, signer } = inspectIndex(entry.source, entry.index);
  const row = rows.find(
    r => r.name === input.name && r.checksum === input.checksum
  );
  if (!row) {
    throw conflict('Refresh and review this pin first');
  }
  const isServer = 'server' in row;
  if (isServer) {
    const server = {
      ...row.server,
      global: input.global,
      projects: input.projects,
      jobs: {},
    };
    next.servers[input.name] = await requestApproval(services, server);
  } else {
    next.skills[input.name] = {
      skill: row,
      hub: input.hub,
      projects: input.projects,
      global: input.global,
    };
  }
  const history = (next.history ??= []);
  const receipt = {
    at: Date.now(),
    hub: input.hub,
    name: input.name,
    kind: isServer ? 'server' : 'skill',
    version: isServer ? row.server.version : row.version,
    checksum: input.checksum,
    signer,
    previous: history.at(-1)?.hash ?? '',
  };
  history.push({ ...receipt, hash: hash('sha256', canonical(receipt)) });
}

/** Limit scope changes to an already installed version, even if its hub is gone.
 * @param {Catalog} next - Catalog update
 * @param {Extract<Action,{checksum:string}>} input - Exact pin */
function changeScope(next, input) {
  const pin = next.skills[input.name];
  if (pin?.hub !== input.hub || pin.skill.checksum !== input.checksum) {
    throw conflict('Review the current pin first');
  }
  pin.global = input.global;
  pin.projects = input.projects;
}
