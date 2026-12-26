import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
/** @import { Server } from 'node:http' */

import { defaultSettings } from '#config/settings.mjs';
import { runCommand } from '#core/process.mjs';
import { createOutputCollector } from '#executor/output-collector.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { buildOptions } from '../../__tests__/fixtures/build-options.mjs';
import { createGrokAdapter } from '../index.mjs';

const smoke = 'git log --oneline -1';
const unlisted = 'npm run deploy';

it('runs the smoke job and fails an unlisted command once, even on exit zero', async t => {
  const h = await createExecutorHarness();
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  const command = join(h.paths.home, 'grok');
  await writeFile(
    command,
    `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('grok 1.0.112');
} else if (args.includes('--help')) {
  console.log('--output-format streaming-json');
} else {
  const prompt = readFileSync(args[args.indexOf('--prompt-file') + 1], 'utf8');
  const command = prompt.includes('run ${smoke}') ? '${smoke}' : '${unlisted}';
  const rules = args.filter((arg,i) => args[i-1] === '--allow');
  if (args[args.indexOf('--permission-mode') + 1] !== 'dontAsk' ||
      !rules.includes('Bash([n]pm test)') || !rules.includes('Bash([m]ake verify)')) {
    process.exitCode = 2;
  } else if (rules.some(rule => rule.startsWith('Bash(') &&
      command.startsWith(rule.slice(5,-1).replace(/\\*$/, '')))) {
    console.log(JSON.stringify({type:'text',data:'smoke passed'}));
  } else {
    console.error('permission required: Execute \`' + command + '\` was not run, as a headless run cannot ask for approval');
  }
  console.log(JSON.stringify({type:'end',stopReason:'end_turn'}));
}
`,
    { mode: 0o700 }
  );
  await h.services.settings.update('providers', {
    grok: { via: 'cli', command },
  });
  const source = await createSourceRepo();
  h.track(source);
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({ scripts: { test: 'node --test', deploy: 'ignored' } })
  );
  git(source, ['add', 'package.json']);
  git(source, ['commit', '-qm', 'smoke']);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    providerOverrides: { mergeQueue: { checks: [['make', 'verify']] } },
  });
  await executor.start();
  for (const cmd of [smoke, unlisted]) {
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        provider: 'grok',
        mode: 'ro',
        title: 'Smoke',
        prompt: `run ${cmd}`,
      },
      { by: 'test' }
    );
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(
      done.state,
      cmd === smoke ? 'succeeded' : 'failed',
      done.error ?? ''
    );
    if (cmd === smoke) {
      assert.equal(done.resultSummary, 'smoke passed');
    } else {
      assert.equal(done.attempts, 1);
      assert.match(
        String(done.error),
        /Grok provider configuration: permission required: Execute `npm run deploy`/
      );
      assert.match(
        String(done.error),
        /add an allow rule in Settings > Agents > Grok > Allowed commands/
      );
    }
  }
});

/**
 * Serve a deterministic model locally. Grok itself decides whether to run
 * the shell tool and reports the result in streaming-json.
 *
 * @param {string} command - Shell call requested by the stub
 * @returns {Server} Local model endpoint
 */
const modelServer = command =>
  createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    if (req.url !== '/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'grok-4.3', object: 'model', created: 1, owned_by: 'xai' },
          ],
        })
      );
      return;
    }
    const { tools, messages, model } = JSON.parse(body);
    const call = tools && messages.at(-1).role === 'user';
    const delta = call
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: {
                name: 'run_terminal_command',
                arguments: JSON.stringify({
                  command,
                  description: 'Check the project',
                }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'Done' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' },
    ]) {
      res.write(
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 123, model, choices: [choice] })}\n\n`
      );
    }
    res.end('data: [DONE]\n\n');
  });

const binary = process.env.VESPIARY_TEST_GROK;
it(
  'enforces the allow rules with Grok Build and a local model',
  { skip: !binary && 'requires a Grok Build binary in VESPIARY_TEST_GROK' },
  async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'grok-'));
    const cwd = join(dir.path, 'repo');
    await mkdir(cwd);
    git(cwd, ['init', '-q']);
    git(cwd, ['commit', '--allow-empty', '-qm', 'smoke']);
    const expected = git(cwd, ['log', '--oneline', '-1']);
    await writeFile(
      join(cwd, 'package.json'),
      JSON.stringify({
        scripts: {
          lint: 'echo lint-passed',
          'lint:fix': 'echo should-never-run',
        },
      })
    );
    const promptFile = join(dir.path, 'prompt.md');
    // Exercise the review flags independently of host support for nested bwrap.
    const run = createGrokAdapter().buildExec(
      buildOptions({
        cwd,
        promptFile,
        mode: 'ro',
        reviewExport: true,
        checkCommands: ['npm run lint'],
        mcp: null,
        settings: {
          ...defaultSettings().providers.grok,
          command: binary,
          model: 'grok-4.3',
        },
      })
    );
    assert.ok(
      run.args.some(
        (arg, i) => arg === '--allow' && run.args[i + 1] === 'Bash(git log *)'
      )
    );
    for (const command of [
      'git diff --output=out.txt',
      smoke,
      'npm run lint',
      'npm run lint:fix',
    ]) {
      await using server = modelServer(command);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      await writeFile(promptFile, `run ${command}`);
      const result = await runCommand(run.command, run.args, {
        cwd,
        timeoutMs: 15000,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: dir.path,
          TMPDIR: dir.path,
          GROK_HOME: join(dir.path, '.grok'),
          XAI_API_KEY: 'fake',
          GROK_XAI_API_BASE_URL: `http://127.0.0.1:${address.port}`,
        },
      });

      assert.equal(result.code, 0, result.error ?? result.stderr);
      if (command === 'git diff --output=out.txt') {
        const adapter = createGrokAdapter();
        const collector = createOutputCollector(adapter.parseOutputLine);
        collector.push(Buffer.from(result.stdout));
        collector.flush();
        const output = collector.result();
        assert.equal(output.finalText, 'Done');
        assert.equal(output.isError, true);
        assert.match(
          String(adapter.configurationError?.('', output.lastError, run.args)),
          /Denied by permission policy/
        );
      } else if (command === smoke || command === 'npm run lint') {
        const output = command === smoke ? expected : 'lint-passed';
        assert.ok(result.stdout.includes(output), result.stdout);
        assert.doesNotMatch(result.stderr, /permission required|name no tool/);
      } else {
        assert.match(
          result.stderr,
          /permission required: Execute `npm run lint:fix`/
        );
        assert.ok(!result.stdout.includes('should-never-run'));
      }
    }
  }
);
