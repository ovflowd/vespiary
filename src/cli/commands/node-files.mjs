import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { InvalidArgumentError, Option } from 'commander';

import { conflict, invalid } from '#core/errors.mjs';

import { enc, examples, intArg, list } from '../arguments.mjs';
import { responseError } from '../client.mjs';
import { bind, clientOptions } from '../context.mjs';
import { parseBoolean } from '../values.mjs';
import { registerWaitingCommands } from './node-files-waiting.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io } from '../types.d.ts' */

const NODE = 'node id or name';

/** @type {Column[]} */
const ENTRY_COLUMNS = [
  { key: 'path' },
  { key: 'type' },
  { key: 'size', format: 'bytes', align: 'right' },
  { key: 'mtime', label: 'modified', format: 'time' },
];

/** @type {Column[]} */
const ROOT_COLUMNS = [
  { key: 'name' },
  { key: 'mode' },
  { key: 'maxFileBytes', label: 'max file', format: 'bytes', align: 'right' },
  { key: 'problem' },
];

/**
 * A node's roots as one line per root, for `files list`.
 *
 * @param {any} node - The node as `GET /nodes/files` lists it
 * @returns {string} e.g. `laptop (darwin): outbox [outbox], inbox [inbox]`
 */
const shareLine = node => {
  const roots = node.manifest
    ? node.manifest.roots
        .map(
          (/** @type {any} */ root) =>
            `${root.name} [${root.mode}${root.problem ? `, ${root.problem}` : ''}]`
        )
        .join(', ') || 'no roots in its config'
    : `unreachable: ${node.error}`;

  return `${node.name} (${node.platform ?? 'unknown'}): ${roots}`;
};

/**
 * Registers `files list` and `roots`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
const registerReads = (io, files) => {
  bind(
    io,
    clientOptions(
      files
        .command('list')
        .description('nodes that share files, and their roots')
    ),
    async ctx => {
      const client = await ctx.client();
      const body = await client.get('/nodes/files');

      ctx.out.result(body, data => {
        if (data.nodes.length === 0) {
          ctx.out.info('no node shares files');
        }

        for (const node of data.nodes) {
          ctx.out.line(shareLine(node));
        }
      });
    }
  );

  const roots = files
    .command('roots')
    .argument('<node>', NODE)
    .description("a node's shared roots, limits and the primary's policy");

  bind(io, clientOptions(roots), async (ctx, node) => {
    const client = await ctx.client();
    const body = await client.get(`/nodes/${enc(node)}/files`);

    ctx.out.result(body, data => {
      ctx.out.table(data.manifest.roots, ROOT_COLUMNS, { empty: 'no roots' });
      ctx.out.pairs(Object.entries(data.policy));
    });
  });
};

/**
 * Registers `files ls` and `stat`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
const registerBrowse = (io, files) => {
  const ls = files
    .command('ls')
    .argument('<node>', NODE)
    .argument('<root>', 'shared root')
    .argument('[path]', 'folder inside the root')
    .option('--depth <n>', 'levels to list (1-3)', intArg({ min: 1, max: 3 }))
    .description('list a folder in a node’s shared root');

  bind(io, clientOptions(ls), async (ctx, node, root, path) => {
    const client = await ctx.client();
    const body = await client.get(`/nodes/${enc(node)}/files/ls`, {
      root,
      path,
      depth: ctx.opts.depth,
    });

    ctx.out.result(body, data => {
      ctx.out.table(data.entries, ENTRY_COLUMNS, { empty: 'empty folder' });

      if (data.truncated) {
        ctx.out.warn('the list was cut at 500 entries');
      }
    });
  });

  const stat = files
    .command('stat')
    .argument('<node>', NODE)
    .argument('<root>', 'shared root')
    .argument('<path>', 'entry inside the root')
    .option('--hash', 'also compute its sha256')
    .description('describe one entry in a node’s shared root');

  bind(io, clientOptions(stat), async (ctx, node, root, path) => {
    const client = await ctx.client();
    const body = await client.get(`/nodes/${enc(node)}/files/stat`, {
      root,
      path,
      hash: ctx.opts.hash,
    });

    ctx.out.result(body);
  });
};

/**
 * Downloads a file through the primary, checking it against the sha256 the
 * primary sends with it.
 *
 * @param {Client} client - The daemon
 * @param {{ node: string, root: string, path: string, out: string | null }}
 * target - The file and where to write it (null for stdout)
 * @param {Io} io - The process streams
 * @returns {Promise<{ path: string | null, size: number, sha256: string }>}
 * What was written
 */
