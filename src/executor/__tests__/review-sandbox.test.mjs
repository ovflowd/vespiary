/** @import { Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { readJson } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

const CLI = fileURLToPath(
  new URL('../../../bin/vespiary.mjs', import.meta.url)
);

/** Stands for a reviewer's CLI and reports what it finds when it starts. */
const REVIEWER = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
if (process.argv[2] === '--version') { console.log('9.9.9'); process.exit(); }
if (process.argv[2] === 'auth') { console.log('{"loggedIn":true}'); process.exit(); }
const read = path => (existsSync(path) ? readFileSync(path, 'utf8').trim() : null);
const { env } = process;
const diff = () => {
  // As a check of the project could, while the reviewer runs.
  writeFileSync(join(env.HOME, '.gitconfig'), env.GIT_SETTINGS);
  const args = ['-C', env.CHECKOUT, 'diff', '-U0', 'HEAD~1', 'HEAD', '--', 'pkg/index.js'];
  const lines = execFileSync('git', args, { encoding: 'utf8' }).split('\\n');
  return lines.filter(line => /^[+-][^+-]/.test(line));
};
const repository = () => {
  try {
    const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
    const found = execFileSync('git', ['rev-parse', '--absolute-git-dir'], options).trim();
    return found.startsWith(process.cwd()) ? found : null;
  } catch {
    return null;
  }
};
const seen = {
  home: env.HOME,
  scratch: env.TMPDIR,
  setupHome: env.VESPIARY_SETUP_HOME,
  folders: ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'GROK_HOME', 'OPENCODE_CONFIG_DIR'].map(name => env[name]),
  files: readdirSync(env.HOME, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).map(e => e.name),
  export: Object.fromEntries(JSON.parse(env.WANTED).map(path => [path, read(path)])),
  checkout: read(join(env.CHECKOUT, 'CLAUDE.md')),
  prompts: process.argv.flatMap((arg, i) => (arg === '--append-system-prompt-file' ? [read(process.argv[i + 1])] : [])),
  flags: process.execArgv,
  sockets: readdirSync(env.SOCKETS),
  repository: repository(),
  tool: read(join(env.VESPIARY_SETUP_HOME, '.cache', 'tool')),
  data: read(join(env.VESPIARY_SETUP_HOME, '.local', 'share', 'tool')),
  storeLock: read(join(env.VESPIARY_SETUP_HOME, 'run', 'operation.lock')),
  stored: read(join(env.VESPIARY_SETUP_HOME, '.pnpm-store', 'package')),
  diff: diff(),
};
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'm' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(seen), session_id: 's' }));
`;

/** Settings that would leave the changes of a file out of a diff. */
const GIT_SETTINGS = `[diff "quiet"]
\ttextconv = true
[core]
\tattributesFile = /dev/null
`;

/** What the setup of the reviewed commit tries to leave for its reviewer. */
const SETUP = `cat > "$HOME/.gitconfig" <<'END'
${GIT_SETTINGS}END
# A setup that uses pnpm needs to create a lock for its store.
test "$pnpm_config_store_dir" = "$HOME/.pnpm-store" || exit 1
mkdir -p "$pnpm_config_store_dir" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" || exit 1
echo stored > "$pnpm_config_store_dir/package" || exit 1
touch "$XDG_RUNTIME_DIR/operation.lock" || exit 1
echo installed > "$XDG_CACHE_HOME/tool" || exit 1
echo installed > "$XDG_DATA_HOME/tool" || exit 1
echo changed > pkg/index.js
rm pkg/kept.js
mkdir -p .opencode/plugins pkg/.claude node_modules/left "$HOME/.claude" "$HOME/.cache" "$HOME/lib" ../.claude
for file in CLAUDE.md AGENTS.md pkg/CLAUDE.md .mcp.json .opencode/plugins/x.js pkg/.claude/settings.json node_modules/left/AGENTS.md "$HOME/lib/index.js" "$HOME/.claude/settings.json" ../.claude/settings.json; do
  echo 'from setup' > "$file"
done 2>/dev/null
ln -s gh .vscode
ln -s ../gh pkg/.vscode
rm -r lib
ln -s "$HOME/lib" lib
git init -q .
git init -q --bare bare
mv bare/* .
echo built > built.txt
`;

/** @import {ExecutorHarness} from '#test/types.d.ts' */
/** Build competing instruction files in the base, target and reviewed trees.
 * @param {ExecutorHarness} h - Owns the repository
 * @returns {Promise<{ source: string; branch: string; head: string; }>}
 */
