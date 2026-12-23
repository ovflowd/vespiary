import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeChanges } from '#sources/summary.mjs';
import { approvalHeading } from '#sources/write-back.mjs';

import {
  actorOf,
  approvalEffect,
  approvalPath,
  byDeadline,
  decidedWhere,
  decisionText,
  headline,
  kindLabel,
  kindsLabelled,
  stateLabel,
  summaryVoice,
  vespiaryWorded,
  viaLabel,
} from '../approvals.mjs';
import { SYSTEM_APPROVAL_KINDS } from '../constants.mjs';

const MINUTE = 60_000;

/**
 * An approval as the API returns it.
 *
 * @param {Record<string, any>} fields - What differs from a pending deploy
 * @returns {any} The approval
 */
const approval = fields => ({
  id: 'ap_1',
  ref: 'R2DN',
  kind: 'deploy',
  summary: 'Deploy **acme-web** `v4.18.0` to production',
  detail: {},
  requestedBy: 'token:orchestrator:east',
  jobId: null,
  state: 'pending',
  decidedBy: null,
  decidedVia: null,
  createdAt: 0,
  expiresAt: 10 * MINUTE,
  decidedAt: null,
  ...fields,
});

describe('approval kinds', () => {
  it("names Vespiary's own kinds in words and any other as asked", () => {
    assert.equal(kindLabel('source.write'), 'Write back files');
    assert.equal(kindLabel('queue.clear'), 'Clear the queue');
    assert.equal(kindLabel('deploy'), 'deploy');
    assert.equal(kindLabel('db_migration'), 'db_migration');
    assert.deepEqual(kindsLabelled('write BACK'), ['source.write']);
    assert.deepEqual(kindsLabelled('  '), []);
  });

  it("never puts a requester's kind into Vespiary's words", () => {
    const words = new Set(SYSTEM_APPROVAL_KINDS.map(kindLabel));
    for (const kind of [
      'write_back_files',
      'clear-the-queue',
      'Write back files',
      'Clear the queue',
    ]) {
      assert.equal(kindLabel(kind), kind);
      assert.equal(vespiaryWorded(kind), false, kind);
    }
    assert.equal(words.size, SYSTEM_APPROVAL_KINDS.length);
  });

  it("trusts a summary's wording only for the kinds only Vespiary files", () => {
    assert.equal(vespiaryWorded('source.write'), true);
    assert.equal(vespiaryWorded('mcp.confirm'), true);
    assert.equal(vespiaryWorded('deploy'), false);
  });

  it("says who wrote a summary, and when Vespiary's quotes the requester", () => {
    assert.equal(summaryVoice('source.write'), 'Vespiary’s description');
    assert.equal(summaryVoice('queue.clear'), 'Vespiary’s description');
    for (const kind of [
      'runner.job',
      'node.files.fetch',
      'node.files.put',
      'mcp.confirm',
    ]) {
      assert.equal(
        summaryVoice(kind),
        'Vespiary’s description, quoting the requester'
      );
    }
    assert.equal(summaryVoice('deploy'), 'In the requester’s words');
    assert.equal(summaryVoice('source.write '), 'In the requester’s words');
  });
});

