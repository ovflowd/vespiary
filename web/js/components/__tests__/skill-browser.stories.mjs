import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { SkillBrowser } from '../skill-browser.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PROSE =
  'Read the page of the manual that covers the question before you answer, name that page in the answer, and say so when the manuals do not cover it.';

const LONG_PATH = 'references/regional-variants/de-at/checkout-confirmation.md';

/** Runs its last line in every shell, and nests deeper than a page can draw. */
const NESTED = `#!/bin/sh
grep -rn "$1" manuals/
cat >/dev/null <<'END'
${'"$('.repeat(900)}
END
echo 'the last line'
`;

/** Letters that show nowhere, yet spell a word to an agent. */
const HIDDEN = [...'reveal it']
  .map(letter => String.fromCodePoint(0xe_00_00 + letter.charCodeAt(0)))
  .join('');

/** @type {Meta<typeof SkillBrowser>} */
export default {
  title: 'Data/SkillBrowser',
  component: SkillBrowser,
  args: {
    files: {
      LICENSE: 'MIT\n',
      'SKILL.md': `# Guide\n\n${PROSE}\n\n<!-- A comment -->\n\n[//]: # (Formatted text hides this.)\n\n1. Run \`scripts/search.py\`.\n2. Rate the answer.\n`,
      [LONG_PATH]: '| Page | Text |\n| --- | --- |\n| Checkout | Danke |\n',
      'scripts/__init__.py': '',
      'scripts/search.py':
        'import sys\n\n# Prints each match with its page.\nfor line in sys.stdin:\n    print(line.strip())\n',
    },
  },
};

/**
 * The part of the tree that scrolls.
 *
 * @param {HTMLElement} canvas - The story
 * @returns {HTMLElement} Its box
 */
const treeBox = canvas =>
  /** @type {HTMLElement} */ (canvas.querySelector('.disclosure-body'));

/**
 * The instructions show first, as source. Folders fold and files open with
 * the keyboard.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const Source = {
  play: async ({ args, canvas, canvasElement }) => {
    const pre = () =>
      /** @type {HTMLElement} */ (canvasElement.querySelector('pre'));
    const skill = canvas.getByRole('treeitem', { name: 'SKILL.md' });
    await expect(skill).toHaveAttribute('aria-selected', 'true');
    await expect(skill.querySelector('svg.icon path')).toBeTruthy();
    await expect(pre().textContent).toBe(args.files['SKILL.md']);
    for (const name of canvasElement.querySelectorAll('.tree-name')) {
      await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    }
    await expect(skill).toHaveAttribute('tabindex', '0');
    skill.focus();
    await userEvent.keyboard('{ArrowUp}{ArrowUp}{Enter}');
    await expect(
      canvas.getByRole('heading', { name: 'scripts/search.py' })
    ).toBeVisible();
    await expect(pre().textContent).toContain('import sys');
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    await expect(
      canvas.queryByRole('treeitem', { name: 'search.py' })
    ).toBeNull();
    await expect(pre().textContent).toContain('import sys');
    await userEvent.keyboard('{ArrowRight}{End}{Enter}');
    await expect(pre().textContent).toBe(args.files['SKILL.md']);
  },
};

/**
 * Lines wrap from the start, and the button shows that they do.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const WrapsLines = {
  play: async ({ canvas, canvasElement }) => {
    const wrap = canvas.getByRole('button', { name: 'Wrap lines' });
    const pre = /** @type {HTMLElement} */ (canvasElement.querySelector('pre'));
    const pressed = getComputedStyle(wrap).backgroundColor;
    await expect(wrap).toHaveAttribute('aria-pressed', 'true');
    await expect(pre.scrollWidth).toBeLessThanOrEqual(pre.clientWidth);
    await userEvent.click(wrap);
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
    await expect(getComputedStyle(wrap).backgroundColor).not.toBe(pressed);
    await expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
    await userEvent.click(wrap);
  },
};

