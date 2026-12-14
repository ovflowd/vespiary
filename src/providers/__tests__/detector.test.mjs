import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createDetector } from '../detector.mjs';

const FAKE_AGENT = new URL(import.meta.resolve('#test/fake-agent.mjs'))
  .pathname;

describe('detector', () => {
  it('caches per provider until the command changes', async () => {
    const detector = createDetector({ ttlMs: 60_000 });
    const providers = { claude: { command: FAKE_AGENT, env: {} } };
    const first = await detector.detect('claude', providers);
    const second = await detector.detect('claude', providers);
    assert.equal(first, second);
    assert.equal(first.installed, true);
    const missing = await detector.detect('claude', {
      claude: { command: '/nonexistent/claude', env: {} },
    });
    assert.equal(missing.installed, false);
    assert.equal(missing.errorCode, 'ENOENT');
  });

  it('tells a CLI that is not executable from a missing one, and looks again when forced', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-detect-'));
    try {
      const command = join(dir, 'claude');
      await writeFile(command, '#!/bin/sh\necho "1.2.3"\n', { mode: 0o644 });
      const detector = createDetector({ ttlMs: 60_000 });
      const providers = { claude: { command, env: {} } };
      const denied = await detector.detect('claude', providers);
      assert.equal(denied.installed, false);
      assert.equal(denied.errorCode, 'EACCES');
      assert.equal(denied.detail, `${command} is not executable (EACCES)`);

      await chmod(command, 0o755);
      const cached = await detector.detect('claude', providers);
      assert.equal(cached.installed, false);
      const fresh = await detector.detect('claude', providers, { force: true });
      assert.equal(fresh.installed, true);
      assert.equal(fresh.version, '1.2.3');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
