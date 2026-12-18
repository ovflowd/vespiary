import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The drawings of the setup wizard: a small scene of honeycomb cells per
 * step. They only decorate: every one is
 * hidden from assistive technology, and the text says it all. Colours come from
 * the theme through classes in app.css; the CSP allows no style attributes.
 */

/**
 * A coordinate to one decimal, which keeps the markup short.
 *
 * @param {number} value - The coordinate
 * @returns {number} It rounded
 */
const round = value => Math.round(value * 10) / 10;

/** Height of a cell's shaded side, which gives it some depth. */
const DEPTH = 4;

/**
 * The corners of a pointy-top hexagon.
 *
 * @param {number} r - Its radius
 * @param {number} [cx] - Its centre's x
 * @param {number} [cy] - Its centre's y
 * @returns {string} The `points` of a polygon
 */
export const hexPoints = (r, cx = 0, cy = 0) =>
  [-90, -30, 30, 90, 150, 210]
    .map(degrees => {
      const angle = (degrees * Math.PI) / 180;
      const x = cx + r * Math.cos(angle);
      const y = cy + r * Math.sin(angle);

      return `${round(x)},${round(y)}`;
    })
    .join(' ');

/**
 * @typedef {object} CellProps
 * @property {number} x - Centre x
 * @property {number} y - Centre y
 * @property {number} r - Radius
 * @property {string} [state] - `done` fills it, `current` rings it,
 * `skipped` dashes its edge, `glow` lights it now and then
 * @property {boolean} [ring] - Whether a ring pulses around it
 * @property {number} [i] - Its place in a staggered entrance
 * @property {string} [class] - More classes, such as `art-pop`
 * @property {Markup} [children] - A glyph on its face
 */

/**
 * One honeycomb cell: a shaded side, a face, honey that rises into it, and an
 * edge that can draw itself.
 *
 * @param {CellProps} props - Where it is, how big, and its state
 * @returns {Markup} The cell
 */
export const Cell = ({
  x,
  y,
  r,
  state = 'todo',
  ring = state === 'current',
  i = 0,
  class: extra,
  children,
}) =>
  html`<g transform=${`translate(${x} ${y})`}>
    <g
      class=${extra ? `art-cell ${extra}` : 'art-cell'}
      data-state=${state}
      data-i=${i}
    >
      <polygon class="art-side" points=${hexPoints(r, 0, DEPTH)} />
      <polygon class="art-face" points=${hexPoints(r)} />
      <polygon class="art-honey" points=${hexPoints(r)} />
      ${ring ? html`<polygon class="art-ring" points=${hexPoints(r)} />` : null}
      <polygon class="art-edge" points=${hexPoints(r)} pathLength="1" />
      ${children}
    </g>
  </g>`;

/**
 * The frame of a drawing.
 *
 * @param {{ name: string, children: Markup, viewBox?: string }} props - Its
 * name, for the stylesheet, its content and its view box
 * @returns {Markup} The SVG
 */
const Art = ({ name, children, viewBox = '0 0 200 120' }) =>
  html`<svg
    class="setup-art"
    data-art=${name}
    viewBox=${viewBox}
    aria-hidden="true"
    focusable="false"
  >
    ${children}
  </svg>`;

/**
 * A key, centred on its own origin.
 *
 * @returns {Markup} The glyph
 */
const key = () =>
  html`<g class="art-glyph">
    <circle cx="-5" cy="0" r="4" />
    <path d="M-1 0h10M5 0v3M8 0v3" />
  </g>`;

/**
 * A person, centred on its own origin.
 *
 * @returns {Markup} The glyph
 */
const person = () =>
  html`<g class="art-glyph">
    <circle cx="0" cy="-4" r="3.5" />
    <path d="M-7 8a7 6.5 0 0 1 14 0" />
  </g>`;

/**
 * A check mark, centred on its own origin.
 *
 * @returns {Markup} The glyph
 */
const check = () =>
  html`<g class="art-glyph">
    <path d="M-6 0l4 4 8-8" />
  </g>`;

/**
 * Four code dots, centred on their own origin.
 *
 * @returns {Markup} The glyph
 */
const code = () =>
  html`<g class="art-glyph art-dots">
    <path d="M-10.5 0h.01M-3.5 0h.01M3.5 0h.01M10.5 0h.01" />
  </g>`;

/**
 * A glyph scaled up, around a point.
 *
 * @param {{ glyph: Markup, scale: number, x?: number, y?: number }} props - The
 * glyph, its scale and where it goes
 * @returns {Markup} The group
 */
const Glyph = ({ glyph, scale, x = 0, y = 0 }) =>
  html`<g transform=${`translate(${x} ${y}) scale(${scale})`}>${glyph}</g>`;

/** The welcome comb's cells: centre, state and place in the loop. */
const COMB = [
  [72.3, 34, 'done'],
  [100, 34, 'glow'],
  [127.7, 34, 'todo'],
  [58.4, 58, 'glow'],
  [86.1, 58, 'done'],
  [113.9, 58, 'glow'],
  [141.6, 58, 'todo'],
  [72.3, 82, 'todo'],
  [100, 82, 'glow'],
  [127.7, 82, 'done'],
];

