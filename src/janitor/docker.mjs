import {
  BUILD_CACHE_CAP_GB,
  DOCKER_AGE_HOURS,
  DOCKER_TIMEOUT_MS,
  RECLAIMED,
} from './constants.mjs';
import { byLevel } from './levels.mjs';

/** @import { CommandRunner, JanitorPass } from './types.d.ts' */

/**
 * @typedef {object} DockerStep
 * @property {string} what - What the step prunes
 * @property {string[]} args - The docker arguments
 * @property {string[] | null} fallback - Arguments for docker releases that
 * reject `args`
 */

/**
 * The build cache to keep at a level: the setting, capped under pressure,
 * nothing when critical.
 *
 * @param {number} level - The level's index
 * @param {number} maxGb - The configured cap
 * @returns {number} The cache to keep, in GB
 */
const buildCacheGb = (level, maxGb) => {
  const cap = byLevel(BUILD_CACHE_CAP_GB, level);

  return cap === null ? maxGb : Math.min(cap, maxGb);
};

/**
 * The prune commands of a level: stopped containers, dangling (critical: all
 * unused) images, build cache capped by size, anonymous volumes under pressure.
 * Named volumes are never pruned.
 *
 * @param {number} level - The level's index
 * @param {number} maxCacheGb - The configured build cache cap
 * @returns {DockerStep[]} The steps, in order
 */
const dockerSteps = (level, maxCacheGb) => {
  const until = `until=${byLevel(DOCKER_AGE_HOURS, level)}h`;
  const cacheGb = buildCacheGb(level, maxCacheGb);
  /** @type {DockerStep[]} */
  const steps = [
    {
      what: 'containers',
      args: ['container', 'prune', '-f', '--filter', until],
      fallback: null,
    },
    {
      what: 'images',
      args: [
        'image',
        'prune',
        '-f',
        ...(level === 2 ? ['-a'] : []),
        '--filter',
        until,
      ],
      fallback: null,
    },
    {
      what: 'build-cache',
      args: [
        'builder',
        'prune',
        '-f',
        ...(cacheGb > 0 ? ['--max-used-space', `${cacheGb}GB`] : []),
      ],
      // Docker releases before buildx 0.17 only know --keep-storage.
      fallback:
        cacheGb > 0
          ? ['builder', 'prune', '-f', '--keep-storage', `${cacheGb}GB`]
          : null,
    },
  ];
  if (level >= 1) {
    steps.push({
      what: 'anonymous-volumes',
      args: ['volume', 'prune', '-f'],
      fallback: null,
    });
  }

  return steps;
};

/**
 * Runs one prune step, falling back to the older flags when docker does not
 * know the new ones.
 *
 * @param {CommandRunner} docker - Runs docker
 * @param {DockerStep} step - The step
 * @returns {Promise<{ ok: boolean, note: string }>} Whether it worked, and what
 * it reclaimed or why it failed
 */
const runStep = async (docker, { args, fallback }) => {
  let result = await docker(args, { timeoutMs: DOCKER_TIMEOUT_MS });
  if (result.code !== 0 && fallback && /unknown flag/.test(result.stderr)) {
    result = await docker(fallback, { timeoutMs: DOCKER_TIMEOUT_MS });
  }

  const reclaimed = [...result.stdout.matchAll(RECLAIMED)].at(-1)?.[1];

  return {
    ok: result.code === 0,
    note: reclaimed ?? result.stderr.trim().slice(-120),
  };
};

/**
 * Prunes docker's unused containers, images, build cache and (under pressure)
 * anonymous volumes.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {object} options - Docker and its settings
 * @param {CommandRunner} options.docker - Runs docker
 * @param {number} options.buildCacheMaxGb - The configured build cache cap
 * @returns {Promise<void>}
 */
export const pruneDocker = async (pass, { docker, buildCacheMaxGb }) => {
  for (const step of dockerSteps(pass.level, buildCacheMaxGb)) {
    const what = `docker-${step.what}`;
    if (!pass.apply) {
      pass.record({
        what,
        path: 'docker',
        bytes: 0,
        done: false,
        note: `would run: docker ${step.args.join(' ')}`,
      });
      continue;
    }

    const { ok, note } = await runStep(docker, step);
    pass.record({ what, path: 'docker', bytes: 0, done: ok, note });
  }
};
