import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { cutText } from '#core/text.mjs';
import { VERSION } from '#core/version.mjs';

import { SUPERVISOR } from './constants.mjs';
import { stageRelease, awaitHealth } from './package-release.mjs';
import { requestPath } from './system-updates.mjs';
import { compareVersions } from './versions.mjs';

/** @import { ChildProcess } from 'node:child_process' */

/**
 * Prefer a newly pulled image to an older volume installation.
 * @param {string} home - Data volume
 * @param {string} pointer - Last verified package
 * @returns {Promise<string>}
 * The package tree to launch, falling back to the image.
 */
const installed = async (home, pointer) => {
  const image = '/opt/vespiary';
  try {
    const path = await readFile(pointer, 'utf8');
    if (
      path !== join(home, relative(home, path)) ||
      !/^\.release-[a-zA-Z0-9]+\/lib\/node_modules\/vespiary$/.test(
        relative(home, path)
      )
    ) {
      return image;
    }
    const pkg = await readFile(join(path, 'package.json'), 'utf8');
    return compareVersions(JSON.parse(pkg).version, VERSION) > 0 ? path : image;
  } catch {
    return image;
  }
};

/**
 * Tells the container's log what the daemon cannot hear of.
 *
 * @param {string} what - What failed
 * @param {unknown} error - Why
 * @returns {void}
 */
const warn = (what, error) => {
  process.stderr.write(`vespiary: ${what}: ${String(error)}\n`);
};

/**
 * Supervises a daemon in the official image without access to a Docker socket.
 * The volume pointer changes only after the new daemon passes health checks.
 */
export const supervise = async () => {
  const home = process.env.VESPIARY_HOME ?? '/var/lib/vespiary';
  const request = requestPath(home);
  const pointer = join(home, '.active-release');
  let active = await installed(home, pointer);
  let switching = false;
  let stopping = false;
  /**
   * @param {string} root - Installation
   * @returns {ChildProcess} The child process serving the active release.
   */
  const start = root => {
    const daemon = fork(join(root, 'bin/vespiary.mjs'), process.argv.slice(2), {
      env: { ...process.env, VESPIARY_SUPERVISED: SUPERVISOR },
    });
    daemon.once('exit', code => {
      if (!switching || stopping) {
        process.exitCode = code ?? 1;
      }
    });
    daemon.on('message', message => {
      if (!switching && !stopping && message === 'release') {
        void update();
      }
    });
    return daemon;
  };
  let child = start(active);
  /** Stops the old daemon before launching its replacement.
   * @param {string} root - Installation
   */
  const restart = async root => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      const deadline = setTimeout(() => child.kill('SIGKILL'), 30000);
      try {
        await exited;
      } finally {
        clearTimeout(deadline);
      }
    }
    if (!stopping) {
      child = start(root);
    }
  };
  /** Applies the request already written by this daemon. */
  const update = async () => {
    switching = true;
    try {
      active = await switchRelease({ active, request, pointer, home, restart });
    } catch (error) {
      // The container and its jobs end with this process, so it goes on while a
      // daemon runs. Without one nothing keeps it, and it ends with this code.
      process.exitCode = 1;
      warn('cannot apply the update', error);
    } finally {
      switching = false;
    }
  };
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    process.on(signal, () => {
      stopping = true;
      child.kill(signal);
    });
  }
};

/**
 * Falls back to the last known good tree, including the baked-in image.
 * @param {{active:string,request:string,pointer:string,home:string,restart:(root:string)=>Promise<void>}} state - Supervisor
 * @returns {Promise<string>}
 * The package tree left active after the release switch.
 */
const switchRelease = async ({ active, request, pointer, home, restart }) => {
  const text = await readFile(request, 'utf8');
  const { id, vespiary } = JSON.parse(text);
  if (
    typeof id !== 'string' ||
    !/^[-\w]+$/.test(id) ||
    typeof vespiary !== 'string'
  ) {
    return active;
  }
  let changed = false;
  let root = active;
  let result;
  let dir;
  try {
    dir = await mkdtemp(join(home, '.release-'));
    const staged = await stageRelease(dir, vespiary);
    changed = true;
    await restart(staged);
    await awaitHealth(request, id);
    await writeFileAtomic(pointer, staged, { mode: 0o600 });
    root = staged;
    result = { id, ok: true };
    if (active !== '/opt/vespiary') {
      await rm(dirname(dirname(dirname(active))), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
  } catch (error) {
    if (changed) {
      await restart(active);
    }
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    result = {
      id,
      ok: false,
      // The previous release still runs, or runs again.
      rolledBack: true,
      error: cutText(String(error), 500),
    };
  }
  // A result that cannot be saved must not hide which release runs now.
  await writeFileAtomic(`${request}.result`, JSON.stringify(result), {
    mode: 0o600,
  }).catch(error => warn('cannot save the result of the update', error));
  return root;
};
