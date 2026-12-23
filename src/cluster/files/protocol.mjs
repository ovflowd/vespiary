import { z } from 'zod';

import {
  FILE_CHUNK_BYTES,
  FILE_MODES,
  MAX_FILE_BYTES,
  MAX_FILE_NAME,
  MAX_FILE_PATH,
  MAX_LS_DEPTH,
  MAX_LS_ENTRIES,
} from './constants.mjs';

/** The file ops a primary may ask a node, on top of the tunnel's reads. */
export const FILE_OPS = /** @type {const} */ ([
  'files.roots',
  'files.ls',
  'files.stat',
  'files.read',
  'files.write',
  'files.commit',
]);

const rootName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/i);
const relPath = z.string().max(MAX_FILE_PATH);
const upload = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'not an upload id');
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.number().int().min(0).max(MAX_FILE_BYTES);
// Base64 grows 4/3; anything longer than a chunk's worth is refused before
// it is decoded.
const chunk = z
  .string()
  .max(Math.ceil(FILE_CHUNK_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);
// Negative for a file dated before 1970.
const time = z.number();

const entry = z.strictObject({
  path: relPath,
  type: z.enum(['file', 'dir', 'link', 'other']),
  size: z.number().int().min(0),
  mtime: time,
});

/** The parameters of each file op, checked on the node before it acts. */
export const FILE_OP_PARAMS = Object.freeze({
  'files.roots': z.strictObject({}),
  'files.ls': z.strictObject({
    root: rootName,
    path: relPath.optional(),
    depth: z.number().int().min(1).max(MAX_LS_DEPTH).optional(),
  }),
  'files.stat': z.strictObject({
    root: rootName,
    path: relPath,
    hash: z.boolean().optional(),
  }),
  'files.read': z.strictObject({
    root: rootName,
    path: relPath.min(1),
    offset: size,
    length: z.number().int().min(1).max(FILE_CHUNK_BYTES).optional(),
  }),
  'files.write': z.strictObject({
    root: rootName,
    upload,
    offset: size,
    size,
    data: chunk,
  }),
  'files.commit': z.strictObject({
    root: rootName,
    upload,
    name: z.string().min(1).max(MAX_FILE_NAME),
    size,
    sha256,
  }),
});

const sharedRoot = z.strictObject({
  name: rootName,
  mode: z.enum(FILE_MODES),
  maxFileBytes: size,
  problem: z.string().max(200).nullable(),
});

/** What each file op answers, checked on the primary before anyone sees it. */
export const FILE_OP_RESULTS = Object.freeze({
  'files.roots': z.strictObject({
    enabled: z.boolean(),
    platform: z.string().min(1).max(32),
    roots: z.array(sharedRoot).max(32),
    limits: z.strictObject({
      maxFileBytes: size,
      maxBytesPerDay: z.number().int().min(1),
      inboxQuotaBytes: z.number().int().min(1),
    }),
    usedToday: z.number().int().min(0),
  }),
  'files.ls': z.strictObject({
    root: rootName,
    path: relPath,
    entries: z.array(entry).max(MAX_LS_ENTRIES),
    truncated: z.boolean(),
  }),
  'files.stat': z.strictObject({
    root: rootName,
    path: relPath,
    mode: z.enum(FILE_MODES),
    type: entry.shape.type,
    size: z.number().int().min(0),
    mtime: time,
    maxFileBytes: size,
    sha256: sha256.nullable(),
  }),
  'files.read': z.strictObject({
    data: chunk,
    size,
    eof: z.boolean(),
  }),
  'files.write': z.strictObject({ received: size }),
  'files.commit': z.strictObject({
    root: rootName,
    name: z
      .string()
      .min(1)
      .max(MAX_FILE_NAME + 10),
    size,
    sha256,
    marked: z.boolean(),
    // Held for the person on the node, who lands or deletes it there.
    held: z.boolean().optional(),
  }),
});