const download = async (client, target, io) => {
  const route = `/nodes/${enc(target.node)}/files/content`;
  const response = await client.send('GET', `/api/v1${route}`, {
    query: { root: target.root, path: target.path },
    headers: { accept: 'application/octet-stream' },
  });

  if (!response.ok || !response.body) {
    const error = await responseError(response, `GET ${route}`);

    throw error;
  }

  const hash = createHash('sha256');
  let size = 0;
  const counter = new Transform({
    /**
     * Hashes and counts a chunk on its way to the file.
     *
     * @param {Buffer} chunk - The bytes
     * @param {BufferEncoding} _encoding - Unused for buffers
     * @param {(error: null, chunk: Buffer) => void} done - Passes it on
     * @returns {void}
     */
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  const sink = target.out
    ? createWriteStream(target.out, { flags: 'wx', mode: 0o600 })
    : io.stdout;

  await pipeline(
    Readable.fromWeb(/** @type {any} */ (response.body)),
    counter,
    sink,
    { end: Boolean(target.out) }
  );

  const sha256 = hash.digest('hex');

  if (sha256 !== response.headers.get('x-vespiary-sha256')) {
    if (target.out) {
      await rm(target.out, { force: true });
    }

    throw conflict('the download does not match the sha256 the primary sent');
  }

  return { path: target.out, size, sha256 };
};

/**
 * What became of a drop: it landed, waits for the person on the node, or
 * waits in the queue for a node that is asleep.
 *
 * @param {string} node - The node as given
 * @param {any} data - What the put answered
 * @returns {string} The line
 */
const putLine = (node, data) => {
  if (data.queued) {
    return `${node} is asleep: ${data.name} is queued (${data.id}) and goes to ${data.root} when it is back`;
  }

  if (data.held) {
    return `sent ${data.name}: it waits on ${node} until someone there accepts it (vespiary nodes files held)`;
  }

  return `dropped ${data.name} into ${node}:${data.root}`;
};

/**
 * Registers `files fetch` and `put`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
const registerTransfers = (io, files) => {
  const fetch = files
    .command('fetch')
    .argument('<node>', NODE)
    .argument('<root>', 'shared root (read or outbox)')
    .argument('<path>', 'file inside the root')
    .option(
      '-o, --output <file>',
      'where to save it (- for stdout); never overwrites'
    )
    .description('copy a file from a node, through the primary');

  examples(fetch, [
    'vespiary nodes files fetch laptop outbox scan.pdf',
    'vespiary nodes files fetch laptop docs notes/plan.md -o - | less',
  ]);

  bind(io, clientOptions(fetch), async (ctx, node, root, path) => {
    const client = await ctx.client();
    const output = ctx.opts.output ?? basename(path);
    const out = output === '-' ? null : resolve(io.cwd, output);
    const saved = await download(client, { node, root, path, out }, io);

    if (out) {
      ctx.out.result(saved, data =>
        ctx.out.success(`saved ${data.path} (${data.size} bytes)`)
      );
    }
  });

  const put = files
    .command('put')
    .argument('<node>', NODE)
    .argument('<root>', 'inbox root')
    .argument('<file>', 'local file to drop')
    .option('--name <name>', 'name on the node (default: the file’s name)')
    .description('drop a file into a node’s inbox as a new file');

  bind(io, clientOptions(put), async (ctx, node, root, file) => {
    const client = await ctx.client();
    const bytes = await readFile(resolve(io.cwd, file));
    const landed = await client.request(
      'PUT',
      `/nodes/${enc(node)}/files/content`,
      {
        query: { root, name: ctx.opts.name ?? basename(file) },
        raw: new Uint8Array(bytes),
      }
    );

    ctx.out.result(landed, data => ctx.out.success(putLine(node, data)));
  });
};

/**
 * A commander argParser for a policy value.
 *
 * @param {readonly string[]} allowed - The values allowed
 * @returns {(value: string) => string} The parser
 */
const oneOf = allowed => value => {
  if (!allowed.includes(value)) {
    throw new InvalidArgumentError(`must be one of ${allowed.join(', ')}`);
  }

  return value;
};

/**
 * Registers `files policy`: shows or narrows what the primary does with a
 * node's roots.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
const registerPolicy = (io, files) => {
  const policy = files
    .command('policy')
    .argument('<node>', NODE)
    .option(
      '--outbox-fetch <mode>',
      'fetches from outbox roots: auto, ask or deny',
      oneOf(['auto', 'ask', 'deny'])
    )
    .option(
      '--read-fetch <mode>',
      'fetches from read roots: ask or deny',
      oneOf(['ask', 'deny'])
    )
    .option(
      '--writes <mode>',
      'drops into inbox roots: ask or deny',
      oneOf(['ask', 'deny'])
    )
    .option(
      '--queue-while-asleep <on|off>',
      'keep drops for a satellite that is asleep and send them when it is back'
    )
    .addOption(
      new Option(
        '--disabled-roots <roots>',
        'roots the primary leaves alone, comma-separated (none for no root)'
      ).argParser(list)
    )
    .description(
      "show or narrow what the primary does with a node's roots; the node's own config stays the ceiling"
    );

  examples(policy, [
    'vespiary nodes files policy laptop --outbox-fetch ask --writes deny',
    'vespiary nodes files policy laptop --disabled-roots docs',
    'vespiary nodes files policy laptop --queue-while-asleep off',
  ]);

  bind(io, clientOptions(policy), async (ctx, node) => {
    const patch = policyPatch(ctx);
    const client = await ctx.client();
    const path = `/nodes/${enc(node)}/files`;
    let body;

    if (Object.keys(patch).length > 0) {
      body = await client.patch(`${path}/policy`, patch);
    } else {
      body = await client.get(path);
    }

    ctx.out.result(body.policy, data => ctx.out.pairs(Object.entries(data)));
  });
};

/**
 * The policy change the options ask for.
 *
 * @param {CommandContext} ctx - The command's context
 * @returns {Record<string, unknown>} The patch, empty for none
 */
const policyPatch = ctx => {
  const { outboxFetch, readFetch, writes, disabledRoots, queueWhileAsleep } =
    ctx.opts;
  /** @type {Record<string, unknown>} */
  const patch = {};

  for (const [key, value] of Object.entries({
    outboxFetch,
    readFetch,
    writes,
  })) {
    if (value !== undefined) {
      patch[key] = value;
    }
  }

  if (queueWhileAsleep !== undefined) {
    patch.queueWhileAsleep = parseBoolean(queueWhileAsleep);
  }

  if (disabledRoots !== undefined) {
    const roots = disabledRoots.filter(
      (/** @type {string} */ r) => r !== 'none'
    );

    if (roots.some((/** @type {string} */ r) => !/^[\w-]{1,32}$/.test(r))) {
      throw invalid('root names are letters, digits, - and _');
    }

    patch.disabledRoots = roots;
  }

  return patch;
};

/**
 * Registers `vespiary nodes files`: the folders nodes share.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
export const registerNodeFileCommands = (io, nodes) => {
  const files = nodes
    .command('files')
    .description(
      "folders nodes share through the primary (the node's own config names them)"
    );

  registerReads(io, files);
  registerBrowse(io, files);
  registerTransfers(io, files);
  registerPolicy(io, files);
  registerWaitingCommands(io, files);
};
