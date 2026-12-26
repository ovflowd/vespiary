import { createPublicKey, hash, verify } from 'node:crypto';
import { join } from 'node:path';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';

import { canonical } from './canonical.mjs';

const name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,62}$/)
  .refine(x => !['constructor', 'prototype', 'vespiary'].includes(x));
const id = z.string().regex(/^[\w-]{1,100}$/);
const https = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine(value => {
    if (!URL.canParse(value)) {
      return false;
    }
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
const policy = z.enum(['allow', 'ask', 'once', 'deny']).optional();
const common = {
  policy,
  ...metadata,
  ...scope,
  jobs: z.record(id, z.boolean()),
  tools: z
    .array(
      z.strictObject({
        policy,
        name: z.string().regex(/^[\w.-]{1,128}$/),
        description: z.string().max(2048),
      })
    )
    .min(1)
    .max(64)
    .refine(tools => new Set(tools.map(t => t.name)).size === tools.length),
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
const reviewedRevision = digest.optional();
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
const serverEntry = z.strictObject({
  server: serverSchema,
  checksum: digest,
  signature: z.string().max(256).optional(),
});
const items = z.array(z.union([skillSchema, serverEntry])).max(100);
const signed = z.strictObject({
  entries: items,
  signature: z.base64().length(88),
});
const directory = z
  .string()
  .regex(/^\/[^\0]+$/)
  .max(2048);
const hub = z.strictObject({
  kind: z.enum(['servers', 'skills', 'mixed']).optional(),
  name,
  url: z.union([https, directory, z.literal('offline')]),
  keys: z.array(z.string().min(1).max(1024)).min(1).max(16).optional(),
  revoked: z.array(digest).max(128).optional(),
  key: z.string().min(1).max(1024).optional(),
  ref: id.optional(),
  trustUnsigned: z.boolean().optional(),
});
const bundle = z.string().max(702000);
const save = { server: serverSchema, reviewedRevision };
const pin = {
  hub: z.union([name, z.literal('vespiary')]),
  name,
  checksum: digest,
  global: scope.global.optional(),
  projects: scope.projects.optional(),
};

export const catalogBody = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('source'),
    name: z.enum(['ollama', 'vespiary', 'registry']),
    enabled: z.boolean(),
  }),
  z.strictObject({ action: z.literal('sync'), name: z.literal('registry') }),
  z.strictObject({ action: z.literal('save'), ...save }),
  z.strictObject({ action: z.literal('hub'), hub }),
  z.strictObject({ action: z.literal('refresh'), name }),
  z.strictObject({ action: z.literal('import'), name, bundle }),
  z.strictObject({ action: z.literal('export'), name }),
  z.strictObject({ action: z.literal('install'), ...pin, reviewedRevision }),
  z.strictObject({ action: z.literal('scope'), ...pin }),
  z.strictObject({
    action: z.literal('remove'),
    kind: z.enum(['servers', 'skills', 'hubs']),
    name,
    reviewedRevision,
    hub: pin.hub.optional(),
    checksum: digest.optional(),
  }),
]);

