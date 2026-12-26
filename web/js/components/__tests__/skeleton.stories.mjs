/// <reference types="vite/client" />

import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import shell from '../../../index.html?raw';
import { html } from '../../lib/html.mjs';
import { LogTable } from '../log-table.mjs';
import { PagingFooter, useOlderPages } from '../paging.mjs';
import {
  SkeletonCard,
  SkeletonRow,
  SkeletonText,
  LoadingStatus,
} from '../skeleton.mjs';

/** @import { VNode } from 'preact' */
/** @import { StoryObj } from '@storybook/preact-vite' */

export default {
  title: 'Components/Skeleton',
  component: SkeletonCard,
  subcomponents: { PagingFooter, SkeletonRow, SkeletonText, LoadingStatus },
};

export const Lines = {
  render: () => html`<div class="stack"><${SkeletonText} /></div>`,
};
export const Rows = { render: () => html`<${LogTable} rows=${[]} busy />` };
export const Cards = { args: { grid: 'grid node-grid' } };
export const Requests = {
  args: { shape: 'list', label: 'Loading requests', rows: 6 },
  /** @param {{canvasElement:HTMLElement}} context - Rendered placeholders */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const status = await canvas.findByRole('status');
    await expect(status).toHaveTextContent('Loading requests');
    await expect(canvasElement.querySelectorAll('.sk-item')).toHaveLength(6);
    await expect(canvasElement.querySelector('.card')).toBeNull();
    await expect(canvasElement.querySelector('.sk-card')).toHaveAttribute(
      'aria-busy',
      'true'
    );
  },
};
/** The fading copy of a placeholder keeps its classes, and takes no room. */
export const Outgoing = {
  render: () =>
    html`<${SkeletonCard} class="request-list sk-outgoing" />
      <${SkeletonCard} class="sk-outgoing" />`,
  /** @param {{canvasElement:HTMLElement}} context - Rendered copies */
  play: async ({ canvasElement }) => {
    const copies = canvasElement.querySelectorAll('.sk-outgoing');
    await expect(copies).toHaveLength(2);
    for (const copy of copies) {
      await expect(getComputedStyle(copy).position).toBe('fixed');
    }
  },
};
export const List = {
  render: () => html`<${SkeletonRow} label="Loading notifications" />`,
};
export const Statistics = {
  args: { grid: 'stats overview-stats', shape: 'stat', count: 7 },
};

/**
 * A page of placeholders says once that it loads, not once for each.
 */
export const SeveralAtOnce = {
  render: () =>
    html`<${SkeletonCard} label="Loading tunnel" />
      <${SkeletonRow} />
      <${SkeletonRow} />`,
  /** @param {{canvasElement:HTMLElement}} context - Rendered placeholders */
  play: async ({ canvasElement }) => {
    const statuses = await within(canvasElement).findAllByRole('status');
    await expect(statuses).toHaveLength(1);
    await expect(statuses[0]).toHaveTextContent('Loading tunnel');
  },
};

/**
 * A page that opens while another still loads says so itself.
 * @returns {VNode} Markup for the skeleton card.
 */
const NextPage = () => {
  const [page, setPage] = useState('queue');
  return html`<button type="button" onClick=${() => setPage('requests')}>
      Requests
    </button>
    <${SkeletonCard} key=${page} label=${`Loading ${page}`} />`;
};
export const PageAfterPage = {
  render: () => html`<${NextPage} />`,
  /** @param {{canvas:any}} context - Rendered placeholders */
  play: async ({ canvas }) => {
    await canvas.findByText('Loading queue');
    canvas.getByRole('button', { name: 'Requests' }).click();
    await canvas.findByText('Loading requests');
    await expect(canvas.getAllByRole('status')).toHaveLength(1);
  },
};
export const Settings = { args: { shape: 'form' } };
export const MergeQueue = { args: { shape: 'table' } };
export const ReducedMotion = {
  render: () => html`<div class="sk-static"><${SkeletonCard} /></div>`,
  /** @param {{canvasElement:HTMLElement}} context - Static preview */
  play: async ({ canvasElement }) => {
    const card = canvasElement.querySelector('.sk-card');
    await expect(card?.getAnimations({ subtree: true })).toHaveLength(0);
  },
};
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

/**
 * A short list whose sentinel is already in the viewport.
 * @returns {VNode} Markup for the paging footer.
 */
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

/** @type {StoryObj<typeof Example>} */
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
