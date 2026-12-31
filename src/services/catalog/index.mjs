import { hash } from 'node:crypto';

import { invalid, conflict, hasErrorCode } from '#core/errors.mjs';
import { serverUpdate } from '#web/lib/server-update.mjs';

import { CATALOG_NAMESPACE } from '../constants.mjs';
import { canonical } from './canonical.mjs';
import { restoreHistory } from './history.mjs';
import { inspectIndex, serverSchema } from './hub-index.mjs';
import { mirror, updateHub } from './hubs.mjs';
import { bundledSkills, registryPage } from './market-sources.mjs';

/** @import { Services, Approval } from '../types.d.ts' */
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
/** @typedef {{source:Hub,items:Preview[],index?:string,signer?:string,snapshot?:{url:string,ref?:string,index?:string,imported:boolean}|null}} HubPublication */
/** @typedef {{sources?:Record<string,boolean>,registry?:Awaited<ReturnType<typeof registryPage>>,history?:Receipt[],servers:Record<string,{hub?:string,checksum?:string,server:Server,revision:string,approvalId:string,approved:boolean}>,hubs:Record<string,HubPublication>,skills:Record<string,{skill:Skill,hub:string,approvalId?:string,approved?:boolean,global:boolean,projects:Record<string,boolean>}>}} Catalog */

export const namespace = CATALOG_NAMESPACE;

/**
 * @param {unknown} value - Untrusted display text
 * @returns {boolean} Whether the text looks like a prompt injection or an
 * exfiltration attempt.
 */
export const suspicious = value =>
  /ignore.{0,50}(previous|instructions|rules)|exfiltrat|send.{0,50}(secret|token|key)|curl .{0,80}\$/i.test(
    JSON.stringify(value)
  );

/** @param {Services} services - Shared store
 * @returns {Promise<Catalog|undefined>} Saved declarations */
const rawCatalog = services => services.kv.get(namespace, 'catalog');

/**
 * @param {Services} services - Shared store
 * @returns {Promise<Catalog | undefined>} The stored catalog with approval
 * states resolved.
 */
