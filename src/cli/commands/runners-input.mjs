import { readSecret } from '../input.mjs';
import { githubCredential, githubOptionValues } from './runners-github.mjs';

/** @import { CommandContext } from '../types.d.ts' */

/**
 * Kind options from `--option key=value`: numbers and booleans are parsed,
 * an empty value is null, which puts the option back to its default, and
 * anything else stays a string.
 *
 * @param {[string, string][] | undefined} pairs - The options
 * @returns {Record<string, unknown> | undefined} The options, or undefined
 */
const optionValues = pairs => {
  if (!pairs) {
    return undefined;
  }

  return Object.fromEntries(
    pairs.map(([key, value]) => {
      if (value === '') {
        return [key, null];
      }

      if (/^-?\d+$/.test(value)) {
        return [key, Number(value)];
      }

      if (value === 'true' || value === 'false') {
        return [key, value === 'true'];
      }

      return [key, value];
    })
  );
};

/**
 * Reads the pool's secret: `--secret`, or a GitHub pool's `--app-id` and
 * `--app-key` or `--github-token`.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<string | undefined>} The secret
 */
export const secretOption = async ctx => {
  const github = await githubCredential(ctx);

  if (github !== undefined) {
    return github;
  }

  if (ctx.opts.secret === undefined) {
    return undefined;
  }

  const secret = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--secret',
    value: ctx.opts.secret,
    label: 'environment secret',
  });

  return secret;
};

/**
 * Kind options from `--option` and, for GitHub, the dedicated flags.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Record<string, unknown> | undefined} The options, or undefined
 * when none was given
 */
export const kindOptionValues = ctx => {
  const merged = {
    ...optionValues(ctx.opts.option),
    ...githubOptionValues(ctx.opts),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
};
