import { InvalidArgumentError } from 'commander';

import {
  MAX_CONCURRENT_JOBS,
  MAX_JOB_ATTEMPTS,
  MAX_REVIEW_ROUNDS,
  PROVIDER_IDS,
} from '#config/constants.mjs';

import { choice, intArg } from '../arguments.mjs';
import { MAX_TIMEOUT_MIN } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { patchSection } from '../settings.mjs';
import { parseProviderSpec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { Io } from '../types.d.ts' */

/**
 * @typedef {object} SwarmSetter
 * @property {string} name - The subcommand
 * @property {string} description - Its help text
 * @property {[string, string, ((value: string) => unknown)?][]} args - Its
 * arguments: name, help text and parser
 * @property {(...args: any[]) => Record<string, unknown>} toPatch - Turns the
 * arguments into a swarm settings patch
 */

/**
 * The review patch for `swarm review <action> [value]`.
 *
 * @param {string} action - on, off, rounds or provider
 * @param {string | undefined} value - The rounds or provider
 * @returns {Record<string, unknown>} The swarm settings patch
 */
const reviewPatch = (action, value) => {
  if (action === 'on' || action === 'off') {
    return {
      review:
        action === 'on' ? { enabled: true, paused: false } : { enabled: false },
    };
  }

  if (action === 'rounds') {
    const maxRounds = intArg({ min: 1, max: MAX_REVIEW_ROUNDS })(value ?? '');

    return { review: { maxRounds } };
  }

  if (action !== 'provider') {
    throw new InvalidArgumentError(
      'review takes on, off, rounds <n> or provider <id|default>'
    );
  }

  if (!value) {
    throw new InvalidArgumentError('give a provider or default');
  }

  const provider =
    value === 'default' ? null : parseProviderSpec(value).provider;

  return { review: { provider } };
};

/**
 * A patch builder that stores the single argument under `field`.
 *
 * @param {string} field - The swarm setting
 * @returns {(value: unknown) => Record<string, unknown>} The patch builder
 */
const fieldPatch = field => value => ({ [field]: value });

/**
 * The patch for `swarm use`.
 *
 * @param {{ provider: string, model: string | null }} spec - The provider and
 * model
 * @returns {Record<string, unknown>} The swarm settings patch
 */
const providerPatch = spec => ({ provider: spec.provider, model: spec.model });

/** @type {SwarmSetter[]} */
const SETTERS = [
  {
    name: 'use',
    description: 'default provider/model for jobs',
    args: [['<provider[:model]>', PROVIDER_IDS.join('|'), parseProviderSpec]],
    toPatch: providerPatch,
  },
  {
    name: 'max-jobs',
    description: 'concurrent jobs per node',
    args: [
      [
        '<n>',
        '0 pauses the swarm',
        intArg({ min: 0, max: MAX_CONCURRENT_JOBS }),
      ],
    ],
    toPatch: fieldPatch('maxConcurrentJobs'),
  },
  {
    name: 'attempts',
    description: 'tries before a failing job is parked',
    args: [
      [
        '<n>',
        `1-${MAX_JOB_ATTEMPTS}`,
        intArg({ min: 1, max: MAX_JOB_ATTEMPTS }),
      ],
    ],
    toPatch: fieldPatch('maxAttempts'),
  },
  {
    name: 'timeout',
    description: 'job timeout in minutes',
    args: [['<minutes>', 'minutes', intArg({ min: 1, max: MAX_TIMEOUT_MIN })]],
    toPatch: fieldPatch('jobTimeoutMin'),
  },
  {
    name: 'stall',
    description:
      'minutes without output or processor use before a job is stopped and tried again, 0 for never',
    args: [['<minutes>', 'minutes', intArg({ min: 0, max: MAX_TIMEOUT_MIN })]],
    toPatch: fieldPatch('stallTimeoutMin'),
  },
  {
    name: 'mode',
    description: 'default job mode',
    args: [['<mode>', 'rw|ro', choice(['rw', 'ro'], 'mode')]],
    toPatch: fieldPatch('defaultMode'),
  },
  {
    name: 'review',
    description: 'review autopilot: on, off, rounds <n>, provider <id|default>',
    args: [
      ['<action>', 'on|off|rounds|provider'],
      ['[value]', `rounds: 1-${MAX_REVIEW_ROUNDS}; provider: an id or default`],
    ],
    toPatch: reviewPatch,
  },
];

/**
 * Registers `vespiary swarm`: its settings, shown and changed one at a time.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerSwarmCommands = (io, program) => {
  const swarm = program
    .command('swarm')
    .description('the worker agents that run queued jobs');
  const set = swarm
    .command('fallbacks')
    .description('targets to try when accounts are unavailable')
    .command('set')
    .argument('[targets...]', 'provider[:model] in order')
    .description('replace the fallback order, or clear with no arguments');
  bind(io, clientOptions(set), async (ctx, targets) => {
    const client = await ctx.client();
    const entry = await patchSection(client, 'swarm', { fallbacks: targets });
    ctx.out.result(entry, () => ctx.out.success('swarm fallbacks updated'));
  });
  const show = swarm.command('show').description('swarm settings');

  bind(io, clientOptions(show), async ctx => {
    const client = await ctx.client();
    const entry = await client.get('/settings/swarm');

    ctx.out.result(entry, data => ctx.out.yaml(data.value));
  });

  for (const { name, description, args, toPatch } of SETTERS) {
    const command = swarm.command(name).description(description);
    if (name === 'use') {
      command.option('--effort <level>', 'reasoning effort');
    }

    for (const [flags, help, parser] of args) {
      if (parser) {
        command.argument(flags, help, parser);
      } else {
        command.argument(flags, help);
      }
    }

    bind(io, clientOptions(command), async (ctx, ...values) => {
      const client = await ctx.client();
      const entry = await patchSection(client, 'swarm', {
        ...toPatch(...values),
        ...(name === 'use' ? { effort: ctx.opts.effort ?? null } : {}),
      });

      ctx.out.result(entry, () => ctx.out.success(`swarm ${name} updated`));
    });
  }
};
