import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { MAX_LOG_TEXT } from '#core/scrub.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { categoryOf, levelName, levelOf, LOG_LEVELS } from '../log-levels.mjs';
import { parseCursor } from '../logs/cursor.mjs';
import {
  publicEventData,
  remembered,
  safeLogData,
  scrubText,
} from '../logs/redaction.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

it('strips through the last authority @, including malformed URLs', () => {
  for (const info of [
    'test@example.org:dummy @secret',
    'test@example.org:dummysecret',
    'test@example.org:dummy@secret',
  ]) {
    assert.equal(
      scrubText(
        `fetch https://${info}@host.invalid/repo@ref ssh://${info}@host:bad/path`
      ),
      'fetch https://host.invalid/repo@ref ssh://host:bad/path'
    );
  }
  assert.equal(scrubText('https://host\ncontact a@b'), 'https://b');
  assert.equal(
    scrubText('https://host?user=a@b https://host#x@y'),
    // Main also masks ambiguous userinfo with an unescaped ? or #.
    'https:// https://'
  );
});

it('masks a text a page read before without masking it again', () => {
  /** @type {string[]} */
  const masked = [];
  const shown = remembered((text, max) => {
    masked.push(`${max} ${text}`);
    return text.slice(0, max);
  });
  const long = 'x'.repeat(3000);
  assert.deepEqual(
    [shown('abcd', 2), shown('abcd', 2), shown('abcd', 3), shown(long, 9)],
    ['ab', 'ab', 'abc', 'x'.repeat(9)]
  );
  shown(long, 9);
  // A text too large to keep is masked each time.
  assert.deepEqual(masked, ['2 abcd', '3 abcd', `9 ${long}`, `9 ${long}`]);
  const data = { note: 'see https://user:dummy@host.invalid/repo' };
  const clean = { note: 'see https://host.invalid/repo' };
  assert.deepEqual(publicEventData(data), clean);
  assert.deepEqual(publicEventData(data), clean);
});

describe('log levels', () => {
  it('reads a level from the type, or from an alert or channel', () => {
    assert.equal(levelOf('job.progress'), LOG_LEVELS.debug);
    assert.equal(levelOf('job.queued'), LOG_LEVELS.info);
    assert.equal(levelOf('approval.decided'), LOG_LEVELS.notice);
    assert.equal(levelOf('job.failed'), LOG_LEVELS.warning);
    assert.equal(levelOf('alert', { level: 'error' }), LOG_LEVELS.error);
    assert.equal(levelOf('alert', { level: 'info' }), LOG_LEVELS.info);
    assert.equal(levelOf('alert', {}), LOG_LEVELS.warning);
    assert.equal(
      levelOf('daemon.log', { level: 'fatal' }),
      LOG_LEVELS.critical
    );
    assert.equal(levelOf('node.tunnel', { state: 'down' }), LOG_LEVELS.warning);
    assert.equal(levelOf('node.tunnel', { state: 'up' }), LOG_LEVELS.info);
    assert.equal(
      levelOf('messaging.status', { status: 'error' }),
      LOG_LEVELS.warning
    );
    assert.equal(levelOf('something.new'), LOG_LEVELS.info);
  });

  it('names levels, a missing one as info', () => {
    assert.equal(levelName(null), 'info');
    assert.equal(levelName(45), 'warning');
    assert.equal(levelName(1), 'debug');
  });

  it('puts each type in a category, the rest in system', () => {
    assert.equal(categoryOf('alert'), 'alerts');
    assert.equal(categoryOf('queue.cleared'), 'jobs');
    assert.equal(categoryOf('board.updated'), 'orchestrator');
    assert.equal(categoryOf('leader.changed'), 'cluster');
    assert.equal(categoryOf('node.tunnel'), 'cluster');
    assert.equal(categoryOf('git.updated'), 'sources');
    assert.equal(categoryOf('daemon.log'), 'system');
    assert.equal(categoryOf('janitor.pass'), 'system');
  });
});

