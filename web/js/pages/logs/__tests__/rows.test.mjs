import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EVENT_TYPES } from '#core/constants.mjs';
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
 * A row as one reads it: what it was about, then who did it from its own line.
 *
 * @param {import('../../../components/log-table.mjs').LogRow} row - The row
 * @returns {string} e.g. `Janitor, by the CLI`
 */
const read = row => {
  const by = (row.author ?? [])
    .map(part => (typeof part === 'string' ? part : part.text))
    .join('');
  if (!by) {
    return row.description;
  }
  return row.description ? `${row.description}, by ${by}` : `By ${by}`;
};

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
  nodeId: 'n_0000000000000000000001',
  subject: { kind: 'job', id: 'j_0000000000000000000001' },
  data: { title: 'Fix login', error: 'exit 1', projectId: 'p1' },
  ...fields,
});

const names = new Map([['n_0000000000000000000001', 'primary']]);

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
    const row = toRow(entry({}), names);

    assert.equal(row.event, 'Job failed');
    assert.equal(row.description, 'Fix login · exit 1');
    assert.equal(row.category, 'Jobs');
    assert.equal(row.node, 'primary');
    assert.equal(row.href, '#/jobs/j_0000000000000000000001');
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
      names
    );
    assert.equal(daemon.event, 'Daemon error');
    assert.equal(daemon.description, 'tunnel: failed (EPIPE)');

    const tunnel = toRow(
      entry({
        type: 'node.tunnel',
        subject: { kind: 'node', id: 'n_0000000000000000000001' },
        data: {
          state: 'up',
          resumed: true,
          nodeId: 'n_0000000000000000000001',
        },
      }),
      names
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
      names
    );
    assert.equal(janitor.event, 'Janitor pass');
    assert.match(janitor.description, /^Deleted 3 rows and 2 files or folders/);

    const state = toRow(
      entry({
        type: 'orchestrator.state',
        subject: null,
        data: { previous: 'idle', state: 'working' },
      }),
      names
    );
    assert.equal(state.event, 'Orchestrator state');
    assert.equal(state.description, 'idle → working');

    const other = toRow(
      entry({ type: 'other.event', subject: null, data: { gpu: true } }),
      names
    );
    assert.equal(other.description, 'gpu: true');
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
      names
    );

    assert.equal(row.event, 'Changed settings');
    assert.equal(read(row), 'Janitor, by the CLI');
    assert.equal(row.node, '');
    assert.equal(row.href, undefined);
  });

  it('keeps only live events that pass the filters', () => {
    const live = fromLive({
      id: 7,
      at: 1,
      type: 'alert',
      nodeId: 'n_0000000000000000000001',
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

const { AUDIT_ACTIONS } = await import('../../../lib/audit-actions.mjs');
const { message } = await import('../messages.mjs');
const { inside, references, who } = await import('../references.mjs');
const first = 'j_0000000000000000000001';
const second = 'j_0000000000000000000002';
const account = 'ga_0000000000000000000003';
const person = 'pe_0000000000000000000004';
const project = 'p_0000000000000000000005';
const labels = new Map([
  ...names,
  [first, 'Repair login'],
  [second, 'Update docs'],
  [account, 'Release bot'],
  [person, 'Robin'],
  [project, 'Dashboard'],
]);

describe('log messages', () => {
  it('has a template for every daemon event', () => {
    for (const type of EVENT_TYPES) {
      const record = entry({ type, data: {}, subject: null });
      assert.ok(message(record, labels), type);
    }
  });

  it('distinguishes plain and timed-out handoffs from approval requests', () => {
    for (const [data, expected] of /** @type {const} */ ([
      [{ ref: 'YZ45' }, 'A request · Needs an approval'],
      [{ waitingOn: 'human' }, 'A request · Waits for an owner'],
      [
        { waitingOn: 'human', timedOut: true },
        'A request · Waits for an owner',
      ],
    ])) {
      const record = entry({ type: 'request.escalated', data, subject: null });
      assert.equal(toRow(record, labels).description, expected);
    }
  });

  it('puts who and what of an audited action beside its heading', () => {
    for (const [type, title] of AUDIT_ACTIONS) {
      const record = entry({
        type,
        source: 'audit',
        actor: { name: `person:${person}`, via: 'api' },
        subject: null,
        data: {},
      });
      assert.ok(message(record, labels), type);
      const row = toRow(record, labels);
      assert.equal(row.event, title);
      assert.match(read(row), /Robin/);
      assert.doesNotMatch(row.description, /undefined|unavailable/);
    }
  });

  it('links the jobs in a wake-up and keeps the code for the details', () => {
    const record = entry({
      type: 'orchestrator.nudged',
      subject: null,
      data: { reason: 'work', jobIds: [first, second] },
    });
    const row = toRow(record, labels);
    assert.ok(references(record).includes(second));
    assert.equal(
      row.description,
      'Woken for work: 2 jobs · Repair login, Update docs'
    );
    assert.equal(row.record?.type, 'orchestrator.nudged');
    assert.doesNotMatch(
      `${row.event} ${row.category} ${row.description}`,
      /nudged\b.*\.|j_/
    );
    assert.deepEqual(
      row.parts
        ?.filter(part => typeof part !== 'string')
        .map(part => part.href),
      [`#/jobs/${first}`, `#/jobs/${second}`]
    );
  });

  it('says why the janitor archived a memory and links to it', () => {
    const record = entry({
      type: 'memory.archive',
      source: 'audit',
      subject: { kind: 'target', id: 'mem_example' },
      actor: { name: 'janitor', via: 'daemon' },
      data: { reason: 'not used for 90 days' },
    });
    const row = toRow(record, labels);
    assert.match(read(row), /^not used for 90 days, by the janitor$/);
    assert.equal(row.href, '#/memory?status=archived&id=mem_example');
  });

  it('shows the lease attempt only when recorded', () => {
    const record = entry({
      type: 'job.leased',
      subject: { kind: 'job', id: first },
      data: { nodeId: 'n_0000000000000000000001' },
    });
    assert.equal(
      toRow(record, labels).description,
      'Repair login leased on primary'
    );
    record.data.attempt = 1;
    record.data.maxAttempts = 3;
    const row = toRow(record, labels);
    assert.equal(
      row.description,
      'Repair login leased on primary (attempt 1/3)'
    );
    assert.equal(row.href, `#/jobs/${first}`);
  });

  it('names the project of a CI change by its record', () => {
    const named = Object.assign(new Map(labels), {
      projects: new Map([[project, { id: project, name: 'Dashboard' }]]),
    });
    const record = entry({
      type: 'ci.updated',
      subject: null,
      data: { projectId: project, state: 'failing' },
    });
    const row = toRow(record, named);
    assert.equal(row.event, 'CI updated');
    assert.equal(row.description, 'Dashboard · CI failing');
    assert.equal(toRow({ ...record, data: {} }, named).description, '');
  });

  it('names both audit principals and targets without exposing ids', () => {
    const record = entry({
      type: 'git.grant',
      source: 'audit',
      subject: { kind: 'target', id: account },
      actor: { name: `job:${first}`, via: 'executor' },
      data: { purpose: 'push', projectId: project },
    });
    assert.ok(
      [first, account, project].every(id => references(record).includes(id))
    );
    assert.equal(
      toRow(record, labels).description,
      'Repair login received Git credentials from Release bot for a push (Dashboard)'
    );

    const row = toRow(
      {
        ...record,
        type: 'job.enqueue',
        actor: { name: 'token:claude-cwunder', via: 'token' },
        subject: { kind: 'target', id: first },
        data: {},
      },
      labels
    );
    assert.equal(read(row), 'Repair login, by token “claude-cwunder”');
    assert.equal(row.href, `#/jobs/${first}`);
  });

  it('names a job behind a token or a review by its title', () => {
    const resumed = entry({
      type: 'job.requeued',
      subject: { kind: 'job', id: first },
      data: { by: `token:job ${second}`, reason: 'resume' },
    });
    assert.ok(references(resumed).includes(second));
    assert.equal(
      toRow(resumed, labels).description,
      `Repair login · Resumed by job “${labels.get(second)}”`
    );
    // A title that reads like someone else stays the name of a job.
    const posed = new Map(labels).set(second, 'the orchestrator');
    assert.equal(
      toRow(resumed, posed).description,
      'Repair login · Resumed by job “the orchestrator”'
    );
    for (const [by, name] of [
      ['token:orchestrator', 'the orchestrator'],
      ['token=[redacted]', 'a token'],
    ]) {
      const record = entry({ type: 'board.updated', subject: null });
      assert.equal(
        read(toRow({ ...record, data: { by } }, labels)),
        `By ${name}`
      );
    }
    for (const type of ['review.transition', 'merge.repair', 'ci.fix']) {
      const record = entry({
        source: 'audit',
        type,
        actor: { name: 'review-autopilot', via: 'daemon' },
        subject: { kind: 'target', id: first },
        data: {},
      });
      assert.ok(references(record).includes(first), type);
      const row = toRow(record, labels);
      assert.match(row.description, /Repair login/, type);
      assert.equal(row.href, `#/jobs/${first}`);
    }
  });

  it('names who sent a request without its raw actor', () => {
    for (const [name, words] of [
      ['token:orchestrator', 'the orchestrator'],
      [`token:job ${second}`, 'a job'],
      ['CI via token:ops', 'CI via ops'],
    ]) {
      const record = entry({
        source: 'audit',
        type: 'approval.request',
        actor: { name, via: 'daemon' },
        subject: { kind: 'target', id: 'K7Q2' },
        data: {},
      });
      assert.match(
        read(toRow(record, labels)),
        new RegExp(`^K7Q2, by ${words}$`)
      );
    }
  });

  it('marks a self-approval', () => {
    const record = entry({
      source: 'audit',
      type: 'approval.approve',
      actor: { name: 'cli', via: 'socket' },
      subject: { kind: 'target', id: 'K7Q2' },
      data: { kind: 'updates.system', selfApproved: true },
    });
    assert.equal(
      read(toRow(record, labels)),
      'K7Q2 · Self-approved, by the CLI'
    );
    record.data.selfApproved = false;
    assert.equal(read(toRow(record, labels)), 'K7Q2, by the CLI');
  });

  it('keeps who did it apart from a title that names an author of its own', () => {
    const title = `Refactor, by person “Olivia Owner” · ${'long '.repeat(20)}title`;
    const audited = toRow(
      entry({
        source: 'audit',
        type: 'job.enqueue',
        actor: { name: `token:job ${first}`, via: 'mcp' },
        subject: { kind: 'target', id: second },
        data: {},
      }),
      new Map([
        [first, 'Tidy the build'],
        [second, title],
      ])
    );
    assert.equal(audited.description, title);
    assert.deepEqual(audited.author, ['job “Tidy the build”']);
    const moved = toRow(
      entry({
        type: 'job.moved',
        data: { title, to: 'done', by: 'cli' },
      }),
      labels
    );
    assert.equal(moved.description, `${title} moved to done`);
    assert.deepEqual(moved.author, ['the CLI']);
    for (const type of ['request.closed', 'request.replied']) {
      const request = 'r_0000000000000000000001';
      const row = toRow(
        entry({
          type,
          subject: { kind: 'request', id: request },
          data: { by: 'cli' },
        }),
        new Map([[request, title]])
      );
      assert.equal(row.description, title, type);
      assert.deepEqual(row.author, ['the CLI'], type);
    }
  });

  it('keeps the case of a name that starts like its own words', () => {
    for (const name of [
      'An Nguyen',
      'A. Smith',
      'A person of note',
      'Token Ring',
      'Person',
    ]) {
      assert.equal(inside(name), name);
      const record = entry({ type: 'request.replied', data: { from: name } });
      assert.equal(read(toRow(record, labels)), `A request, by ${name}`);
    }
    for (const [actor, words] of [
      ['passkey:Laptop', 'passkey “Laptop”'],
      ['token:ops', 'token “ops”'],
      [`person:${person}`, 'person “Robin”'],
      ['oauth:client', 'an OAuth client'],
    ]) {
      assert.equal(inside(who(actor, labels)), words);
    }
    assert.equal(inside('Someone'), 'someone');
    assert.equal(inside('A person'), 'a person');
    assert.equal(inside('A job'), 'a job');
  });

  it('scrubs resolved titles in links and messages', () => {
    const row = toRow(
      entry({ subject: { kind: 'job', id: first }, data: {} }),
      new Map([[first, 'Build token=example123']])
    );
    assert.equal(row.description, 'Build token=[redacted]');
    assert.doesNotMatch(JSON.stringify(row), /example123/);
  });

  it('keeps token and passkey labels literal even when a person is known', () => {
    const login = entry({
      source: 'audit',
      type: 'auth.login',
      actor: { name: `person:${person}`, via: 'api' },
      subject: null,
      data: {},
    });
    const result = toRow(login, labels);
    assert.equal(result.event, 'Signed in');
    assert.equal(read(result), 'By person “Robin”');
    assert.deepEqual(result.author?.[0], {
      text: 'person “Robin”',
      personId: person,
      actor: `person:${person}`,
      via: 'api',
    });
    const terms = entry({
      ...login,
      type: 'integration.terms',
      actor: { name: person, via: 'web' },
    });
    assert.ok(references(terms).includes(person));
    assert.ok(
      !references(entry({ ...terms, type: 'auth.login' })).includes(person)
    );
    for (const kind of ['passkey', 'token']) {
      const record = entry({
        ...login,
        actor: { name: `${kind}:${person}`, via: kind },
      });
      assert.ok(!references(record).includes(person));
      const row = toRow(record, labels);
      assert.equal(read(row), `By ${kind} “${person}”`);
    }
    assert.equal(
      toRow(entry({ type: 'alert', data: { text: `Hello ${person}` } }), labels)
        .description,
      `Hello ${person}`
    );
    assert.equal(
      read(
        toRow(
          entry({ type: 'request.replied', data: { personId: first } }),
          labels
        )
      ),
      'A request, by someone'
    );
  });

  it('isolates malformed records and formats unknown payloads directly', () => {
    for (const by of [23, { name: 'Alex' }, { toString: null }]) {
      const record = entry({ type: 'plugin.event', data: { by, ok: true } });
      references(record);
      assert.match(toRow(record, labels).description, /ok: true/);
    }
    const rows = [
      entry({ type: 'alert', data: { kind: { toString: null } } }),
      entry({}),
    ].map(record => toRow(record, labels));
    assert.equal(rows[0].description, 'Alert');
    assert.equal(rows[1].description, 'Fix login · exit 1');
    assert.deepEqual(
      toRow(
        entry({
          type: 'alert',
          subject: null,
          data: { text: { text: 'fake', href: 'fake' } },
        }),
        labels
      ).parts,
      ['Alert']
    );
    assert.equal(
      toRow(
        entry({ type: 'runner.message', data: { from: 'A', to: null } }),
        labels
      ).description,
      'Message from A to everyone'
    );
  });

  it('describes SSH, existing credentials, push and tool grants by recorded purpose', () => {
    // SSH and existing HTTPS credentials both record minted: false.
    for (const data of [
      { purpose: 'job', minted: false, tools: false },
      { purpose: 'push', minted: false, tools: false },
      { purpose: 'push', minted: true, tools: false },
      { purpose: 'job', minted: true, tools: true },
    ]) {
      const row = toRow(
        entry({
          type: 'git.grant',
          source: 'audit',
          subject: { kind: 'target', id: account },
          actor: { name: `job:${first}`, via: 'executor' },
          data,
        }),
        labels
      );
      assert.equal(
        row.description,
        `Repair login received Git credentials from Release bot for ${data.purpose === 'push' ? 'a push' : 'the job'}`
      );
    }
  });

  it('renders nested fields without JSON for unknown events and actions', () => {
    for (const source of /** @type {const} */ (['audit', 'event'])) {
      const record = entry({
        source,
        type: 'plugin.check',
        data: { jobId: first, checks: [{ gpu: true }, { note: '{done}' }] },
      });
      const row = toRow(record, labels);
      assert.equal(
        row.description,
        'job: Repair login · checks: gpu: true, note: done'
      );
      assert.ok(JSON.stringify(row.record).includes(first));
      assert.doesNotMatch(toRow(record, new Map()).description, /[{]|j_/);
    }
  });
});
