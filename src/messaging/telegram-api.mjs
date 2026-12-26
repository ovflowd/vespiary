import { TELEGRAM_API_ROOT } from './constants.mjs';

/**
 * The Bot API server of a Telegram channel. The adapter and the rule that
 * keeps a stored bot token with its address both ask here, so the token goes
 * nowhere else.
 *
 * @param {Record<string, unknown> | undefined} options - Channel options
 * @returns {string} Its address, without a slash at the end
 */
export const telegramApiRoot = options =>
  String(options?.apiRoot || TELEGRAM_API_ROOT).replace(/\/+$/, '');
