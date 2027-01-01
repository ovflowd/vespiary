import {
  PAGE_KEY_HEADER,
  SESSION_COOKIE,
  SESSION_COOKIE_INSECURE,
} from '#api/constants.mjs';
import { invalid } from '#core/errors.mjs';

import { LOOPBACK_URL_HOSTS } from './constants.mjs';
import { readSecret } from './input.mjs';

/** @import { Client, CommandContext } from './types.d.ts' */

/**
 * What a command sends to act as its caller's dashboard session, which
 * `--session` gives as `<cookie>~<key>`.
 *
 * @param {CommandContext} ctx - Command with a session source
 * @param {Client} client - Explicit dashboard URL
 * @returns {Promise<{ headers: Record<string, string> }>} The session headers
 */
export const passkeyOptions = async (ctx, client) => {
  const { target } = client;
  if (target.kind !== 'http' || target.token) {
    throw invalid('Use --url with a fresh passkey session and no API token');
  }
  const url = new URL(target.url);
  const secure = url.protocol === 'https:';
  if (!secure && !LOOPBACK_URL_HOSTS.has(url.hostname)) {
    throw invalid('Use HTTPS for remote passkey sessions');
  }
  if (!ctx.opts.session) {
    throw invalid('Provide --session with a fresh owner passkey session');
  }
  const session = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--session',
    value: ctx.opts.session,
    label: 'passkey session',
  });
  const [id, key, ...rest] = session.split('~');
  if (!id || !key || rest.length) {
    throw invalid(
      "Give the session as <cookie>~<key>: the session cookie's value and the browser's `vespiary.key` in the dashboard's local storage"
    );
  }
  const cookie = `${
    secure ? SESSION_COOKIE : SESSION_COOKIE_INSECURE
  }=${encodeURIComponent(id)}`;
  return {
    headers: { cookie, origin: url.origin, [PAGE_KEY_HEADER]: key },
  };
};
