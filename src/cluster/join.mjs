import { invalid } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import { JOIN_TIMEOUT_MS, NODE_TOKEN } from './constants.mjs';
import { createPrimaryClient, parsePrimaryUrl } from './primary.mjs';

/** @import { PrimaryInfo } from './types.d.ts' */

/**
 * @typedef {object} JoinOptions
 * @property {string} url - The primary's URL (https; http only for loopback
 * unless `allowInsecure`)
 * @property {string} token - A `node` role token created on the primary
 * (`vespiary tokens create --role node`)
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
 * Checks a primary before `vespiary init --join <url> --token <t>` writes a
 * satellite config: the URL is usable, the token authenticates with the
 * `node` role, and the primary serves satellites. The node itself registers
 * (and binds the token to its node id) when its daemon first starts.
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

  /** @type {PrimaryInfo & { role: string }} */
  const primary = await client.request('GET', '/cluster/info');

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

  return {
    primary,
    cluster: {
      mode: 'satellite',
      primaryUrl,
      nodeToken: token,
      ...(options.nodeName ? { nodeName: options.nodeName } : {}),
      labels: options.labels ?? [],
      capacity: options.capacity ?? null,
    },
    warnings: joinWarnings(url, primary),
  };
};
