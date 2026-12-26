import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { planCodexInstall } from '#runners/codex/install.mjs';
import { planGithubInstall } from '#runners/github/install.mjs';
import { mockScratchParents } from '#test/scratch-parents.mjs';

import { runRunnerInstall } from '../../run-install.mjs';
import { planRunnerInstall } from '../install.mjs';

/** @import { InstallStep } from '#runners/types.d.ts' */

mockScratchParents();

const HOME = '/srv/vespiary';

/** @type {[string, InstallStep[]][]} */
const PLANS = [
  ['claude', planRunnerInstall({ instances: 2, vespiaryHome: HOME }).steps],
  [
    'github',
    planGithubInstall(
      { maxSlots: 2, arch: 'x64', docker: 'rootless', vespiaryHome: HOME },
      null
    ).steps,
  ],
  ['codex', planCodexInstall({ instances: 2, vespiaryHome: HOME }).steps],
];

/**
 * The directories of a plan that somebody other than root can change.
 *
 * @param {InstallStep[]} steps - The plan
 * @returns {string[]} The directories
 */
const foreign = steps => [
  HOME,
  ...steps.flatMap(step =>
    step.kind === 'dir' && step.owner !== 'root' ? [step.path] : []
  ),
];

/**
 * The paths among some that lie below one of a plan's directories somebody
 * other than root can change.
 *
 * @param {InstallStep[]} steps - The plan
 * @param {string[]} paths - The paths
 * @returns {string[]} Those
 */
const belowForeign = (steps, paths) =>
  paths.filter(path => foreign(steps).some(dir => path.startsWith(`${dir}/`)));

describe('what root does for a runner install', () => {
  for (const [kind, steps] of PLANS) {
    it(`makes and writes nothing in a directory somebody else can change (${kind})`, () => {
      const paths = steps.flatMap(step => {
        if (step.kind === 'run') {
          return step.argv.filter(word => word.startsWith('/'));
        }

        return [step.path];
      });

      assert.ok(paths.length > 20);
      assert.deepEqual(belowForeign(steps, paths), []);
    });

    it(`has systemd open no path in such a directory (${kind})`, () => {
      const opened = steps.flatMap(step =>
        step.kind === 'write' && /\/systemd\/system\//.test(step.path)
          ? [
              ...step.content.matchAll(
                /^(?:Standard(?:Output|Error|Input)|LoadCredential\w*|EnvironmentFile|(?:ReadWrite|ReadOnly|Bind\w*)Paths|WorkingDirectory|RootDirectory)=(.*)$/gm
              ),
            ].flatMap(match =>
              (match[1] ?? '')
                .replaceAll('%i', '1')
                .split(/[\s:]+/)
                .map(word => word.replace(/^[-+]+/, ''))
                .filter(word => word.startsWith('/'))
            )
          : []
      );

      assert.ok(opened.length > 0);
      assert.deepEqual(belowForeign(steps, opened), []);
    });
  }
});

describe('the skeleton of slot homes', () => {
  // An admin may keep files there that only root can read.
  it('gets no other modes from the installer', () => {
    for (const [kind, steps] of PLANS.slice(0, 2)) {
      const commands = steps.flatMap(step =>
        step.kind === 'run' ? [step.argv] : []
      );
      const skeleton = commands.find(argv => argv[0] === 'cp')?.at(-1) ?? '';

      assert.match(skeleton, /\/skel$/, kind);
      assert.deepEqual(
        commands.filter(argv => argv.includes(skeleton)),
        [['cp', '-rT', '/etc/skel', skeleton]],
        kind
      );
    }
  });
});

describe('running a runner install', () => {
  /** @type {string} */
  let dir;
  const me = userInfo().username;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-runner-install-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses a directory others can change, whatever they link there', async () => {
    const shared = join(dir, 'shared');
    const target = join(dir, 'target');

    await mkdir(target);
    await chmod(target, 0o755);
    await mkdir(shared);
    await chmod(shared, 0o777);
    await symlink(target, join(shared, 'runners'));

    for (const step of [
      // Root's by its plan, but others could change it until now.
      {
        kind: /** @type {const} */ ('dir'),
        path: shared,
        owner: 'root',
        group: 'root',
        mode: 0o755,
      },
      {
        kind: /** @type {const} */ ('dir'),
        path: join(shared, 'runners'),
        owner: me,
        group: me,
        mode: 0o700,
      },
      {
        kind: /** @type {const} */ ('write'),
        path: join(shared, 'runners', 'file'),
        content: 'x',
        mode: 0o644,
      },
    ]) {
      await assert.rejects(
        runRunnerInstall([step], { env: process.env }),
        /can be changed by others than root.*choose a --root/
      );
    }

    const info = await stat(target);
    assert.equal(info.mode & 0o777, 0o755);
    await assertAccessible(join(target, 'file'), false);
  });

  it('refuses a link of its own that leads to a directory others can change', async () => {
    const shared = join(dir, 'shared');

    await mkdir(shared);
    await chmod(shared, 0o777);
    await symlink(shared, join(dir, 'link'));
    await assert.rejects(
      runRunnerInstall(
        [
          {
            kind: 'write',
            path: join(dir, 'link', 'file'),
            content: 'x',
            mode: 0o644,
          },
        ],
        { env: process.env }
      ),
      /can be changed by others than root/
    );
    await assertAccessible(join(shared, 'file'), false);
  });

  it('follows a link in a directory only root can change', async () => {
    const real = join(dir, 'real');

    await mkdir(real, { mode: 0o755 });
    await symlink(real, join(dir, 'link'));
    await runRunnerInstall(
      [
        {
          kind: 'write',
          path: join(dir, 'link', 'new', 'file'),
          content: 'x',
          mode: 0o600,
        },
      ],
      { env: process.env }
    );
    const text = await readFile(join(real, 'new', 'file'), 'utf8');
    assert.equal(text, 'x');
  });

  it('adds a name to a list on a line of its own, once', async () => {
    const path = join(dir, 'cron.deny');
    /** @type {InstallStep} */
    const step = { kind: 'line', path, line: 'slot1' };

    await writeFile(path, 'alice');
    await runRunnerInstall([step, step], { env: process.env });
    const text = await readFile(path, 'utf8');
    assert.equal(text, 'alice\nslot1\n');
  });

  it('replaces a script by a new file, so that one that runs is read to its end', async () => {
    const path = join(dir, 'session-reset');
    /** @type {InstallStep} */
    const step = { kind: 'write', path, content: 'new', mode: 0o755 };

    await writeFile(path, 'old');
    await using running = await open(path);
    await runRunnerInstall([step], { env: process.env });

    const still = await running.readFile('utf8');
    assert.equal(still, 'old');
    const text = await readFile(path, 'utf8');
    assert.equal(text, 'new');
    const info = await stat(path);
    assert.equal(info.mode & 0o777, 0o755);
  });
});
