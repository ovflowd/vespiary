import { invalid } from "../core/errors.js";
import { VERSION } from "../core/version.js";
import { createPrimaryClient, parsePrimaryUrl } from "./primary.js";

/** @import { PrimaryInfo } from './remote-queue.js' */

/**
 * @typedef {object} JoinOptions
 * @property {string} url                 the primary's URL (https; http only for loopback unless `allowInsecure`)
 * @property {string} token               a `node` role token created on the primary (`vespiary tokens create --role node`)
 * @property {boolean} [allowInsecure]
 * @property {string} [nodeName]
 * @property {string[]} [labels]
 * @property {number | null} [capacity]
 * @property {typeof fetch} [fetch]
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {object} JoinPlan
 * @property {PrimaryInfo & { role: string }} primary
 * @property {{ mode: 'satellite', primaryUrl: string, nodeToken: string, nodeName?: string, labels: string[],
 *   capacity: number | null }} cluster   the `cluster:` block for config.yaml
 * @property {string[]} warnings
 */

/** @param {string} version */
const minor = (version) => version.split(".").slice(0, 2).join(".");

/**
 * Checks a primary before `vespiary init --join <url> --token <t>` writes a satellite config: the URL is usable, the
 * token authenticates with the `node` role, and the primary serves satellites. The node itself registers (and binds the
 * token to its node id) when its daemon first starts.
 * @param {JoinOptions} options
 * @returns {Promise<JoinPlan>}
 */
export async function prepareJoin(options) {
  const url = parsePrimaryUrl(options.url, { allowInsecure: options.allowInsecure });
  const token = options.token.trim();
  if (!/^vsp_[a-z]+_[0-9a-z]+_[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw invalid("that does not look like a Vespiary token");
  }
  const primaryUrl = url.href.replace(/\/+$/, "");
  const client = createPrimaryClient({
    primaryUrl,
    token,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs ?? 15_000,
  });
  /** @type {PrimaryInfo & { role: string }} */
  const primary = await client.request("GET", "/cluster/info");
  if (primary.role !== "node") {
    throw invalid(
      `the token has role ${primary.role}; create a node token on the primary: vespiary tokens create --role node`,
    );
  }
  if (primary.mode === "satellite") throw invalid("that daemon is itself a satellite; join its primary instead");

  /** @type {string[]} */
  const warnings = [];
  if (url.protocol === "http:") warnings.push("the node token travels over plain http; prefer https");
  if (minor(primary.version) !== minor(VERSION)) {
    warnings.push(
      `the primary runs Vespiary ${primary.version} and this node ${VERSION}; keep them on the same minor version`,
    );
  }
  if (primary.boundNode) {
    warnings.push(
      `this token already joined as node ${primary.boundNode}; only that node (same VESPIARY_HOME) can use it, create a new token for another machine`,
    );
  }
  return {
    primary,
    cluster: {
      mode: "satellite",
      primaryUrl,
      nodeToken: token,
      ...(options.nodeName ? { nodeName: options.nodeName } : {}),
      labels: options.labels ?? [],
      capacity: options.capacity ?? null,
    },
    warnings,
  };
}
