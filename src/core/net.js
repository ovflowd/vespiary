import { connect } from "node:net";

const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::"]);

/**
 * The URL a process on this machine uses to reach an API listening on `host:port`: a wildcard bind is reached over
 * loopback.
 * @param {string} host
 * @param {number} port
 */
export function localUrl(host, port) {
  const local = WILDCARD_HOSTS.has(host) ? "127.0.0.1" : host;
  return `http://${formatHost(local)}:${port}`;
}

/**
 * A host as it goes before `:port`: IPv6 literals in brackets.
 * @param {string} host
 */
export const formatHost = (host) => (host.includes(":") ? `[${host}]` : host);

/**
 * Whether something accepts connections on the unix socket at `path` (a missing or stale socket file does not).
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export function socketAnswers(path) {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}