export async function readCatalog(services) {
  const catalog = await rawCatalog(services);
  if (!catalog) {
    return;
  }
  await restoreHistory(services, catalog);
  for (const entry of Object.values(catalog.skills)) {
    entry.approved = await approvedSkill(services, entry);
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

/** @param {Services} services - Approval queue
 * @param {Catalog['skills'][string]} entry - Installed skill
 * @returns {Promise<boolean>} Whether the skill is verified or its exact pin
 * was approved.
 */
async function approvedSkill(services, entry) {
  if (entry.skill.status === 'verified') {
    return true;
  }
  const approval = await approvedRequest(services, entry.approvalId);
  return (
    approval?.kind === 'unsigned-skill' &&
    approval.detail.hub === entry.hub &&
    approval.detail.checksum === entry.skill.checksum &&
    approval.detail.name === entry.skill.name &&
    approval.detail.version === entry.skill.version
  );
}

/** Missing or expired decisions cannot authorize delivery.
 * @param {Services} services - Approval queue
 * @param {string} [id] - Request for this pin
 * @returns {Promise<Approval | undefined>} The request, only while it is
 * approved in a way that counts for it.
 */
async function approvedRequest(services, id) {
  if (!id) {
    return;
  }
  try {
    const approval = await services.approvals.get(id);
    return services.approvals.answerStands(approval).ok ? approval : undefined;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
  }
}

/** @param {Services} services - Shared store
 * @param {Action} input - Owner action
 * @param {(state:Catalog)=>void} [review] - Capture the version actually compared on write
 * @param {string} [requesterId] - The token that asks, which then may not
 * approve what this files, nor may another program of its person
 * @returns {Promise<{ bundle: string } | undefined>} The exported bundle, for
 * an export action.
 */
export async function changeCatalog(services, input, review, requesterId) {
  const previous = await rawCatalog(services);
  /** @type {Catalog} */
  const next = structuredClone(
    previous ?? { servers: {}, skills: {}, hubs: {} }
  );
  await restoreHistory(services, next);
  review?.(next);
  switch (input.action) {
    case 'source':
      next.sources = { ...next.sources, [input.name]: input.enabled };
      break;
    case 'sync':
      next.registry = await registryPage(next.sources);
      break;
    case 'save': {
      await saveServer(services, next, input, requesterId);
      break;
    }
    case 'hub':
      next.hubs[input.hub.name] = updateHub(
        next.hubs[input.hub.name],
        input.hub
      );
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
      const pin = reviewedSkill(next, input);
      Object.assign(pin, mergeScope(pin, input));
      break;
    }
    case 'install': {
      await install(services, next, input, requesterId);
      break;
    }
    case 'remove':
      remove(next, input);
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
  await services.eventsLog.changed('catalog');
}

/** @param {Services} services - Owner approval queue
 * @param {Server} server - Full declaration
 * @param {string} [requesterId] - The token that asks
 * @returns {Promise<{ server: Server, revision: string, approvalId: string,
 * approved: boolean }>} The pending entry awaiting the owner.
 */
async function requestApproval(services, server, requesterId) {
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
      requesterId,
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
 * @param {Extract<Action,{action:'install'}>} input - Reviewed pin
 * @param {string} [requesterId] - The token that asks */
async function install(services, next, input, requesterId) {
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
    const approval = await requestApproval(services, server, requesterId);
    next.servers[input.name] = {
      ...approval,
      hub: input.hub,
      checksum: input.checksum,
    };
  } else {
    const prior = next.skills[input.name];
    const scoped = await scopeApprovedSkill(services, prior, input);
    if (scoped) {
      return;
    }
    const approvalId = await skillApproval(
      services,
      entry.source,
      row,
      requesterId
    );
    next.skills[input.name] = {
      skill: row,
      hub: input.hub,
      ...(approvalId && { approvalId }),
      ...mergeScope(prior, input),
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

/** Keep an active approval when an install request only changes scope.
 * @param {Services} services - Approval queue
 * @param {Catalog['skills'][string]|undefined} prior - Installed skill
 * @param {Extract<Action,{action:'install'}>} input - Reviewed pin
 * @returns {Promise<boolean>} True when only the scope of the approved pin was
 * changed.
 */
async function scopeApprovedSkill(services, prior, input) {
  const changesScope =
    input.global !== undefined || input.projects !== undefined;
  if (
    changesScope &&
    prior?.hub === input.hub &&
    prior.skill.checksum === input.checksum
  ) {
    const approved = await approvedSkill(services, prior);
    if (approved) {
      Object.assign(prior, mergeScope(prior, input));
      return true;
    }
  }
  return false;
}

/** Only a new declaration can be saved or installed without a revision.
 * @param {Catalog['servers'][string]|undefined} prior - Installed server
 * @param {Extract<Action,{action:'save'|'install'|'remove'}>} input - Owner action
 * @param {string[]} [changes] - Differences to review before updating */
function checkRevision(prior, input, changes = []) {
  if (
    input.reviewedRevision !== prior?.revision ||
    (input.action === 'remove' && !prior)
  ) {
    const advice =
      changes.length && !input.reviewedRevision
        ? `Review changes and supply reviewedRevision. ${changes.join(' ')}`
        : 'Reload and review the current declaration.';
    throw conflict(`Server changed during review. ${advice}`);
  }
}

/** @param {Catalog['servers'][string]|undefined} prior - Installed revision
 * @param {Server} published - Rechecked server
 * @param {Extract<Action,{action:'install'}>} input - Owner review
 * @returns {Server} The declaration to store, with the reviewed scope.
 */
function reviewedServer(prior, published, input) {
  if (!prior) {
    checkRevision(prior, input);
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
  checkRevision(prior, input, changes);
  return serverSchema.parse({ ...server, ...mergeScope(prior.server, input) });
}

/** @param {Catalog} next - Catalog update
 * @param {Extract<Action,{action:'remove'}>} input - Reviewed installation */
function remove(next, input) {
  if (input.kind === 'servers') {
    checkRevision(next.servers[input.name], input);
  } else if (input.kind === 'skills') {
    reviewedSkill(next, input);
  }
  delete next[input.kind][input.name];
}

/** Check the installed skill even if its hub is gone.
 * @param {Catalog} next - Catalog update
 * @param {Extract<Action,{action:'scope'|'remove'}>} input - Exact pin
 * @returns {Catalog['skills'][string]} The installed pin that matches the
 * input.
 */
function reviewedSkill(next, input) {
  const pin = next.skills[input.name];
  if (!pin || pin.hub !== input.hub || pin.skill.checksum !== input.checksum) {
    throw conflict('Review the current pin first');
  }
  return pin;
}

/** Keep unedited overrides when switching versions or editing a pin.
 * @param {Pick<Server,'projects'|'global'>|undefined} previous - Existing pin
 * @param {Extract<Action,{checksum:string}>} input - Scope patch
 * @returns {{ projects: Record<string, boolean>, global: boolean }} The
 * previous scope with the patch applied.
 */
function mergeScope(previous, input) {
  return {
    projects: { ...previous?.projects, ...input.projects },
    global: input.global ?? previous?.global ?? false,
  };
}

/** Bind each unsigned exception to the exact reviewed publication.
 * @param {Services} services - Approval queue
 * @param {Hub} source - Owner trust settings
 * @param {Skill} row - Rechecked pin
 * @param {string} [requesterId] - The token that asks
 * @returns {Promise<string | undefined>} The approval request id; nothing for a
 * verified skill.
 */
async function skillApproval(services, source, row, requesterId) {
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
      requesterId,
      timeoutSec: 86400,
    },
    { system: true }
  );
  return approval.id;
}

/** @param {Catalog} next - Catalog
 * @param {string} hub - Source
 * @returns {HubPublication | undefined} The bundled or synced publication of
 * the hub.
 */
function publication(next, hub) {
  return hub === 'vespiary' && next.sources?.vespiary !== false
    ? bundledSkills()
    : next.hubs[hub];
}

/** @param {Services} services - Approval queue
 * @param {Catalog} next - Catalog
 * @param {Extract<Action,{action:'save'}>} input - Edited declaration
 * @param {string} [requesterId] - The token that asks */
async function saveServer(services, next, input, requesterId) {
  const { server } = input;
  const prior = next.servers[server.name];
  checkRevision(prior, input);
  const approval = await requestApproval(services, server, requesterId);
  next.servers[server.name] = {
    ...approval,
    hub: prior?.hub ?? '',
    checksum: prior?.checksum,
  };
}
