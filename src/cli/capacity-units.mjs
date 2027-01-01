import os from 'node:os';

import { limitsProblem, nodeLimitsSchema } from '#config/node-limits.mjs';
import { swarmSchema } from '#config/sections/agents.mjs';
import { executorSchema } from '#config/sections/system.mjs';
import { systemdEscape } from '#core/shell.mjs';
import { POOL_SLICE, SYSTEM_POOL } from '#executor/pool/cgroup.mjs';

/** @import { Client, ServiceOptions } from './types.d.ts' */

export const MEMORY_SOCKET_UNIT = 'vespiary-memory.socket';
export const MEMORY_SERVICE_UNIT = 'vespiary-memory@.service';

/*
 * The daemon gets write access to specific operations under the installed
 * job slice. Run only builtins against fixed controller names. Never run the
 * application's Node binary or load files from the daemon's home as root.
 * systemd creates the CPU files only where a unit needs their controller.
 */
const controller = String.raw`
set -eu
read -r -t 4 -n 512 op unit first second extra
[[ -z $extra ]]
pool=${SYSTEM_POOL}
bytes='^[1-9][0-9]{0,15}$'
if [[ $op == pool ]]; then
  [[ $unit == - && $first =~ $bytes && $second == - ]]
  read -r used < "$pool/memory.current"
  if [[ $first -ge $used ]]; then
    printf '%s\n' "$first" > "$pool/memory.max"
  fi
else
  [[ $unit =~ ^vespiary-agent@[a-zA-Z0-9_.@:-]+[.]service$ ]]
  dir="$pool/$unit"
  [[ -d $dir ]]
  case "$op" in
    limits)
      [[ $first =~ $bytes && $second =~ $bytes && $second -le $first ]]
      printf '%s\n' "$first" > "$dir/memory.max"
      printf '%s\n' "$second" > "$dir/memory.high"
      ;;
    cpu)
      [[ $first =~ ^[1-9][0-9]{0,5}$ && $second == - ]]
      if [[ ! -e $dir/cpu.max ]]; then printf 'unavailable\n'; exit; fi
      read -r quota period < "$dir/cpu.max"
      target=$((first * 1000))
      if [[ $quota == max || $((first * period)) -lt $((quota * 100)) ]]; then
        printf '%s 100000\n' "$target" > "$dir/cpu.max"
      fi
      ;;
    affinity)
      [[ $first =~ ^[0-9]{1,5}(-[0-9]{1,5})?(,[0-9]{1,5}(-[0-9]{1,5})?)*$ && $second == - ]]
      if [[ ! -e $dir/cpuset.cpus ]]; then printf 'unavailable\n'; exit; fi
      read -r previous < "$dir/cpuset.cpus"
      [[ -z $previous ]]
      printf '%s\n' "$first" > "$dir/cpuset.cpus"
      ;;
    high)
      [[ $first =~ $bytes && $second == - ]]
      printf '%s\n' "$first" > "$dir/memory.high"
      ;;
    freeze|thaw)
      [[ $first == - && $second == - ]]
      value=0
      if [[ $op == freeze ]]; then value=1; fi
      printf '%s\n' "$value" > "$dir/cgroup.freeze"
      ;;
    *) exit 1 ;;
  esac
fi
printf 'ok\n'
`;

/**
 * Render the socket and its narrowly scoped system cgroup controller.
 * @param {string} user - The daemon user allowed to connect
 * @returns
 * {{ "vespiary-memory.socket": string; "vespiary-memory@.service": string; }}
 * Unit contents keyed by systemd filename.
 */
export const renderCapacityUnits = user => ({
  [MEMORY_SOCKET_UNIT]: [
    '[Unit]',
    'Description=Vespiary memory pool control',
    `Requires=${POOL_SLICE}`,
    `After=${POOL_SLICE}`,
    '',
    '[Socket]',
    'ListenStream=/run/vespiary-agent/memory.sock',
    `SocketUser=${user}`,
    'SocketMode=0600',
    'DirectoryMode=0755',
    'Accept=yes',
    'MaxConnections=16',
    '',
    '[Install]',
    'WantedBy=sockets.target',
    '',
  ].join('\n'),
  [MEMORY_SERVICE_UNIT]: [
    '[Unit]',
    'Description=Vespiary memory controller request',
    'CollectMode=inactive-or-failed',
    '',
    '[Service]',
    'Type=exec',
    `ExecStart=/bin/bash -c "${systemdEscape(controller.trim()).replaceAll('\n', '\\n')}"`,
    'StandardInput=socket',
    'StandardOutput=socket',
    'StandardError=journal',
    'RuntimeMaxSec=8',
    'NoNewPrivileges=yes',
    'CapabilityBoundingSet=',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    `ReadWritePaths=${SYSTEM_POOL}`,
    'RestrictAddressFamilies=AF_UNIX',
    'RestrictNamespaces=yes',
    '',
  ].join('\n'),
});

/**
 * What the dashboard set for this node, so that reinstalled units allow its
 * memory values.
 * @param {Client} client - Local daemon client
 * @returns {Promise<ReturnType<typeof nodeLimitsSchema.parse>>} Nothing
 * where no daemon answers, or an older one
 */
const dashboardLimits = async client => {
  /** @param {string} path - What to read
   * @returns {Promise<any>} The answer, or null */
  const read = async path => {
    const answer = await client
      .request('GET', path, { signal: AbortSignal.timeout(3000) })
      .catch(() => null);

    return answer;
  };
  const info = await read('/cluster/info');

  if (!info?.nodeId) {
    return {};
  }

  const answer = await read(`/nodes/${encodeURIComponent(info.nodeId)}/limits`);

  const set = nodeLimitsSchema.safeParse(answer?.values).data ?? {};
  const machine = { memory: os.totalmem(), cpus: os.cpus().length };

  // The node runs with none of values it refuses, and so do its units.
  return limitsProblem(set, machine) ? {} : set;
};

/**
 * Read the live settings as root at install time, falling back to bootstrap seed.
 * @param {Client} client - Local daemon client
 * @param {ServiceOptions['settingsSeed']} seed - Bootstrap settings
 * @returns
 * {Promise<{ current: { value: unknown } | null; limits: ReturnType<typeof executorSchema.parse>['limits']; poolMax: string; poolJobMax: string }>}
 * The live executor entry, if available, and effective limits for the executor and memory pool.
 */
export const readInstalledCapacity = async (client, seed) => {
  const current = await client
    .request('GET', '/settings/executor', { signal: AbortSignal.timeout(3000) })
    .catch(() => null);
  const swarm = await client
    .request('GET', '/settings/swarm', {
      signal: AbortSignal.timeout(3000),
    })
    .catch(() => null);
  const own = executorSchema.parse(current?.value ?? seed?.executor);
  const { memory: pool } = swarmSchema.parse(swarm?.value ?? seed?.swarm);
  const { maxTotal = pool.maxTotal, memoryMax = own.limits.memoryMax } =
    await dashboardLimits(client);
  const limits = { ...own.limits, memoryMax };
  const memory = { ...pool, maxTotal };
  const poolJobMax = memory.maxTotal.endsWith('%')
    ? `${Math.max(1, Math.floor(Number.parseFloat(memory.maxTotal) / 2))}%`
    : `${Number.parseFloat(memory.maxTotal) * (memory.maxTotal.endsWith('G') ? 2 ** 29 : 2 ** 19)}`;
  return { current, limits, poolMax: memory.maxTotal, poolJobMax };
};
