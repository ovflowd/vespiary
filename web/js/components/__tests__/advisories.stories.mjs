import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  AdvisoryCheckFailed,
  AdvisoryRow,
  AdvisoryToggle,
} from '../advisories.mjs';
import { Card } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const GHSA = {
  id: 'GHSA-5xjx-9qx6-jcrv',
  aliases: ['CVE-2026-88968'],
  severity: 'high',
  score: null,
  cvss: 'CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:P/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
  summary:
    'Claude Code: TOCTOU Race in Edit Tool Allows File Writes Outside the Workspace',
  fixed: '2.1.251',
  url: 'https://osv.dev/vulnerability/GHSA-5xjx-9qx6-jcrv',
};

const UBUNTU = {
  id: 'UBUNTU-CVE-2018-1000021',
  aliases: ['CVE-2018-1000021'],
  severity: 'low',
  score: 5,
  cvss: 'CVSS:3.1/AV:N/AC:H/PR:N/UI:R/S:U/C:L/I:L/A:L',
  summary: 'GIT version 2.15.1 and earlier contains an Input Validation Error.',
  fixed: null,
  url: 'https://osv.dev/vulnerability/UBUNTU-CVE-2018-1000021',
};

/**
 * A component with these advisories.
 *
 * @param {any[]} advisories - Its advisories
 * @returns {any} The component
 */
const item = advisories => ({
  id: 'agent:claude',
  label: 'Claude Code',
  installed: '2.1.0',
  advisories,
});

/**
 * A component's row as the Updates page shows it: the toggle beside its
 * name, and its advisories in a row of their own across the table once
 * shown.
 *
 * @param {{ item: any, open?: boolean }} props - The component, and whether
 * its advisories start shown
 * @returns {import('../../types.d.ts').Markup} The table
 */
const Row = ({ item: component, open: initial = false }) => {
  const [open, setOpen] = useState(initial);

  return html`<${Card} title="build-1" flush=${true}>
    <div class="table-wrap updates-table">
      <table>
        <caption class="sr-only">
          Updates for build-1
        </caption>
        <thead>
          <tr>
            <th scope="col">Component</th>
            <th scope="col">Version</th>
            <th scope="col">How to update</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">
              ${component.label}
              <${AdvisoryToggle}
                item=${component}
                open=${open}
                controls="advisories-story"
                onToggle=${() => setOpen(!open)}
              />
            </th>
            <td class="version-cell">${component.installed}</td>
            <td></td>
          </tr>
          ${open ? html`<${AdvisoryRow} item=${component} id="advisories-story" columns=${3} />` : null}
        </tbody>
      </table>
    </div>
  <//>`;
};

/** @type {Meta<typeof Row>} */
export default {
  title: 'Data/SecurityAdvisories',
  component: Row,
  subcomponents: { AdvisoryToggle, AdvisoryRow, AdvisoryCheckFailed },
};

/**
 * One advisory a newer version fixes: the badge is in danger and its
 * tooltip says a newer version fixes it.
 *
 * @type {StoryObj<typeof Row>}
 */
export const Fixable = {
  args: { item: item([GHSA]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole('button', { name: '1 advisory' });

    await expect(toggle).toHaveClass('danger');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(
      canvas.getByText(
        '1 known advisory affects the installed version; a newer version fixes it.'
      )
    ).toBeVisible();
    const cell = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.advisory-row td')
    );
    await expect(cell).toHaveAttribute('colspan', '3');
  },
};

/**
 * Advisories with and without a fix, unfolded: each id links to its page in
 * a new tab, with its severity and what fixes it.
 *
 * @type {StoryObj<typeof Row>}
 */
export const Unfolded = {
  args: { item: item([GHSA, UBUNTU]), open: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const link = canvas.getByRole('link', { name: GHSA.id });

    await expect(link).toHaveAttribute('href', GHSA.url);
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(canvas.getByText('Fixed in 2.1.251')).toBeVisible();
    await expect(canvas.getByText('No fix yet')).toBeVisible();
    await expect(canvas.getByText('low 5')).toBeVisible();
  },
};

/**
 * Only advisories with no fix yet: the badge stays neutral, since no update
 * helps.
 *
 * @type {StoryObj<typeof Row>}
 */
export const NoFixYet = {
  args: { item: item([UBUNTU]) },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByRole('button', {
      name: '1 advisory',
    });

    await expect(badge).toHaveClass('neutral');
  },
};

/**
 * A link the daemon would not hand out is shown as text, never followed.
 *
 * @type {StoryObj<typeof Row>}
 */
export const UnsafeLink = {
  args: {
    item: item([{ ...GHSA, url: 'javascript:alert(1)' }]),
    open: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(canvas.getByText(GHSA.id)).toBeVisible();
  },
};

/**
 * Nothing at all for a component with no known advisories.
 *
 * @type {StoryObj<typeof Row>}
 */
export const None = {
  args: { item: item([]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(canvas.queryByRole('button')).toBeNull();
    await expect(canvas.queryByText(/advisor/)).toBeNull();
  },
};

/**
 * A lookup that failed says so, and the updates still show.
 *
 * @type {StoryObj<typeof AdvisoryCheckFailed>}
 */
export const CheckFailed = {
  render: () =>
    html`<${Card} title="build-1">
      <${AdvisoryCheckFailed} error="api.osv.dev: 503 Service Unavailable" />
    <//>`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText(/Couldn't check security advisories/)
    ).toBeVisible();
  },
};

/**
 * Several nodes' failures name their node, and a lookup that only missed
 * some details says just that.
 *
 * @type {StoryObj<typeof AdvisoryCheckFailed>}
 */
export const CheckFailedOnNodes = {
  render: () =>
    html`<${Card} title="Security">
      <${AdvisoryCheckFailed}
        name="build-1"
        error="api.osv.dev: 503 Service Unavailable"
      />
      <${AdvisoryCheckFailed}
        name="build-2"
        error="api.osv.dev: some advisory details could not be read"
      />
    <//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByText(/build-1 couldn't check security advisories/)
    ).toBeVisible();
    await expect(
      canvas.getByText(/build-2: some security advisory details/)
    ).toBeVisible();
    await expect(canvas.queryByText(/build-2 couldn't/)).toBeNull();
  },
};
