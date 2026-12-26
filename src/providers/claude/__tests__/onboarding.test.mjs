import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { createClaudeAdapter } from '../index.mjs';
import { seedClaudeInteractive } from '../onboarding.mjs';

/**
 * A VESPIARY_HOME with an account home and a separate user HOME.
 * @param {string} root
 * @returns {Promise<{ vespiaryHome: string;
 * accountHome: string;
 * home: string;
 * cwd: string;
 * }>}
 */
const layout = async root => {
  const vespiaryHome = join(root, 'vespiary');
  const accountHome = join(vespiaryHome, 'accounts', 'acc_1');
  const home = join(root, 'home');
  const cwd = join(vespiaryHome, 'orchestrator');
  await mkdir(accountHome, { recursive: true });
  await mkdir(home, { recursive: true });
  return { vespiaryHome, accountHome, home, cwd };
};

/**
 * @param {string} path
 * @returns {Promise<{
 *   projects: Record<string, { hasTrustDialogAccepted?: boolean }>,
 *   [key: string]: unknown
 * }>}
 */
const readJson = async path => {
  const text = await readFile(path, 'utf8');
  return JSON.parse(text);
};

/**
 * Seeds Claude's first-run files in a fixture account home.
 *
 * @param {Awaited<ReturnType<typeof layout>>} dirs - Fixture directories
 * @returns {Promise<void>}
 */
const seedAccountHome = dirs =>
  seedClaudeInteractive({
    cwd: dirs.cwd,
    env: { HOME: dirs.home, CLAUDE_CONFIG_DIR: dirs.accountHome },
    vespiaryHome: dirs.vespiaryHome,
  });

