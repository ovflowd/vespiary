import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { AGENT_HIDDEN } from '#cli/constants.mjs';
import { StoreAway } from '#store/errors.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { loadGateConfig } from '../gate-config.mjs';
import { createSecurityModule } from '../index.mjs';

describe('security module', () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;

  before(async () => {
    daemon = await startTestDaemon({ modules: [createSecurityModule()] });
  });

  after(async () => {
    await daemon.stop();
  });

  const readGateConfig = async () => {
    const text = await readFile(join(daemon.home, 'gate.json'), 'utf8');
    return JSON.parse(text);
  };

  it("writes gate.json privately with Vespiary's own secrets protected", async () => {
    const config = await readGateConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.approvalTimeoutSec, 600);
    assert.ok(config.protectedPaths.includes(join(daemon.home, 'master.key')));
    assert.ok(config.protectedPaths.includes(join(daemon.home, 'backup.key')));
    assert.ok(
      config.protectedPaths.includes(join(daemon.home, 'restore-pending.json'))
    );
    assert.ok(
      config.protectedPaths.includes(join(daemon.home, 'gate.json')),
      'agents cannot switch the gate off'
    );
    assert.equal(
      config.auditLog,
      join(daemon.home, 'logs', 'gate-audit.jsonl')
    );
    const info = await stat(join(daemon.home, 'gate.json'));
    assert.equal(info.mode & 0o777, 0o600);
  });

  it('hides the backups and their key from the agent user', async () => {
    const unit = await readFile(
      new URL(
        '../../../deploy/systemd/vespiary-agent@.service',
        import.meta.url
      ),
      'utf8'
    );
    const hidden = new Set(AGENT_HIDDEN.flat());

    for (const name of ['backup.key', 'backups', 'restore-pending.json']) {
      assert.ok(hidden.has(name), name);
      assert.ok(unit.includes(`-/var/lib/vespiary/${name} `), name);
    }
  });

  it('rewrites gate.json when the gate or approval settings change', async () => {
    const response = await daemon.adminFetch('/api/v1/settings/security', {
      method: 'PATCH',
      body: { gate: { extraAsk: ['terraform\\s+apply'] } },
    });
    assert.equal(response.status, 200);
    await daemon.services.settings.update(
      'messaging',
      { approvals: { timeoutSec: 120 } },
      { by: 'test' }
    );
    /** @type {any} */
    let config;
    await waitUntil(
      async () => {
        config = await readGateConfig();
        return config.approvalTimeoutSec === 120;
      },
      { what: 'gate.json to pick up the approval timeout' }
    );
    assert.deepEqual(config.extraAsk, ['terraform\\s+apply']);
    assert.equal(config.approvalTimeoutSec, 120);

    // The approvals API waits 5 seconds at least. A shorter time must not
    // cost the hooks the patterns next to it.
    await daemon.services.settings.update(
      'messaging',
      { approvals: { timeoutSec: 3 } },
      { by: 'test' }
    );
    const file = join(daemon.home, 'gate.json');
    await waitUntil(
      async () => {
        const read = await loadGateConfig({ file });
        return read.approvalTimeoutSec === 5;
      },
      { what: 'the hooks to read the shortest approval timeout' }
    );
    const read = await loadGateConfig({ file });
    assert.deepEqual(read.extraAsk, ['terraform\\s+apply']);
  });

  it('takes a rule over although the database is away when it hears of it', async t => {
    const { settings } = daemon.services;
    const real = settings.getAll;
    let tries = 0;
    t.mock.method(settings, 'getAll', async () => {
      tries += 1;
      if (tries < 3) {
        throw new StoreAway(new Error('read ECONNRESET'));
      }
      const all = await real();

      return all;
    });

    await settings.update(
      'security',
      { gate: { extraDeny: ['late-rule'] } },
      { by: 'test' }
    );

    await waitUntil(
      async () => {
        const { extraDeny } = await readGateConfig();
        return extraDeny.includes('late-rule');
      },
      { what: 'gate.json to have the rule' }
    );
  });

  it('refuses extra patterns that are not valid regular expressions', async () => {
    const response = await daemon.adminFetch('/api/v1/settings/security', {
      method: 'PATCH',
      body: { gate: { extraDeny: ['(unclosed'] } },
    });
    assert.equal(response.status, 400);
    /** @type {any} */
    const body = await response.json();
    assert.match(body.error.message, /invalid pattern "\(unclosed"/);
  });

  it('checks commands and paths against the live rules', async () => {
    const check = async (/** @type {Record<string, string>} */ body) => {
      const response = await daemon.adminFetch('/api/v1/security/gate/check', {
        method: 'POST',
        body,
      });
      assert.equal(response.status, 200);
      /** @type {any} */
      const result = await response.json();
      return result;
    };
    const denied = await check({ command: 'gh auth token' });
    assert.deepEqual(denied, {
      decision: 'deny',
      why: 'gh credential command (token/login/refresh)',
    });
    const custom = await check({ command: 'terraform apply -auto-approve' });
    assert.equal(custom.decision, 'ask');
    const harmless = await check({ command: 'npm test' });
    assert.deepEqual(harmless, { decision: null, why: null });
    const edit = await check({
      tool: 'Edit',
      path: join(daemon.home, 'config.yaml'),
    });
    assert.equal(edit.decision, 'deny');
  });

  it('lists the rules and serves the audit log tail', async () => {
    const rules = await daemon.adminFetch('/api/v1/security/gate');
    /** @type {any} */
    const body = await rules.json();
    assert.ok(body.rules.deny.length > 0);
    await mkdir(join(daemon.home, 'logs'), { recursive: true });
    await appendFile(
      join(daemon.home, 'logs', 'gate-audit.jsonl'),
      `${JSON.stringify({ decision: 'deny', why: 'x' })}\nnot json\n`
    );
    const audit = await daemon.adminFetch(
      '/api/v1/security/gate/audit?tail=10'
    );
    /** @type {any} */
    const entries = await audit.json();
    assert.deepEqual(entries.entries, [{ decision: 'deny', why: 'x' }]);
  });

  it("appends a hook's reported entry with the daemon's time and the token's job, and refuses anything else", async () => {
    const { token } = await daemon.services.tokens.create({
      label: 'job j_audit',
      role: 'agent',
      scope: 'job:j_audit',
    });
    const { token: observer } = await daemon.services.tokens.create({
      label: 'observer',
      role: 'observer',
    });
    const entry = {
      scope: 'job',
      decision: 'deny',
      why: 'credential access',
      cmd: 'gh auth token',
    };
    /**
     * @param {unknown} body
     * @param {string} bearer
     * @returns {Promise<Response>}
     */
    const report = (body, bearer) =>
      daemon.httpFetch('/api/v1/security/gate/audit', {
        method: 'POST',
        token: bearer,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const recorded = await report(entry, token);
    assert.equal(recorded.status, 200);
    const forged = await report({ ...entry, job: 'j_other' }, token);
    assert.equal(forged.status, 400);
    const reader = await report(entry, observer);
    assert.equal(reader.status, 403);
    const audit = await daemon.adminFetch('/api/v1/security/gate/audit?tail=1');
    /** @type {any} */
    const body = await audit.json();
    const [line] = body.entries;
    assert.deepEqual(
      { ...line, t: undefined },
      {
        ...entry,
        job: 'j_audit',
        t: undefined,
      }
    );
    assert.ok(Number.isFinite(Date.parse(line.t)));
  });

  it('reports the signer as unreachable when it is not running', async () => {
    await daemon.services.settings.update('executor', {
      signing: { socket: join(daemon.home, 'missing.sock') },
    });
    const response = await daemon.adminFetch('/api/v1/security/signer');
    /** @type {any} */
    const body = await response.json();
    assert.equal(body.enabled, false);
    assert.equal(body.reachable, false);
  });
});