describe('safe log data', () => {
  it('masks secrets, strips credentials from URLs and clips text', () => {
    const data = safeLogData({
      token: 'abc',
      error: 'fetch https://user:pw@example.com/repo.git?access_token=x failed',
      header: 'Authorization: Bearer abc.def',
      long: 'x'.repeat(1000),
      nested: { list: Array.from({ length: 50 }, (_, index) => index) },
    });

    assert.equal(data.token, '[redacted]');
    assert.equal(data.error, 'fetch https://example.com/repo.git failed');
    assert.equal(data.header, 'Authorization: [redacted]');
    assert.ok(/** @type {string} */ (data.long).length <= MAX_LOG_TEXT);
    assert.match(
      /** @type {string} */ (data.long),
      / … \(cut, \d+ more characters\)$/
    );
    assert.equal(
      /** @type {{ list: number[] }} */ (data.nested).list.length,
      20
    );
  });

  it('takes out tokens in other forms', () => {
    const echoed =
      'Authorization: hidden Bearer hidden Basic hidden x-access-token:hidden https://hidden:hidden@host ghp_hidden gho_hidden ghu_hidden ghs_hidden github_pat_hidden glpat-hidden-more';
    assert.doesNotMatch(JSON.stringify(safeLogData({ echoed })), /hidden/);
    const text = scrubText(
      'GITHUB_TOKEN=ghp_abc123 token ghp_def456 api_key=s3cret ' +
        'https://api.telegram.org/bot123:AAbb-cc/getMe ' +
        'Authorization: token 0123456789abcdef sk-ant-api03-abcdefghijklmnop ' +
        'xoxb-1-2-abc github_pat_11ABC_def'
    );

    for (const secret of [
      'ghp_abc123',
      'ghp_def456',
      's3cret',
      'AAbb-cc',
      '0123456789abcdef',
      'sk-ant',
      'xoxb-1',
      'github_pat_11ABC',
    ]) {
      assert.ok(!text.includes(secret), `${secret} in ${text}`);
    }

    assert.equal(
      scrubText('the token expired for job j_1'),
      'the token expired for job j_1'
    );
  });

  it('masks GitLab and Hugging Face tokens and quoted credentials', () => {
    const text = scrubText(
      'vsp_t_test_private1234567890123456 glpat-private-123 hf_private123 {"password":"private phrase"} PRIVATE-TOKEN: private'
    );
    assert.doesNotMatch(text, /private/);
  });

  it('removes whole headers and both dashboard cookies', () => {
    for (const header of [
      `Authorization: token ${'a'.repeat(40)}`,
      'AUTHORIZATION: Custom dummy123',
      'Cookie: vsp_session=dummy123; other=dummy123',
      'vsp_session=dummy123',
      '__Host-vsp_session=dummy123',
    ]) {
      assert.doesNotMatch(scrubText(header), /aaaa|dummy123/);
    }
  });
  it('scrubs audit fields on disk and when reading old rows', async () => {
    await using t = await createTestServices();
    const secret = 'Bearer dummy123';
    const id = await t.services.audit.record({
      actor: secret,
      target: secret,
      via: 'cli',
      action: 'test',
      data: { nested: [secret] },
    });
    const rows = await t.store.all('SELECT * FROM audit WHERE id = ?', [id]);
    assert.doesNotMatch(JSON.stringify(rows), /dummy123/);
    await t.store.run(
      'UPDATE audit SET actor = ?, target = ?, data = ? WHERE id = ?',
      [secret, secret, JSON.stringify({ message: secret }), id]
    );
    const entries = await t.services.audit.list();
    assert.equal(entries.length, 1);
    assert.doesNotMatch(JSON.stringify(entries), /dummy123/);
  });

  it('clips at a given length', () => {
    assert.equal(
      scrubText('word '.repeat(20), 60),
      `${'word '.repeat(6).trim()} … (cut, 71 more characters)`
    );
  });

  it('reads only cursors it wrote', () => {
    assert.deepEqual(parseCursor('12:event:5'), {
      at: 12,
      source: 'event',
      id: '5',
    });
    assert.deepEqual(parseCursor('12:audit:au_01ABC'), {
      at: 12,
      source: 'audit',
      id: 'au_01ABC',
    });
    assert.equal(parseCursor('12:event:abc'), null);
    assert.equal(parseCursor('99999999999999999999:event:1'), null);
    assert.equal(parseCursor('nonsense'), null);
    assert.equal(parseCursor(undefined), null);
  });
});

