import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderer } from '../../__tests__/nodes.mjs';
import { PriorityBadge } from '../job-priority.mjs';
import { LiveBadge } from '../live-badge.mjs';
import { LoginBadge } from '../providers.mjs';
import { placeTooltip, Tooltip } from '../tooltip.mjs';
import { ReasonBadge } from '../tunnel-status.mjs';
import { Badge } from '../ui.mjs';
import { UsageCost } from '../usage-cost.mjs';
import { IdentityChip } from '../user-link.mjs';

const VIEWPORT = { width: 1000, height: 800 };
const SIZE = { width: 200, height: 40 };

/**
 * A trigger's box in viewport coordinates.
 *
 * @param {number} left - Its left edge
 * @param {number} top - Its top edge
 * @returns
 * {{ left: number, top: number, width: number, right: number, bottom: number }}
 * The box, 40 by 20 pixels
 */
const box = (left, top) => ({
  left,
  top,
  width: 40,
  right: left + 40,
  bottom: top + 20,
});

describe('placeTooltip', () => {
  it('centres the tooltip above its trigger, a few pixels off', () => {
    assert.deepEqual(placeTooltip(box(400, 300), SIZE, VIEWPORT), {
      top: 254,
      left: 320,
    });
  });

  it('opens dropdowns below the trigger and flips above near the bottom', () => {
    assert.equal(
      placeTooltip(box(400, 300), SIZE, VIEWPORT, {
        preferBelow: true,
      })?.top,
      326
    );
    assert.equal(
      placeTooltip(box(400, 760), SIZE, VIEWPORT, {
        preferBelow: true,
      })?.top,
      714
    );
  });

  it('puts it below a trigger with no room above', () => {
    assert.deepEqual(placeTooltip(box(400, 20), SIZE, VIEWPORT), {
      top: 46,
      left: 320,
    });
  });

  it('takes the roomier side when it fits on neither, and stays in view', () => {
    const tall = { width: 200, height: 500 };
    assert.deepEqual(placeTooltip(box(400, 300), tall, VIEWPORT), {
      top: 292,
      left: 320,
    });
    assert.deepEqual(placeTooltip(box(400, 450), tall, VIEWPORT), {
      top: 8,
      left: 320,
    });
  });

  it('moves along to stay inside the left and right edges', () => {
    assert.equal(placeTooltip(box(0, 300), SIZE, VIEWPORT)?.left, 8);
    assert.equal(placeTooltip(box(960, 300), SIZE, VIEWPORT)?.left, 792);
  });

  it('keeps its top left corner in view when it is larger than the viewport', () => {
    const phone = { width: 300, height: 200 };
    assert.deepEqual(
      placeTooltip(box(100, 100), { width: 400, height: 300 }, phone),
      { top: 8, left: 8 }
    );
  });

  it('puts it nowhere once its trigger has scrolled out of view', () => {
    assert.equal(placeTooltip(box(400, -402), SIZE, VIEWPORT), null);
    assert.equal(placeTooltip(box(400, 800), SIZE, VIEWPORT), null);
    assert.equal(placeTooltip(box(-40, 300), SIZE, VIEWPORT), null);
    assert.equal(placeTooltip(box(1000, 300), SIZE, VIEWPORT), null);
  });

  it('still places it while part of its trigger is in view', () => {
    assert.deepEqual(placeTooltip(box(400, -10), SIZE, VIEWPORT), {
      top: 16,
      left: 320,
    });
  });
});

describe('Badge', () => {
  it('is plain text without a detail, out of the tab order', () => {
    const badge = /** @type {any} */ (Badge({ tone: 'ok', children: 'ok' }));
    assert.equal(badge.type, 'span');
    assert.equal(badge.props.class, 'badge ok');
    assert.equal(badge.props.tabindex, undefined);
  });

  it('with a detail, is a button described by a tooltip with it', () => {
    const badge = /** @type {any} */ (
      Badge({
        tone: 'warn',
        plain: true,
        detail: 'no account on a known host',
        children: 'warn',
      })
    );
    assert.equal(badge.type, Tooltip);
    assert.equal(badge.props.content, 'no account on a known host');
    const [button] = [badge.props.children].flat();
    assert.equal(button.type, 'button');
    assert.equal(button.props.type, 'button');
    assert.equal(button.props.class, 'badge warn plain');
    assert.equal(button.props.children, 'warn');
  });

  it('an empty detail leaves the badge plain text', () => {
    const badge = /** @type {any} */ (
      Badge({ tone: 'warn', detail: '', children: 'warn' })
    );
    assert.equal(badge.type, 'span');
  });
});

