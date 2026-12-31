import { hasErrorCode, invalid, unauthenticated } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import {
  JOIN_CODES_FEATURE,
  JOIN_TIMEOUT_MS,
  NODE_TOKEN,
} from './constants.mjs';
import { createPrimaryClient, parsePrimaryUrl } from './primary.mjs';

/** @import { PrimaryClient, PrimaryInfo } from './types.d.ts' */

/**
 * @typedef {object} JoinOptions
 * @property {string} url - The primary's URL (https; http only for loopback
 * unless `allowInsecure`)
 * @property {string} token - The code of `vespiary nodes add`, or a `node`
 * role token created on the primary (`vespiary tokens create --role node`)
 * @property {boolean} [allowInsecure] - Allow plain http to any host
 * @property {string} [nodeName] - This node's display name
 * @property {string[]} [labels] - Labels jobs can require
 * @property {number | null} [capacity] - How many jobs this node runs at once
 * @property {typeof fetch} [fetch] - The fetch to use
 * @property {number} [timeoutMs] - How long to wait for the primary
 */

/**
 * @typedef {object} JoinPlan
 * @property {PrimaryInfo & { role: string }} primary - The primary's info
 * @property
 * {{ mode: 'satellite', primaryUrl: string, nodeToken: string, nodeName?: string, labels: string[], capacity: number | null }}
 * cluster The `cluster:` block for config.yaml
 * @property {string[]} warnings - What to tell the user before joining
 */

/**
 * The `major.minor` part of a version.
 *
 * @param {string} version - A semver version
 * @returns {string} Its major and minor numbers
 */
const minor = version => version.split('.').slice(0, 2).join('.');

/**
 * What a user should know about a primary before joining it.
 *
 * @param {URL} url - The primary's URL
 * @param {PrimaryInfo} primary - The primary's info
 * @returns {string[]} The warnings
 */
const joinWarnings = (url, primary) => {
  /** @type {string[]} */
  const warnings = [];

  if (url.protocol === 'http:') {
    warnings.push('the node token travels over plain http; prefer https');
  }

  if (minor(primary.version) !== minor(VERSION)) {
    warnings.push(
      `the primary runs Vespiary ${primary.version} and this node ${VERSION}; keep them on the same minor version`
    );
  }

  if (primary.boundNode) {
    warnings.push(
      `this token already joined as node ${primary.boundNode}; only that node (same VESPIARY_HOME) can use it, create a new token for another machine`
    );
  }

  return warnings;
};

/**
 * Reads the primary's info with the token. A refusal says what a used or old
 * code needs, since the primary does not tell which tokens were codes.
 *
 * @param {PrimaryClient} client - The primary's client
 * @returns {Promise<PrimaryInfo & { role: string }>} The primary's info
 */
const readPrimary = async client => {
  try {
    const primary = await client.request('GET', '/cluster/info');

    return primary;
  } catch (error) {
    throw hasErrorCode(error, 'E_UNAUTHENTICATED')
      ? unauthenticated(
          'the primary refused the token: a command from `vespiary nodes add` joins one machine and stops after 24 hours. For another machine, run `vespiary nodes add` on the primary again. If this machine has already joined, run `init` without `--join`'
        )
      : error;
  }
};

/**
 * The token this machine keeps: a join code is swapped for one that is
 * nowhere else. The code works until the node joins, so when this fails or
 * its answer is lost, the same command can simply run again.
 *
 * @param {PrimaryClient} client - The primary's client
 * @param {PrimaryInfo} primary - The primary's info
 * @param {string} token - What the user gave
 * @returns {Promise<string>} The node's token
 */
const ownToken = async (client, primary, token) => {
  if (!primary.features?.includes(JOIN_CODES_FEATURE)) {
    return token;
  }

  const answer = await client.request('POST', '/cluster/node-token', {});

  return answer.token ?? token;
};

/**
 * Checks a primary before `vespiary init --join <url> --token <t>` writes a
 * satellite config: the URL is usable, the token authenticates with the
 * `node` role, and the primary serves satellites. Then swaps a join code for
 * the node's own token. The node itself registers (and binds the token to its
 * node id) when its daemon first starts.
 *
 * @param {JoinOptions} options - The primary, the token and this node's
 * settings
 * @returns {Promise<JoinPlan>} The config to write and the warnings
 */
export const prepareJoin = async options => {
  const url = parsePrimaryUrl(options.url, {
    allowInsecure: options.allowInsecure,
  });
  const token = options.token.trim();

  if (!NODE_TOKEN.test(token)) {
    throw invalid('that does not look like a Vespiary token');
  }

  const primaryUrl = url.href.replace(/\/+$/, '');
  const client = createPrimaryClient({
    primaryUrl,
    token,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs ?? JOIN_TIMEOUT_MS,
  });

  const primary = await readPrimary(client);

  if (primary.role !== 'node') {
    throw invalid(
      `the token has role ${primary.role}; create a node token on the primary: vespiary tokens create --role node`
    );
  }

  if (primary.mode === 'satellite') {
    throw invalid(
      'that daemon is itself a satellite; join its primary instead'
    );
  }

  const nodeToken = await ownToken(client, primary, token);

  return {
    primary,
    cluster: {
      mode: 'satellite',
      primaryUrl,
      nodeToken,
      ...(options.nodeName ? { nodeName: options.nodeName } : {}),
      labels: options.labels ?? [],
      capacity: options.capacity ?? null,
    },
    warnings: joinWarnings(url, primary),
  };
};