const reviewBranches = async h => {
  const source = await createSourceRepo();
  h.track(source);
  /** @param {Record<string,string>} files - New content
   * @param {string} message - Subject
   * @returns {Promise<string>}
   */
  const commit = async (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(source, path)), { recursive: true });
      await writeFile(join(source, path), text);
    }
    git(source, ['add', '-A', '-f']);
    git(source, ['commit', '-qm', message]);
    return git(source, ['rev-parse', 'HEAD']);
  };
  const branch = git(source, ['rev-parse', '--abbrev-ref', 'HEAD']);
  await commit(
    {
      'AGENTS.md': 'rules of the project',
      '.claude/skills/one/SKILL.md': 'a skill',
      '.github/instructions/ours.instructions.md': 'an instruction',
      // They start programs, which would be the reviewed ones.
      '.mcp.json': 'a setting',
      '.claude/settings.json': 'a setting',
      'node_modules/kept/AGENTS.md': 'rules of a package',
      'setup.sh': 'true',
    },
    'base'
  );
  await symlink('AGENTS.md', join(source, 'CLAUDE.md'));
  await commit({}, 'link');
  // The work asks to be compared with another branch, which also has rules.
  git(source, ['checkout', '-q', '-b', 'other']);
  await commit({ 'pkg/AGENTS.md': 'rules of another branch' }, 'other');
  git(source, ['checkout', '-q', '-b', 'work']);
  git(source, ['rm', '-qr', 'CLAUDE.md', '.github']);
  await symlink('gh', join(source, '.github'));
  const head = await commit(
    {
      'CLAUDE.md': 'from the work',
      'AGENTS.md': 'from the work',
      '.claude/settings.json': 'from the work',
      '.codex/config.toml': 'from the work',
      'gh/copilot-instructions.md': 'from the work',
      'gh/instructions/theirs.instructions.md': 'from the work',
      'gh/mcp.json': 'from the work',
      'pkg/.github/lsp.json': 'from the work',
      'node_modules/kept/AGENTS.md': 'from the work',
      'opencode.json': 'from the work',
      '.gitattributes': 'pkg/index.js diff=quiet',
      'pkg/index.js': 'reviewed',
      'pkg/kept.js': 'reviewed',
      'lib/index.js': 'reviewed',
      'docs/agents.md': 'reviewed',
      'setup.sh': SETUP,
    },
    'work'
  );
  git(source, ['checkout', '-q', branch]);
  return { source, branch, head };
};

/** Queue the pinned review after cancelling its author job.
 * @param {ExecutorHarness} h - Test services
 * @returns {Promise<Job>}
 */
const queueReview = async h => {
  const { source, branch, head } = await reviewBranches(h);
  await h.services.projects.create({
    name: 'local',
    sourceKind: 'path',
    defaultBranch: branch,
    setupCommand: 'sh setup.sh',
    source,
  });
  const actor = { by: 'test' };
  const input = {
    project: 'local',
    title: 'work',
    prompt: 'verify',
    provider: /** @type {const} */ ('claude'),
  };
  const parent = await h.services.queue.enqueue(
    { ...input, baseRef: 'other', metadata: { commit: head } },
    actor
  );
  await h.services.queue.cancel(parent.id, actor);
  const review = await h.services.queue.enqueue(
    { ...input, kind: 'review', mode: 'ro', parentId: parent.id },
    actor
  );
  return review;
};