/**
 * @param {any} node - Expanded Preact tree
 * @returns {string} Text seen by a sighted reader
 */
const visible = node => {
  if (Array.isArray(node)) {
    return node.map(visible).join('');
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (
    !node?.props ||
    node.props['aria-hidden'] ||
    node.props.class === 'sr-only'
  ) {
    return '';
  }
  return visible(node.props.children);
};

it('tooltips add information without repeating their entire trigger', () => {
  const expand = renderer(type => type !== Tooltip);
  const examples = [
    IdentityChip({
      label: 'Claudio',
      person: { name: 'Claudio', id: 'pe_test', roles: ['owner'] },
      actor: 'passkey:Linux PC',
      via: 'web',
    }),
    IdentityChip({ label: 'Alex', actor: 'token:deploy', via: 'token' }),
    IdentityChip({ label: 'review-autopilot', at: 0 }),
    LiveBadge({ state: 'connecting' }),
    ReasonBadge({ reason: 'stopped' }),
    PriorityBadge({ priority: 2 }),
    UsageCost({
      totals: { records: 1, subscriptionRecords: 1, estimatedCostUsd: 5 },
    }),
    LoginBadge({
      provider: {
        enabled: false,
        detected: { authenticated: false },
        login: { needed: false },
      },
    }),
  ];
  for (const example of examples) {
    const tree = expand(example);
    assert.equal(tree.type, Tooltip);
    const label = visible(tree.props.children).trim();
    const description = visible(tree.props.content).trim();
    assert.ok(label && description);
    assert.ok(
      !description.includes(label),
      `${label} repeated in ${description}`
    );
  }
});

it('identity icons ignore sender labels and chat display names', () => {
  for (const { props, expected } of [
    {
      props: {
        actor: 'passkey:Alice via token:client',
        via: 'mcp',
        displayOnly: true,
      },
      expected: undefined,
    },
    { props: { actor: 'agent', via: 'telegram:room' }, expected: 'messaging' },
    { props: { actor: 'token:job fake', via: 'chat' }, expected: 'messaging' },
    { props: { actor: 'cli', displayOnly: true }, expected: undefined },
    { props: { actor: 'passkey:Alice', via: 'web' }, expected: 'key' },
    { props: { actor: 'token:job real' }, expected: 'robot' },
  ]) {
    const chip = /** @type {any} */ (
      IdentityChip({ ...props, label: props.actor })
    );
    const icon = chip.props.children.props.children.at(-1);
    assert.equal(icon?.props?.name, expected, props.actor);
  }
});

it('identity tooltips retain distinct credential and channel details', () => {
  for (const { props, expected } of [
    {
      props: { label: 'Alice', actor: 'passkey:Alice laptop' },
      expected: 'Passkey: Alice laptop',
    },
    {
      props: { label: 'Editor', actor: 'token:oauth:Editor (id1)' },
      expected: 'MCP client · Token: oauth:Editor (id1)',
    },
    {
      props: { label: 'Alice', actor: 'Alice via Telegram DM', via: 'chat' },
      expected: 'Sender: Alice via Telegram DM · via chat',
    },
    {
      props: { label: 'Telegram team', via: 'telegram:room' },
      expected: 'via Telegram',
    },
    { props: { label: 'Alice', actor: 'passkey:Alice' }, expected: '' },
    { props: { label: 'Telegram', via: 'telegram:room' }, expected: '' },
  ]) {
    const chip = /** @type {any} */ (IdentityChip(props));
    assert.equal(chip.props.content, expected, props.label);
  }
});
