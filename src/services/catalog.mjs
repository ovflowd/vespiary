import { hash } from 'node:crypto';

import { invalid, conflict, hasErrorCode } from '#core/errors.mjs';
import { serverUpdate } from '#web/lib/server-update.mjs';

import { canonical } from './canonical.mjs';
import { packIndex, unpackIndex } from './hub-bundle.mjs';
import {
  inspectIndex,
  refresh,
  serverSchema,
  validateHub,
} from './hub-index.mjs';
import { bundledSkills, registryPage } from './market-sources.mjs';

/** @import {Services} from './types.d.ts' */
export { canonical };
export {
  catalogBody,
  inspectIndex,
  checkSkill,
  indexUrl,
  payload,
  serverSchema,
  skillSchema,
} from './hub-index.mjs';
/** @import {Server, Skill, Hub, Preview,Action} from './hub-index.mjs' */

/** @typedef {{at:number,hub:string,name:string,version:string,checksum:string,kind:string,signer:string,previous:string,hash:string}} Receipt */
/** @typedef {{sources?:Record<string,boolean>,registry?:Awaited<ReturnType<typeof registryPage>>,history?:Receipt[],servers:Record<string,{hub?:string,checksum?:string,server:Server,revision:string,approvalId:string,approved:boolean}>,hubs:Record<string,{source:Hub,items:Preview[],index?:string,signer?:string}>,skills:Record<string,{skill:Skill,hub:string,approvalId?:string,approved?:boolean,global:boolean,projects:Record<string,boolean>}>}} Catalog */

export const namespace = 'agent-catalog';

/** @param {unknown} value - Untrusted display text */
export const suspicious = value =>
  /ignore.{0,50}(previous|instructions|rules)|exfiltrat|send.{0,50}(secret|token|key)|curl .{0,80}\$/i.test(
    JSON.stringify(value)
  );

/** @param {Catalog} catalog - Atomic installation state */
function restoreHistory(catalog) {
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
  // Older catalogs kept provenance only in the receipt chain. Never search
  // past a newer install of the same name to match an unrelated old version.
  for (const [name, entry] of Object.entries(catalog.servers)) {
    if (entry.checksum || entry.hub === '') {
      continue;
    }
    const pin = latest.get(name);
    if (
      pin &&
      pin.version === entry.server.version &&
      (!entry.hub || entry.hub === pin.hub)
    ) {
      entry.hub = pin.hub;
      entry.checksum = pin.checksum;
    }
  }
}

/** @param {Services} services - Shared store
 * @returns {Promise<Catalog|undefined>} Saved declarations */
const rawCatalog = services => services.kv.get(namespace, 'catalog');

/** @param {Services} services - Shared store */
export async function readCatalog(services) {
  const catalog = await rawCatalog(services);
  if (!catalog) {
    return;
  }
  restoreHistory(catalog);
  for (const entry of Object.values(catalog.skills)) {
    if (entry.skill.status === 'verified') {
      entry.approved = true;
      continue;
    }
    const approval = await approvedRequest(services, entry.approvalId);
    entry.approved =
      approval?.kind === 'unsigned-skill' &&
      approval.detail.hub === entry.hub &&
      approval.detail.checksum === entry.skill.checksum &&
      approval.detail.name === entry.skill.name &&
      approval.detail.version === entry.skill.version;
  }
  for (const entry of Object.values(catalog.servers)) {
    const approval = await approvedRequest(services, entry.approvalId);
    entry.approved =
      approval?.kind === 'mcp-server' &&
      typeof approval.detail.server === 'object' &&
      approval.detail.revision === entry.revision &&
      approval.detail.revision === hash('sha256', JSON.stringify(entry.server));
  }
  return catalog;
}

/** Missing or expired decisions cannot authorize delivery.
 * @param {Services} services - Approval queue
 * @param {string} [id] - Request for this pin */
async function approvedRequest(services, id) {
  if (!id) {
    return;
  }
  try {
    const approval = await services.approvals.get(id);
    return approval.state === 'approved' ? approval : undefined;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
  }
}

/** @param {Services} services - Shared store
 * @param {Action} input - Owner action
 * @param {(state:Catalog)=>void} [review] - Capture the version actually compared on write */
