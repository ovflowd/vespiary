import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

/** Host and process sampling interval. */
export const SAMPLE_MS = 10_000;

/** How often the event loop is checked for being late. */
export const LOOP_CHECK_MS = 100;

/**
 * How late the 99th percentile of the checks in a sample, or the worst one,
 * makes it slow. People and probes notice a pause of half a second.
 */
export const LOOP_SLOW = Object.freeze({ p99: 200, max: 500 });

/** Below this a sample is fine again, so a delay near the limit cannot flap. */
export const LOOP_FINE = Object.freeze({ p99: 100, max: 250 });

/** Slow samples this close are one spell: many stalls repeat every minute. */
export const LOOP_SPELL_GAP_MS = 1.5 * MINUTE_MS;

/** How long a spell lasts before the alert, and fine samples before its end. */
export const LOOP_SETTLE_MS = 5 * MINUTE_MS;

/** A daemon that is slow time and again raises one alert in this long. */
export const LOOP_ALERT_EVERY_MS = 6 * HOUR_MS;

/** Waiting this share of the time for a CPU is a lack of CPU, in percent. */
export const CPU_WAIT_PCT = 5;

/** The CPU weight of a control group nobody configured. */
export const DEFAULT_CPU_WEIGHT = 100;

export const CGROUP_ROOT = '/sys/fs/cgroup';

/** How often a running job's worktree size is measured again. */
export const DISK_EVERY_MS = 5 * MINUTE_MS;

/**
 * Entries a worktree walk visits at most, so a huge node_modules cannot stall
 * the sampler.
 */
export const MAX_WALK_ENTRIES = 500_000;

/** `st_blocks` counts 512-byte units whatever the filesystem block size. */
export const STAT_BLOCK_BYTES = 512;

/** How often the GPUs are probed again: the probe is slow, cards rarely change. */
export const GPU_PROBE_EVERY_MS = 60 * MINUTE_MS;

/** Less video memory than this is an integrated GPU's share of RAM. */
export const MIN_VRAM_MB = 1024;

/** Filesystems that hold no data of their own. */
export const PSEUDO_FS =
  /^(tmpfs|devtmpfs|overlay|squashfs|ramfs|proc|sysfs|nsfs|efivarfs|fuse\..*)$/;

/** Host names that can only mean this machine. */
export const LOOPBACK_HOST =
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;

/** Headers a reverse proxy adds when it relays a request. */
export const FORWARDING_HEADERS = Object.freeze([
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
]);

/** The sample id of the orchestrator's process tree. */
export const ORCHESTRATOR_ID = 'orchestrator';

/** Prometheus text exposition format 0.0.4. */
export const PROMETHEUS_CONTENT_TYPE =
  'text/plain; version=0.0.4; charset=utf-8';

export const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

/** Usage windows of the overview, in days. */
export const OVERVIEW_WINDOWS = Object.freeze({ day: 1, week: 7, month: 30 });
