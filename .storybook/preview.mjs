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

/** Compare overlapping controls so wrapping to another line is allowed.
 * @type {Preview['afterEach']} */
export const afterEach = ({ canvasElement }) => {
  const boundary =
    'dialog, [popover], [role="menu"], [role="tablist"], .md-options, .approval-heading, .tag-input, .search-input';
  for (const row of canvasElement.ownerDocument.querySelectorAll(
    '.control-row'
  )) {
    const controls = row.querySelectorAll(
      'button, .button, select, .badge, .chip, .bulk-chip'
    );
    const visible = [];
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      if (
        !rect.height ||
        control.closest(boundary) !== row.closest(boundary) ||
        !control.checkVisibility()
      ) {
        continue;
      }
      const font =
        control.ownerDocument.defaultView?.getComputedStyle(control).fontSize;
      for (const other of visible) {
        if (rect.bottom <= other.rect.top || rect.top >= other.rect.bottom) {
          continue;
        }
        if (
          Math.abs(rect.height - other.rect.height) > 0.5 ||
          font !== other.font ||
          Math.abs(
            rect.top + rect.height / 2 - other.rect.top - other.rect.height / 2
          ) > 0.5
        ) {
          throw new Error(
            `Uneven controls in ${row.className}: ${other.control.outerHTML.slice(0, 120)} (${other.rect.height}px, ${other.font}, y=${other.rect.top}) and ${control.outerHTML.slice(0, 120)} (${rect.height}px, ${font}, y=${rect.top})`
          );
        }
      }
      visible.push({ control, rect, font });
    }
  }
};
