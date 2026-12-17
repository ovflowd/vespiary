import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  signingIdentityWarning,
  warnSigningIdentity,
} from '../commit-signing.mjs';

/**
 * The `executor` settings section with a git email and signing on or off.
 *
 * @param {string | null} email - executor.gitUser.email
 * @param {boolean} enabled - executor.signing.enabled
 * @returns {any} The section
 */
const executor = (email, enabled) => ({
  gitUser: { name: 'Vespiary', email },
  signing: { enabled, socket: '/run/sign.sock', publicKey: 'ssh-ed25519 AA' },
});

/**
 * An executor runtime that only reads settings and logs warnings.
 *
 * @param {() => Promise<any>} get - Reads the executor settings
 * @returns {{ runtime: any, warnings: unknown[][] }} The runtime and what it
 * logged
 */
const fakeRuntime = get => {
  /** @type {unknown[][]} */
  const warnings = [];
  const runtime = {
    ctx: { services: { settings: { get } } },
    log: { warn: (/** @type {unknown[]} */ ...args) => warnings.push(args) },
  };

  return { runtime, warnings };
};

describe('signing identity', () => {
  it('warns only when signing is on with the default email', () => {
    assert.match(
      String(signingIdentityWarning(executor(null, true))),
      /vespiary@localhost.*executor\.gitUser\.email/s
    );
    assert.ok(signingIdentityWarning(executor('vespiary@localhost', true)));
    assert.equal(signingIdentityWarning(executor(null, false)), null);
    assert.equal(
      signingIdentityWarning(executor('bot@example.com', true)),
      null
    );
  });

  it('logs the warning at startup, and survives a settings read that fails', async () => {
    const warned = fakeRuntime(async () => executor(null, true));
    await warnSigningIdentity(warned.runtime);
    assert.equal(warned.warnings.length, 1);
    assert.match(String(warned.warnings[0]?.[0]), /vespiary@localhost/);

    const quiet = fakeRuntime(async () => executor('bot@example.com', true));
    await warnSigningIdentity(quiet.runtime);
    assert.equal(quiet.warnings.length, 0);

    const broken = fakeRuntime(async () => {
      throw new Error('store down');
    });
    await warnSigningIdentity(broken.runtime);
    assert.match(String(broken.warnings[0]?.[1]), /signing identity/);
  });
});

describe('executor startup', () => {
  it('warns when signing is on with the default email', async t => {
    /** @type {string[]} */
    const lines = [];
    const h = await createExecutorHarness();
    h.ctx.log = createLogger({
      level: 'warn',
      destination: { write: (/** @type {string} */ line) => lines.push(line) },
    });
    const started = h.executor();
    t.after(async () => {
      await started.stop();
      await h.cleanup();
    });
    await h.services.settings.update('executor', {
      gitUser: { email: null },
      signing: { enabled: true, publicKey: 'ssh-ed25519 AAAA' },
    });
    await started.start();
    await waitUntil(() => lines.some(line => /vespiary@localhost/.test(line)), {
      what: 'the signing identity warning',
    });
  });
});
