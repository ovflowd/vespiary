import assert from 'node:assert/strict';
import { it } from 'node:test';

import { cliAddress } from '../create-token-dialog.mjs';

it('writes the loopback address where the dashboard is open as localhost', () => {
  assert.equal(cliAddress('http://localhost:7700'), 'http://127.0.0.1:7700');
  assert.equal(cliAddress('https://localhost'), 'https://127.0.0.1');
  for (const origin of [
    'http://127.0.0.1:7700',
    'https://vespiary.example.com',
    'https://localhost.example.com',
    'http://[::1]:7700',
  ]) {
    assert.equal(cliAddress(origin), origin);
  }
});
