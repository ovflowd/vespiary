import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { parseKey, readBackupKey } from '#store/backup-key.mjs';
import { inspectBackup } from '#store/backup-seal.mjs';

import { examples } from '../arguments.mjs';
import { bind } from '../context.mjs';
import { escapeControls, formatBytes } from '../format.mjs';
import { credentialsAsker, keepOption, printKept } from '../store/keep.mjs';
import { moveStore } from '../store/move.mjs';
import { openOffline } from '../store/offline.mjs';
import { restoreStore } from '../store/restore.mjs';
import { undoMove } from '../store/undo.mjs';

/** @import { Command } from 'commander' */
/** @import { MoveResult, OfflineNode, RestoreResult } from '../store/types.d.ts' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/** How many cleaned or unreadable values are named. */
const LISTED = 20;

/**
 * Adds the options of a command that works on the database of a stopped node.
 *
 * @param {Command} command - The command
 * @returns {Command} The command
 */
const offlineOptions = command =>
  command
    .option('--json', 'print stable JSON instead of text')
    .option('--home <dir>', 'data directory (env VESPIARY_HOME)')
    .option('--config <file>', 'bootstrap config (env VESPIARY_CONFIG)');

/**
 * Loads the stopped node the options name.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<OfflineNode>} The node
 */
const offlineNode = async ({ io, opts }) => {
  const node = await openOffline({
    env: io.env,
    home: opts.home && resolve(io.cwd, opts.home),
    configFile: opts.config && resolve(io.cwd, opts.config),
  });

  return node;
};

/**
 * The lines about values that changed or do not open.
 *
 * @param {CommandContext} ctx - The command context
 * @param {MoveResult | RestoreResult} result - The copy
 * @returns {void}
 */
