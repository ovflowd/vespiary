import { invalid } from '#core/errors.mjs';

import { readSecret } from './input.mjs';

/** @import { Client, CommandContext, Output } from './types.d.ts' */

/** @typedef {'api_key' | 'oauth_token' | 'cli_login'} AuthKind */

export const ACCOUNT_REF = 'id or provider/label';

const AUTH_OPTIONS = /** @type {const} */ ([
  { value: 'api_key', label: 'API key' },
  {
    value: 'oauth_token',
    label: 'OAuth token',
    hint: 'e.g. `claude setup-token`',
  },
  {
    value: 'cli_login',
    label: 'CLI login on this machine',
    hint: 'e.g. `codex login`',
  },
]);

/**
 * Prints how to sign a CLI-login account in.
 *
 * @param {Output} out - The output
 * @param {{ accountId?: string, command: string, note: string | null, flows?: { method: string, label: string }[], unguided?: string | null }}
 * login - The login command, a note and the guided sign-ins
 * @returns {void}
 */
export const printLogin = (out, login) => {
  const methods = (login.flows ?? []).map(
    (/** @type {{ method: string, label: string }} */ flow) =>
      `${flow.method} (${flow.label})`
  );

  if (methods.length > 0) {
    out.line(
      `Sign it in with \`vespiary accounts login ${login.accountId}\`; methods: ${methods.join(', ')}.`
    );
    out.line(
      "Or run this as the daemon's user on every node that runs its jobs:"
    );
  } else {
    out.line(
      "Sign it in as the daemon's user on every node that runs its jobs:"
    );
  }

  out.line(`  ${login.command}`);

  if (login.note) {
    out.line(out.style('dim', `  (${login.note})`));
  }

  if (login.unguided) {
    out.line(out.style('dim', `  (${login.unguided})`));
  }

  out.line(out.style('dim', 'Then check it with `vespiary accounts test`.'));
};

/**
 * Resolves an account reference: an `acc_...` id, or `provider/label` for
 * readability.
 *
 * @param {Client} client - The daemon
 * @param {string} ref - The id or `provider/label`
 * @returns {Promise<string>} The account id
 */
export const accountId = async (client, ref) => {
  if (!ref.includes('/')) {
    return ref;
  }

  const [provider, ...rest] = ref.split('/');
  const label = rest.join('/');
  const body = await client.get('/accounts', { provider });
  const match = body.accounts.find(
    (/** @type {any} */ account) => account.label === label
  );

  if (!match) {
    throw invalid(`no ${provider} account labelled ${JSON.stringify(label)}`);
  }

  return match.id;
};

/**
 * The credential kind the flags name.
 *
 * @param {Record<string, any>} opts - The parsed options
 * @returns {AuthKind | null} The kind, or null when no flag gives one
 */
const flaggedKind = opts => {
  const given = [opts.apiKey, opts.oauthToken, opts.cliLogin].filter(
    value => value !== undefined
  );

  if (given.length > 1) {
    throw invalid('use only one of --api-key, --oauth-token and --cli-login');
  }

  if (opts.apiKey !== undefined) {
    return 'api_key';
  }

  if (opts.oauthToken !== undefined) {
    return 'oauth_token';
  }

  return opts.cliLogin ? 'cli_login' : null;
};

/**
 * Exactly one credential kind for an account, asking on a terminal when none
 * was given.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} provider - The account's provider
 * @returns {Promise<{ authKind: AuthKind, secret?: string }>} The kind, and
 * the secret unless it is a CLI login
 */
export const accountCredential = async (ctx, provider) => {
  let kind = flaggedKind(ctx.opts);

  if (!kind) {
    if (!ctx.interactive) {
      throw invalid('give --api-key -, --oauth-token - or --cli-login');
    }

    kind = await ctx.prompt.select({
      message: `How does this ${provider} account authenticate?`,
      options: [...AUTH_OPTIONS],
    });
  }

  if (kind === 'cli_login') {
    return { authKind: 'cli_login' };
  }

  const apiKey = kind === 'api_key';
  const secret = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: apiKey ? '--api-key' : '--oauth-token',
    value: (apiKey ? ctx.opts.apiKey : ctx.opts.oauthToken) ?? true,
    label: `${provider} ${kind}`,
  });

  return { authKind: kind, secret };
};
