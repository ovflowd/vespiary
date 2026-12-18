import { Icon } from '../../components/icons.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { Nest, StepArt } from './art.mjs';
import { STEPS } from './steps.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { StepState } from './steps.mjs' */

/** What a screen reader hears after each step's name, by state. */
const STATE_TEXT = /** @type {Record<StepState, string>} */ ({
  done: ' (done)',
  skipped: ' (skipped)',
  current: '',
  todo: '',
});

/** The icon of a marker, by state: none shows the step's number. */
const MARK_ICONS = /** @type {Record<string, string>} */ ({
  done: 'check',
  skipped: 'minus',
});

/**
 * The marker before a step's name: a check once done, a dash once skipped,
 * else its number.
 *
 * @param {{ state: StepState, number: number }} props - The step's state and
 * position
 * @returns {Markup} The marker
 */
const Mark = ({ state, number }) =>
  html`<span class="setup-rail-mark" aria-hidden="true"
    >${MARK_ICONS[state] ? html`<${Icon} name=${MARK_ICONS[state]} />` : number}</span
  >`;

/**
 * The steps and where each one stands. Every step but the passkey is a link
 * once signed in; before that, none is.
 *
 * @param
 * {{ current: string, states: Record<string, StepState>, linked: boolean }}
 * props - The step open now, each step's state, and whether they link
 * @returns {Markup} The navigation
 */
export const StepRail = ({ current, states, linked }) => {
  const index = STEPS.findIndex(item => item.id === current);

  return html`<nav class="setup-rail" aria-label="Setup steps">
    <p class="setup-count" aria-hidden="true">
      ${`Step ${index + 1} of ${STEPS.length} `}
      <span class="muted">· ${STEPS[index]?.label}</span>
    </p>
    <ol>
      ${STEPS.map((item, position) => {
        const state = states[item.id] ?? 'todo';
        const body = html`<${Mark} state=${state} number=${position + 1} />
          <span class="setup-rail-label"
            >${item.label}<span class="sr-only"
              >${STATE_TEXT[state]}</span
            ></span
          >
          ${state === 'skipped' ? html`<span class="setup-rail-note" aria-hidden="true">skipped</span>` : null}`;
        const here = item.id === current;

        return html`<li data-state=${state}>
          ${
            linked && !here && item.id !== 'passkey'
              ? html`<a href=${href(`/setup/${item.id}`)}>${body}</a>`
              : html`<span aria-current=${here ? 'step' : undefined}
                  >${body}</span
                >`
          }
        </li>`;
      })}
    </ol>
  </nav>`;
};

/**
 * @typedef {object} FrameProps
 * @property {string} current - The step open now
 * @property {Record<string, StepState>} states - Each step's state
 * @property {string} scene - The drawing to show, which also tells one screen
 * from the next: the content animates in when it changes
 * @property {string} title - The heading
 * @property {Markup} why - One line on what the screen is for
 * @property {string} [eyebrow] - The line over the heading, by default the
 * step's number
 * @property {boolean} [linked] - Whether the steps link to their pages
 * @property {Markup} children - The form or content
 */

/**
 * The layout of every setup screen, signed in or not: the nest and the steps
 * beside one panel with the heading, the step's drawing, and its content.
 * The heading is `#page-title`, where the shell moves focus on every step
 * change; the line over it describes it, so the step's number is read once
 * with its title. The layout follows the width it gets, not the window's, as
 * the shell's sidebar takes some of it once signed in.
 *
 * @param {FrameProps} props - The screen
 * @returns {Markup} The layout
 */
export const SetupFrame = ({
  current,
  states,
  scene,
  title,
  why,
  eyebrow,
  linked = true,
  children,
}) => {
  const index = STEPS.findIndex(item => item.id === current);
  const counted = `Step ${index + 1} of ${STEPS.length}`;

  return html`<div class="setup">
    <div class="setup-layout">
      <aside class="setup-aside" aria-label="Setup progress">
        <div class="setup-nest">
          <${Nest} states=${states} current=${current} />
        </div>
        <${StepRail} current=${current} states=${states} linked=${linked} />
      </aside>
      <section class="card setup-panel" aria-labelledby="page-title">
        <div class="setup-step" key=${scene}>
          <header class="setup-head">
            <div class="setup-head-text">
              <p class="setup-eyebrow" id="setup-eyebrow">
                ${eyebrow ?? counted}
              </p>
              <h1
                id="page-title"
                tabindex="-1"
                aria-describedby="setup-eyebrow"
              >
                ${title}
              </h1>
              <p class="muted">${why}</p>
            </div>
            <div class="setup-scene" data-scene=${scene}>
              <${StepArt} scene=${scene} states=${states} />
            </div>
          </header>
          <div class="setup-body">${children}</div>
        </div>
      </section>
    </div>
  </div>`;
};
