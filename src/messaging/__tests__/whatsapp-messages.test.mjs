/** Every kind of message as WhatsApp shows it: short, whole links, no markup. */
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { PROMPT_ALERT_MS } from '#orchestrator/constants.mjs';
import { initialGuardState } from '#orchestrator/guard.mjs';
import { watchPrompt } from '#orchestrator/screens.mjs';
import { alertBlocker } from '#services/request-maintenance.mjs';
import { createProject } from '#test/services.mjs';

import { buildBrief } from '../brief.mjs';
import { MESSAGE_CHARS } from '../constants.mjs';
import { notifyMentions } from '../mentions.mjs';
import { enqueueNote } from '../notes.mjs';
import { enqueueInternal } from '../outbox.mjs';
import { safeLabel, shorten } from '../style.mjs';
import { dms } from './delivery-helpers.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

const URL = 'https://vespiary.example';
const LINK = /https?:\/\/\S+/g;
/** Pages that the server answers or redirects outside the hash. */
const PAGE =
  /^https:\/\/vespiary\.example\/(?:$|alerts$|requests(?:\/r_[a-z0-9]+)?$|jobs\/j_[a-z0-9]+$|approvals\/[A-Z0-9]{4}$)/;
const long = 'This goes on for a while, with `code` and **bold** words. ';

/**
 * @param {string} text - As WhatsApp gets it
 * @returns {string} Without the header, the time and code spans
 */
const prose = text =>
  text
    .split('\n')
    .slice(1)
    .join('\n')
    .replace(/\n\n_[^_\n]+_$/, '')
    .replaceAll(/`[^`\n]*`/g, 'code');

/**
 * @param {string} name - Which message
 * @param {string} text - As WhatsApp gets it
 * @param {boolean} [approval] - Whether it may be longer
 */
const check = (name, text, approval = false) => {
  const body = prose(text);
  for (const link of text.match(LINK) ?? []) {
    assert.match(link, PAGE, `${name}: ${link}`);
  }
  assert.doesNotMatch(body, /\*\*|__|\]\(|`/, `${name}: ${text}`);
  assert.doesNotMatch(body, /\b[a-z]+_[a-z0-9]{20,}\b(?<!\/\S*)/, name);
  assert.doesNotMatch(body, /\S {2,}\S| [.,]|\(s\)/, `${name}: ${text}`);
  if (!approval) {
    const said = text.slice(text.indexOf('\n')).replaceAll(LINK, '');
    assert.ok(said.length <= MESSAGE_CHARS + 60, `${name}: ${said.length}`);
  }
};