describe('who asked and who decided', () => {
  it('reads orchestrators, agents, tokens, passkeys and people', () => {
    assert.deepEqual(actorOf('token:orchestrator'), {
      name: 'main',
      role: 'orchestrator',
    });
    assert.deepEqual(actorOf('token:orchestrator:east'), {
      name: 'east',
      role: 'orchestrator',
    });
    assert.deepEqual(actorOf('token:job j_1'), { name: 'j_1', role: 'agent' });
    assert.deepEqual(actorOf('token:alex-laptop'), {
      name: 'alex-laptop',
      role: 'token',
    });
    assert.deepEqual(actorOf('passkey:Demo laptop'), {
      name: 'Demo laptop',
      role: 'passkey',
    });
    assert.deepEqual(actorOf('token:oauth:Claude Desktop (oc_01demo)'), {
      name: 'Claude Desktop',
      role: 'MCP client',
    });
    assert.deepEqual(actorOf('token:oauth:My (old) client (oc_02demo)'), {
      name: 'My (old) client',
      role: 'MCP client',
    });
    assert.deepEqual(actorOf('vespiary'), { name: 'Vespiary', role: null });
    assert.deepEqual(actorOf('cli'), { name: 'the CLI', role: null });
    assert.deepEqual(actorOf('Robin'), { name: 'Robin', role: null });
    assert.deepEqual(actorOf(null), { name: 'nobody', role: null });
  });

  it('names where a decision came from', () => {
    assert.equal(viaLabel('web'), 'the dashboard');
    assert.equal(viaLabel('socket'), 'the CLI');
    assert.equal(viaLabel('mcp'), 'MCP');
    assert.equal(viaLabel('telegram:ch_1'), 'Telegram');
    assert.equal(viaLabel(null), null);
  });

  it('leaves out where only when it repeats who', () => {
    assert.equal(
      decidedWhere({ decidedBy: 'cli', decidedVia: 'socket' }),
      null
    );
    assert.equal(
      decidedWhere({ decidedBy: 'Robin', decidedVia: 'slack:ch_1' }),
      'Slack'
    );
  });

  it('reads a cancelled approval as withdrawn', () => {
    assert.equal(stateLabel('cancelled'), 'withdrawn');
    assert.equal(stateLabel('denied'), 'denied');
  });

  it('says how each decision ended', () => {
    assert.equal(
      decisionText(
        approval({
          state: 'approved',
          decidedBy: 'Robin',
          decidedVia: 'discord:ch_1',
        })
      ),
      'Approved by Robin via Discord'
    );
    assert.equal(
      decisionText(
        approval({
          state: 'denied',
          decidedBy: 'passkey:Demo laptop',
          decidedVia: 'web',
        })
      ),
      'Denied by Demo laptop via the dashboard'
    );
    assert.equal(
      decisionText(approval({ state: 'cancelled', decidedBy: 'cli' })),
      'Withdrawn by the CLI'
    );
    assert.equal(
      decisionText(
        approval({ state: 'approved', decidedBy: 'cli', decidedVia: 'socket' })
      ),
      'Approved by the CLI'
    );
    assert.equal(
      decisionText(
        approval({
          state: 'denied',
          decidedBy: 'token:oauth:Claude Desktop (oc_01demo)',
          decidedVia: 'mcp',
        })
      ),
      'Denied by Claude Desktop via MCP'
    );
    assert.equal(
      decisionText(approval({ state: 'expired' })),
      'Expired: nobody decided in time'
    );
  });
});

describe('approval summaries', () => {
  it('takes the first line as plain text', () => {
    assert.equal(
      headline('\nDeploy **acme-web** `v4.18.0` [notes](https://x.test)\nmore'),
      'Deploy acme-web v4.18.0 notes'
    );
  });

  it("reads a write back's heading as Vespiary words it", () => {
    const heading = approvalHeading(
      /** @type {any} */ ({ name: 'web-prod' }),
      {
        project: /** @type {any} */ ({ name: 'site', source: 'public' }),
        jobId: 'j_1',
        title: 'Update **pricing**',
      }
    );
    const { text } = describeChanges(
      { changes: [{ path: 'a.html', action: 'add' }], skipped: [] },
      1000
    );
    assert.equal(
      headline(`${heading}\n${text}`),
      'Write back to web-prod:public for project site (job j_1, Update **pricing**)'
    );
  });
});

