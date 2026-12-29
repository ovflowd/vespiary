#!/usr/bin/env node
/**
 * An agent CLI for whole runs of a job and its review. The job changes a file,
 * makes Git show the target with that change, and changes another file. The
 * review reports what `git diff` shows it.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

const [first, second] = process.argv.slice(2);
if (first === '--version') {
  process.stdout.write('9.9.9 (Claude Code)\n');
  process.exit();
}
if (first === 'auth' && second === 'status') {
  process.stdout.write('{"loggedIn": true}\n');
  process.exit();
}

/** @param {string[]} args - Git arguments
 * @returns {string} Its output */
const git = (...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', ...args],
    { encoding: 'utf8' }
  ).trim();

/** @param {string} file - Changed file
 * @param {string} line - Added to it */
const commit = (file, line) => {
  appendFileSync(file, line);
  git('add', file);
  git('commit', '-qm', `Change ${file}`);
};

const replaceTarget = () => {
  const target = git('rev-parse', 'HEAD');
  commit('app.js', 'first();\n');
  const same = git('commit-tree', 'HEAD^{tree}', '-p', `${target}^`, '-m', 'x');
  git('update-ref', `refs/replace/${target}`, same);
  commit('notes.txt', 'second\n');
  return 'Done';
};

/** @param {string} head - Reviewed commit
 * @param {string} checkout - Where Git reads
 * @param {string} base - Start of the diff
 * @returns {string}
 */
const review = (head, checkout, base) => {
  const range = ['-C', checkout, 'diff', '--no-ext-diff', '--no-textconv'];
  const files = git(...range, '--name-only', base, head).split('\n');
  const shown = git(...range, base, head).includes('+first();');
  const place = { file: 'app.js', symbol: 'first' };
  const id = JSON.stringify([place.file, place.symbol, 'data-loss']);
  const finding = {
    id: createHash('sha256').update(id).digest('hex'),
    class: 'data-loss',
    severity: 'critical',
    origin: 'pre-existing-in-branch',
    reachable: 'ordinary single-user flow',
    blocking: true,
    reproduction: 'open it',
    location: { ...place, component: 'app', line: 1 },
    suggestion: 'remove it',
  };
  const report = {
    version: 1,
    head,
    status: 'complete',
    inspected: {
      sha: head,
      files,
      checks: [{ command: 'git diff', result: 'read' }],
    },
    findings: shown ? [finding] : [],
  };
  return `Read\n\`\`\`vespiary-review\n${JSON.stringify(report)}\n\`\`\``;
};

const prompt = readFileSync(0, 'utf8');
const asked =
  /Read-only review of (\w+)\. Use the read-only checkout at (\S+) for/.exec(
    prompt
  );
let result;
if (asked) {
  const told =
    /Use ([a-f0-9]{40}(?:[a-f0-9]{24})?) as the base of the diff\./.exec(
      prompt
    );
  const fallback =
    /Otherwise compare against ([a-f0-9]{40}(?:[a-f0-9]{24})?)\./.exec(prompt);
  const base = (told ?? fallback)?.[1];
  if (!base) {
    throw new Error('Review prompt is missing a comparison commit.');
  }
  result = review(asked[1], asked[2], base);
} else {
  result = replaceTarget();
}
for (const line of [
  {
    type: 'system',
    subtype: 'init',
    session_id: 's',
    model: 'claude-sonnet-5',
  },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
    session_id: 's',
    total_cost_usd: 0,
    modelUsage: {},
  },
]) {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
