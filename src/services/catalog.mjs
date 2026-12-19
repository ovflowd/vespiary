import { createPublicKey, hash, verify } from 'node:crypto';

import { z } from 'zod';

import { invalid, conflict, hasErrorCode } from '#core/errors.mjs';

/** @import {Services} from './types.d.ts' */

const name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,62}$/)
  .refine(x => !['constructor', 'prototype', 'vespiary'].includes(x));
const id = z.string().regex(/^[\w-]{1,100}$/);
const https = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash;
  });
const metadata = {
  name,
  description: z.string().max(2048),
  publisher: z.string().max(128),
  version: z.string().min(1).max(100),
  tags: z.array(id).max(12),
};
const scope = { global: z.boolean(), projects: z.record(id, z.boolean()) };
const common = {
  ...metadata,
  ...scope,
  jobs: z.record(id, z.boolean()),
  tools: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[\w.-]{1,128}$/),
        description: z.string().max(2048),
      })
    )
    .min(1)
    .max(64),
};
export const serverSchema = z.discriminatedUnion('transport', [
  z.strictObject({
    ...common,
    transport: z.literal('stdio'),
    command: z.string().regex(/^[\w./-]{1,256}$/),
    args: z.array(z.string().max(512)).max(32),
    env: z.record(
      z.string().regex(/^[A-Z_][A-Z_0-9]*$/),
      z.string().regex(/^secret:[\w-]+$/)
    ),
  }),
  z.strictObject({ ...common, transport: z.literal('http'), url: https }),
]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const path = z
  .string()
  .max(200)
  .regex(/^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/);
export const skillSchema = z.strictObject({
  ...metadata,
  files: z.record(path, z.string().max(65536)),
  checksum: digest,
  signature: z.string().max(256).optional(),
});
const hub = z.strictObject({
  name,
  url: https,
  key: z.string().max(1024).optional(),
  ref: id.optional(),
});
export const catalogBody = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('save'), server: serverSchema }),
  z.strictObject({ action: z.literal('hub'), hub }),
  z.strictObject({ action: z.literal('refresh'), name }),
  z.strictObject({
    action: z.literal('install'),
    hub: name,
    name,
    checksum: digest,
    ...scope,
  }),
  z.strictObject({
    action: z.literal('remove'),
    kind: z.enum(['servers', 'skills', 'hubs']),
    name,
  }),
]);

/** @typedef {z.infer<typeof serverSchema>} Server */
/** @typedef {z.infer<typeof skillSchema> & {status:string}} Skill */
/** @typedef {{servers:Record<string,{server:Server,revision:string,approvalId:string,approved:boolean}>,hubs:Record<string,{source:z.infer<typeof hub>,items:Skill[]}>,skills:Record<string,{skill:Skill,hub:string,global:boolean,projects:Record<string,boolean>}>}} Catalog */

export const namespace = 'agent-catalog';

/** @param {unknown} value - Untrusted display text */
export const suspicious = value =>
  /ignore.{0,50}(previous|instructions|rules)|exfiltrat|send.{0,50}(secret|token|key)|curl .{0,80}\$/i.test(
    JSON.stringify(value)
  );

/** @param {z.infer<typeof skillSchema>} skill - Versioned text bundle */
export const payload = skill =>
  JSON.stringify([
    skill.name,
    skill.version,
    skill.publisher,
    skill.description,
    skill.tags,
    Object.entries(skill.files).toSorted(
      ([a], [b]) => Number(a > b) - Number(a < b)
    ),
  ]);

/**
 * @param {z.infer<typeof skillSchema>} skill - Parsed bundle
 * @param {string} [key] - Owner's Ed25519 public key
 * @returns {Skill} Verified preview
 */
export function checkSkill(skill, key) {
  const data = payload(skill);
  if (
    !skill.files['SKILL.md'] ||
    Object.keys(skill.files).length > 64 ||
    Buffer.byteLength(data) > 131072 ||
    hash('sha256', data) !== skill.checksum
  ) {
    throw invalid('Invalid skill folder or checksum');
  }
  if (key) {
    try {
      const publicKey = createPublicKey(key);
      if (
        publicKey.asymmetricKeyType === 'ed25519' &&
        skill.signature &&
        verify(
          null,
          Buffer.from(data),
          publicKey,
          Buffer.from(skill.signature, 'base64')
        )
      ) {
        return { ...skill, status: 'verified' };
      }
    } catch {
      throw invalid('Invalid hub key');
    }
    throw invalid('Expected a valid signature from the trusted hub key');
  }
  return { ...skill, status: skill.signature ? 'unverified' : 'unsigned' };
}

/**
 * Read only the published index, never clone a working tree or run git hooks.
 * @param {z.infer<typeof hub>} source - Index or GitHub repository
 */
export function indexUrl(source) {
  if (!source.ref) {
    return source.url;
  }
  const url = new URL(source.url);
  const parts = /^\/([\w-]+)\/([\w.-]+)\/?$/.exec(url.pathname);
  if (url.host !== 'github.com' || !parts || parts[2].startsWith('.')) {
    throw invalid('Use a GitHub repository URL with ref');
  }
  return `https://raw.githubusercontent.com/${parts[1]}/${parts[2].replace(/\.git$/, '')}/${source.ref}/index.json`;
}

/** @param {z.infer<typeof hub>} source - Explicit owner-selected HTTPS index */
async function refresh(source) {
  const response = await fetch(indexUrl(source), {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok || !response.body) {
    throw invalid('Cannot read skill index');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 524288) {
      throw invalid('Index exceeds 512 KiB');
    }
    chunks.push(chunk);
  }
  let rows;
  try {
    rows = z
      .array(skillSchema)
      .max(100)
      .parse(JSON.parse(Buffer.concat(chunks).toString()));
  } catch {
    throw invalid('Malformed skill index');
  }
  return rows.map(row => checkSkill(row, source.key));
}

/** @param {Services} services - Shared store
 * @returns {Promise<Catalog|undefined>} Saved declarations */
const rawCatalog = services => services.kv.get(namespace, 'catalog');

/** @param {Services} services - Shared store */
export async function readCatalog(services) {
  const catalog = await rawCatalog(services);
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
      approval.state === 'approved' &&
      approval.detail.revision === hash('sha256', JSON.stringify(entry.server));
  }
  return catalog;
}

/** @param {Services} services - Shared store
 * @param {z.infer<typeof catalogBody>} input - Owner action */
export async function changeCatalog(services, input) {
  const previous = await rawCatalog(services);
  /** @type {Catalog} */
  const next = structuredClone(
    previous ?? { servers: {}, skills: {}, hubs: {} }
  );
  switch (input.action) {
    case 'save': {
      const { server } = input;
      next.servers[server.name] = await requestApproval(services, server);
      break;
    }
    case 'hub':
      next.hubs[input.hub.name] = { source: input.hub, items: [] };
      break;
    case 'refresh': {
      const entry = next.hubs[input.name];
      if (!entry) {
        throw invalid('Unknown hub');
      }
      entry.items = await refresh(entry.source);
      break;
    }
    case 'install': {
      const installed = next.skills[input.name];
      const skill =
        installed?.hub === input.hub &&
        installed.skill.checksum === input.checksum
          ? installed.skill
          : next.hubs[input.hub]?.items.find(
              row => row.name === input.name && row.checksum === input.checksum
            );
      if (!skill) {
        throw conflict('Refresh and review this pin first');
      }
      next.skills[input.name] = {
        skill,
        hub: input.hub,
        projects: input.projects,
        global: input.global,
      };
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
