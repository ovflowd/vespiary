import { ownBuild } from '#core/build.mjs';
import { VERSION } from '#core/version.mjs';

import { CHECK_MARKS, STATUS_LABEL_WIDTH } from '../constants.mjs';
import { bind, clientOptions, optionPath } from '../context.mjs';
import { runDoctor } from '../doctor/index.mjs';
import { formatBytes, formatTime } from '../format.mjs';
import { requestSetupCode } from '../init/daemon.mjs';
import { CliExit } from '../prompts.mjs';
import { registerInstallCommands } from './install.mjs';
import { registerInternalCommands } from './internal.mjs';

/** @import { Command } from 'commander' */
/** @import { Check, Io, Output } from '../types.d.ts' */
/** @import { SetupCodeResult } from '../init/types.d.ts' */

/**
 * Describes the node line of `vespiary status`.
 *
 * @param {any} node - The status's node
 * @returns {string} Name, id, mode and flags
 */
const nodeSummary = node => {
  const leader = node.leader ? ', leader' : '';
  const draining = node.draining ? ', draining' : '';

  return `${node.name} (${node.id}) ${node.mode}${leader}${draining}`;
};

/**
 * Describes today's token usage.
 *
 * @param {any} usage - Today's usage
 * @returns {string} Tokens in and out, and the cost when known
 */
const usageSummary = usage => {
  const cost = usage.costUsd ? `, $${Number(usage.costUsd).toFixed(2)}` : '';

  return `${usage.inputTokens ?? 0} in / ${usage.outputTokens ?? 0} out${cost}`;
};

/**
 * Describes the orchestrator's state and since when.
 *
 * @param {any} orchestrator - The status's orchestrator
 * @returns {string} The state, and since when if known
 */
const orchestratorSummary = orchestrator => {
  const since = orchestrator.at ? ` since ${formatTime(orchestrator.at)}` : '';

  return `${orchestrator.state ?? 'unknown'}${since}`;
};

/**
 * @param {{total:number,reasons:Record<string,number>,until?:number}|undefined} held - Queue holds on newer daemons
 * @returns {string[][]} Rows suitable for the held-jobs table.
 */
function heldSummary(held) {
  if (!held?.total) {
    return [];
  }
  const reasons = Object.entries(held.reasons)
    .map(([reason, count]) => `${count} ${reason}`)
    .join(', ');
  const reset = held.until
    ? `, first limit resets ${formatTime(held.until)}`
    : '';
  return [['held', `${held.total} (${reasons})${reset}`]];
}

/**
 * Prints `vespiary status` for humans.
 *
 * @param {Output} out - The output
 * @param {any} status - `GET /status`
 * @returns {void}
 */
const printStatus = (out, status) => {
  const jobs = Object.entries(status.jobs ?? {})
    .map(([state, count]) => `${state} ${count}`)
    .join(', ');
  const draining = status.nodes?.draining
    ? ` (${status.nodes.draining} draining)`
    : '';

  /** What a token's switches do not read is not there to show. */
  const hidden = new Set(status.hidden);
  const rows = [
    ['node', nodeSummary(status.node)],
    ['version', status.node.version],
    ['orchestrator', orchestratorSummary(status.orchestrator ?? {})],
    ...(status.orchestrators ?? [])
      .filter((/** @type {any} */ entry) => entry.id !== 'main')
      .map((/** @type {any} */ entry) => [
        `orchestrator ${entry.id}`,
        orchestratorSummary(entry),
      ]),
    ['jobs', jobs || 'none'],
    ...heldSummary(status.held),
    ['requests', `${status.requests?.open ?? 0} open`],
    ['approvals', `${status.approvals?.pending ?? 0} pending`],
    ['tokens today', usageSummary(status.usage?.today ?? {})],
    ['nodes', `${status.nodes?.total ?? 0}${draining}`],
  ];
  const parts = /** @type {Record<string, string>} */ ({
    orchestrator: 'orchestrator',
    jobs: 'jobs',
    requests: 'requests',
    approvals: 'approvals',
    nodes: 'nodes',
  });

  out.pairs(
    rows.map(([label = '', value = '']) =>
      hidden.has(parts[label] ?? '')
        ? [label, 'not shown to this token']
        : [label, value]
    )
  );
};

/**
 * Prints doctor checks, one marked line each.
 *
 * @param {Output} out - The output
 * @param {Check[]} checks - The checks
 * @returns {void}
 */
const printChecks = (out, checks) => {
  for (const check of checks) {
    const [color, mark] = CHECK_MARKS[check.status];

    out.line(
      `${out.style(color, mark)} ${check.label.padEnd(STATUS_LABEL_WIDTH)} ${check.detail}`
    );
  }
};