describe('claude first-run seeding', () => {
  it('is the adapter hook', () => {
    assert.equal(createClaudeAdapter().seedInteractive, seedClaudeInteractive);
  });

  it("marks onboarding done and trusts the orchestrator's directory in an account home", async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    await seedAccountHome(dirs);
    const path = join(dirs.accountHome, '.claude.json');
    const written = await readJson(path);
    assert.deepEqual(written, {
      hasCompletedOnboarding: true,
      projects: { [dirs.cwd]: { hasTrustDialogAccepted: true } },
    });
    const info = await stat(path);
    assert.equal(info.mode & 0o777, 0o600);
  });

  it('owns a config directory whose name starts with two dots, and not a sibling of VESPIARY_HOME', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const dotted = join(dirs.vespiaryHome, '..cache');
    const sibling = join(temp.path, 'vespiary-other');
    await mkdir(dotted, { recursive: true });
    await mkdir(sibling, { recursive: true });
    for (const configDir of [dotted, sibling]) {
      await seedClaudeInteractive({
        cwd: dirs.cwd,
        env: { HOME: dirs.home, CLAUDE_CONFIG_DIR: configDir },
        vespiaryHome: dirs.vespiaryHome,
      });
    }

    const owned = await readJson(join(dotted, '.claude.json'));
    const foreign = await readJson(join(sibling, '.claude.json'));
    assert.equal(owned.hasCompletedOnboarding, true);
    assert.equal(foreign.hasCompletedOnboarding, undefined);
  });

  it('keeps everything else in the file', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const path = join(dirs.accountHome, '.claude.json');
    await writeFile(
      path,
      JSON.stringify({
        oauthAccount: { emailAddress: 'a@example.org' },
        projects: {
          '/elsewhere': { hasTrustDialogAccepted: false },
          [dirs.cwd]: { allowedTools: ['Read'] },
        },
      })
    );
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    const kept = await readJson(path);
    assert.deepEqual(kept, {
      oauthAccount: { emailAddress: 'a@example.org' },
      hasCompletedOnboarding: true,
      projects: {
        '/elsewhere': { hasTrustDialogAccepted: false },
        [dirs.cwd]: { allowedTools: ['Read'], hasTrustDialogAccepted: true },
      },
    });
  });

  it("only trusts the directory in a config Vespiary does not own (the user's HOME)", async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const path = join(dirs.home, '.claude.json');
    await writeFile(path, JSON.stringify({ theme: 'light' }));
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { HOME: dirs.home },
      vespiaryHome: dirs.vespiaryHome,
    });
    const user = await readJson(path);
    assert.deepEqual(user, {
      theme: 'light',
      projects: { [dirs.cwd]: { hasTrustDialogAccepted: true } },
    });

    const outside = join(temp.path, 'own-claude');
    await mkdir(outside);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: outside },
      vespiaryHome: dirs.vespiaryHome,
    });
    const own = await readJson(join(outside, '.claude.json'));
    assert.equal(own.hasCompletedOnboarding, undefined);
  });

  it('marks onboarding done in HOME when HOME is VESPIARY_HOME, as the packaged service runs a session without a CLI login', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { HOME: dirs.vespiaryHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    const written = await readJson(join(dirs.vespiaryHome, '.claude.json'));
    assert.deepEqual(written, {
      hasCompletedOnboarding: true,
      projects: { [dirs.cwd]: { hasTrustDialogAccepted: true } },
    });
  });

  it('sets the theme and the classic renderer in the settings of an account home and of HOME/.claude when HOME is VESPIARY_HOME', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    await seedAccountHome(dirs);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { HOME: dirs.vespiaryHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    for (const dir of [dirs.accountHome, join(dirs.vespiaryHome, '.claude')]) {
      const path = join(dir, 'settings.json');
      const settings = await readJson(path);
      assert.deepEqual(settings, { theme: 'dark', tui: 'default' });
      const info = await stat(path);
      assert.equal(info.mode & 0o777, 0o600);
    }
  });

  it('keeps a theme, a renderer and every other key the settings already set', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const path = join(dirs.accountHome, 'settings.json');
    await writeFile(
      path,
      JSON.stringify({ theme: 'light-ansi', model: 'opus', env: { A: '1' } })
    );
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    const kept = await readJson(path);
    assert.deepEqual(kept, {
      theme: 'light-ansi',
      model: 'opus',
      env: { A: '1' },
      tui: 'default',
    });

    await writeFile(path, JSON.stringify({ tui: 'fullscreen', theme: 'auto' }));
    const before = await stat(path);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    const after = await stat(path);
    assert.equal(after.ino, before.ino, 'a complete file is not rewritten');
  });

  it("never writes settings outside VESPIARY_HOME: the user's HOME, a symlink out of it, a broken file", async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { HOME: dirs.home },
      vespiaryHome: dirs.vespiaryHome,
    });
    await assert.rejects(stat(join(dirs.home, '.claude', 'settings.json')), {
      code: 'ENOENT',
    });

    const outside = join(temp.path, 'real-claude');
    await mkdir(outside);
    const link = join(dirs.vespiaryHome, 'accounts', 'acc_link');
    await symlink(outside, link);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: link },
      vespiaryHome: dirs.vespiaryHome,
    });
    const written = await readdir(outside);
    assert.deepEqual(written, ['.claude.json'], 'trust only');
    const linked = await readJson(join(outside, '.claude.json'));
    assert.equal(linked.hasCompletedOnboarding, undefined);

    const broken = join(dirs.accountHome, 'settings.json');
    await writeFile(broken, '{ not json');
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    const left = await readFile(broken, 'utf8');
    assert.equal(left, '{ not json');
  });

  it('writes the legacy .config.json when that is the one Claude Code reads', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    await mkdir(join(dirs.home, '.claude'));
    const legacy = join(dirs.home, '.claude', '.config.json');
    await writeFile(legacy, '{}');
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { HOME: dirs.home },
      vespiaryHome: dirs.vespiaryHome,
    });
    const old = await readJson(legacy);
    assert.equal(old.projects[dirs.cwd].hasTrustDialogAccepted, true);
    await assert.rejects(stat(join(dirs.home, '.claude.json')), {
      code: 'ENOENT',
    });
  });

  it('leaves a broken file, a symlink and a done file alone', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const env = { CLAUDE_CONFIG_DIR: dirs.accountHome };
    const path = join(dirs.accountHome, '.claude.json');
    await writeFile(path, '{ "half": ');
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env,
      vespiaryHome: dirs.vespiaryHome,
    });
    const broken = await readFile(path, 'utf8');
    assert.equal(broken, '{ "half": ');

    const real = join(temp.path, 'dotfiles.json');
    await writeFile(real, '{}');
    await symlink(real, join(dirs.home, '.claude.json'));
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { HOME: dirs.home },
      vespiaryHome: dirs.vespiaryHome,
    });
    const linked = await readFile(real, 'utf8');
    assert.equal(linked, '{}');
    const link = await lstat(join(dirs.home, '.claude.json'));
    assert.ok(link.isSymbolicLink(), 'the symlink is not replaced');

    const done = JSON.stringify({
      hasCompletedOnboarding: true,
      projects: { [dirs.cwd]: { hasTrustDialogAccepted: true } },
    });
    await writeFile(path, done);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env,
      vespiaryHome: dirs.vespiaryHome,
    });
    const same = await readFile(path, 'utf8');
    assert.equal(same, done, 'not rewritten');
  });

  it(
    'leaves a FIFO alone without blocking on it',
    { skip: process.platform === 'win32' },
    async () => {
      await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
      const dirs = await layout(temp.path);
      const path = join(dirs.accountHome, '.claude.json');
      await promisify(execFile)('mkfifo', [path], { timeout: 5000 });
      await seedClaudeInteractive({
        cwd: dirs.cwd,
        env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
        vespiaryHome: dirs.vespiaryHome,
      });
      const info = await lstat(path);
      assert.ok(info.isFIFO(), 'the FIFO is not replaced');
    }
  );

  it('leaves a file whose projects is not a map of objects alone', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const path = join(dirs.accountHome, '.claude.json');
    for (const text of ['{"projects":[]}', '{"projects":{"/a":true}}', '[]']) {
      await writeFile(path, text);
      await seedClaudeInteractive({
        cwd: dirs.cwd,
        env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
        vespiaryHome: dirs.vespiaryHome,
      });
      const kept = await readFile(path, 'utf8');
      assert.equal(kept, text);
    }
  });

  it('trusts the physical path too when a symlink leads to the directory', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    const physical = join(temp.path, 'disk', 'orchestrator');
    await mkdir(physical, { recursive: true });
    await symlink(physical, dirs.cwd);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: { CLAUDE_CONFIG_DIR: dirs.accountHome },
      vespiaryHome: dirs.vespiaryHome,
    });
    const written = await readJson(join(dirs.accountHome, '.claude.json'));
    const real = await realpath(physical);
    assert.deepEqual(written.projects, {
      [dirs.cwd]: { hasTrustDialogAccepted: true },
      [real]: { hasTrustDialogAccepted: true },
    });
  });

  it('does nothing without HOME or CLAUDE_CONFIG_DIR', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-'));
    const dirs = await layout(temp.path);
    await seedClaudeInteractive({
      cwd: dirs.cwd,
      env: {},
      vespiaryHome: dirs.vespiaryHome,
    });
    const files = await readdir(temp.path, { recursive: true });
    assert.deepEqual(files.toSorted(), [
      'home',
      'vespiary',
      join('vespiary', 'accounts'),
      join('vespiary', 'accounts', 'acc_1'),
    ]);
  });
});
