import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';

import { createOutput } from '../../output.mjs';
import { printReport } from '../report.mjs';

/** @import { CommandContext, InitReport } from '../../types.d.ts' */

/**
 * A command context whose output is collected as plain text.
 *
 * @returns {{ ctx: CommandContext, text: () => string }} The context and
 * what it printed to stdout and stderr, in order
 */
const capture = () => {
  /** @type {string[]} */
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const io = {
    stdin: /** @type {any} */ (null),
    stdout: stream,
    stderr: stream,
    env: {},
    cwd: '/',
  };
  const ctx = /** @type {CommandContext} */ (
    /** @type {unknown} */ ({ io, out: createOutput(io) })
  );

  return { ctx, text: () => chunks.join('') };
};

/**
 * An init report with nothing done beyond writing the config.
 *
 * @param {Partial<InitReport>} [overrides] - What init did besides
 * @returns {InitReport} The report
 */
const report = overrides => ({
  home: '/srv/vespiary',
  configFile: '/srv/vespiary/config.yaml',
  config: 'created',
  masterKey: { file: '/srv/vespiary/master.key', created: false },
  nodeId: 'n_1',
  mode: 'standalone',
  via: 'store',
  migrations: [],
  seeded: /** @type {any} */ ({ projects: [], people: [], accounts: [] }),
  settings: [],
  channels: [],
  setupCode: null,
  setupCompleted: false,
  dashboardUrl: 'http://127.0.0.1:7700',
  agents: [],
  service: null,
  daemonRunning: false,
  warnings: [],
  next: [],
  ...overrides,
});

describe('printReport', () => {
  it('exposes only the declared setup code fields', () => {
    const { setupCode } = report({
      setupCode: { code: 'ABCD-EFGH', expiresAt: 0 },
    });

    // @ts-expect-error An unresolved SetupCode would allow arbitrary fields.
    assert.equal(setupCode?.unexpected, undefined);
  });

  it('prints every change, install and next step in order', () => {
    const { ctx, text } = capture();

    printReport(
      ctx,
      report({
        warnings: ['postgres is slow'],
        masterKey: { file: '/srv/vespiary/master.key', created: true },
        migrations: ['0001', '0002'],
        seeded: /** @type {any} */ ({
          projects: ['web'],
          people: [],
          accounts: ['default'],
        }),
        settings: ['swarm'],
        agents: [
          /** @type {any} */ ({
            agent: 'codex',
            ok: true,
            version: '1.0.0',
            binary: '/bin/codex',
          }),
          /** @type {any} */ ({ agent: 'claude', ok: false, error: 'offline' }),
        ],
        service: /** @type {any} */ ({
          scope: 'user',
          file: 'vespiary.service',
          path: '/home/alice/.config/systemd/user/vespiary.service',
          systemctl: { ok: false, detail: 'no bus' },
        }),
        setupCode: { code: 'ABCD-EFGH', expiresAt: 0 },
        next: ['vespiary start'],
      })
    );

    const printed = text();
    const order = [
      'postgres is slow',
      'config created: /srv/vespiary/config.yaml',
      'created a new master key at /srv/vespiary/master.key',
      'store migrated (0001, 0002)',
      'seeded projects: web; accounts: default',
      'settings: swarm',
      'codex 1.0.0 at /bin/codex',
      'claude install failed: offline',
      'systemd user unit vespiary.service',
      'systemctl failed: no bus',
      'Dashboard: http://127.0.0.1:7700',
      'Setup code: ABCD-EFGH',
      'Next:',
      '  - vespiary start',
    ];
    let from = 0;

    for (const part of order) {
      const at = printed.indexOf(part, from);

      assert.notEqual(at, -1, `missing or out of order: ${part}`);
      from = at + part.length;
    }
  });

  it('tells how to add passkeys once the dashboard is set up', () => {
    const { ctx, text } = capture();

    printReport(
      ctx,
      report({
        setupCompleted: true,
        wizard: { step: null, completedAt: 1, completedBy: 'owner' },
      })
    );
    assert.match(text(), /setup complete/);

    assert.match(text(), /add passkeys with `.*vespiary people invite <name>`/);
    assert.doesNotMatch(text(), /Next:/);
  });

  it('leaves the dashboard out on a satellite', () => {
    const { ctx, text } = capture();

    printReport(ctx, report({ mode: 'satellite' }));

    assert.doesNotMatch(text(), /Dashboard:/);
  });
});