/**
 * Registers `vespiary daemon`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerDaemon = (io, program) => {
  const command = program
    .command('daemon')
    .description('run the Vespiary daemon in the foreground')
    .option(
      '--config <file>',
      'bootstrap config file (default: $VESPIARY_HOME/config.yaml)'
    )
    .option('--home <dir>', 'data directory (default: $VESPIARY_HOME)');

  bind(io, command, async ctx => {
    const { startDaemon } = await import('#src/daemon.mjs');

    await startDaemon({
      env: ctx.io.env,
      configFile: optionPath(ctx, 'config'),
      home: optionPath(ctx, 'home'),
      exit: ctx.io.exit,
    });
  });
};

/**
 * Registers `vespiary status`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerStatus = (io, program) => {
  const inbox = clientOptions(
    program
      .command('notifications')
      .description('list notifications and pending actions')
      .option('--delivery <json>', 'set kinds, channels and quiet hours')
      .option('--cursor <offset>')
      .option('--action <action>', 'read, dismiss, 1h, 1d or readAll')
      .option('--key <key>')
  );
  bind(io, inbox, async ctx => {
    const client = await ctx.client();
    let data;
    if (ctx.opts.delivery) {
      data = await client.post('/notifications', {
        ...JSON.parse(ctx.opts.delivery),
        action: 'delivery',
      });
    } else if (ctx.opts.action) {
      data = await client.post('/notifications', {
        action: ctx.opts.action,
        key: ctx.opts.key,
      });
    } else {
      data = await client.get('/notifications', { cursor: ctx.opts.cursor });
    }
    ctx.out.result(data, page => {
      ctx.out.line(`${page.count} need action`);
      for (const row of page.items) {
        ctx.out.line([row.key, row.severity, row.title, row.detail].join('  '));
      }
      if (page.next !== null) {
        ctx.out.line(`--cursor ${page.next}`);
      }
    });
  });
  const command = clientOptions(
    program
      .command('status')
      .description('overview: node, orchestrator, queue, usage')
  );

  bind(io, command, async ctx => {
    const client = await ctx.client();
    const status = await client.get('/status');

    ctx.out.result(status, data => printStatus(ctx.out, data));
  });
};

/**
 * Register capacity reporting and estimate reset.
 * @param {Io} io - Process streams and environment
 * @param {Command} program - Root command
 */
const registerCapacity = (io, program) => {
  const capacity = clientOptions(
    program
      .command('capacity')
      .description('show the local memory pool and admission decision')
      .option('--reset', 'reset learned memory estimates')
  );
  bind(io, capacity, async ctx => {
    const client = await ctx.client();
    if (ctx.opts.reset) {
      const result = await client.post('/capacity/reset', {});
      ctx.out.result(result, data =>
        ctx.out.line(`Removed ${data.removed} memory samples`)
      );
      return;
    }
    const result = await client.get('/capacity');
    ctx.out.result(result, ({ pool, history }) => {
      if (!pool) {
        ctx.out.line('Capacity measurements are not available yet.');
        return;
      }
      ctx.out.line(
        `Pool ${formatBytes(pool.used)} / ${formatBytes(pool.max)} (${formatBytes(pool.reserved)} reserved for starting jobs)`
      );
      ctx.out.line(
        `Pool free ${formatBytes(pool.poolFree)} · Host free ${formatBytes(pool.hostFree)} · Host reserve ${formatBytes(pool.reserve)}`
      );
      ctx.out.line(
        `Slots by memory ${pool.slots.memory}, CPU ${pool.slots.cpu}, limit ${pool.slots.limit}`
      );
      ctx.out.line(
        `${history.profiles} learned profiles, ${history.stale} stale · ${pool.reason ?? 'Ready to admit'}`
      );
      if (pool.enforcementHint) {
        ctx.out.line(pool.enforcementHint);
      }
      if (pool.nextEstimate) {
        ctx.out.line(`Next job estimate ${formatBytes(pool.nextEstimate)}`);
      }
      for (const job of pool.jobs) {
        const paused = job.paused ? ' · Paused for memory' : '';
        const held = job.held ? ' · Held by its own memory limit' : '';
        ctx.out.line(
          `${job.id} · ${formatBytes(job.current)} current · ${formatBytes(job.estimate)} estimated · ${formatBytes(job.peak)} peak${paused}${held}`
        );
      }
    });
  });
};

/**
 * Registers `vespiary doctor`, which exits 1 when a check fails.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerDoctor = (io, program) => {
  const command = clientOptions(
    program
      .command('doctor')
      .option('--config <file>', 'bootstrap config file')
      .description('check this installation')
  );

  bind(io, command, async ctx => {
    const checks = await runDoctor({
      env: ctx.io.env,
      home: optionPath(ctx, 'home'),
      configFile: optionPath(ctx, 'config'),
      client: ctx.client,
    });
    const failed = checks.some(check => check.status === 'fail');

    ctx.out.result({ ok: !failed, checks }, data =>
      printChecks(ctx.out, data.checks)
    );

    if (failed) {
      throw new CliExit(1);
    }
  });
};

/**
 * Prints a setup code, or that setup is complete.
 *
 * @param {Output} out - The output
 * @param {SetupCodeResult} result - The setup code
 * @returns {void}
 */
const printSetupCode = (out, result) => {
  if (result.completed) {
    out.info(
      'Setup is complete. Add passkeys from the People page or with `vespiary people invite <name>`.'
    );

    return;
  }

  const expires = out.style('dim', `(expires ${formatTime(result.expiresAt)})`);

  out.line(`${out.style('bold', result.code)}  ${expires}`);
};

/**
 * Registers `vespiary setup-code` and `vespiary version`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerSetupAndVersion = (io, program) => {
  const setupCode = clientOptions(
    program
      .command('setup-code')
      .description('one-time code for registering the first dashboard passkey')
  );

  bind(io, setupCode, async ctx => {
    const client = await ctx.client();
    const result = await requestSetupCode(client);

    ctx.out.result(result, data => printSetupCode(ctx.out, data));
  });

  const version = program
    .command('version')
    .option('--json', 'print JSON')
    .description('print the version');

  bind(io, version, async ctx => {
    if (!ctx.out.json) {
      ctx.out.line(VERSION);
      return;
    }

    const build = await ownBuild();

    ctx.out.result({ version: VERSION, build, node: process.versions.node });
  });
};

/**
 * Registers the daemon, status, doctor, setup-code and version commands,
 * then `install` and the hidden internal entry points.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerSystemCommands = (io, program) => {
  registerDaemon(io, program);
  registerStatus(io, program);
  registerCapacity(io, program);
  registerDoctor(io, program);
  registerSetupAndVersion(io, program);
  registerInstallCommands(io, program);
  registerInternalCommands(io, program);
};
