import { PRIVATE_ANSWER_KINDS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';

import { choice } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { patchSection } from '../settings.mjs';
import { parseBoolean, parseDurationSec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

const BRIEF_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The approval settings the flags change.
 *
 * @param {Record<string, any>} opts - The parsed options
 * @returns {Record<string, unknown>} The approvals patch
 */
const approvalsPatch = opts => {
  /** @type {Record<string, unknown>} */
  const approvals = {};

  if (opts.timeout) {
    approvals.timeoutSec = opts.timeout;
  }

  if (opts.inDm !== undefined) {
    approvals.inDm = parseBoolean(opts.inDm);
  }

  if (opts.inDmKinds !== undefined) {
    approvals.inDmKinds =
      opts.inDmKinds === 'all'
        ? PRIVATE_ANSWER_KINDS
        : String(opts.inDmKinds)
            .split(',')
            .map(kind => kind.trim());
  }

  if (opts.reactions !== undefined) {
    approvals.reactions = parseBoolean(opts.reactions);
  }

  return approvals;
};

/**
 * The voice settings for a transcriber, reading the API key the safe way.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} transcriber - none, openai or whisper-cpp
 * @returns {Promise<Record<string, any>>} The voice patch
 */
const voicePatch = async (ctx, transcriber) => {
  const { opts } = ctx;

  if (transcriber === 'whisper-cpp') {
    return {
      transcriber: 'whisperCpp',
      whisperCpp: {
        ...(opts.binary ? { binary: opts.binary } : {}),
        ...(opts.model ? { model: opts.model } : {}),
      },
    };
  }

  if (transcriber !== 'openai') {
    return { transcriber };
  }

  /** @type {Record<string, unknown>} */
  const openai = {
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
  };

  if (opts.apiKey !== undefined) {
    openai.apiKey = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: '--api-key',
      value: opts.apiKey,
    });
  }

  return { transcriber, openai };
};

/**
 * Registers `messaging brief` and `progress`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerProgress = (io, messaging) => {
  const brief = messaging
    .command('brief')
    .option('--send', 'send it to the owners now')
    .description('the daily brief (preview or send)');

  bind(io, clientOptions(brief), async ctx => {
    const client = await ctx.client();
    let body;

    if (ctx.opts.send) {
      body = await client.post('/messaging/brief');
    } else {
      body = await client.get('/messaging/brief');
    }

    ctx.out.result(body, data => {
      ctx.out.line(data.text);

      if (ctx.opts.send) {
        ctx.out.success('brief queued for delivery');
      }
    });
  });

  const progress = messaging
    .command('progress')
    .argument(
      '<level>',
      'attention|quiet|normal|verbose',
      choice(['attention', 'quiet', 'normal', 'verbose'], 'level')
    )
    .option('--brief <time>', 'daily brief time HH:MM, or off')
    .description('how much job progress is sent to chat');

  bind(io, clientOptions(progress), async (ctx, level) => {
    /** @type {Record<string, unknown>} */
    const patch = { level };
    const time = ctx.opts.brief;

    if (time !== undefined) {
      if (time !== 'off' && !BRIEF_TIME.test(time)) {
        throw invalid('--brief takes HH:MM or off');
      }

      patch.dailyBrief = time === 'off' ? null : time;
    }

    const client = await ctx.client();
    const entry = await patchSection(client, 'messaging', { progress: patch });

    ctx.out.result(entry, () => ctx.out.success(`progress ${level}`));
  });
};

/**
 * Registers `messaging approvals` and `voice`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerApprovalsAndVoice = (io, messaging) => {
  const approvals = messaging
    .command('approvals')
    .option(
      '--timeout <duration>',
      'how long an approval waits, e.g. 10m',
      parseDurationSec
    )
    .option('--in-dm <on|off>', 'accept approval replies in direct messages')
    .option(
      '--in-dm-kinds <list>',
      `kinds a direct message may approve: all, or some of ${PRIVATE_ANSWER_KINDS.join(',')}`
    )
    .option('--reactions <on|off>', 'accept 👍/👎 reactions')
    .description('how approvals are asked and answered in chat');

  bind(io, clientOptions(approvals), async ctx => {
    const patch = approvalsPatch(ctx.opts);

    if (Object.keys(patch).length === 0) {
      throw invalid('give --timeout, --in-dm, --in-dm-kinds or --reactions');
    }

    const client = await ctx.client();
    const entry = await patchSection(client, 'messaging', { approvals: patch });

    ctx.out.result(entry, () => ctx.out.success('approval settings updated'));
  });

  const voice = messaging
    .command('voice')
    .argument(
      '<transcriber>',
      'none|openai|whisper-cpp',
      choice(['none', 'openai', 'whisper-cpp'], 'transcriber')
    )
    .option(
      '--api-key [value]',
      'OpenAI-compatible API key: -, @file or env:NAME'
    )
    .option(
      '--model <model>',
      'transcription model (openai) or model file (whisper-cpp)'
    )
    .option('--base-url <url>', 'OpenAI-compatible base URL')
    .option('--binary <path>', 'whisper-cli binary')
    .description('transcribe voice notes');

  bind(io, clientOptions(voice), async (ctx, transcriber) => {
    const patch = await voicePatch(ctx, transcriber);
    const client = await ctx.client();
    const entry = await patchSection(client, 'messaging', { voice: patch });

    ctx.out.result(entry, () =>
      ctx.out.success(`voice transcription: ${transcriber}`)
    );
  });
};

/**
 * Registers the messaging settings commands: brief, progress, approvals and
 * voice.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
export const registerMessagingSettings = (io, messaging) => {
  registerProgress(io, messaging);
  registerApprovalsAndVoice(io, messaging);
};
