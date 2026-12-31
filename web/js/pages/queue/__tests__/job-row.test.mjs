import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nodes, renderer, textPieces } from '../../../__tests__/nodes.mjs';
import { stubWindow } from '../../../__tests__/window.mjs';

// The router reads the location when it loads.
stubWindow('#/queue');
const { JobRow } = await import('../job-row.mjs');

const { JobModelButton } = await import('../../../components/model-picker.mjs');
const { shortModel } = await import('../../../components/agent-label.mjs');
const { ProjectLink } = await import('../../../components/project-link.mjs');
const project = {
  id: 'p_1',
  name: 'api',
  sourceKind: 'git',
  source: 'git@github.com:org/api.git',
};

const expand = renderer(type =>
  ['JobLine', 'JobTitle', 'PriorityBadge'].includes(type.name)
);

/**
 * A job of the queue view.
 *
 * @param {Record<string, unknown>} extra - What differs from the defaults
 * @returns {any} The job
 */
const job = extra => ({
  id: 'j_1',
  title: 'Move CI to Node 26',
  kind: 'task',
  state: 'queued',
  attempts: 0,
  maxAttempts: 1,
  priority: 0,
  provider: 'claude',
  model: null,
  createdAt: 1,
  ...extra,
});

/**
 * The cells of a rendered row.
 *
 * @param {any} row - The job
 * @returns {any[]} The `td` elements
 */
const cells = row =>
  [
    expand(
      JobRow({
        job: row,
        active: true,
        project,
        reload() {},
      })
    ).props.children,
  ]
    .flat()
    .filter(Boolean);

describe('queue job row', () => {
  it('names the branch of work that is not for the default one', () => {
    const own = { ...project, defaultBranch: 'main' };
    for (const [baseRef, shown] of /** @type {const} */ ([
      ['next', true],
      ['main', false],
      ['a'.repeat(40), false],
      [null, false],
    ])) {
      const row = expand(
        JobRow({
          job: job({ baseRef }),
          active: true,
          project: own,
          reload() {},
        })
      );
      const text = textPieces(row).join('');
      assert.equal(text.includes(`from ${baseRef}`), shown, String(baseRef));
    }
  });
  it('keeps long titles in a single non-wrapping cell', () => {
    const title = `Fix Fix round 2: Fix round 1: Keep 🐝 ${'testing '.repeat(20)}`;
    const cell = cells(job({ title })).find(item =>
      item.props.class?.includes('job-title')
    );
    assert.match(cell.props.class, /\bnowrap\b/);
    const value = nodes(cell).find(node => node.type?.name === 'TruncatedText');
    assert.equal(value?.props.original, title);
    assert.equal(value?.props.text, title.slice(title.indexOf('Keep')));
  });
  it('uses the same agent and project for reviews as for other jobs', () => {
    const review = job({
      kind: 'review',
      model: 'claude-opus-5',
      effort: 'high',
    });
    const row = nodes(cells(review));
    assert.equal(
      row.find(node => node.type === JobModelButton)?.props.job,
      review
    );
    assert.equal(
      row.find(node => node.type === ProjectLink)?.props.project,
      project
    );
  });

  it('uses catalogue names and abbreviates common model families', () => {
    assert.equal(shortModel('gpt-6.3-astra', 'GPT 6.3 Astra'), '6.3 Astra');
    assert.equal(shortModel('gpt-6.3-astra'), '6.3 Astra');
    assert.equal(shortModel('claude-opus-4-7'), 'Opus 4.7');
    assert.equal(shortModel('custom/release:8b', 'Studio Pro'), 'Studio Pro');
    assert.equal(shortModel('custom/release:8b'), 'custom/release:8b');
  });

  it('a job parked after its only attempt omits the attempt counter', () => {
    const text = textPieces(cells(job({ state: 'parked', attempts: 1 }))).join(
      ' '
    );
    assert.doesNotMatch(text, /1\/1/);
    assert.doesNotMatch(text, /attempt 2 of 1/);
  });

  it('a retried job shows the attempt it is on', () => {
    const text = textPieces(
      cells(job({ state: 'running', attempts: 1, maxAttempts: 3 }))
    ).join(' ');
    assert.match(text, /2\/3/);
  });

  it('offers one Run again icon alongside priority and cancel for a parked job', () => {
    const expandActions = renderer(type => type.name === 'JobActions');
    const actions = nodes(expandActions(cells(job({ state: 'parked' })).at(-1)))
      .filter(node => node.type?.name === 'RowAction')
      .map(({ props }) => [props.title, props.icon, Boolean(props.danger)]);
    assert.deepEqual(actions, [
      ['Run again', 'rerun', false],
      ['Priority', 'flag', false],
      ['Cancel job', 'cancel', true],
    ]);
  });

  it('keeps the created time on one line', () => {
    const time = cells(job({})).find(cell =>
      [cell.props.children].flat().some(child => child?.type?.name === 'Time')
    );
    assert.match(time?.props.class ?? '', /\bnowrap\b/);
  });

  it('has a checkbox to pick the job only when selection is offered', () => {
    /** @type {[string, boolean][]} */
    const picked = [];
    const row = job({ state: 'succeeded', finishedAt: 2 });
    const plain = cells(row);
    assert.equal(
      plain.some(cell => cell.props.class === 'select-cell'),
      false
    );
    const selectable = [
      expand(
        JobRow({
          job: row,
          active: false,
          project,
          reload() {},
          selected: true,
          onSelect: (id, on) => picked.push([id, on]),
        })
      ).props.children,
    ]
      .flat()
      .filter(Boolean);
    const cell = selectable.find(item => item.props.class === 'select-cell');
    const box = [cell?.props.children].flat().find(Boolean);
    assert.equal(box?.props.checked, true);
    box?.props.onClick({ currentTarget: { checked: false }, shiftKey: false });
    assert.deepEqual(picked, [['j_1', false]]);
  });

  it('shows the priority tier with the job title, including the default', () => {
    for (const [priority, tier] of [
      [900, 'P0'],
      [3, 'P1'],
      [0, 'P2'],
      [-2, 'P3'],
    ]) {
      const row = cells(job({ priority }));
      const title = row.find(item => item.props.class?.includes('job-title'));
      assert.match(textPieces(title).join(' '), new RegExp(`\\b${tier}\\b`));
      assert.equal(row.length, 7);
    }
  });

  it('labels the time using the current job state', () => {
    const row = cells(job({ state: 'running', startedAt: 123 }));
    const time = nodes(row).find(node => node.type?.name === 'Time');
    assert.equal(time?.props.at, 123);
    assert.equal(time?.props.event, 'Started');
  });
});
