/// <reference types="vite/client" />

import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import shell from '../../../index.html?raw';
import { html } from '../../lib/html.mjs';
import { LogTable } from '../log-table.mjs';
import { PagingFooter, useOlderPages } from '../paging.mjs';
import { Skeleton } from '../skeleton.mjs';

export default {
  title: 'Components/Skeleton',
  component: Skeleton,
  subcomponents: { PagingFooter },
};

export const Lines = {
  render: () => html`<div class="stack"><${Skeleton} /></div>`,
};
export const Rows = { render: () => html`<${LogTable} rows=${[]} busy />` };
export const Cards = { args: { grid: 'grid node-grid' } };
export const Boot = {
  render: () =>
    html`<div
      dangerouslySetInnerHTML=${{ __html: new DOMParser().parseFromString(shell, 'text/html').querySelector('.boot-shell')?.outerHTML }}
    />`,
};
export const End = {
  render: () => html`<${PagingFooter} paging=${{ next: null }} />`,
};
export const ErrorRow = {
  render: () => html`<${PagingFooter} paging=${{ failed: true }} />`,
};

/** A short list whose sentinel is already in the viewport. */
const Example = () => {
  const [filter, setFilter] = useState(false);
  const [attempts, setAttempts] = useState(0);
  const { items, paging } = useOlderPages(
    String(filter),
    { items: [], next: filter ? null : 'cursor' },
    async cursor => {
      setAttempts(n => n + 1);
      if (!attempts) {
        throw new Error('offline');
      }
      return { items: [{ id: cursor }], next: null };
    }
  );
  return html`<button type="button" onClick=${() => setFilter(true)}>
      Filter
    </button>
    <p>${attempts} attempts</p>
    ${items.map(row => html`<p>${row.id}</p>`)}
    <${PagingFooter} paging=${paging} />`;
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Example>} */
export const Paging = {
  render: () => html`<${Example} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const retry = await canvas.findByRole('button', { name: 'Retry' });
    await expect(canvas.getByText('1 attempts')).toBeVisible();
    await userEvent.click(retry);
    await canvas.findByText('Loaded 1 more');
    await expect(canvas.getByText('cursor')).toBeVisible();
    await expect(canvas.getByText('No older entries')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Filter' }));
    await expect(canvas.queryByText('cursor')).toBeNull();
    await expect(canvas.getByText('2 attempts')).toBeVisible();
  },
};