/**
 * The welcome screen's comb: a few cells full of honey, others lighting up in
 * turn, and work flying in from both sides.
 *
 * @returns {Markup} The drawing
 */
export const WelcomeArt = () =>
  html`<${Art} name="welcome">
    <path class="art-rail" d="M8 58h34M158 58h34" />
    ${COMB.map(
      ([x, y, state], i) =>
        html`<${Cell}
          x=${Number(x)}
          y=${Number(y)}
          r=${13}
          i=${i}
          state=${String(state)}
          class="art-pop"
        />`
    )}
    <polygon
      class="art-packet"
      data-rail="in"
      points=${hexPoints(3.5, 12, 58)} />
    <polygon
      class="art-packet"
      data-rail="out"
      points=${hexPoints(3.5, 188, 58)}
    />
    <//
  >`;

/**
 * The setup code: a cell drawing itself around the code.
 *
 * @returns {Markup} The drawing
 */
export const CodeArt = () =>
  html`<${Art} name="code">
    <${Cell} x=${100} y=${58} r=${34} class="art-draw" state="current">
      <${Glyph} glyph=${code()} scale=${1.6} />
    <//>
  <//>`;

/**
 * The passkey: a key settling into the owner's cell.
 *
 * @returns {Markup} The drawing
 */
export const PasskeyArt = () =>
  html`<${Art} name="passkey">
    <${Cell} x=${52} y=${74} r=${14} state="todo" class="art-pop" i=${1} />
    <${Cell} x=${148} y=${74} r=${14} state="todo" class="art-pop" i=${2} />
    <${Cell} x=${100} y=${56} r=${32} class="art-draw" state="current">
      <g class="art-slide"><${Glyph} glyph=${key()} scale=${2} x=${-1} /></g>
      <g transform="translate(0 24)"
        ><${Glyph} glyph=${person()} scale=${0.7}
      /></g>
    <//>
  <//>`;

/** Angles of the workers around the queen. */
const WORKERS = [-150, -90, -30, 30, 90, 150];

/**
 * The agents: the orchestrator as the queen cell, the swarm around it, and
 * work flowing out to the workers.
 *
 * @returns {Markup} The drawing
 */
export const AgentsArt = () =>
  html`<${Art} name="agents">
    ${WORKERS.map(degrees => {
      const angle = (degrees * Math.PI) / 180;
      const x = round(100 + 44 * Math.cos(angle));
      const y = round(58 + 40 * Math.sin(angle));

      return html`<path
        class="art-line art-draw"
        pathLength="1"
        d=${`M100 58L${x} ${y}`}
      />`;
    })}
    ${WORKERS.map((degrees, i) => {
      const angle = (degrees * Math.PI) / 180;

      return html`<${Cell}
        x=${round(100 + 44 * Math.cos(angle))}
        y=${round(58 + 40 * Math.sin(angle))}
        r=${12}
        i=${i + 1}
        state=${i % 2 === 0 ? 'done' : 'todo'}
        class="art-pop"
      />`;
    })}
    <${Cell} x=${100} y=${58} r=${20} state="done" class="art-pop">
      <circle class="art-dot" r="4" /> <//>
      <polygon
        class="art-packet"
        data-rail="worker-a"
        points=${hexPoints(3, 100, 58)}
      />
      <polygon
        class="art-packet"
        data-rail="worker-b"
        points=${hexPoints(3, 100, 58)}
      />
      <//>
   `;

/** Vertical centres of the account tags. */
const TAGS = [26, 58, 90];

/**
 * The accounts: keys plugged into the hive, credentials flowing along their
 * rails.
 *
 * @returns {Markup} The drawing
 */
export const AccountsArt = () =>
  html`<${Art} name="accounts">
    ${TAGS.map(
      (y, i) =>
        html`<path
          class="art-line art-draw"
          pathLength="1"
          d=${`M58 ${y}L132 58`}
          data-i=${i}
        />`
    )}
    ${TAGS.map(
      (y, i) =>
        html`<g class="art-pop" data-i=${i}>
          <rect
            class="art-tag"
            x="18"
            y=${y - 11}
            width="40"
            height="22"
            rx="6"
          />
          <${Glyph} glyph=${key()} scale=${1} x=${38} y=${y} />
        </g>`
    )}
    <${Cell} x=${154} y=${58} r=${24} state="done" class="art-pop" i=${3} />
    ${TAGS.map(
      (y, i) =>
        html`<circle
          class="art-packet"
          data-rail=${`tag-${i}`}
          cx="58"
          cy=${y}
          r="3"
        />`
    )}
  <//>`;

/**
 * A project: a trunk with worktree branches drawing out of it, each ending in
 * a worker's cell.
 *
 * @returns {Markup} The drawing
 */
