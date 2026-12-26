import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createLogSink,
  LOG_SINK_DEDUPE_MS,
  LOG_SINK_HOURLY,
  sinkDestination,
} from '../log-sink.mjs';
import { createLogger } from '../logger.mjs';

/** @import { SinkEntry } from '../log-sink.mjs' */

/**
 * A sink on a manual clock, attached to a recorder.
 *
 * @param {{ fail?: boolean }} [options]
 * @returns {{sink: ReturnType<typeof createLogSink>, written: SinkEntry[],
 * stop: () => Promise<void>, advance: (ms: number) => void}}
 */
const setup = (options = {}) => {
  let now = 0;
  const sink = createLogSink({ now: () => now });
  /** @type {SinkEntry[]} */
  const written = [];
  const stop = sink.attach(
    async entry => {
      if (options.fail) {
        throw new Error('store down');
      }

      written.push(entry);
    },
    { intervalMs: 60_000 }
  );

  return {
    sink,
    written,
    stop,
    /** @param {number} ms */
    advance: ms => {
      now += ms;
    },
  };
};

describe('daemon log sink', () => {
  it('keeps errors without their stack, and drops lower levels', async () => {
    const t = setup();
    const log = createLogger({ level: 'info', destination: t.sink });
    const error = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });

    log.child({ component: 'tunnel' }).error({ err: error }, 'tunnel failed');
    log.warn('just a warning');
    log.fatal('cannot start');
    await t.stop();

    assert.deepEqual(t.written, [
      {
        level: 'error',
        msg: 'tunnel failed',
        component: 'tunnel',
        code: 'ECONNREFUSED',
        error: 'connection refused',
      },
      {
        level: 'fatal',
        msg: 'cannot start',
        component: null,
        code: null,
        error: null,
      },
    ]);
  });

  it('writes a repeat once per window, and a bounded number an hour', async () => {
    const t = setup();
    const line = JSON.stringify({ level: 50, msg: 'same' });

    t.sink.write(line);
    t.sink.write(line);
    t.advance(LOG_SINK_DEDUPE_MS);
    t.sink.write(line);

    for (let index = 0; index < LOG_SINK_HOURLY + 5; index++) {
      t.sink.write(JSON.stringify({ level: 50, msg: `error ${index}` }));
    }

    await t.stop();

    assert.equal(t.written.length, LOG_SINK_HOURLY);
    assert.equal(t.written.filter(entry => entry.msg === 'same').length, 2);
  });

  it('drops what it cannot write, and what comes before it is attached', async () => {
    const early = createLogSink();
    early.write(JSON.stringify({ level: 50, msg: 'too early' }));
    await early.flush();

    const t = setup({ fail: true });
    t.sink.write(JSON.stringify({ level: 50, msg: 'lost' }));
    t.sink.write('not json');
    await assert.doesNotReject(t.stop());
  });

  it('sends stdout and the sink their levels, and nothing when silent', () => {
    const sink = createLogSink();

    assert.equal(sinkDestination('silent', sink), undefined);
    assert.equal(typeof sinkDestination('info', sink)?.write, 'function');
  });
});
