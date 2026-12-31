import { PRIVATE_TITLE, REQUEST_TITLE_MAX } from './constants.mjs';

/**
 * A title from the first line of a request's text.
 *
 * @param {string} text - The request's text
 * @returns {string} The title, shortened with an ellipsis when long
 */
const titleFrom = text => {
  const line = text.split('\n', 1)[0]?.trim() ?? '';

  if (line.length > REQUEST_TITLE_MAX) {
    return `${line.slice(0, REQUEST_TITLE_MAX - 3)}...`;
  }

  return line || 'request';
};

/**
 * @param {{ title?: string, chatKind?: string | null, text: string }} request
 * - The request being posted
 * @returns {string} Its title. Lists show it to whoever may not read a private
 * chat, so it never takes that chat's words.
 */
export const titleOf = ({ title, chatKind, text }) =>
  title ?? (chatKind === 'dm' ? PRIVATE_TITLE : titleFrom(text));