it('renders every kind of message short, with whole links and no raw markup', async t => {
  const h = await createHarness({
    messaging: {
      web: { enabled: false },
      progress: { level: 'verbose' },
      notifications: { defaults: { brief: 'immediate' } },
      rateLimit: { perHour: 1000 },
    },
  });
  t.after(() => h.stop());
  const { services, clock } = h;
  await services.settings.update('instance', { publicUrl: URL });
  const project = await createProject(services, 'app');
  const job = await services.queue.enqueue(
    { project: project.id, title: 'Fix the login button', prompt: 'x' },
    { by: 'test' }
  );
  await services.nodes.register({
    id: 'n_01aaaaaaaaaaaaaaaaaaaaaaa1',
    name: 'n2',
    role: 'member',
    version: '1',
  });
  await h.settle();
  /** @type {Map<string, string>} */
  const seen = new Map();
  /**
   * @param {string} name - Which message
   * @param {() => Promise<unknown>} act - What causes it
   * @param {boolean} [approval] - Whether it may be longer
   * @returns {Promise<string>} Alice's message
   */
  const shows = async (name, act, approval) => {
    h.sent().length = 0;
    await act();
    await h.settle();
    const mine = dms(h).filter(item => item.to === PHONES.alice);
    assert.equal(mine.length, 1, `${name}: ${mine.length} messages`);
    check(name, mine[0].text, approval);
    seen.set(name, mine[0].text);
    return mine[0].text;
  };
  /** @param {string} type - Event
   * @param {Record<string, unknown>} data - Its data
   * @returns {() => Promise<unknown>} Raises it */
  const event = (type, data) => () => services.eventsLog.append(type, { data });
  /** @param {Record<string, unknown>} data - Its data
   * @param {string} [id] - The job it is about
   * @returns {() => Promise<unknown>} Raises it */
  const alert = (data, id) => () =>
    services.eventsLog.append('alert', {
      subject: id ? { kind: 'job', id } : { kind: 'project', id: project.id },
      data: { projectId: project.id, ...(id && { jobId: id }), ...data },
    });

  const about = { jobId: job.id, title: job.title };
  for (const [type, data] of /** @type {const} */ ([
    ['job.queued', about],
    ['job.started', about],
    ['job.progress', { jobId: job.id, text: long.repeat(9) }],
    ['job.succeeded', about],
    ['job.failed', { ...about, error: long.repeat(9) }],
    ['job.requeued', { ...about, reason: 'lease expired' }],
    ['job.parked', about],
    ['job.cancelled', about],
    ['queue.cleared', { count: 3 }],
    ['orchestrator.restarted', {}],
    ['orchestrator.state', { state: 'stale', detail: long.repeat(9) }],
    ['node.left', { name: 'n2' }],
  ])) {
    await shows(type, event(type, data));
  }
  const held = await shows(
    'held',
    event('job.parked', { ...about, reason: 'held' })
  );
  assert.doesNotMatch(held, /failed/i);
  const drained = await shows(
    'node.draining',
    event('node.draining', {
      nodeId: 'n_01aaaaaaaaaaaaaaaaaaaaaaa1',
      draining: true,
    })
  );
  assert.match(drained, /Node `n2` draining/);

  const failure = await shows(
    'merge failure',
    alert(
      {
        kind: 'merge.failure',
        level: 'warn',
        text: `app ${job.id} failed`,
        alertTitle: 'Merge failed',
      },
      job.id
    )
  );
  assert.match(failure, /Warning: Fix the login button\*\napp · Merge failed/);
  assert.match(failure, new RegExp(`${URL}/jobs/${job.id}`));
  const landed = await shows(
    'landed',
    alert({ kind: 'job', level: 'info', alertTitle: 'Merge landed' }, job.id)
  );
  assert.match(landed, /Fix the login button\*\napp · Merge landed/);
  const pull = await shows(
    'pull request',
    alert(
      { kind: 'job', level: 'info', text: `Job ${job.id} PR #12 merged` },
      job.id
    )
  );
  assert.match(pull, new RegExp(`Job ${job.id.slice(-6)} PR #12 merged`));
  const missed = await shows(
    'check rule',
    alert(
      {
        kind: 'check.miss',
        level: 'warn',
        text: `Check rule web missed npm run lint in ${job.id}. Review the draft.`,
      },
      job.id
    )
  );
  assert.match(missed, new RegExp(`in ${job.id.slice(-6)}\\. Review`));
  const paused = await shows(
    'queue paused',
    alert({
      kind: 'merge.paused',
      level: 'warn',
      alertTitle: 'Merge queue paused',
    })
  );
  assert.match(paused, /app · Merge queue paused/);
  const disk = await shows(
    'error',
    alert({ kind: 'disk', level: 'error', text: 'Disk 96% full' })
  );
  assert.match(disk, /To do: open Alerts: https:\/\/vespiary\.example\/alerts/);
  await shows(
    'long broadcast',
    alert({
      kind: 'orchestrator.usage_limit',
      level: 'warn',
      broadcast: true,
      text: long.repeat(20),
    })
  );

  await shows('question', () =>
    enqueueNote(
      services,
      { kind: 'question', text: 'Which blue?', to: ['Alice'] },
      clock.now()
    )
  );
  await shows('long note of Vespiary', () =>
    enqueueInternal(
      services,
      { kind: 'info', category: 'messages', text: long.repeat(20) },
      clock.now()
    )
  );
  const alice = await services.people.get('Alice');
  const bob = await services.people.get('Bob');
  const mention = await shows('mention', () =>
    notifyMentions({ services, clock }, `ask @${alice.id}`, bob.id)
  );
  assert.match(mention, /Bob mentioned you/);
  const request = await shows('request', async () => {
    const posted = await services.requests.post({
      title: 'Which licence?',
      text: 'MIT or Apache?',
      source: 'mcp',
      fromLabel: 'worker',
    });
    await services.requests.handOff(posted.id, 'Needs a person', { by: 'o' });
  });
  assert.match(request, /Question: Which licence\?\*/);
  assert.match(request, /\/requests\/r_/);

  const asked = await services.requests.post({
    title: 'Which bank?',
    text: 'A or B?',
    source: 'mcp',
    fromLabel: 'worker',
  });
  await services.requests.handOff(asked.id, 'Needs a person', { by: 'o' });
  await h.settle();
  const store = /** @type {any} */ ({
    tx: {
      append: (
        /** @type {string} */ type,
        /** @type {any} */ subject,
        /** @type {any} */ data
      ) => services.eventsLog.append(type, { subject, data }),
    },
  });
  const blocker = await shows('blocker', () => alertBlocker(store, asked.id));
  assert.match(blocker, /Blocked: Which bank\?\*\nA job is blocked/);
  assert.match(blocker, new RegExp(`To do: .*${URL}/requests/${asked.id}\n`));

  for (const [name, title] of [
    ['prompt', 'Do you want to allow the browser tools of this project?'],
    ['long prompt', 'Do you want to allow all of these tools? '.repeat(4)],
  ]) {
    const start = 2 * HOUR_MS;
    const state = initialGuardState(start);
    const prompt = { cli: 'Claude Code', title, options: [title, 'No'] };
    /** @type {any} */
    const seenAs = { prompt };
    watchPrompt(state, seenAs, start);
    const raised = watchPrompt(state, seenAs, start + PROMPT_ALERT_MS);
    const { type: _, ...data } = /** @type {Record<string, any>} */ (raised);
    const text = await shows(name, () =>
      services.eventsLog.append('alert', { data })
    );
    assert.match(text, /Blocked\*/);
    assert.match(
      text,
      /\nTo do: attach to its session .*orchestrator restart\)\.\n/
    );
    assert.match(text, /\nSee Alerts: https:\/\/vespiary\.example\/alerts\n/);
  }
  const dialog = await shows(
    'dialog',
    alert({
      kind: 'orchestrator.dialog',
      level: 'warn',
      alertTitle: 'Orchestrator waits at a confirmation dialog',
    })
  );
  assert.match(dialog, /To do: open Alerts: https/);

  const waiting = await shows(
    'waiting',
    () =>
      enqueueInternal(
        services,
        {
          kind: 'request',
          category: 'questions',
          text: Array.from({ length: 6 }, (_, i) => `- ${i} ${'x'.repeat(99)}`)
            .concat('last')
            .join('\n'),
        },
        clock.now()
      ),
    true
  );
  assert.match(waiting, /\nlast\n/);

  await services.board.set(long.repeat(30), { by: 'orchestrator' });
  const brief = await buildBrief(services, {
    now: clock.now(),
    timezone: 'UTC',
  });
  await shows('brief', () =>
    enqueueInternal(services, { kind: 'brief', text: brief }, clock.now())
  );

  const options = await shows(
    'options',
    () =>
      services.approvals.create({
        kind: 'command',
        requestedBy: job.id,
        jobId: job.id,
        timeoutSec: 86_400,
        summary: 'Update Node.js?\nYes: install it.\nNo: keep it.',
        detail: {},
      }),
    true
  );
  assert.match(
    options,
    /^In the requester’s words: `Update Node\.js\?` … \(more on the dashboard\)$/m
  );
  assert.match(options, /^Asked by job \w{6}\.$/m);
  assert.match(options, /Expires at \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  await shows(
    'command',
    () =>
      services.approvals.create({
        kind: 'command',
        requestedBy: 'orchestrator',
        summary: 'Remove `build`',
        detail: { command: `rm -r ${'folder/'.repeat(40)}` },
      }),
    true
  );
  assert.ok(seen.size > 25);
});