const printValues = ({ out }, { copied, unreadable }) => {
  const rows = Object.values(copied.rows).reduce((sum, n) => sum + n, 0);
  out.line(`${rows} rows in ${Object.keys(copied.rows).length} tables`);

  if (copied.cleaned.length > 0) {
    out.line(
      `${copied.cleaned.length} texts lost a NUL or half a character: ${copied.cleaned.slice(0, LISTED).join(', ')}`
    );
  }

  if (unreadable.length > 0) {
    out.line(
      `${unreadable.length} encrypted values do not open with this master key: ${unreadable.slice(0, LISTED).join(', ')}`
    );
  }

  if (copied.left.length > 0) {
    out.line(`tables that are not Vespiary's stay: ${copied.left.join(', ')}`);
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {MoveResult} result - The move
 * @returns {void}
 */
const printMove = (ctx, result) => {
  const { out } = ctx;
  printValues(ctx, result);

  if (result.checked) {
    out.success(
      `${result.from} can move to ${result.to}. Nothing was changed.`
    );

    return;
  }

  if (result.kept) {
    out.line(
      `the old database is kept in ${result.kept} (${formatBytes(Number(result.keptBytes))}). Delete it when you no longer need it; snapshots of the file system keep it too.`
    );
  }

  if (result.config && !result.config.written) {
    out.line(
      `config.yaml was not changed, as ${result.config.reason}. Set the store to ${result.to} there before you start Vespiary.`
    );
  }

  if (result.members.length > 0) {
    out.line(`set the new database on ${result.members.join(', ')} too`);
  }

  out.success(
    `moved to ${result.to}. Start Vespiary. Before its first start, vespiary store undo goes back.`
  );
};

/**
 * What came back switched off, as only the backup had it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {RestoreResult['running']} running - It
 * @returns {void}
 */
const printRunning = (
  { out },
  { projects, left, catalog, bare, memories, secrets }
) => {
  if (projects.length > 0) {
    out.line(
      `only the backup had these projects, so their merge queues are paused, they push no branches and their CI is not watched: ${projects.join(', ')}`
    );
  }

  if (left.length > 0) {
    out.line(
      `switched off, as only the backup had it: ${left.join('; ')}. --accept-settings keeps what they run; pushing you turn on per project.`
    );
  }

  if (catalog > 0) {
    out.line(
      `${catalog} MCP servers and skills that only the backup had stay off until you approve them again`
    );
  }

  if (bare.length > 0) {
    out.line(
      `only the backup had these, so they are back without their credential: ${bare.join(', ')}. Enter each again, or remove it.`
    );
  }

  if (secrets) {
    out.line(
      `${secrets} stored credentials that only the backup had did not come back: revoke them where they were made, if you removed them on purpose`
    );
  }

  if (memories > 0) {
    out.line(
      `${memories} notes for agents that only the backup had are archived`
    );
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {RestoreResult} result - The restore
 * @returns {void}
 */
const printRestore = (ctx, result) => {
  const { out } = ctx;
  const { access, held, rights, kept, settings, running, credentials } = result;
  printValues(ctx, result);

  printKept(ctx, credentials);

  if (kept) {
    out.line(
      `the database as it was is kept, encrypted, in ${kept} (its key: vespiary backup-key show, once Vespiary runs)`
    );
  }

  printRunning(ctx, running);

  out.line(
    `ended ${held.approvals} approvals and ${held.standing} standing approvals. ${held.jobs} jobs and ${held.queues} merge queues wait for you: they may have run or landed since, so look before you resume them`
  );

  if (held.rollouts > 0) {
    out.line('cancelled the update of the cluster that was under way');
  }

  if (held.reviews > 0 || held.requests > 0) {
    out.line(
      `paused ${held.reviews} review loops, and made ${held.requests} open requests wait for you`
    );
  }

  if (settings.length > 0) {
    out.line(
      `these settings stay as they were in use, not as in the backup: ${settings.join(', ')}`
    );
  }

  if (held.pools > 0) {
    out.line(
      `stopped ${held.pools} runner pools: one may have been removed since the backup, so look before you start them (vespiary runners ls)`
    );
  }

  if (access) {
    out.line(
      `ended ${access.sessions} sign-ins and ${access.tokens} tokens: sign in again, make new tokens, and join other nodes again`
    );
  } else {
    out.line(
      'sign-ins and tokens are as in the backup, also those revoked since'
    );
  }

  if (access && !rights) {
    out.line(
      'nothing tells what was taken away since the backup: check people, passkeys and stored credentials'
    );
  }

  if (rights) {
    if (rights.people.length > 0) {
      out.line(`removed since, so without rights: ${rights.people.join(', ')}`);
    }
    if (rights.passkeys.length > 0) {
      out.line(
        `passkeys removed since stay removed: ${rights.passkeys.join(', ')} (for a new one: vespiary auth invite)`
      );
    }
  }

  out.success(`restored into ${result.into}. Start Vespiary.`);
};

/**
 * Says which settings of a backup would apply, and asks. --yes does not answer
 * this: nobody has seen them when they pass it.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {(names: string[]) => Promise<void>} Asks, and rejects to stop
 */
const settingsAsker = ctx => async names => {
  const listed = `The database in use holds nothing yet, so the backup's settings apply, also these, which run programs or decide who signs in: ${names.join(', ')}.`;

  if (ctx.opts.acceptSettings) {
    if (!ctx.out.json) {
      ctx.out.line(listed);
    }

    return;
  }

  if (ctx.opts.yes) {
    throw invalid(
      `${listed} Look at them, then run this again with --accept-settings.`
    );
  }

  await ctx.confirm(`${listed} Restore them?`);
};

/**
 * Asks whether the projects that only the backup has keep what they run. They
 * do not unless somebody accepts it.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {(lines: string[]) => Promise<boolean>} Asks, and tells the answer
 */
const runningAsker = ctx => async lines => {
  const listed = `Only the backup has projects that would run or push this: ${lines.join('; ')}. Pushing stays off either way: turn it on per project.`;

  if (ctx.opts.acceptSettings) {
    if (!ctx.out.json) {
      ctx.out.line(listed);
    }

    return true;
  }

  if (ctx.opts.yes || !ctx.interactive) {
    return false;
  }

  const kept = await ctx.prompt.confirm({
    message: escapeControls(
      `${listed} Keep what they run? Else it is switched off.`
    ),
    initialValue: false,
  });

  return kept === true;
};

/**
 * The key to open a backup with: from `--key-file`, else the node's own, else
 * typed. Never from the command line.
 *
 * @param {CommandContext} ctx - The command context
 * @param {OfflineNode} node - The node
 * @param {string} file - The backup
 * @returns {Promise<Buffer | undefined>} The key, or undefined where the
 * node's own is to be used
 */
const typedKey = async (ctx, node, file) => {
  const { keyFile, plain } = ctx.opts;

  if (keyFile) {
    const text = await readFile(resolve(ctx.io.cwd, keyFile), 'utf8');

    return parseKey(text);
  }

  if (plain || !ctx.interactive || !pathExistsSync(file)) {
    return undefined;
  }

  const { header } = await inspectBackup(file);
  const held = await readBackupKey(node.config.home);

  if (!header || held?.id === header.keyId) {
    return undefined;
  }

  const typed = await ctx.prompt.password({
    message: `The key of this backup (id ${header.keyId})`,
  });

  return parseKey(String(typed));
};

/**
 * Registers `vespiary store move`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} store - The `store` command
 * @returns {void}
 */
const registerMove = (io, store) => {
  const move = offlineOptions(store.command('move'))
    .argument(
      '<to>',
      'sqlite, a path, a postgres:// URL, env:NAME or file:/path'
    )
    .option('--check', 'do all of it, but keep nothing and change nothing')
    .option(
      '--replace-old',
      'empty a PostgreSQL database that Vespiary moved away from before'
    )
    .option(
      '--members-stopped',
      'other nodes share the database, and are stopped'
    )
    .option(
      '--accept-unreadable',
      'copy encrypted values that this master key does not open'
    )
    .option('-y, --yes', 'do not ask for confirmation')
    .description(
      'move the database of the stopped node into an empty one, SQLite or PostgreSQL; run it again after an interruption'
    );

  examples(move, [
    'vespiary store move "postgres:///vespiary?host=/run/postgresql" --check',
    'vespiary store move file:/etc/vespiary/database-url',
    'vespiary store move sqlite',
  ]);

  bind(io, move, async (ctx, to) => {
    using node = await offlineNode(ctx);

    if (!ctx.opts.check) {
      await ctx.confirm('Move the database?');
    }

    const result = await moveStore(node, {
      to,
      cwd: ctx.io.cwd,
      ...ctx.opts,
    });

    ctx.out.result(result, data => printMove(ctx, data));
  });
};

/**
 * Registers `vespiary store undo`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} store - The `store` command
 * @returns {void}
 */
const registerUndo = (io, store) => {
  const undo = offlineOptions(store.command('undo')).description(
    'go back to the database from before the last move, while the new one has not been used'
  );

  examples(undo, ['vespiary store undo']);

  bind(io, undo, async ctx => {
    using node = await offlineNode(ctx);
    const { emptiable: _, ...result } = await undoMove(node);

    ctx.out.result(result, data =>
      ctx.out.success(
        `back to ${data.to}${data.aside ? `; the unused database is ${data.aside}` : ''}`
      )
    );
  });
};

/**
 * Asks, and restores.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} file - The backup
 * @returns {Promise<void>}
 */
const runRestore = async (ctx, file) => {
  using node = await offlineNode(ctx);
  const ends = ctx.opts.keepAccess
    ? 'Sign-ins and tokens stay as in the backup, also those revoked since.'
    : 'Every sign-in and every token ends, those of people and other nodes too.';
  const unchecked = ctx.opts.plain
    ? ' This file is not encrypted, so Vespiary cannot check that nobody changed it.'
    : '';

  if (unchecked && ctx.opts.yes && !ctx.out.json) {
    ctx.out.line(unchecked.trim());
  }

  await ctx.confirm(
    `Replace the database of ${node.config.home} with ${file}? What was done since the backup is lost. ${ends} Open and unused approvals and standing approvals end, runner pools stop, and unfinished jobs and merge queues wait for you. Settings, projects and stored credentials in use that run programs, decide who signs in or say where a token goes stay; accounts only the backup has come back without their credential, unless this installation is empty and you keep them. Restore only a backup that you made and kept to yourself.${unchecked}`
  );

  const path = resolve(ctx.io.cwd, file);
  const key = await typedKey(ctx, node, path);
  const result = await restoreStore(node, {
    ...ctx.opts,
    file: path,
    cwd: ctx.io.cwd,
    ...(key && { key }),
    askSettings: settingsAsker(ctx),
    askRunning: runningAsker(ctx),
    askCredentials: credentialsAsker(ctx),
  });

  ctx.out.result(result, data => printRestore(ctx, data));
};

/**
 * Registers `vespiary restore <file>`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerRestore = (io, program) => {
  const restore = keepOption(offlineOptions(program.command('restore')))
    .argument('<file>', 'a backup of vespiary backup')
    .option(
      '--key-file <file>',
      'a file with the key of the backup, where it is not this node’s'
    )
    .option(
      '--plain',
      'restore a backup from before 0.3.0, which is not encrypted and cannot be checked'
    )
    .option(
      '--keep-access',
      'keep the sign-ins, tokens and rights of the backup, also those taken away since'
    )
    .option(
      '--discard-current',
      'restore over a database that is damaged or cannot be read'
    )
    .option(
      '--accept-settings',
      'take the settings of the backup where the database holds nothing yet, and what its own projects run'
    )
    .option(
      '--accept-unreadable',
      'keep encrypted values that this master key does not open'
    )
    .option(
      '--members-stopped',
      'other nodes share the database, and are stopped'
    )
    .option('-y, --yes', 'do not ask for confirmation')
    .description(
      "replace the stopped node's database with a backup, and end the access taken away since"
    );

  examples(restore, [
    'vespiary restore ~/vespiary-backup.vbak',
    'vespiary restore /var/backups/vespiary.vbak --key-file ~/backup.key',
  ]);

  bind(io, restore, runRestore);
};

/**
 * Registers `vespiary store` and `vespiary restore`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerStoreCommands = (io, program) => {
  const store = program
    .command('store')
    .description('the database that Vespiary keeps its data in');

  registerMove(io, store);
  registerUndo(io, store);
  registerRestore(io, program);
};