describe('what approving does', () => {
  it('counts the files of a write back, deletes making it dangerous', () => {
    const write = approval({
      kind: 'source.write',
      detail: { remote: 'web-prod', files: 3 },
    });
    assert.deepEqual(approvalEffect(write), {
      text: 'Vespiary changes 3 files on web-prod.',
      tone: 'warn',
    });
    const changes = [
      { path: 'a', action: 'add' },
      { path: 'b', action: 'modify' },
      { path: 'c', action: 'delete' },
    ];
    assert.deepEqual(approvalEffect(write, { write: { changes } }), {
      text: 'Vespiary writes 2 files to web-prod and deletes 1 file there.',
      tone: 'danger',
    });
    assert.equal(
      approvalEffect(write, { write: { changes: changes.slice(0, 1) } }).tone,
      'warn'
    );
  });

  it('clears what matches then, counting what matched when asked', () => {
    const clear = approval({
      kind: 'queue.clear',
      detail: { project: 'web', state: 'queued', count: 7 },
    });
    assert.deepEqual(approvalEffect(clear), {
      text: 'Vespiary cancels every queued job of web (7 when asked).',
      tone: 'danger',
    });
    assert.equal(
      approvalEffect(approval({ kind: 'queue.clear', detail: {} })).text,
      'Vespiary cancels every queued job of every project.'
    );
  });

  it("names the node of a file fetch or drop, and an MCP call's tool", () => {
    assert.equal(
      approvalEffect(
        approval({
          kind: 'node.files.fetch',
          detail: { root: 'logs', path: 'app.log' },
        }),
        { nodeName: 'node-3' }
      ).text,
      'Vespiary copies logs:app.log from node-3 to the primary.'
    );
    assert.equal(
      approvalEffect(
        approval({
          kind: 'node.files.put',
          detail: { root: 'inbox', name: 'a.pdf' },
        })
      ).text,
      'Vespiary drops a.pdf into the node:inbox as a new file.'
    );
    assert.deepEqual(
      approvalEffect(
        approval({ kind: 'mcp.confirm', detail: { tool: 'queue_clear' } })
      ).tone,
      'danger'
    );
    assert.equal(approvalEffect(approval({ kind: 'runner.job' })).tone, 'warn');
  });

  it('names the packages a system upgrade covers, and its node', () => {
    const upgrade = approval({
      kind: 'updates.system',
      detail: {
        node: 'n_1',
        packages: [
          { name: 'git', installed: '1', candidate: '2' },
          { name: 'tmux', installed: '3.3a-3', candidate: '3.3a-4' },
          { name: 'ca-certificates', installed: 'a', candidate: 'b' },
        ],
      },
    });
    assert.deepEqual(approvalEffect(upgrade, { nodeName: 'build-1' }), {
      text: 'Vespiary drains build-1, and once no job runs there its root helper upgrades git, tmux and ca-certificates with apt.',
      tone: 'warn',
    });
    assert.equal(kindLabel('updates.system'), 'Upgrade system packages');
    assert.equal(
      approvalEffect(approval({ kind: 'updates.system', detail: {} })).text,
      'Vespiary drains the node, and once no job runs there its root helper upgrades its packages with apt.'
    );
  });

  it('says Vespiary cannot check what a kind of its own does not cover', () => {
    const effect = approvalEffect(approval({}));
    assert.equal(effect.tone, 'info');
    assert.match(effect.text, /^Says yes to east, which goes ahead/);
    assert.match(effect.text, /judge it by the summary\.$/);
    assert.match(
      approvalEffect(approval({ detail: { command: 'make deploy' } })).text,
      /read the whole command under Details\.$/
    );
    assert.match(
      approvalEffect(approval({ detail: {}, omitted: ['command'] })).text,
      /read the whole command under Details\.$/,
      'a list leaves a long command out'
    );
  });
});

describe('approval lists', () => {
  it('puts the one that expires first first', () => {
    const list = [
      approval({ ref: 'B', expiresAt: 3 }),
      approval({ ref: 'A', expiresAt: 1 }),
      approval({ ref: 'C', expiresAt: 2 }),
    ];
    assert.deepEqual(
      byDeadline(list).map(item => item.ref),
      ['A', 'C', 'B']
    );
    assert.equal(list[0]?.ref, 'B', 'the list itself is left as it was');
  });

  it('links one approval on its own', () => {
    assert.equal(approvalPath('K7 QF'), '/approvals?ref=K7%20QF');
  });
});