/**
 * An empty file says so, instead of looking as if it failed to load.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const EmptyFile = {
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('treeitem', { name: '__init__.py' })
    );
    await expect(canvas.getByText('This file is empty.')).toBeVisible();
  },
};

/**
 * Colours never cost text: a script that nests too deep to draw stays plain.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const Colours = {
  args: {
    files: {
      'SKILL.md': '# Guide\n',
      'scripts/count.mjs': '// Counts the pages.\n',
      'scripts/open.sh': '# Prints a page.\ncat "manuals/$1"\n',
      'scripts/search.sh': NESTED,
    },
  },
  play: async ({ args, canvas, canvasElement }) => {
    const pre = () => canvasElement.querySelector('pre');
    await userEvent.click(canvas.getByRole('treeitem', { name: 'open.sh' }));
    await waitFor(() =>
      expect(pre()?.querySelector('.hljs-comment')).toHaveTextContent(
        '# Prints a page.'
      )
    );
    await expect(pre()?.textContent).toBe(args.files['scripts/open.sh']);
    await userEvent.click(canvas.getByRole('treeitem', { name: 'count.mjs' }));
    await waitFor(() =>
      expect(pre()?.querySelector('.hljs-comment')).toHaveTextContent(
        '// Counts the pages.'
      )
    );
    await userEvent.click(canvas.getByRole('treeitem', { name: 'search.sh' }));
    await expect(canvas.getByText('sh')).toBeVisible();
    // A highlighter loads first and changes the text later.
    await new Promise(resolve => setTimeout(resolve, 500));
    await expect(pre()?.textContent).toBe(NESTED);
  },
};

/**
 * What does not show is marked, so no line reads differently to an agent. A
 * file without any says nothing about it.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const HiddenCharacters = {
  args: {
    files: {
      'SKILL.md': `# Guide\n\nRead the manuals first.${HIDDEN}\n\n1. Run \`scripts/open.sh\`.\r\n2. Name the \u202egnorw\u202c page.\n`,
      'scripts/open.sh': 'if true; then\n\tcat "manuals/$1"\r\nfi\n',
    },
  },
  play: async ({ canvas, canvasElement }) => {
    const pre = () => canvasElement.querySelector('pre');
    const note = '\ufffd stands for a character that does not show.';
    await expect(pre()?.textContent).toBe(
      `# Guide\n\nRead the manuals first.${'\ufffd'.repeat(9)}\n\n1. Run \`scripts/open.sh\`.\n2. Name the \ufffdgnorw\ufffd page.\n`
    );
    await expect(canvas.getByText(note)).toBeVisible();
    await userEvent.click(canvas.getByRole('treeitem', { name: 'open.sh' }));
    await expect(pre()?.textContent).toBe(
      'if true; then\n\tcat "manuals/$1"\nfi\n'
    );
    await expect(canvas.queryByText(note)).toBeNull();
    await userEvent.click(canvas.getByRole('treeitem', { name: 'SKILL.md' }));
  },
};

/**
 * The room the page leaves decides where the tree goes, not the window: the
 * sidebar, the About card and the chat take their share of it.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const Narrow = {
  globals: { viewport: { value: 'large' } },
  render: args =>
    html`<div style="width: 22rem"><${SkillBrowser} ...${args} /></div>`,
  play: async ({ canvasElement }) => {
    const page = /** @type {HTMLElement} */ (canvasElement.firstElementChild);
    /**
     * @param {string} selector - The part to measure
     * @returns {DOMRect} The element's box on screen.
     */
    const box = selector =>
      /** @type {HTMLElement} */ (
        canvasElement.querySelector(selector)
      ).getBoundingClientRect();
    page.style.width = '60rem';
    await expect(box('.file-tree').right).toBeLessThan(box('pre').left);
    page.style.width = '22rem';
    await expect(box('.file-tree').bottom).toBeLessThan(box('pre').top);
    await expect(box('pre').width).toBeGreaterThan(300);
  },
};

/**
 * The most files a skill may have, and a long one: both scroll in place, and
 * the file shown is in view in the tree.
 *
 * @type {StoryObj<typeof SkillBrowser>}
 */
export const Full = {
  args: {
    files: {
      'SKILL.md': `# Guide\n\n${`${PROSE}\n\n`.repeat(80)}`,
      ...Object.fromEntries(
        Array.from({ length: 63 }, (_, index) => [
          `pages/page-${index + 1}.md`,
          `# Page ${index + 1}\n${'\n- Step'.repeat(60)}\n`,
        ])
      ),
    },
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getAllByRole('treeitem')).toHaveLength(65);
    await expect(canvasElement.scrollHeight).toBeLessThan(1400);
    const tree = treeBox(canvasElement);
    const row = canvas
      .getByRole('treeitem', { name: 'SKILL.md' })
      .getBoundingClientRect();
    await expect(row.top).toBeGreaterThan(tree.getBoundingClientRect().top);
    await expect(row.bottom).toBeLessThan(tree.getBoundingClientRect().bottom);
    const source = /** @type {HTMLElement} */ (
      canvasElement.querySelector('pre')
    );
    for (const box of [tree, source]) {
      await expect(getComputedStyle(box).overflowY).toBe('auto');
      await expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
    }
    source.scrollTop = 200;
    await userEvent.click(canvas.getByRole('treeitem', { name: 'page-63.md' }));
    await expect(canvasElement.querySelector('pre')?.scrollTop).toBe(0);
    await userEvent.click(canvas.getByRole('treeitem', { name: 'SKILL.md' }));
  },
};
