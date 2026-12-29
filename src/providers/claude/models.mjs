import { z } from 'zod';

import { modelId } from '#config/fields.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import { accountHome } from '../accounts.mjs';
import { KEY_CHECK_TIMEOUT_MS } from '../constants.mjs';
import { CLAUDE_FLAGS, ISOLATION_ARGS, PRINT_ARGS } from './constants.mjs';
import { claudeCredentialEnv } from './invocation.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */

const claudeModels = z.object({
  type: z.literal('control_response'),
  response: z.object({
    subtype: z.literal('success'),
    request_id: z.literal('models'),
    response: z.object({
      models: z.array(
        z.object({
          value: z.string(),
          resolvedModel: modelId
            .nullish()
            .transform(value => value ?? undefined),
          supportedEffortLevels: z.array(z.string()).optional(),
        })
      ),
    }),
  }),
});

/**
 * Initialize the CLI without sending a user message.
 * @param {ModuleContext} ctx - Daemon
 * @param {Account | undefined} account - Account or node login
 * @returns {Promise<Map<string, { resolvedModel?: string; supportedEffortLevels?: string[]; }>>} Resolved models and supported effort levels
 */
export const claudeModelResolutions = async (ctx, account) => {
  const {
    providers: { claude: settings },
  } = await ctx.services.settings.getAll();
  let credential = {};
  if (account) {
    const secret = await ctx.services.accounts.credential(account.id);
    credential = claudeCredentialEnv(
      account.authKind,
      secret,
      accountHome(ctx.paths.home, account.id)
    );
  }
  const result = await runCommand(
    settings.command,
    [
      ...PRINT_ARGS,
      ...ISOLATION_ARGS,
      CLAUDE_FLAGS.inputFormat,
      CLAUDE_FLAGS.streamJson,
      CLAUDE_FLAGS.noSessionPersistence,
    ],
    {
      cwd: ctx.paths.home,
      env: { ...minimalEnv(process.env), ...settings.env, ...credential },
      input:
        '{"type":"control_request","request_id":"models","request":{"subtype":"initialize"}}\n',
      timeoutMs: KEY_CHECK_TIMEOUT_MS,
    }
  );
  /** @type {Map<string, {resolvedModel?:string,supportedEffortLevels?:string[]}>} */
  const resolutions = new Map();
  for (const line of result.stdout.split('\n')) {
    if (!line.startsWith('{')) {
      continue;
    }
    try {
      const parsed = claudeModels.safeParse(JSON.parse(line));
      if (parsed.success) {
        for (const model of parsed.data.response.response.models) {
          resolutions.set(model.value, model);
        }
      }
    } catch {
      // The catalogue is optional, including on older installations.
    }
  }
  return resolutions;
};
