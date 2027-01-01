import { boxWords } from '#access/catalogue.mjs';
import { OPEN_ROUTES, ROUTE_TAGS } from '#access/route-tags.mjs';
import { lentBoxes, PROMPT_TAGS, TOOL_TAGS } from '#access/tags.mjs';
import { forbidden } from '#core/errors.mjs';

import { taggedAuth } from './rights.mjs';

/** @import { Tag } from '#access/tags.mjs' */
/** @import { Auth } from '../types.d.ts' */

/**
 * Why a narrowed token is refused, naming the switches that would open it.
 *
 * @param {Tag | undefined} tag - The route's tag, if any switch opens it
 * @returns {string} The message
 */
const refusal = tag => {
  if (!tag) {
    return 'no switch of a token opens this: use a token that can do everything an owner can, or the dashboard';
  }

  const needs = tag.all
    ? `all of ${boxWords(tag.all)}, and ${boxWords(tag.any)}`
    : boxWords(tag.any).replaceAll(', ', ' or ');

  return `this token's switches do not open this: it needs ${needs}`;
};

/**
 * The caller of a route: a narrowed token gets the permissions of the switches
 * the route is tagged with, and is refused one it has no switch for, before
 * the route's own guard. Any other caller stays as it is.
 *
 * @param {Auth} auth - The caller
 * @param {string} method - The request's method
 * @param {string} [url] - The route's path; none when no route matched
 * @returns {Auth} The caller there
 * @throws {VespiaryError} `E_FORBIDDEN` for a narrowed token without a switch
 */
export const callerOnRoute = (auth, method, url) => {
  if (!auth.boxes || url === undefined) {
    return auth;
  }

  const route = `${method === 'HEAD' ? 'GET' : method} ${url}`;

  if (method === 'OPTIONS' || OPEN_ROUTES.has(route)) {
    return auth;
  }

  const tag = ROUTE_TAGS.get(route);

  if (!tag || !lentBoxes(auth.boxes, tag)) {
    throw forbidden(refusal(tag));
  }

  return taggedAuth(auth, tag);
};

/**
 * Refuses a narrowed token without a switch, where a handler asks for one that
 * the route's tag does not settle.
 *
 * @param {Auth} auth - The caller
 * @param {string} box - The switch
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for a narrowed token without it
 */
export const assertSwitch = (auth, box) => {
  if (auth.boxes && !auth.boxes.includes(box)) {
    throw forbidden(`this takes the ${boxWords([box])} switch of a token`);
  }
};

/**
 * @param {Auth} auth - The caller
 * @param {Tag | undefined} tag - The tag of a tool or prompt
 * @returns {Auth | null} The caller of it; null when it is closed to them
 */
const callerOfTag = (auth, tag) => {
  if (!auth.boxes) {
    return auth;
  }

  return tag && lentBoxes(auth.boxes, tag) ? taggedAuth(auth, tag) : null;
};

/**
 * @param {Auth} auth - The caller
 * @param {string} name - An MCP tool
 * @returns {Auth | null} The caller of it; null for a narrowed token without a
 * switch for it
 */
export const callerOfTool = (auth, name) =>
  callerOfTag(auth, TOOL_TAGS.get(name));

/**
 * @param {Auth} auth - The caller
 * @param {string} name - An MCP prompt
 * @returns {boolean} Whether they may use it
 */
export const mayPrompt = (auth, name) =>
  callerOfTag(auth, PROMPT_TAGS.get(name)) !== null;