export const ProjectArt = () =>
  html`<${Art} name="project">
    <path class="art-line art-draw" pathLength="1" d="M14 66H186" />
    <path
      class="art-line art-branch art-draw"
      pathLength="1"
      d="M52 66C70 66 72 32 96 32H122"
      data-i="1" />
    <path
      class="art-line art-branch art-draw"
      pathLength="1"
      d="M88 66C106 66 108 96 132 96H142"
      data-i="2"
    />
      ${[30, 52, 88, 120, 160].map(
        x => html`<circle class="art-commit" cx=${x} cy="66" r="4" />`
      )}
      <${Cell} x=${136} y=${32} r=${13} state="done" class="art-pop" i=${3} />
      <${Cell}
        x=${156}
        y=${96}
        r=${13}
        state="current"
        class="art-pop"
        i=${4}
      /> <//
  >`;

/**
 * A chat channel: the hive and a chat app passing messages both ways.
 *
 * @returns {Markup} The drawing
 */
export const ChatArt = () =>
  html`<${Art} name="chat">
    <path class="art-rail" d="M74 56H112" />
    <${Cell} x=${50} y=${56} r=${24} state="done" class="art-pop" />
    <g class="art-pop" data-i="1">
      <path
        class="art-bubble"
        d="M120 22h56a8 8 0 0 1 8 8v26a8 8 0 0 1-8 8h-42l-10 9v-9h-4a8 8 0 0 1-8-8V30a8 8 0 0 1 8-8z"
      />
      <circle class="art-typing" cx="136" cy="43" r="3.5" data-i="0" />
      <circle class="art-typing" cx="148" cy="43" r="3.5" data-i="1" />
      <circle class="art-typing" cx="160" cy="43" r="3.5" data-i="2" />
    </g>
    <g class="art-pop" data-i="2">
      <path
        class="art-bubble art-bubble-own"
        d="M84 84h52a7 7 0 0 1 7 7v10a7 7 0 0 1-7 7H90l-9 7v-7a7 7 0 0 1-4-6V91a7 7 0 0 1 7-7z"
      />
      <path class="art-glyph" d="M94 96h30" />
    </g>
    <circle class="art-packet" data-rail="to-chat" cx="78" cy="56" r="3" />
    <circle class="art-packet" data-rail="to-hive" cx="108" cy="56" r="3" /> <//
  >`;

/**
 * People: their cells joining the comb, the owner's ringed, linked to each
 * other, and room for one more.
 *
 * @returns {Markup} The drawing
 */
export const PeopleArt = () =>
  html`<${Art} name="people">
    <path class="art-line art-draw" pathLength="1" d="M58 70L100 48L142 70" />
    <${Cell} x=${58} y=${70} r=${21} state="todo" class="art-pop" i=${1}>
      <${Glyph} glyph=${person()} scale=${1.4} />
    <//>
    <${Cell} x=${100} y=${48} r=${24} state="owner" class="art-pop">
      <${Glyph} glyph=${person()} scale=${1.6} />
    <//>
    <${Cell} x=${142} y=${70} r=${21} state="todo" class="art-pop" i=${2}>
      <${Glyph} glyph=${person()} scale=${1.4} />
    <//>
    <${Cell} x=${178} y=${34} r=${12} state="skipped" class="art-pop" i=${3}>
      <path class="art-glyph" d="M-4 0h8M0 -4v8" /> <//> <//
  >`;

/** Angles of the burst's rays. */
const RAYS = [0, 45, 90, 135, 180, 225, 270, 315];

/**
 * The end of setup: once the hive can run jobs, the last cell full of honey
 * with a check and a short burst; before that, the cell ringed and empty.
 *
 * @param {{ burst?: boolean }} [props] - Whether to burst
 * @returns {Markup} The drawing
 */
export const DoneArt = ({ burst = true } = {}) =>
  html`<${Art} name="done">
    <g transform="translate(100 58)">
      ${(burst ? RAYS : []).map(degrees => {
        const angle = (degrees * Math.PI) / 180;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);

        return html`<path
          class="art-ray"
          pathLength="1"
          d=${`M${round(42 * cos)} ${round(40 * sin)}L${round(54 * cos)} ${round(50 * sin)}`}
        />`;
      })}
      <${Cell}
        x=${0}
        y=${0}
        r=${32}
        state=${burst ? 'done' : 'current'}
        class="art-pop"
      >
        ${burst ? html`<${Glyph} glyph=${check()} scale=${2.4} />` : null}
      <//>
    </g>
  <//>`;

/**
 * The end of setup while jobs cannot run yet: the cell, empty, without the
 * burst.
 *
 * @returns {Markup} The drawing
 */
const AlmostArt = () => DoneArt({ burst: false });

/** The scene of each step. */
const SCENES = /** @type {Record<string, () => Markup>} */ ({
  welcome: WelcomeArt,
  code: CodeArt,
  passkey: PasskeyArt,
  providers: AgentsArt,
  accounts: AccountsArt,
  project: ProjectArt,
  messaging: ChatArt,
  people: PeopleArt,
  done: DoneArt,
  almost: AlmostArt,
});

/**
 * The scene of a step, or of a part of the first one.
 *
 * @param {{ scene: string }} props - The step's id, or `welcome`, `code` or
 * `almost`
 * @returns {Markup} The drawing, or nothing for an unknown scene
 */
export const StepArt = ({ scene }) => {
  const Scene = SCENES[scene];

  return Scene ? html`<${Scene} />` : null;
};