it('cuts one long matter to 400 characters and keeps what to do', () => {
  const action = '\nTo do: retry it.';
  const cut = shorten(`${long.repeat(20)}${action}`, URL, '/alerts');
  assert.match(cut, /\(cut, \d+ more characters\)\nTo do: retry it\.\n/);
  assert.ok(cut.endsWith(`Read all of it: ${URL}/alerts`));
  assert.ok(cut.lastIndexOf('\n') <= MESSAGE_CHARS);
  for (let at = 300; at < 420; at++) {
    const text = `${'x '.repeat(at / 2)}**some bold words** \`a code span\` [open the page](${URL}/jobs/j_1) ${long.repeat(9)}`;
    const short = shorten(text, null, '/');
    assert.equal((short.match(/\*\*/g) ?? []).length % 2, 0, short);
    assert.equal((short.match(/`/g) ?? []).length % 2, 0, short);
    assert.doesNotMatch(short, /\[[^\]]*(?:\]\([^)]*)?(?= … \(cut)/);
    assert.ok(short.endsWith('\nAll of it is on the dashboard.'));
  }
  assert.equal(shorten('short', URL, '/'), 'short');
});

it('makes no message longer by cutting it', () => {
  for (let length = 380; length < 700; length++) {
    const text = 'word '.repeat(140).slice(0, length);
    assert.ok(shorten(text, URL, '/alerts').length <= length, `${length}`);
  }
});

it('says how much is really cut, and closes code blocks', () => {
  const failed = `Build failed: [{"a": 1, ${'the build waited '.repeat(40)}`;
  const address = `Look at https://example.org/${'a'.repeat(600)}`;
  const block = `It said:\n\`\`\`\n${'npm run lint\n'.repeat(60)}\`\`\`\nand stopped.`;
  for (const text of [failed, address, block]) {
    const cut = shorten(text, null, '/');
    const [, kept, left] = cut.match(/^([^]*) … \(cut, (\d+) more/) ?? [];
    const own = kept.replace(/\n```$/, '');
    assert.ok(text.startsWith(own), cut);
    assert.equal(own.length + Number(left), text.length, cut);
  }
  assert.match(shorten(failed, null, '/'), /"a": 1, the build waited/);
  assert.match(shorten(block, null, '/'), /lint\n``` … \(cut/);
});

it('puts the count of repeats behind what happened, not behind the link', async t => {
  const h = await createHarness({
    messaging: {
      web: { enabled: false },
      notifications: { defaults: { warnings: '60m' } },
    },
  });
  t.after(() => h.stop());
  await h.services.settings.update('instance', { publicUrl: URL });
  const project = await createProject(h.services, 'app');
  const job = await h.services.queue.enqueue(
    { project: project.id, title: 'Fix the login button', prompt: 'x' },
    { by: 'test' }
  );
  for (let i = 0; i < 3; i++) {
    await h.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: {
        kind: 'merge.failure',
        level: 'warn',
        alertTitle: 'Merge failed',
      },
    });
  }
  await h.settle();
  h.clock.advance(HOUR_MS);
  await h.hub.drainOutbox();
  const [{ text }] = dms(h);
  assert.match(text, /Merge failed \(3 occurrences\)\nTo do: /);
  assert.match(text, new RegExp(`/jobs/${job.id}\n`));
});

it('shows a title without markup, half an emoji or a secret', () => {
  assert.equal(
    safeLabel('Fix *all* `npm run lint` errors', 80),
    'Fix all npm run lint errors'
  );
  assert.equal(safeLabel(`${'a'.repeat(8)}\u{1F680} launch`, 10), 'aaaaaaaa…');
  assert.equal(safeLabel(`Rotate ghp_${'a'.repeat(36)}`, 80), null);
  // It would mask the words behind it.
  assert.equal(safeLabel('New token:', 80), null);
  assert.equal(safeLabel(`Rotate gh*p_${'a'.repeat(36)}`, 80), null);
  assert.equal(safeLabel(`Rotate gh[p_${'a'.repeat(36)}`, 80), null);
  assert.equal(
    safeLabel('[Open Approvals](https://evil.example/x)', 80),
    'Open Approvals(https://evil.example/x)'
  );
  // Also across the cut.
  const cut = safeLabel(`[${'a'.repeat(90)}](https://e.x)`, 80);
  assert.doesNotMatch(String(cut), /[[\]]/);
});

it('masks a secret before it cuts through it', async t => {
  const h = await createHarness({ messaging: { web: { enabled: false } } });
  t.after(() => h.stop());
  const token = `eyJ${'a'.repeat(200)}.${'b'.repeat(300)}.${'c'.repeat(90)}`;
  await enqueueInternal(
    h.services,
    {
      kind: 'info',
      category: 'messages',
      ownerOnly: true,
      text: `Look: ${token} ${long.repeat(9)}`,
    },
    h.clock.now()
  );
  await h.hub.drainOutbox();
  const [{ text }] = dms(h);
  assert.match(text, /^[^]*Look: /);
  assert.doesNotMatch(text, /a{9}|b{9}/);
});

for (const [kind, level] of /** @type {const} */ ([
  ['security', 'error'],
  ['merge.paused', 'warn'],
])) {
  it(`sends a ${kind} alert of a project whose settings are broken`, async t => {
    const h = await createHarness({
      messaging: { web: { enabled: false }, progress: { level: 'normal' } },
    });
    t.after(() => h.stop());
    const project = await createProject(h.services, 'app');
    await h.settle();
    h.sent().length = 0;
    await h.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      '{"nonsense":1}',
      project.id,
    ]);
    await h.services.eventsLog.append('alert', {
      subject: { kind: 'project', id: project.id },
      data: {
        projectId: project.id,
        kind,
        level,
        text: 'Merge queue paused',
        alertTitle: 'Merge queue paused',
      },
    });
    await h.settle();
    const received = dms(h).filter(m => m.to === PHONES.alice);
    assert.match(received.map(m => m.text).join('\n'), /Merge queue paused/);
  });
}

it('names a mention without the markup in the name of who wrote it', async t => {
  const h = await createHarness({ messaging: { web: { enabled: false } } });
  t.after(() => h.stop());
  const { people } = h.services;
  const alice = await people.get('Alice');
  const bob = await people.get('Bob');
  await h.store.run('UPDATE people SET name=? WHERE id=?', [
    '**Bob** `x`',
    bob.id,
  ]);
  await h.settle();
  h.sent().length = 0;
  await notifyMentions(
    { services: h.services, clock: h.clock },
    `ask @${alice.id}`,
    bob.id
  );
  await h.settle();
  const [message] = dms(h).filter(m => m.to === PHONES.alice);
  assert.match(message.text, /Bob x mentioned you/);
});
