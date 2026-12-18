import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LiveIndicator } from '../live-indicator.mjs';
import { Timeline } from '../timeline.mjs';
import { Tooltip } from '../tooltip.mjs';
import { Time } from '../ui.mjs';

/** @import { TimelineEntry } from '../../types.d.ts' */

/**
 * Components whose hooks need a renderer: the tree keeps them, with their
 * props. An entry's details measure its text in the browser; the stories test
 * them there.
 *
 * @param {Function} type - A function component
 * @returns {boolean} True when the test cannot call it
 */
const needsRenderer = type =>
  type === Time || type === Tooltip || type.name === 'EntryDetails';

/**
 * A rendered tree with its function components called, except those whose
 * hooks need a renderer.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any} The same tree, with elements only
 */
const expand = node => {
  if (Array.isArray(node)) {
    return node.map(expand);
  }

  if (!node || typeof node !== 'object') {
    return node;
  }

  if (typeof node.type === 'function' && !needsRenderer(node.type)) {
    return expand(node.type(node.props));
  }

  return {
    ...node,
    props: { ...node.props, children: expand(node.props?.children) },
  };
};

/**
 * Every element of a tree, depth first.
 *
 * @param {any} node - An expanded tree
 * @returns {any[]} The elements
 */
const elements = node => {
  if (Array.isArray(node)) {
    return node.flatMap(elements);
  }

  if (!node || typeof node !== 'object') {
    return [];
  }

  return [node, ...elements(node.props?.children)];
};

/**
 * The text of a tree as assistive tech reads it: in order, without what is
 * hidden from it.
 *
 * @param {any} node - An expanded tree
 * @returns {string} The text, pieces joined by spaces
 */
const text = node => {
  if (Array.isArray(node)) {
    return node.map(text).filter(Boolean).join(' ');
  }

  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }

  if (!node || typeof node !== 'object' || node.props?.['aria-hidden']) {
    return '';
  }

  return text(node.props?.children);
};

/** @type {TimelineEntry[]} */
const ENTRIES = [
  {
    key: 'job:j3:1',
    at: 3000,
    kind: 'finished',
    label: 'Job',
    text: 'smoke test job-3',
    href: '#/jobs/j3',
    steps: [
      { key: 1, at: 1000, kind: 'queued', label: 'queued' },
      { key: 2, at: 2000, kind: 'started', label: 'started' },
      { key: 3, at: 3000, kind: 'finished', label: 'finished' },
    ],
  },
  {
    key: 'event:4',
    at: 4000,
    kind: 'other',
    label: 'Alert',
    text: 'Disk low',
    fresh: true,
  },
];

describe('Timeline', () => {
  it('is a named list with one item per entry, in the order given', () => {
    const tree = expand(Timeline({ label: 'Latest events', entries: ENTRIES }));
    assert.equal(tree.type, 'ol');
    assert.equal(tree.props['aria-label'], 'Latest events');
    assert.equal(tree.props['aria-live'], undefined);
    const items = elements(tree).filter(element => element.type === 'li');
    const entries = items.filter(item =>
      item.props.class?.includes('timeline-entry')
    );
    assert.deepEqual(
      entries.map(item => item.props.class),
      ['timeline-entry tone-ok', 'timeline-entry tone-neutral fresh']
    );
  });

  it('shows the time of each entry as a Time, with its datetime and title', () => {
    const tree = expand(Timeline({ label: 'Events', entries: ENTRIES }));
    const times = elements(tree).filter(element => element.type === Time);
    assert.deepEqual(
      times.map(element => element.props.at),
      [3000, 4000]
    );
  });

  it('links an entry to what it is about, its full text as the title', () => {
    const tree = expand(Timeline({ label: 'Events', entries: ENTRIES }));
    const links = elements(tree).filter(element => element.type === 'a');
    assert.deepEqual(
      links.map(link => [link.props.href, link.props.title]),
      [['#/jobs/j3', 'smoke test job-3']]
    );
  });

  it("shows a folded entry's progression, with each step behind its details", () => {
    const tree = expand(Timeline({ label: 'Events', entries: ENTRIES }));
    const steps = elements(tree).find(element =>
      element.props?.class?.includes('timeline-steps')
    );
    assert.equal(text(steps), 'queued started finished');
    const details = elements(tree).filter(
      element => element.type?.name === 'EntryDetails'
    );
    assert.deepEqual(
      details.map(element => element.props.steps.length),
      [3, 0]
    );
  });

  it('marks icon-less kinds with a plain dot, hidden like every marker', () => {
    const tree = expand(Timeline({ label: 'Events', entries: ENTRIES }));
    const markers = elements(tree).filter(element =>
      element.props?.class?.startsWith('timeline-marker')
    );
    assert.deepEqual(
      markers.map(marker => [marker.props.class, marker.props['aria-hidden']]),
      [
        ['timeline-marker', 'true'],
        ['timeline-marker dot', 'true'],
      ]
    );
  });

  it('gives details to entries with text or a note, for what their lines cut off', () => {
    const tree = expand(
      Timeline({
        label: 'Events',
        entries: [
          { key: 1, at: 1, kind: 'failed', label: 'Job failed', note: 'x' },
          { key: 2, at: 2, kind: 'started', label: 'Started' },
        ],
      })
    );
    const details = elements(tree).filter(
      element => element.type?.name === 'EntryDetails'
    );
    assert.deepEqual(
      details.map(element => element.props.entry.key),
      [1]
    );
  });

  it('announces new entries politely when live', () => {
    const tree = /** @type {any} */ (
      Timeline({ label: 'Events', entries: ENTRIES, live: true })
    );
    assert.equal(tree.props['aria-live'], 'polite');
    assert.equal(tree.props['aria-relevant'], 'additions');
    assert.equal(tree.props.children.type, 'ol');
  });

  it('keeps its live region while empty, so the first entry is announced', () => {
    const tree = expand(Timeline({ label: 'Events', entries: [], live: true }));
    assert.equal(tree.props['aria-live'], 'polite');
    assert.equal(tree.props.children.props.class, 'empty');
  });

  it('shows its empty state without entries', () => {
    const tree = expand(Timeline({ label: 'Events', entries: [] }));
    assert.equal(tree.props.class, 'empty');
  });
});

describe('LiveIndicator', () => {
  it("says the state of the stream in the sidebar's words, not by its dot alone", () => {
    const said = ['open', 'connecting', 'offline'].map(state => {
      const tree = expand(LiveIndicator({ state: /** @type {any} */ (state) }));
      const [button] = [tree.props.children].flat();
      return [button.type, button.props.class, text(button)];
    });
    assert.deepEqual(said, [
      ['button', 'live-indicator open', 'Live'],
      ['button', 'live-indicator connecting', 'Reconnecting…'],
      ['button', 'live-indicator offline', 'Offline'],
    ]);
  });

  it('explains the state in a tooltip, which a tap and the keyboard reach', () => {
    const tree = expand(LiveIndicator({ state: 'offline' }));
    assert.equal(tree.type, Tooltip);
    assert.match(tree.props.content, /retries in a few seconds/);
  });
});
