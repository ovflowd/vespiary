import assert from 'node:assert/strict';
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
  });
});
