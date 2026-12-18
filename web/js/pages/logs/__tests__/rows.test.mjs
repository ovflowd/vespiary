import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LOG_CATEGORIES, LOG_LEVEL_NAMES } from '#services/log-levels.mjs';

/** @import { LogEntry } from '../rows.mjs' */

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/logs' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { CATEGORY_LABELS, LEVELS, fromLive, logsQuery, passes, toRow } =
  await import('../rows.mjs');

/**
 * A log entry.
 *
 * @param {Partial<LogEntry>} fields - What differs
 * @returns {LogEntry} The entry
 */
const entry = fields => ({
  id: 'e1',
  source: 'event',
  at: 1000,
  type: 'job.failed',
  category: 'jobs',
  level: 'warning',
  nodeId: 'n1',
  subject: { kind: 'job', id: 'j1' },
  data: { title: 'Fix login', error: 'exit 1', projectId: 'p1' },
  ...fields,
});

/** @param {string} id */
const nodeName = id => (id === 'n1' ? 'primary' : id);

const FILTERS = {
  category: '',
  level: 'info',
  q: '',
  project: '',
  node: '',
  since: '',
};

describe('log rows', () => {
  it('names the categories and levels the daemon has', () => {
    assert.deepEqual(Object.keys(CATEGORY_LABELS), [...LOG_CATEGORIES]);
    assert.deepEqual(LEVELS, LOG_LEVEL_NAMES);
  });

  it('describes a job event as the activity feed does, linked to the job', () => {
    const row = toRow(entry({}), nodeName);

    assert.equal(row.event, 'Job failed');
    assert.equal(row.description, 'Fix login · exit 1');
    assert.equal(row.category, 'Jobs');
    assert.equal(row.node, 'primary');
    assert.equal(row.href, '#/jobs/j1');
  });

  it('describes daemon errors, tunnels, janitor passes and the rest', () => {
    const daemon = toRow(
      entry({
        type: 'daemon.log',
        category: 'system',
        subject: null,
        data: {
          level: 'error',
          component: 'tunnel',
          msg: 'failed',
          error: 'EPIPE',
        },
      }),
      nodeName
    );
    assert.equal(daemon.event, 'Daemon error');
    assert.equal(daemon.description, 'tunnel: failed (EPIPE)');

    const tunnel = toRow(
      entry({
        type: 'node.tunnel',
        subject: { kind: 'node', id: 'n1' },
        data: { state: 'up', resumed: true, nodeId: 'n1' },
      }),
      nodeName
    );
    assert.equal(tunnel.event, 'Tunnel up');
    assert.equal(tunnel.description, 'primary, resumed');
    assert.equal(tunnel.href, '#/nodes');

    const janitor = toRow(
      entry({
        type: 'janitor.pass',
        subject: null,
        data: {
          pruned: { events: 3, audit: null },
          actions: 2,
          freedBytes: 2048,
        },
      }),
      nodeName
    );
    assert.equal(janitor.event, 'Janitor pass');
    assert.match(janitor.description, /^Deleted 3 rows and 2 files or folders/);

    const state = toRow(
      entry({
        type: 'orchestrator.state',
        subject: null,
        data: { previous: 'idle', state: 'working' },
      }),
      nodeName
    );
    assert.equal(state.event, 'Orchestrator state');
    assert.equal(state.description, 'idle → working');

    const other = toRow(
      entry({ type: 'node.capabilities', subject: null, data: { gpu: true } }),
      nodeName
    );
    assert.equal(other.description, '{"gpu":true}');
  });

  it('describes an audit entry by who did it, to what', () => {
    const row = toRow(
      entry({
        id: 'a1',
        source: 'audit',
        type: 'settings.set',
        category: 'admin',
        level: 'notice',
        nodeId: null,
        subject: { kind: 'target', id: 'janitor' },
        actor: { name: 'cli', via: 'socket' },
        data: {},
      }),
      nodeName
    );

    assert.equal(row.event, 'Settings set');
    assert.equal(row.description, 'cli via socket on janitor');
    assert.equal(row.node, '');
    assert.equal(row.href, undefined);
  });

  it('keeps only live events that pass the filters', () => {
    const live = fromLive({
      id: 7,
      at: 1,
      type: 'alert',
      nodeId: 'n1',
      subject: null,
      data: { text: 'Disk full', projectId: 'p1' },
      level: 'error',
      category: 'alerts',
    });

    assert.equal(live.id, 'e7');
    assert.equal(passes(live, FILTERS), true);
    assert.equal(passes(live, { ...FILTERS, category: 'jobs' }), false);
    assert.equal(passes(live, { ...FILTERS, level: 'critical' }), false);
    assert.equal(passes(live, { ...FILTERS, node: 'n2' }), false);
    assert.equal(passes(live, { ...FILTERS, project: 'p2' }), false);
    assert.equal(passes(live, { ...FILTERS, q: 'DISK' }), true);
    assert.equal(passes(live, { ...FILTERS, q: 'cpu' }), false);
    assert.equal(
      fromLive({
        id: 1,
        at: 1,
        type: 'x',
        nodeId: 'n',
        subject: null,
        data: {},
      }).level,
      'info'
    );
  });

  it('asks the daemon for the filters set', () => {
    assert.equal(
      logsQuery(FILTERS, null).toString(),
      'limit=100&minLevel=info'
    );
    assert.equal(
      logsQuery(
        { ...FILTERS, category: 'alerts', q: 'disk', since: '24h' },
        '5:event:9'
      ).toString(),
      'limit=100&minLevel=info&categories=alerts&q=disk&since=24h&before=5%3Aevent%3A9'
    );
  });
});
