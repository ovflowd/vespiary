import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { Badge } from '../ui/badge.mjs';
import { DataTable } from '../ui/data-table.mjs';
import { StateBadge } from '../ui/state-badge.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const TONES = ['neutral', 'info', 'ok', 'warn', 'danger'];

const STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'parked',
  'needs_login',
  'connected',
  'error',
  null,
];

/** @type {Meta<typeof Badge>} */
export default {
  title: 'Data/Badge',
  component: Badge,
  subcomponents: { StateBadge },
  args: { tone: 'neutral', children: 'disabled' },
};

/** @type {StoryObj<typeof Badge>} */
export const Default = {};

/** @type {StoryObj<typeof Badge>} */
export const Tones = {
  render: () =>
    html`<div class="row">
      ${TONES.map(tone => html`<${Badge} tone=${tone}>${tone}<//>`)}
    </div>`,
};

/** @type {StoryObj<typeof Badge>} */
export const Plain = {
  render: () =>
    html`<div class="row">
      ${TONES.map(tone => html`<${Badge} tone=${tone} plain=${true}>${tone}<//>`)}
    </div>`,
};

/**
 * A badge with an icon in the dot's place, as an integration's status shows,
 * so the state reads without its colour.
 *
 * @type {StoryObj<typeof Badge>}
 */
export const WithIcon = {
  render: () =>
    html`<div class="row">
      <${Badge} tone="ok" icon="check">Connected<//>
      <${Badge} tone="danger" icon="alert">Error<//>
      <${Badge} tone="info" icon="qr">Needs pairing<//>
      <${Badge} tone="info" icon="wrench">Needs setup<//>
      <${Badge} tone="warn" icon="clock" detail="never tested">Not tested<//>
    </div>`,
};

/** @type {StoryObj<typeof Badge>} */
export const MixedRow = {
  render: () =>
    html`<div class="row control-row" data-size="small">
      <${Badge} tone="ok">Passed<//>
      <a href="#checks"><${Badge} plain=${true}>Details<//></a>
      <${Badge} tone="warn" icon="clock">Waiting<//>
      <button type="button" class="badge info iconic">
        <${Icon} name="clock" />Review
      </button>
      <button type="button">Refresh</button>
    </div>`,
  play: async ({ canvasElement }) => {
    const badges = [...canvasElement.querySelectorAll('.badge')];
    const first = badges[0];
    const metrics = getComputedStyle(first);
    const box = first.getBoundingClientRect();
    const label = document.createRange();
    label.selectNode(/** @type {Text} */ (first.lastChild));
    const labelOffset = label.getBoundingClientRect().top - box.top;
    for (const badge of badges.slice(1)) {
      const style = getComputedStyle(badge);
      const rect = badge.getBoundingClientRect();
      label.selectNode(/** @type {Text} */ (badge.lastChild));
      await expect(rect.height).toBe(box.height);
      await expect(label.getBoundingClientRect().top - rect.top).toBe(
        labelOffset
      );
      await expect(style.padding).toBe(metrics.padding);
      await expect(style.borderRadius).toBe(metrics.borderRadius);
    }
    const [icon, buttonIcon] = canvasElement.querySelectorAll('.badge svg');
    await expect(buttonIcon.getBoundingClientRect().height).toBe(
      icon.getBoundingClientRect().height
    );
  },
};

/** @type {StoryObj<typeof Badge>} */
export const BaselineRow = {
  render: () =>
    html`<div class="row" style="align-items: baseline">
      <${Badge} tone="ok">Passed<//>
      <a href="#checks"><${Badge} plain=${true}>Details<//></a>
      <${Badge} tone="warn" icon="clock">Waiting<//>
      <a class="badge info" href="#review">Review</a>
    </div>`,
  play: async ({ canvasElement }) => {
    const [first, ...rest] = canvasElement.querySelectorAll('.badge');
    const { top } = first.getBoundingClientRect();
    for (const badge of rest) {
      await expect(badge.getBoundingClientRect().top).toBe(top);
    }
  },
};

/** @type {StoryObj<typeof Badge>} */
export const AdjacentBadgeLinks = {
  tags: ['touch'],
  render: () =>
    html`<div>
      ${['row', 'control-row'].map(
        row =>
          html`<div
            class=${row === 'row' ? row : 'job-header-actions control-row'}
            data-size="small"
          >
            <${StateBadge} state="succeeded" />
            <a href="#merge"><${Badge} tone="danger">Merge failed<//></a>
            <a href="#ci"><${Badge} tone="ok">CI passing<//></a>
          </div>`
      )}
    </div>`,
  play: async ({ canvasElement, step }) => {
    for (const row of ['row', 'control-row']) {
      await step(row, async () => {
        const badges = [...canvasElement.querySelectorAll(`.${row} .badge`)];
        const top = badges[0].getBoundingClientRect().top;
        const touch = matchMedia('(pointer: coarse)').matches;
        for (const badge of badges) {
          const { top: y, right, left, height } = badge.getBoundingClientRect();
          const middle = y + height / 2;
          const link = badge.closest('a');
          await expect(y, badge.textContent ?? '').toBe(top);
          await expect(
            document.elementFromPoint(right - 1, middle)?.closest('a') ?? null,
            badge.textContent ?? ''
          ).toBe(link);
          if (touch && link) {
            await expect(document.elementFromPoint(left - 4, middle)).toBe(
              link
            );
          }
          if (touch && !link) {
            await expect(
              document.elementFromPoint(right + 12, middle)?.closest('a') ??
                null
            ).toBeNull();
          }
        }
      });
    }
  },
};

/** A child review's header links to its loop with a badge that is the link.
 * @type {StoryObj<typeof Badge>} */
export const BareBadgeLink = {
  tags: ['touch'],
  render: () =>
    html`<div class="job-header-actions control-row" data-size="small">
      <${StateBadge} state="succeeded" />
      <a class="badge info" href="#loop">Round 2/3</a>
    </div>`,
  play: async ({ canvasElement }) => {
    const [state, link] = canvasElement.querySelectorAll('.badge');
    const { top, right, height } = state.getBoundingClientRect();
    const middle = top + height / 2;
    await expect(link.getBoundingClientRect().top).toBe(top);
    if (matchMedia('(pointer: coarse)').matches) {
      await expect(
        document.elementFromPoint(right + 12, middle)?.closest('a') ?? null
      ).toBeNull();
      const { left } = link.getBoundingClientRect();
      await expect(document.elementFromPoint(left - 4, middle)).toBe(link);
    }
  },
};

/** @type {StoryObj<typeof Badge>} */
export const States = {
  render: () =>
    html`<div class="row">
      ${STATES.map(state => html`<${StateBadge} state=${state} />`)}
    </div>`,
};

/** @type {StoryObj<typeof Badge>} */
export const WithDetail = {
  render: () =>
    html`<div class="row">
      <${Badge}
        tone="warn"
        detail="no account on a known host to check the key against (set the profile account)"
        >warn<//
      >
      <${Badge} tone="danger" detail="the token has expired">fail<//>
      <${Badge} tone="warn" plain=${true} detail="Branch not pushed: GH013"
        >Not pushed<//
      >
      <${Badge} detail="Silent, and runs nothing that needs it up">asleep<//>
      <${Badge} tone="ok">ok<//>
    </div>`,
};

const PROFILES = [
  {
    name: 'bot',
    email: 'bot@example.com',
    status: 'warn',
    detail:
      'no account on a known host to check the key against (set the profile account)',
  },
  {
    name: 'release',
    email: 'release@example.com',
    status: 'ok',
    detail:
      'key registered on github.com; release@example.com must be a verified email there',
  },
];

/**
 * A row of a profiles table, its check's detail in the badge's tooltip.
 *
 * @param {(typeof PROFILES)[number]} profile - The profile
 * @returns {any} The row
 */
const ProfileRow = profile =>
  html`<tr>
    <th scope="row">${profile.name}</th>
    <td>${profile.email}</td>
    <td>
      <${Badge}
        tone=${profile.status === 'ok' ? 'ok' : 'warn'}
        detail=${profile.detail}
        >${profile.status}<//
      >
    </td>
  </tr>`;

/** @type {StoryObj<typeof Badge>} */
export const DetailInATable = {
  render: () =>
    html`<${DataTable}
      caption="Git profiles"
      columns=${['Profile', 'Commits as', 'Last check']}
      >${PROFILES.map(ProfileRow)}<//
    >`,
  play: async ({ canvasElement }) => {
    const row = /** @type {HTMLElement} */ (
      canvasElement.querySelector('tbody tr')
    );
    const height = row.getBoundingClientRect().height;
    const badge = /** @type {HTMLElement} */ (row.querySelector('.badge'));
    // Text, not a button. Only one that reports a problem is a Tab stop.
    await expect(badge.tagName).toBe('SPAN');
    await userEvent.tab();
    await expect(badge).toHaveFocus();
    const reason = await within(row).findByRole('tooltip');
    await expect(reason).toBeVisible();
    await userEvent.tab();
    await expect(
      canvasElement.querySelectorAll('.badge[tabindex="0"]')
    ).toHaveLength(1);
    await expect(badge).toHaveTextContent(PROFILES[0]?.detail ?? '');
    await userEvent.hover(badge);
    const tip = await within(row).findByRole('tooltip');
    await expect(tip).toHaveTextContent(PROFILES[0]?.detail ?? '');
    await expect(row.getBoundingClientRect().height).toBe(height);
  },
};

/** @type {StoryObj<typeof Badge>} */
export const Running = {
  render: () =>
    html`<${StateBadge} state="running" startedAt=${Date.now() - 12_000} />`,
  play: async ({ canvas }) => {
    const badge = canvas.getByText('Running', { selector: '.badge' });
    await userEvent.tab();
    await expect(badge).toHaveFocus();
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    await expect(getComputedStyle(badge, '::before').animationName).toBe(
      reduced ? 'none' : 'running-dot'
    );
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/Running for \d+s Started /);
    const first = tip.textContent;
    await waitFor(() => expect(tip.textContent).not.toBe(first), {
      timeout: 2500,
    });
    await userEvent.keyboard('{Escape}');
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await userEvent.hover(badge);
    const hovered = await canvas.findByRole('tooltip');
    await expect(hovered).toBeVisible();
  },
};
