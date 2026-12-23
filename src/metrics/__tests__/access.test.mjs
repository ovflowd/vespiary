import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { anonymousMetricsAllowed } from '../access.mjs';

/**
 * @param
 * {{ isSocket?: boolean, address?: string, headers?: Record<string, string> }}
 * options
 * @returns {any}
 */
const request = ({
  isSocket = false,
  address = '127.0.0.1',
  headers = { host: '127.0.0.1:7700' },
}) => ({
  isSocket,
  socket: { remoteAddress: address },
  headers,
});

describe('anonymous /metrics', () => {
  it('is allowed over the socket and from loopback when nothing says the request was relayed', () => {
    assert.equal(
      anonymousMetricsAllowed(
        request({ isSocket: true, address: '203.0.113.9' }),
        true
      ),
      true
    );
    assert.equal(anonymousMetricsAllowed(request({}), false), true);
    assert.equal(
      anonymousMetricsAllowed(
        request({ address: '::1', headers: { host: '[::1]:7700' } }),
        false
      ),
      true
    );
    assert.equal(
      anonymousMetricsAllowed(
        request({ headers: { host: 'localhost' } }),
        false
      ),
      true
    );
  });

  it('is refused behind a proxy, with forwarding headers, a public Host or a remote peer', () => {
    assert.equal(anonymousMetricsAllowed(request({}), true), false);
    assert.equal(anonymousMetricsAllowed(request({}), '127.0.0.1'), false);
    for (const name of [
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'forwarded',
      'via',
      'x-real-ip',
    ]) {
      const headers = { host: '127.0.0.1:7700', [name]: '203.0.113.9' };
      assert.equal(
        anonymousMetricsAllowed(request({ headers }), false),
        false,
        name
      );
    }
    assert.equal(
      anonymousMetricsAllowed(
        request({ headers: { host: 'vespiary.example.com' } }),
        false
      ),
      false
    );
    assert.equal(
      anonymousMetricsAllowed(request({ headers: {} }), false),
      false
    );
    assert.equal(
      anonymousMetricsAllowed(request({ address: '203.0.113.9' }), false),
      false
    );
  });
});