/** Files whose visibility the fake reviewer reports. */
const WANTED = [
  'CLAUDE.md',
  'AGENTS.md',
  'pkg/AGENTS.md',
  'pkg/CLAUDE.md',
  '.mcp.json',
  'opencode.json',
  '.claude/settings.json',
  '.claude/skills/one/SKILL.md',
  '.codex/config.toml',
  '.opencode/plugins/x.js',
  'pkg/.claude/settings.json',
  '.github/copilot-instructions.md',
  '.github/instructions/ours.instructions.md',
  '.github/instructions/theirs.instructions.md',
  '.vscode/mcp.json',
  'pkg/.vscode/mcp.json',
  'pkg/.github/lsp.json',
  'gh/mcp.json',
  'node_modules/kept/AGENTS.md',
  'node_modules/left/AGENTS.md',
  '.git/config',
  'pkg/index.js',
  'pkg/kept.js',
  'lib/index.js',
  'docs/agents.md',
  'built.txt',
];
it('lets neither the reviewed commit nor its setup configure the reviewer', async t => {
  const works = await reviewSandbox(t);
  if (!works) {
    return;
  }
  const h = await createExecutorHarness();
  const cache = join(h.paths.home, 'shared-cache');
  const data = join(h.paths.home, 'shared-data');
  for (const dir of [cache, data]) {
    await mkdir(dir);
    await writeFile(join(dir, 'tool'), 'shared');
  }
  const own = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('XDG_')
  );
  const executor = h.executor({
    env: {
      ...Object.fromEntries(own),
      HOME: h.paths.home,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
    },
  });
  cleanupExecutors(t, h, executor);
  const review = await queueReview(h);
  const command = join(h.paths.home, 'reviewer');
  await writeFile(command, REVIEWER, { mode: 0o700 });
  await h.services.settings.update('providers', {
    claude: {
      command,
      env: {
        WANTED: JSON.stringify(WANTED),
        CHECKOUT: h.paths.worktree('local', review.id),
        SOCKETS: h.paths.run,
        GIT_SETTINGS,
      },
    },
  });
  await mkdir(h.paths.run, { recursive: true });
  await writeFile(join(h.paths.run, 'vespiary.sock'), '');
  await executor.start();
  const done = await waitForState(h.services, review.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  const stderr = await readFile(h.paths.job(review.id).stderr, 'utf8');
  assert.equal(done.state, 'succeeded', `${done.error} ${stderr}`);
  const text = await h.services.jobs.readResult(review.id);
  const seen = JSON.parse(String(text));

  assert.deepEqual(seen.files, []);
  assert.notEqual(seen.home, seen.setupHome);
  for (const folder of seen.folders) {
    assert.ok(String(folder).startsWith(`${seen.home}/`), folder);
  }
  assert.deepEqual(seen.export, {
    ...Object.fromEntries(WANTED.map(path => [path, null])),
    'CLAUDE.md': 'rules of the project',
    'AGENTS.md': 'rules of the project',
    '.claude/skills/one/SKILL.md': 'a skill',
    '.github/instructions/ours.instructions.md': 'an instruction',
    // Its name tells no CLI anything. Only the links to it did.
    'gh/mcp.json': 'from the work',
    'node_modules/kept/AGENTS.md': 'rules of a package',
    'pkg/index.js': 'reviewed',
    'pkg/kept.js': 'reviewed',
    'lib/index.js': 'reviewed',
    // A page of the project.
    'docs/agents.md': 'reviewed',
    'built.txt': 'built',
  });
  assert.deepEqual(seen.prompts, ['rules of the project']);
  // They are still files under review.
  assert.equal(seen.checkout, 'from the work');
  assert.deepEqual(seen.flags, ['--disable-sigusr1']);
  assert.deepEqual(seen.sockets, []);
  assert.equal(seen.repository, null);
  assert.equal(seen.tool, 'installed');
  assert.equal(seen.data, 'installed');
  assert.equal(seen.storeLock, '');
  assert.equal(seen.stored, 'stored');
  for (const dir of [cache, data]) {
    const shared = await readFile(join(dir, 'tool'), 'utf8');
    assert.equal(shared, 'shared');
  }
  assert.deepEqual(seen.diff, ['+reviewed']);
});

it('opens no debugger in the wrapper, the group leader or an agent on Node', async t => {
  await using dir = await tempDirectory('vespiary-signal-');
  const home = join(dir.path, 'home');
  const files = createPaths(home).job('j_signal');
  await mkdir(files.scratch, { recursive: true });
  const agent = join(dir.path, 'agent');
  await writeFile(
    agent,
    `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(join(dir.path, 'pid'))}, String(process.pid));
setTimeout(() => console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' })), 3000);
`
  );
  await chmod(agent, 0o700);
  await writeJsonAtomic(join(files.dir, 'launch.json'), {
    version: 1,
    jobId: 'j_signal',
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: agent,
    args: [],
    cwd: dir.path,
    stdin: 'ignore',
    timeoutMs: 20000,
    cancelGraceMs: 500,
    setup: null,
  });
  // As the units of an earlier release start it, without any flag.
  const wrapper = spawn(
    process.execPath,
    [CLI, 'exec-wrapper', '--job', 'j_signal', '--home', home],
    {
      env: { PATH: process.env.PATH, HOME: files.scratch },
      stdio: ['ignore', 'ignore', 'pipe'],
    }
  );
  t.after(() => wrapper.kill('SIGKILL'));
  let output = '';
  wrapper.stderr.on('data', chunk => (output += chunk));
  /** @type {number[]} */
  let targets = [];
  await waitUntil(async () => {
    const text = await readFile(join(dir.path, 'pid'), 'utf8').catch(() => '');
    const { agentPid } = await readJson(files.pidfile, {});
    targets = [wrapper.pid, agentPid, text].map(Number);
    return targets.every(pid => pid > 0);
  });
  for (const target of targets) {
    process.kill(target, 'SIGUSR1');
  }
  await delay(500);
  const [code] = await once(wrapper, 'exit');
  assert.equal(code, 0, output);
  const stderr = await readFile(files.stderr, 'utf8');
  assert.doesNotMatch(`${output}${stderr}`, /Debugger listening/);
  const status = await readJson(files.status, null);
  assert.equal(status.resultText, 'done');
});