for (const driver of DRIVERS) {
  describe(`logs service (${driver})`, () => {
    /** @type {TestServices} */
    let t;

    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    /**
     * Writes an event a millisecond after the one before.
     *
     * @param {string} type
     * @param {Record<string, unknown>} [data]
     * @param {{ kind: string, id: string }} [subject]
     */
    const append = async (type, data = {}, subject) => {
      t.clock.advance(1);
      await t.services.eventsLog.append(type, { data, subject });
    };

    it('cannot display or search credentials in ordinary events or audit errors', async () => {
      const data = { error: 'Bearer hidden123' };
      await append('job.failed', data);
      await t.services.audit.record({
        actor: 'cli',
        via: 'socket',
        action: 'models.remove',
        target: 'node',
        data,
      });
      const all = await t.services.logs.list({ includeAudit: true });
      assert.equal(all.entries.length, 2);
      assert.doesNotMatch(JSON.stringify(all.entries), /hidden123/);
      const found = await t.services.logs.list({
        includeAudit: true,
        q: 'hidden123',
        limit: 1,
      });
      assert.deepEqual(found.entries, []);
      assert.equal(found.next, null);
    });

    it('stores each event with its level', async () => {
      await append('job.progress', { text: 'step' });
      await append('alert', { level: 'error', kind: 'disk', text: 'full' });

      const rows = await t.store.all(
        'SELECT type, level FROM events ORDER BY id'
      );

      assert.deepEqual(
        rows.map(row => [row.type, Number(row.level)]),
        [
          ['job.progress', 10],
          ['alert', 50],
        ]
      );
    });

    it('filters by level, category, node, subject, project and text', async () => {
      await append(
        'job.progress',
        { projectId: 'p1', text: 'cloning' },
        {
          kind: 'job',
          id: 'j1',
        }
      );
      await append(
        'job.failed',
        { projectId: 'p1', error: 'boom' },
        {
          kind: 'job',
          id: 'j1',
        }
      );
      await append(
        'job.queued',
        { projectId: 'p2' },
        { kind: 'job', id: 'j2' }
      );
      await append('alert', { level: 'warn', kind: 'disk', text: 'Disk 80%' });
      await append('daemon.log', { level: 'error', msg: 'store down' });

      const all = await t.services.logs.list();
      assert.equal(all.entries.length, 5);
      assert.equal(all.entries[0]?.type, 'daemon.log');
      assert.equal(all.entries[0]?.category, 'system');
      assert.equal(all.entries[0]?.level, 'error');

      const warnings = await t.services.logs.list({
        minLevel: LOG_LEVELS.warning,
      });
      assert.deepEqual(
        warnings.entries.map(entry => entry.type),
        ['daemon.log', 'alert', 'job.failed']
      );

      const alerts = await t.services.logs.list({ categories: ['alerts'] });
      assert.deepEqual(
        alerts.entries.map(entry => entry.type),
        ['alert']
      );

      const hidden = await t.services.logs.list({
        excludeTypes: ['daemon.log'],
      });
      assert.equal(hidden.entries.length, 4);

      const system = await t.services.logs.list({ categories: ['system'] });
      assert.deepEqual(
        system.entries.map(entry => entry.type),
        ['daemon.log']
      );

      const job = await t.services.logs.list({
        subject: { kind: 'job', id: 'j1' },
      });
      assert.equal(job.entries.length, 2);

      const project = await t.services.logs.list({ projectId: 'p2' });
      assert.deepEqual(
        project.entries.map(entry => entry.type),
        ['job.queued']
      );

      const text = await t.services.logs.list({ q: 'DISK 80' });
      assert.deepEqual(
        text.entries.map(entry => entry.type),
        ['alert']
      );

      const wildcard = await t.services.logs.list({ q: '_isk' });
      assert.equal(wildcard.entries.length, 0);

      const node = await t.services.logs.list({ nodeId: 'elsewhere' });
      assert.equal(node.entries.length, 0);

      const first = all.entries.at(-1)?.at ?? 0;
      const range = await t.services.logs.list({
        since: first + 1,
        until: first + 2,
      });
      assert.deepEqual(
        range.entries.map(entry => entry.type),
        ['job.queued', 'job.failed']
      );
    });

    it('merges the audit log for admins only, and pages through both', async () => {
      await append('job.queued', {}, { kind: 'job', id: 'j1' });
      t.clock.advance(1);
      await t.services.audit.record({
        actor: 'cli',
        via: 'socket',
        action: 'settings.set',
        target: 'janitor',
        data: { password: 'hunter2' },
      });
      await append('job.started', {}, { kind: 'job', id: 'j1' });
      t.clock.advance(1);
      await t.services.audit.record({
        actor: 'anonymous',
        via: 'web',
        action: 'auth.login.failed',
        data: { ip: '10.0.0.1' },
      });

      const events = await t.services.logs.list();
      assert.equal(events.entries.length, 2);

      const all = await t.services.logs.list({ includeAudit: true });
      assert.deepEqual(
        all.entries.map(entry => entry.type),
        ['auth.login.failed', 'job.started', 'settings.set', 'job.queued']
      );
      assert.equal(all.entries[0]?.category, 'admin');
      assert.equal(all.entries[0]?.level, 'warning');
      assert.equal(all.entries[2]?.level, 'notice');
      assert.deepEqual(all.entries[2]?.data, { password: '[redacted]' });

      /** @type {string[]} */
      const paged = [];
      /** @type {string | undefined} */
      let before;

      for (let page = 0; page < 5; page++) {
        const result = await t.services.logs.list({
          includeAudit: true,
          limit: 1,
          before,
        });

        paged.push(...result.entries.map(entry => entry.type));

        if (!result.next) {
          break;
        }

        before = result.next;
      }

      assert.deepEqual(
        paged,
        all.entries.map(entry => entry.type)
      );

      const admin = await t.services.logs.list({
        includeAudit: true,
        categories: ['admin'],
        minLevel: LOG_LEVELS.warning,
      });
      assert.deepEqual(
        admin.entries.map(entry => entry.type),
        ['auth.login.failed']
      );

      const scoped = await t.services.logs.list({
        includeAudit: true,
        nodeId: t.nodeId,
      });
      assert.equal(
        scoped.entries.some(entry => entry.source === 'audit'),
        false
      );
    });

    it('records entries with their data made safe', async () => {
      await t.services.logs.record('daemon.log', {
        data: {
          level: 'error',
          msg: 'pull failed',
          error: 'https://bot:s3cret@git.example.com/repo?x=1',
          apiKey: 'sk-1',
        },
      });

      const [event] = t.eventsOf('daemon.log');

      assert.deepEqual(event?.data, {
        level: 'error',
        msg: 'pull failed',
        error: 'https://git.example.com/repo',
        apiKey: '[redacted]',
      });
      assert.equal(event?.level, LOG_LEVELS.error);
    });

    it('trims events beyond the newest kept, but not those holding state', async () => {
      await append('messaging.status', { status: 'connected' });

      for (let index = 0; index < 5; index++) {
        await append('job.queued');
      }

      const trimmed = await t.services.eventsLog.trim(3);
      const left = await t.store.all('SELECT type FROM events ORDER BY id');

      assert.equal(trimmed, 2);
      assert.deepEqual(
        left.map(row => row.type),
        ['messaging.status', 'job.queued', 'job.queued', 'job.queued']
      );
      const none = await t.services.eventsLog.trim(10);
      assert.equal(none, 0);
    });
  });
}
