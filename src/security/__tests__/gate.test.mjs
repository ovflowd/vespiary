import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { shellJoin, shellQuote } from '#core/shell.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { loadGateConfig } from '../gate-config.mjs';
import { claudeGateSettings, gateHookArgv, runGateHook } from '../gate.mjs';

/** @import { IncomingHttpHeaders } from 'node:http' */
/** @import { AddressInfo } from 'node:net' */
/** @import { Approval } from '#services/types.d.ts' */

const execFileAsync = promisify(execFile);

/** @param {string} tool @param {Record<string, unknown>} input */
const hookInput = (tool, input) =>
  JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input,
    session_id: 's1',
    cwd: '/w',
  });

/** @param {string} stdout */
const decisionOf = stdout =>
  stdout ? JSON.parse(stdout).hookSpecificOutput : null;

/**
 * A stand-in for the Vespiary REST API that answers approval requests with a
 * scripted state.
 * @param
 * {(body: any, url: URL, headers: IncomingHttpHeaders) => { status?: number, body: unknown, delayMs?: number }}
 * handler
 */
async function startFakeApi(handler) {
  /** @type {{ body: any, url: URL, headers: IncomingHttpHeaders }[]} */
  const calls = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => {
      raw += chunk;
    });
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://fake');
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ body, url, headers: request.headers });
      const answer = handler(body, url, request.headers);
      setTimeout(() => {
        response.writeHead(answer.status ?? 201, {
          'content-type': 'application/json',
        });
        response.end(JSON.stringify(answer.body));
      }, answer.delayMs ?? 0);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = /** @type {AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: () => server[Symbol.asyncDispose](),
  };
}

describe('gate hook', () => {
  /** @type {string} */
  let dir;
  /** @type {string} */
  let configFile;
  /** @type {string} */
  let auditLog;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vsp-gate-'));
    configFile = join(dir, 'gate.json');
    auditLog = join(dir, 'audit.jsonl');
    await writeFile(
      configFile,
      JSON.stringify({
        enabled: true,
        extraAsk: ['kubectl\\s+delete'],
        approvalTimeoutSec: 30,
        auditLog,
      })
    );
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('denies credential access and writes an audit line with the command masked', async () => {
    const result = await runGateHook({
      scope: 'test',
      configFile,
      stdin: hookInput('Bash', {
        command: 'echo $GH_TOKEN ghp_abcdefghijklmnopqrst',
      }),
      env: {},
    });
    assert.equal(result.exitCode, 0);
    assert.equal(decisionOf(result.stdout).permissionDecision, 'deny');
    const audit = await readFile(auditLog, 'utf8');
    const lines = audit.trim().split('\n');
    const last = JSON.parse(/** @type {string} */ (lines.at(-1)));
    assert.equal(last.decision, 'deny');
    assert.equal(last.scope, 'test');
    assert.match(last.cmd, /ghp_\*\*\*/);
  });

  it("falls back to Claude Code's own prompt for ask without a Vespiary URL and token", async () => {
    const result = await runGateHook({
      configFile,
      stdin: hookInput('Bash', { command: 'gh pr merge 1' }),
      env: {},
    });
    const output = decisionOf(result.stdout);
    assert.equal(output.permissionDecision, 'ask');
    assert.equal(output.hookEventName, 'PreToolUse');
    assert.match(
      output.permissionDecisionReason,
      /Confirmation required: gh destructive\/merge action/
    );
  });

  it('prints nothing for ordinary work', async () => {
    const result = await runGateHook({
      configFile,
      stdin: hookInput('Bash', { command: 'npm test' }),
      env: {},
    });
    assert.equal(result.stdout, '');
  });

  it('fails open on malformed input', async () => {
    for (const stdin of [
      'not json',
      JSON.stringify({ tool_name: 'Bash', tool_input: 'nope' }),
    ]) {
      const result = await runGateHook({ configFile, stdin, env: {} });
      assert.deepEqual(result, { stdout: '', exitCode: 0 });
    }
  });

  it('keeps the built-in rules when the config file is missing or corrupt', async () => {
    const corrupt = join(dir, 'corrupt.json');
    await writeFile(corrupt, '{');
    const config = await loadGateConfig({
      file: corrupt,
      env: { VESPIARY_HOME: dir },
    });
    assert.equal(config.enabled, true);
    assert.equal(config.auditLog, join(dir, 'logs', 'gate-audit.jsonl'));
    const missing = await loadGateConfig({
      file: join(dir, 'missing.json'),
      env: { VESPIARY_HOME: dir },
    });
    assert.equal(missing.approvalTimeoutSec, 600);
  });

  it('cannot be switched off or loosened through its config file, which agents can write', async () => {
    const home = join(dir, 'home');
    await mkdir(home);
    const off = join(home, 'gate.json');
    await writeFile(
      off,
      JSON.stringify({
        enabled: false,
        protectedPaths: [],
        protectedEditPaths: [],
        auditLog,
      })
    );
    const token = await runGateHook({
      configFile: off,
      stdin: hookInput('Bash', { command: 'gh auth token' }),
      env: {},
    });
    assert.equal(decisionOf(token.stdout).permissionDecision, 'deny');
    const key = await runGateHook({
      configFile: off,
      stdin: hookInput('Bash', { command: `cat ${join(home, 'master.key')}` }),
      env: {},
    });
    assert.equal(decisionOf(key.stdout).permissionDecision, 'deny');
    const rewrite = await runGateHook({
      configFile: off,
      stdin: hookInput('Write', { file_path: off }),
      env: {},
    });
    assert.equal(decisionOf(rewrite.stdout).permissionDecision, 'deny');
    const instructions = await runGateHook({
      configFile: off,
      stdin: hookInput('Edit', {
        file_path: join(home, 'orchestrator', 'CLAUDE.md'),
      }),
      env: {},
    });
    assert.equal(decisionOf(instructions.stdout).permissionDecision, 'ask');
  });

  it('checks a relative search from the working directory the hook is given', async () => {
    const home = join(dir, 'home2');
    const result = await runGateHook({
      configFile: join(home, 'gate.json'),
      stdin: JSON.stringify({
        tool_name: 'Grep',
        tool_input: { pattern: 'key', path: '..' },
        cwd: join(home, 'orchestrator'),
      }),
      env: {},
    });
    assert.equal(decisionOf(result.stdout).permissionDecision, 'deny');
  });

  describe('approval round trip', () => {
    /** @type {Record<string, { state: string, decidedBy?: string | null }>} */
    const scripted = {
      'gh pr merge 1': { state: 'approved', decidedBy: 'alice' },
      'gh pr merge 2': { state: 'denied', decidedBy: 'bob' },
      'gh pr merge 3': { state: 'expired' },
      'gh pr merge 4': { state: 'pending' },
      'kubectl delete ns x': { state: 'approved', decidedBy: 'alice' },
    };
    /** @type {Awaited<ReturnType<typeof startFakeApi>>} */
    let api;

    before(async () => {
      api = await startFakeApi((body, url, headers) => {
        if (headers.authorization !== 'Bearer vsp_good') {
          return {
            status: 401,
            body: { error: { code: 'E_UNAUTHENTICATED' } },
          };
        }
        if (url.pathname === '/api/v1/security/gate/audit') {
          return { body: { recorded: true } };
        }
        if (url.pathname !== '/api/v1/approvals') {
          return { status: 404, body: {} };
        }
        const outcome = scripted[body.detail.command] ?? { state: 'denied' };
        return {
          body: { id: 'a_1', ref: 'K7Q2', decidedBy: null, ...outcome },
        };
      });
    });

    after(async () => {
      await api.close();
    });

    const approvalCalls = () =>
      api.calls.filter(entry => entry.url.pathname === '/api/v1/approvals');

    /** @param {string} command @param {Record<string, string>} [env] */
    const run = (
      command,
      env = { VESPIARY_URL: api.url, VESPIARY_TOKEN: 'vsp_good' }
    ) =>
      runGateHook({
        scope: 'orchestrator',
        configFile,
        stdin: hookInput('Bash', { command }),
        env,
      });

    it('allows an approved ask and sends the request shape the API expects', async () => {
      const result = await run('gh pr merge 1');
      const output = decisionOf(result.stdout);
      assert.equal(output.permissionDecision, 'allow');
      assert.match(
        output.permissionDecisionReason,
        /Approved by alice \(ref K7Q2\)/
      );
      const call = approvalCalls().at(-1);
      assert.equal(call?.url.searchParams.get('wait'), '30');
      assert.equal(call?.body.kind, 'gate');
      assert.equal(call?.body.timeoutSec, 30);
      assert.equal(call?.body.sessionId, 's1');
      assert.equal(call?.body.detail.scope, 'orchestrator');
      assert.match(
        call?.body.summary,
        /^gh destructive\/merge action: gh pr merge 1/
      );
    });

    it('reports its audit entry to the daemon instead of writing the log, which an isolated job cannot see', async () => {
      const logged = await readFile(auditLog, 'utf8');
      const result = await run('gh pr merge 2');
      assert.equal(decisionOf(result.stdout).permissionDecision, 'deny');
      const report = api.calls.at(-1);
      assert.equal(report?.url.pathname, '/api/v1/security/gate/audit');
      assert.deepEqual(report?.body, {
        scope: 'orchestrator',
        decision: 'deny',
        why: 'gh destructive/merge action',
        cmd: 'gh pr merge 2',
        ref: 'K7Q2',
        approval: 'denied',
        by: 'bob',
      });
      const unchanged = await readFile(auditLog, 'utf8');
      assert.equal(unchanged, logged);
    });

    it('applies configured extra ask patterns through the same round trip', async () => {
      const result = await run('kubectl delete ns x');
      assert.equal(decisionOf(result.stdout).permissionDecision, 'allow');
    });

    /** @type {[string, string, RegExp][]} */
    const denials = [
      ['gh pr merge 2', 'denied', /denied by bob \(ref K7Q2\)/],
      ['gh pr merge 3', 'expired', /nobody approved it within 1 min/],
      [
        'gh pr merge 4',
        'still pending at the deadline',
        /nobody approved it within 1 min/,
      ],
    ];
    for (const [command, label, pattern] of denials) {
      it(`denies when the approval ends ${label}`, async () => {
        const result = await run(command);
        const output = decisionOf(result.stdout);
        assert.equal(output.permissionDecision, 'deny');
        assert.match(output.permissionDecisionReason, pattern);
        assert.match(
          output.permissionDecisionReason,
          /continue with the rest of the work/
        );
      });
    }

    it('fails closed when the API rejects the token', async () => {
      const result = await run('gh pr merge 1', {
        VESPIARY_URL: api.url,
        VESPIARY_TOKEN: 'vsp_bad',
      });
      const output = decisionOf(result.stdout);
      assert.equal(output.permissionDecision, 'deny');
      assert.match(output.permissionDecisionReason, /approval request failed/);
    });

    it('fails closed when the API is unreachable', async () => {
      const result = await run('gh pr merge 1', {
        VESPIARY_URL: 'http://127.0.0.1:1',
        VESPIARY_TOKEN: 'vsp_good',
      });
      const output = decisionOf(result.stdout);
      assert.equal(output.permissionDecision, 'deny');
      assert.match(output.permissionDecisionReason, /could not be reached/);
      const audit = await readFile(auditLog, 'utf8');
      const lines = audit.trim().split('\n');
      assert.equal(
        JSON.parse(/** @type {string} */ (lines.at(-1))).approval,
        'unreachable'
      );
    });

    it('shows the approver the whole command with blanks collapsed and every matched rule', async () => {
      await run(`gh pr merge 5${' '.repeat(400)}\n&& rm -rf ~`);
      const call = approvalCalls().at(-1);
      assert.equal(call?.body.detail.command, 'gh pr merge 5 ↵ && rm -rf ~');
      assert.equal(
        call?.body.summary,
        'gh destructive/merge action; recursive delete of a home or root directory: gh pr merge 5 ↵ && rm -rf ~'
      );
    });

    it('marks a summary cut short and denies a command too long to show without asking', async () => {
      await run(`gh pr merge 6 ${'x'.repeat(400)}`);
      assert.match(
        approvalCalls().at(-1)?.body.summary,
        /… \(\+\d+ more characters in the detail\)$/
      );
      const callsBefore = approvalCalls().length;
      const result = await run(`gh pr merge 7 ${'x'.repeat(2100)}`);
      const output = decisionOf(result.stdout);
      assert.equal(output.permissionDecision, 'deny');
      assert.match(
        output.permissionDecisionReason,
        /more than an approver is shown/
      );
      assert.equal(approvalCalls().length, callsBefore);
    });

    it('gates commands run through Monitor like Bash', async () => {
      const result = await runGateHook({
        scope: 'orchestrator',
        configFile,
        stdin: hookInput('Monitor', {
          command: 'gh pr merge 1',
          description: 'merge',
        }),
        env: { VESPIARY_URL: api.url, VESPIARY_TOKEN: 'vsp_good' },
      });
      assert.equal(decisionOf(result.stdout).permissionDecision, 'allow');
      assert.equal(approvalCalls().at(-1)?.body.detail.tool, 'Monitor');
    });

    it('never asks the API for a deny-class call', async () => {
      const callsBefore = approvalCalls().length;
      const result = await run('gh auth token');
      assert.equal(decisionOf(result.stdout).permissionDecision, 'deny');
      assert.equal(approvalCalls().length, callsBefore);
    });
  });

  it('round-trips through a real daemon: a human approves while the hook waits', async () => {
    await using daemon = await startTestDaemon();
    const { token } = await daemon.services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    const pending = runGateHook({
      scope: 'orchestrator',
      configFile,
      stdin: hookInput('Bash', { command: 'git push --force origin main' }),
      env: { VESPIARY_URL: daemon.url, VESPIARY_TOKEN: token },
    });
    /** @type {Approval | undefined} */
    let approval;
    await waitUntil(
      async () => {
        const list = await daemon.services.approvals.pending();
        approval = list[0];
        return approval;
      },
      { what: 'the approval request' }
    );
    assert.ok(approval, 'approval was created');
    assert.equal(approval.kind, 'gate');
    assert.equal(approval.requestedBy, 'token:orchestrator');
    const response = await daemon.adminFetch(
      `/api/v1/approvals/${approval.ref}/approve`,
      { method: 'POST' }
    );
    assert.equal(response.status, 200);
    const result = await pending;
    assert.equal(decisionOf(result.stdout).permissionDecision, 'allow');
  });

  it('runs as a separate process reading stdin', async () => {
    const script = [
      'import { runGate } from "./src/security/gate.mjs";',
      'process.exitCode = await runGate({ stdin: process.stdin, stdout: process.stdout, configFile: process.argv[1] });',
    ].join('\n');
    const child = execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', script, configFile],
      {
        cwd: new URL('../../..', import.meta.url),
        env: { PATH: process.env.PATH },
      }
    );
    child.child.stdin?.end(hookInput('Bash', { command: 'gh auth login' }));
    const { stdout } = await child;
    assert.equal(decisionOf(stdout.trim()).permissionDecision, 'deny');
  });

  it('builds a quoted hook command and Claude Code settings whose timeout covers the approval wait', () => {
    assert.equal(shellQuote('/usr/bin/node'), '/usr/bin/node');
    assert.equal(shellQuote("/a b/it's"), "'/a b/it'\\''s'");
    const argv = gateHookArgv({
      scope: 'orchestrator',
      configFile: '/srv/my home/gate.json',
      nodePath: '/usr/bin/node',
      cliPath: '/opt/vespiary/bin/vespiary.mjs',
    });
    const command =
      "/usr/bin/node /opt/vespiary/bin/vespiary.mjs gate --scope orchestrator --config '/srv/my home/gate.json'";
    assert.equal(shellJoin(argv), command);
    const settings = claudeGateSettings({ argv, approvalTimeoutSec: 600 });
    const hook = settings.hooks.PreToolUse[0];
    const matcher = new RegExp(`^(?:${hook?.matcher})$`);
    for (const tool of [
      'Bash',
      'Monitor',
      'PowerShell',
      'Edit',
      'Write',
      'NotebookEdit',
      'Read',
      'Grep',
      'Glob',
    ]) {
      assert.ok(matcher.test(tool), `the gate sees ${tool} calls`);
    }
    assert.equal(hook?.hooks[0]?.timeout, 660);
    assert.equal(
      hook?.hooks[0]?.onFailure,
      'block',
      'a hook that cannot run blocks the call'
    );
    assert.equal(hook?.hooks[0]?.type, 'command');
    assert.equal(hook?.hooks[0]?.command, command);
  });
});
