import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createPaths } from '#core/paths.mjs';

import { agentEnv } from '../launch-files.mjs';
import { launchWrapper, unitName, withUserRuntimeDir } from '../launcher.mjs';

describe('withUserRuntimeDir', () => {
  it("finds the user manager's runtime directory only when it is not set already", async () => {
    const set = { XDG_RUNTIME_DIR: '/somewhere' };
    const kept = await withUserRuntimeDir(set);
    assert.equal(kept, set);
    const filled = await withUserRuntimeDir({ PATH: '/bin' });
    const dir = `/run/user/${process.getuid?.()}`;
    const info = await stat(dir).catch(() => null);
    assert.deepEqual(
      filled,
      info?.isDirectory()
        ? { PATH: '/bin', XDG_RUNTIME_DIR: dir }
        : { PATH: '/bin' }
    );
  });
});

describe('unitName', () => {
  it("names a job's transient unit after the job", () => {
    assert.equal(unitName('job-1'), 'vespiary-job-job-1');
  });
});

/** @import {AgentEnvInput,  ExecutorRuntime } from '../types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

describe('job git configuration', () => {
  for (const isolated of [true, false]) {
    it(`appends only the worktree root for ${isolated ? 'the agent user' : 'a transient unit'}`, async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'launcher-'));
      const runtime = /** @type {ExecutorRuntime} */ (
        /** @type {unknown} */ ({
          paths: createPaths(dir.path),
          baseEnv: { PATH: dir.path, HOME: dir.path },
          isolated,
        })
      );
      const root = join(dir.path, 'job tree');
      const input = /** @satisfies {AgentEnvInput} */ ({
        jobId: 'job-1',
        project: /** @type {Project} */ ({ name: 'demo' }),
        workspace: { root, isGit: true },
        endpoint: null,
        identity: [['user.name', 'Agent']],
        signing: [['gpg.format', 'ssh']],
        invocation: {
          command: 'agent',
          args: [],
          files: [],
          stdin: 'ignore',
          parser: 'claude',
          env: {
            GH_TOKEN: 'private',
            GITHUB_TOKEN: 'private',
            GITLAB_TOKEN: 'private',
            GLAB_TOKEN: 'private',
            GH_CONFIG_DIR: dir.path,
            GLAB_CONFIG_DIR: dir.path,
            XDG_CONFIG_HOME: dir.path,
            HOME: dir.path,
            GIT_CONFIG_COUNT: '3',
            GIT_CONFIG_KEY_1: 'SAFE.DIRECTORY',
            GIT_CONFIG_VALUE_1: '*',
            GIT_CONFIG_KEY_2: 'safe.directory',
            GIT_CONFIG_VALUE_2: dir.path,
            GIT_CONFIG_KEY_0: 'color.ui',
            GIT_CONFIG_VALUE_0: 'false',
          },
        },
      });
      await mkdir(runtime.paths.job(input.jobId).scratch, { recursive: true });
      for (const [cli, file] of [
        ['gh', 'hosts.yml'],
        ['glab-cli', 'config.yml'],
      ]) {
        const folder = join(dir.path, '.config', cli);
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, file), 'owner-token');
      }
      const env = await agentEnv(runtime, input);
      assert.equal(env.HOME, runtime.paths.job(input.jobId).scratch);
      assert.deepEqual(
        Object.keys(env).filter(key =>
          /^(GH_|GITHUB_|GITLAB_|GLAB_|XDG_CONFIG_HOME)/.test(key)
        ),
        []
      );
      for (const path of ['gh/hosts.yml', 'glab-cli/config.yml']) {
        await assert.rejects(stat(join(env.HOME, '.config', path)), {
          code: 'ENOENT',
        });
      }
      assert.equal(env.GIT_CONFIG_COUNT, '11');
      assert.equal(env.GIT_CONFIG_KEY_9, 'core.commitGraph');
      assert.equal(env.GIT_CONFIG_VALUE_9, 'false');
      assert.equal(env.GIT_CONFIG_KEY_10, 'core.multiPackIndex');
      assert.equal(env.GIT_CONFIG_VALUE_10, 'false');
      assert.equal(env.GIT_CONFIG_KEY_8, 'rerere.enabled');
      assert.equal(env.GIT_CONFIG_VALUE_8, 'false');
      assert.equal(env.GIT_CONFIG_KEY_7, 'core.hooksPath');
      assert.equal(env.GIT_CONFIG_VALUE_7, '/dev/null');
      assert.equal(env.GIT_CONFIG_VALUE_0, 'false');
      assert.equal(env.GIT_CONFIG_VALUE_3, 'Agent');
      assert.equal(env.GIT_CONFIG_VALUE_4, 'ssh');
      assert.equal(env.GIT_CONFIG_KEY_5, 'safe.directory');
      assert.equal(env.GIT_CONFIG_VALUE_5, '');
      assert.equal(env.GIT_CONFIG_KEY_6, 'safe.directory');
      assert.equal(env.GIT_CONFIG_VALUE_6, root);

      const writing = await agentEnv(runtime, { ...input, writes: true });
      assert.equal(writing.GIT_CONFIG_COUNT, '12');
      assert.equal(writing.GIT_CONFIG_KEY_9, 'core.commitGraph');
      assert.equal(writing.GIT_CONFIG_KEY_10, 'core.fsync');
      assert.equal(writing.GIT_CONFIG_KEY_11, 'core.fsyncMethod');

      /** @type {Record<string, string>[]} */
      const malformed = [
        { GIT_CONFIG_COUNT: '-1' },
        { GIT_CONFIG_COUNT: '3.0' },
        { GIT_CONFIG_COUNT: '1e2' },
        { GIT_CONFIG_COUNT: '9007199254740992' },
        { GIT_CONFIG_COUNT: '2' },
        { GIT_CONFIG_KEY_1: '' },
        { GIT_CONFIG_PARAMETERS: "'safe.directory=*'" },
      ];
      for (const invalid of malformed) {
        await assert.rejects(
          agentEnv(runtime, {
            ...input,
            invocation: {
              ...input.invocation,
              env: { ...input.invocation.env, ...invalid },
            },
          }),
          /Invalid provider Git configuration/
        );
      }
      await assert.rejects(
        agentEnv(runtime, {
          ...input,
          invocation: {
            ...input.invocation,
            env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'color.ui' },
          },
        }),
        /Invalid provider Git configuration/
      );

      if (!isolated) {
        const logFile = join(dir.path, 'args');
        await writeFile(
          join(dir.path, 'systemd-run'),
          '#!/bin/sh\nprintf "%s\\n" "$@" "$GIT_CONFIG_VALUE_6" > "$PATH/args"\n',
          { mode: 0o755 }
        );
        await launchWrapper({
          jobId: 'job-1',
          launcher: 'systemd',
          argv: ['wrapper'],
          cwd: dir.path,
          env,
          logFile,
        });
        const args = await readFile(logFile, 'utf8');
        assert.match(args, /^--setenv=GIT_CONFIG_COUNT$/m);
        assert.match(args, /^--setenv=GIT_CONFIG_KEY_6$/m);
        assert.match(args, /^--setenv=GIT_CONFIG_VALUE_6$/m);
        assert.ok(args.endsWith(`${root}\n`));
      }
    });
  }
});