/** @typedef {z.infer<typeof serverSchema>} Server */
/** @typedef {z.infer<typeof skillSchema> & {status:string}} Skill */
/** @typedef {z.infer<typeof hub>} Hub */
/** @typedef {Skill | (z.infer<typeof serverEntry> & {name:string,status:string})} Preview */
/**
 * @param {z.infer<typeof skillSchema>} skill - Versioned text bundle
 * @returns {string} The canonical text of the skill that signatures and
 * checksums cover.
 */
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
  // Only ASCII relative paths with canonical segments pass the schema.
  const paths = Object.keys(skill.files).map(file => file.toLowerCase());
  const files = new Set(paths);
  if (files.size !== paths.length) {
    throw invalid('Duplicate skill file path');
  }
  for (const file of paths) {
    let slash = file.indexOf('/');
    while (slash !== -1) {
      if (files.has(file.slice(0, slash))) {
        throw invalid('Skill path is both a file and a directory');
      }
      slash = file.indexOf('/', slash + 1);
    }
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
 * @returns {string} Where to fetch the index; a GitHub ref resolves to its raw
 * file.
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

/**
 * @param {Hub} source - Owner-selected index or directory
 * @returns {Promise<string>} The raw index text, at most about 512 KiB.
 */
export async function refresh(source) {
  if (source.url === 'offline') {
    throw invalid('Import a bundle for this hub');
  }
  if (source.url.startsWith('/')) {
    const text = await readTextFile(join(source.url, 'index.json'), {
      maxBytes: 524289,
    });
    if (!text) {
      throw invalid('Cannot read local index');
    }
    return text;
  }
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
  return Buffer.concat(chunks).toString();
}

/** @param {Hub} source - Owner trust settings
 * @param {string} index - Complete publication
 * @returns {{ source: Hub, index: string, items: Preview[], signer: string }}
 * The verified entries and who signed them.
 */
export function inspectIndex(source, index) {
  if (Buffer.byteLength(index) > 524288) {
    throw invalid('Index exceeds 512 KiB');
  }
  let raw = parseIndex(index);
  const keys = source.keys ?? (source.key ? [source.key] : []);
  let signer = 'unsigned';
  /** @type {string|undefined} */
  let key;
  if (keys.length) {
    const envelope = signed.safeParse(raw);
    if (!envelope.success) {
      throw invalid('Expected signed index with a valid signature');
    }
    const trusted = verifyPublisher(source, keys, envelope.data);
    key = trusted.key;
    signer = trusted.signer;
    raw = envelope.data.entries;
  }
  const result = items.safeParse(raw);
  if (!result.success) {
    throw invalid('Malformed hub entries');
  }
  const previews = result.data.map(row => {
    if (
      (source.kind === 'servers' && !('server' in row)) ||
      (source.kind === 'skills' && 'server' in row)
    ) {
      throw invalid('Unexpected publication kind');
    }
    if (!('server' in row)) {
      return checkSkill(row, key);
    }
    const data = canonical(row.server);
    if (hash('sha256', data) !== row.checksum) {
      throw invalid('Invalid server checksum');
    }
    if (
      key &&
      (!row.signature ||
        !verify(
          null,
          Buffer.from(data),
          key,
          Buffer.from(row.signature, 'base64')
        ))
    ) {
      throw invalid('Invalid server signature');
    }
    return {
      ...row,
      name: row.server.name,
      status: key ? 'verified' : 'unsigned',
    };
  });
  return { source, index, items: previews, signer };
}

/**
 * @param {string} index - Publication text
 * @returns {any} The parsed JSON, not yet validated.
 */
function parseIndex(index) {
  try {
    // JSON.parse silently drops repeated keys, including escaped file names.
    let keys = 0;
    const parsed = JSON.parse(index, (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        keys += Object.keys(value).length;
      }
      return value;
    });
    const separators =
      index.replaceAll(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
    if (keys !== separators) {
      throw invalid('Duplicate index key');
    }
    return parsed;
  } catch {
    throw invalid('Malformed hub index');
  }
}

/** @param {Hub} source - Owner-supplied location and public keys */
export function validateHub(source) {
  if (source.trustUnsigned && (source.keys || source.key)) {
    throw invalid('Unsigned trust is only available for hubs without keys');
  }
  if (source.keys && source.key) {
    throw invalid('Use key or keys');
  }
  if (source.ref) {
    if (!source.url.startsWith('https://')) {
      throw invalid('Use an HTTPS GitHub repository URL with ref');
    }
    indexUrl(source);
  }
  for (const pem of source.keys ?? (source.key ? [source.key] : [])) {
    if (!pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) {
      throw invalid('Use only public PEM keys');
    }
  }
}

/** @param {Hub} source - Owner trust
 * @param {string[]} keys - Candidate public keys
 * @param {z.infer<typeof signed>} envelope - Publication
 * @returns {{ key: string, signer: string }} The trusted key that matched and
 * its short fingerprint.
 */
function verifyPublisher(source, keys, envelope) {
  let key;
  let signer = '';
  const bytes = Buffer.from(canonical(envelope.entries));
  for (const pem of keys) {
    try {
      const pub = createPublicKey(pem);
      const fingerprint = hash(
        'sha256',
        pub.export({ type: 'spki', format: 'der' })
      );
      if (
        pub.asymmetricKeyType === 'ed25519' &&
        !source.revoked?.includes(fingerprint) &&
        verify(null, bytes, pub, Buffer.from(envelope.signature, 'base64'))
      ) {
        signer = fingerprint;
        key = pem;
        break;
      }
    } catch {
      throw invalid('Invalid publisher key');
    }
  }
  if (!key) {
    throw invalid('Invalid index signature or revoked publisher');
  }
  return { key, signer };
}
/** @typedef {z.infer<typeof catalogBody>} Action */
