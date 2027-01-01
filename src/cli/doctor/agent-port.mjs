import { isIP } from 'node:net';

import { localUrl } from '#core/net.mjs';
import { keepsPort } from '#executor/isolation.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

const CHECK = { id: 'agent-port', label: 'dashboard port' };

const OPEN = [
  'Jobs can listen on it at other addresses of this machine.',
  'Avoid localhost on this machine. Use an SSH tunnel from a machine that runs no jobs or an HTTPS reverse proxy that forwards to the configured listen address.',
  'On hosts where systemd supports SocketBindDeny=, refresh the installed rule as root with vespiary install service --systemd-system and restart Vespiary.',
  'Ubuntu 24.04 ships systemd without BPF support for this rule. Use the tunnel or proxy (docs/security.md#the-api-port).',
].join(' ');

/**
 * Why a launcher's unit is not asked about the daemon's port.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {string | null} The reason, or null when it can be asked
 */
export const notAsked = ({ listen, executor }) => {
  if (listen.host === '::') {
    return 'no job could take it: the daemon has it at every address';
  }
  if (!executor.agentUser) {
    return "not checked: without an agent user, jobs run as the daemon's user and nothing keeps them from it";
  }
  if (listen.port === 0) {
    return 'not checked: listen.port is 0, and the agent unit has no rule for a random port';
  }

  return isIP(listen.host) || listen.host === 'localhost'
    ? null
    : 'not checked: listen.host is a name, and the agent unit tries an address';
};

/**
 * Checks that jobs cannot listen on the port of the daemon's API. A process in
 * the agent unit tries it, as systemd leaves out a rule that it cannot apply.
 *
 * @param {BootstrapConfig | null} config - The bootstrap config
 * @returns {Promise<Check>} The check
 */
export const agentPortCheck = async config => {
  const reason = config ? notAsked(config) : 'not checked without a config';
  if (!config || reason) {
    return { ...CHECK, status: 'skip', detail: String(reason) };
  }

  const { listen, executor } = config;
  const url = localUrl(listen.host, listen.port);
  const kept = await keepsPort(executor.agentSocket, url);
  if (kept === null) {
    return { ...CHECK, status: 'skip', detail: 'the agent unit did not say' };
  }
  if (!kept) {
    return { ...CHECK, status: 'warn', detail: OPEN };
  }

  // Where the daemon listens on IPv4 too, that gap leads to an address in use.
  const gap =
    isIP(listen.host) === 6
      ? '. listen.host is an IPv6 address, and over IPv4 the rule has a gap'
      : '';

  return {
    ...CHECK,
    status: 'ok',
    detail: `the unit of a new job is kept from it. Older jobs and Docker for jobs are not asked${gap}`,
  };
};