export async function changeCatalog(services, input, review) {
  const previous = await rawCatalog(services);
  /** @type {Catalog} */
  const next = structuredClone(
    previous ?? { servers: {}, skills: {}, hubs: {} }
  );
  restoreHistory(next);
  review?.(next);
  switch (input.action) {
    case 'source':
      next.sources = { ...next.sources, [input.name]: input.enabled };
      break;
    case 'sync':
      next.registry = await registryPage(next.sources);
      break;
    case 'save': {
      await saveServer(services, next, input);
      break;
    }
    case 'hub':
      validateHub(input.hub);
      next.hubs[input.hub.name] = { source: input.hub, items: [] };
      break;
    case 'import':
    case 'refresh':
    case 'export': {
      const answer = await mirror(next, input);
      if (answer) {
        return answer;
      }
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
 * @param {Extract<Action,{action:'install'}>} input - Reviewed pin */
async function install(services, next, input) {
  const entry = publication(next, input.hub);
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
    const server = reviewedServer(next.servers[input.name], row.server, input);
    const approval = await requestApproval(services, server);
    next.servers[input.name] = {
      ...approval,
      hub: input.hub,
      checksum: input.checksum,
    };
  } else {
    const approvalId = await skillApproval(services, entry.source, row);
    next.skills[input.name] = {
      skill: row,
      hub: input.hub,
      ...(approvalId && { approvalId }),
      ...mergeScope(next.skills[input.name], input),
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

/** @param {Catalog['servers'][string]|undefined} prior - Installed revision
 * @param {Server} published - Rechecked server
 * @param {Extract<Action,{action:'install'}>} input - Owner review */
function reviewedServer(prior, published, input) {
  if (input.reviewedRevision && input.reviewedRevision !== prior?.revision) {
    throw conflict('Server changed during review');
  }
  if (!prior) {
    if (input.global === undefined || !input.projects) {
      throw invalid('Select global and project scope for the server');
    }
    return {
      ...published,
      global: input.global,
      projects: input.projects,
      jobs: {},
    };
  }
  const { server, changes } = serverUpdate(prior, input.hub, published);
  if (changes.length && !input.reviewedRevision) {
    throw conflict(
      `Review changes and supply reviewedRevision. ${changes.join(' ')}`
    );
  }
  return serverSchema.parse({ ...server, ...mergeScope(prior.server, input) });
}

/** Limit scope changes to an already installed version, even if its hub is gone.
 * @param {Catalog} next - Catalog update
 * @param {Extract<Action,{checksum:string}>} input - Exact pin */
function changeScope(next, input) {
  const pin = next.skills[input.name];
  if (pin?.hub !== input.hub || pin.skill.checksum !== input.checksum) {
    throw conflict('Review the current pin first');
  }
  Object.assign(pin, mergeScope(pin, input));
}

/** Keep unedited overrides when switching versions or editing a pin.
 * @param {Pick<Server,'projects'|'global'>|undefined} previous - Existing pin
 * @param {Extract<Action,{checksum:string}>} input - Scope patch */
function mergeScope(previous, input) {
  return {
    projects: { ...previous?.projects, ...input.projects },
    global: input.global ?? previous?.global ?? false,
  };
}

/** Bind each unsigned exception to the exact reviewed publication.
 * @param {Services} services - Approval queue
 * @param {Hub} source - Owner trust settings
 * @param {Skill} row - Rechecked pin */
async function skillApproval(services, source, row) {
  if (row.status === 'verified') {
    return;
  }
  if (!source.trustUnsigned) {
    throw invalid(
      'Skill requires a verified signature from a trusted hub key. An owner can explicitly trust unsigned content for this hub.'
    );
  }
  const approval = await services.approvals.create(
    {
      kind: 'unsigned-skill',
      summary: `Approve unsigned skill ${row.name} ${row.version} from ${source.name}? Agents follow these instructions and no trusted publisher vouches for them.`,
      detail: {
        hub: source.name,
        name: row.name,
        version: row.version,
        checksum: row.checksum,
      },
      requestedBy: 'catalog',
      timeoutSec: 86400,
    },
    { system: true }
  );
  return approval.id;
}

/** @param {Catalog} next - Atomic catalog
 * @param {Extract<Action,{action:'import'|'refresh'|'export'}>} input - Mirror action */
async function mirror(next, input) {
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
}

/** @param {Catalog} next - Catalog
 * @param {string} hub - Source */
function publication(next, hub) {
  return hub === 'vespiary' && next.sources?.vespiary !== false
    ? bundledSkills()
    : next.hubs[hub];
}

/** @param {Services} services - Approval queue
 * @param {Catalog} next - Catalog
 * @param {Extract<Action,{action:'save'}>} input - Edited declaration */
async function saveServer(services, next, { server, reviewedRevision }) {
  const prior = next.servers[server.name];
  if (reviewedRevision !== prior?.revision) {
    throw conflict(
      'Server changed during review. Reload and review the current declaration.'
    );
  }
  const approval = await requestApproval(services, server);
  next.servers[server.name] = {
    ...approval,
    hub: prior?.hub ?? '',
    checksum: prior?.checksum,
  };
}
