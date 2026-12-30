import { withThemeByDataAttribute } from '@storybook/addon-themes';
import { configure } from 'storybook/test';

import {
  clearRequestDrafts,
  setRequestDraftOwner,
} from '../web/js/lib/request-drafts.mjs';
import { authState } from '../web/js/lib/session.mjs';

/** @import { Preview } from '@storybook/preact-vite' */
/** @import { AuthState, Rights } from '../web/js/types.d.ts' */

/** An owner's rights: everything, as the dashboard shows it to its owner. */
const OWNER = /** @type {Rights} */ ({
  admin: true,
  actions: ['ask', 'request', 'approve', 'queue'],
  projects: null,
});

/**
 * The toolbar's theme switch sets `data-theme` on the root element, as the
 * dashboard's own switch does.
 *
 * @type {Preview['decorators']}
 */
export const decorators = [
  withThemeByDataAttribute({
    themes: { light: 'light', dark: 'dark' },
    defaultTheme: 'light',
    attributeName: 'data-theme',
  }),
];

/**
 * Every story is an accessibility test too: an axe violation fails it, in
 * Storybook's panel and in `node --run test:storybook`. The toolbar's
 * viewports are nodejs.org's two sizes, a phone and a small desktop: one below
 * all of the dashboard's narrow-screen breakpoints, one above them. The story
 * tests run at both.
 *
 * @type {Preview['parameters']}
 */
export const parameters = {
  a11y: { test: 'error' },
  layout: 'padded',
  viewport: {
    options: {
      compact: {
        name: 'Compact (360 × 800)',
        styles: { width: '360px', height: '800px' },
        type: 'mobile',
      },
      small: {
        name: 'Small (414 × 896)',
        styles: { width: '414px', height: '896px' },
        type: 'mobile',
      },
      large: {
        name: 'Large (1024 × 768)',
        styles: { width: '1024px', height: '768px' },
        type: 'desktop',
      },
    },
  },
};

/**
 * Stories render as the owner signed in, as the dashboard most often is, so a
 * component that hides or disables what a person may not do shows it all. A
 * story about someone with fewer rights sets `parameters.rights`.
 *
 * @type {Preview['beforeEach']}
 */
export const beforeEach = story => {
  configure({ asyncUtilTimeout: 10000 });
  // Tooltips open on focus only while the keyboard moves it: a press in the
  // story before must not decide that for this one.
  globalThis.document.body.dispatchEvent(
    new globalThis.KeyboardEvent('keydown', { key: 'Tab', bubbles: true })
  );
  const previous = authState.value;

  authState.value = /** @type {AuthState} */ ({
    setup: { completed: true, codeActive: false },
    authenticated: true,
    user: {
      actor: 'passkey:story',
      via: 'web',
      role: 'admin',
      credentialId: null,
      person: { id: 'person_story', name: 'Claudio' },
      rights: story.parameters.rights ?? OWNER,
    },
    session: null,
    instance: { name: 'hive', rpName: 'Vespiary' },
  });

  setRequestDraftOwner('person_story');
  return () => {
    clearRequestDrafts();
    authState.value = previous;
  };
};

const compound =
  'dialog, [popover], [role="menu"], [role="tablist"], .policy-segments, .request-wait, .md-options, .approval-heading, .tag-input, .search-input';

/**
 * Visible controls that a row lays out itself.
 * @param {Element} row - Control row
 * @returns {{ control: Element, rect: DOMRect, font: string | undefined, badge:
 * boolean }[]} The controls
 */
const controlsOf = row =>
  [
    ...row.querySelectorAll(
      'button, .button, select, .badge, .chip, .bulk-chip'
    ),
  ]
    .filter(
      control =>
        control.getBoundingClientRect().height &&
        control.closest(compound) === row.closest(compound) &&
        control.checkVisibility()
    )
    .map(control => ({
      control,
      rect: control.getBoundingClientRect(),
      font: control.ownerDocument.defaultView?.getComputedStyle(control)
        .fontSize,
      badge: control.matches('.badge, .live-indicator'),
    }));

/** @typedef {ReturnType<typeof controlsOf>[number]} Control */

/**
 * Badges sit beside controls and keep the size of text.
 * @param {Control} a - One control
 * @param {Control} b - Another in the same row
 * @returns {boolean} Whether they are uneven
 */
const uneven = (a, b) => {
  const text = a.badge || b.badge;
  const offset =
    a.rect.top + a.rect.height / 2 - b.rect.top - b.rect.height / 2;
  return (
    Math.abs(offset) > (text ? 2 : 0.5) ||
    (!text &&
      (Math.abs(a.rect.height - b.rect.height) > 0.5 || a.font !== b.font))
  );
};

/**
 * Writes a control's markup, size and place on one line.
 *
 * @param {Control} item - Control to name in an error
 * @returns {string} The description
 */
const describe = ({ control, rect, font }) =>
  `${control.outerHTML.slice(0, 120)} (${rect.height}px, ${font}, y=${rect.top})`;

/** Compare overlapping controls so wrapping to another line is allowed.
 * @type {Preview['afterEach']} */
export const afterEach = ({ canvasElement }) => {
  for (const row of canvasElement.ownerDocument.querySelectorAll(
    '.control-row'
  )) {
    const controls = controlsOf(row);
    for (const [index, item] of controls.entries()) {
      if (item.badge && item.rect.height > 28) {
        throw new Error(
          `Stretched badge in ${row.className}: ${describe(item)}`
        );
      }
      const other = controls
        .slice(0, index)
        .find(
          before =>
            item.rect.bottom > before.rect.top &&
            item.rect.top < before.rect.bottom &&
            uneven(item, before)
        );
      if (other) {
        throw new Error(
          `Uneven controls in ${row.className}: ${describe(other)} and ${describe(item)}`
        );
      }
    }
  }
};
