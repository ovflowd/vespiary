import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Stroke icons (24×24 grid). Decorative: always paired with visible text or an
 * aria-label on the control.
 */
const PATHS = /** @type {Record<string, string[]>} */ ({
  maximize: ['M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6'],
  minimize: ['M10 4v6H4m16 0h-6V4m0 16v-6h6M4 14h6v6'],
  bold: ['M6 4h7a4 4 0 0 1 0 8H6zM6 12h9a4 4 0 0 1 0 8H6z'],
  italic: ['M10 4h10M4 20h10M15 4 9 20'],
  strike: ['M18 7c-1-5-13-5-12 1l2 2M4 12h16M6 17c1 5 14 4 12-2'],
  heading: ['M5 4v16M19 4v16M5 12h14'],
  quote: ['M4 6h6v8l-5 5 2-6H4zM14 6h6v8l-5 5 2-6h-3z'],
  ordered: ['M9 6h12M9 12h12M9 18h12M3 4h1v5M3 15q3-3 3 0l-3 4h3'],
  table: ['M3 4h18v16H3zM3 10h18M3 15h18M12 10v10'],
  image: ['M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M15 8h.1'],
  hash: ['M10 3 6 21M18 3l-4 18M4 9h17M3 15h17'],
  mention: [
    'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0v-4 6a2.5 2.5 0 0 0 5 0v-2a9 9 0 1 0-5 8',
  ],
  undo: ['M9 4 3 10l6 6M3 10h11q7 0 7 9'],
  redo: ['M15 4l6 6-6 6M21 10H10q-7 0-7 9'],
  layers: ['M12 3 2 8l10 5 10-5z', 'M2 12l10 5 10-5M2 16l10 5 10-5'],
  followup: ['M4 4v7a5 5 0 0 0 5 5h11', 'M15 11l5 5-5 5'],
  fork: [
    'M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0M8 19a2 2 0 1 1-4 0 2 2 0 0 1 4 0M20 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
    'M6 7v10M18 7v1q0 5-6 5H6',
  ],
  eye: ['M2 12q10-15 20 0-10 15-20 0z', 'M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0'],
  search: ['M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0', 'M15 15l6 6'],
  pin: ['M8 3h8l-1 7 4 4v1H5v-1l4-4z', 'M12 15v7'],
  archive: ['M3 4h18v5H3z', 'M5 9v11h14V9', 'M10 13h4'],
  upload: ['M12 16V3', 'M7 8l5-5 5 5', 'M4 15v5h16v-5'],
  collapseConsole: ['M6 15l6-6 6 6'],
  fitConsole: ['M3 5v14M21 5v14M6 12h12M9 9l-3 3 3 3M15 9l3 3-3 3'],
  fullscreen: ['M4 10V4h6M14 4h6v6M20 14v6h-6M10 20H4v-6'],
  exitFullscreen: ['M10 4v6H4M14 4v6h6M14 20v-6h6M10 20v-6H4'],
  expandModel: ['M6 9l6 6 6-6'],
  memory: [
    'M5 3h14v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2',
    'M3 19a2 2 0 0 1 2-2h14',
    'M8 7h7M8 11h5',
  ],
  overview: [
    'M3 13h8V3H3z',
    'M13 21h8V11h-8z',
    'M13 3v6h8V3z',
    'M3 21h8v-6H3z',
  ],
  queue: [
    'M8 6h13',
    'M8 12h13',
    'M8 18h13',
    'M3 6h.01',
    'M3 12h.01',
    'M3 18h.01',
  ],
  tasks: ['M3 4h6v6H3z', 'M3 17l2.5 2.5L10 15', 'M13 7h8', 'M13 17h8'],
  orchestrator: ['M12 2l8.5 5v10L12 22l-8.5-5V7z', 'M12 8v8', 'M8 12h8'],
  question: [
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
    'M9 9a3 3 0 1 1 4 2.83Q12 12.2 12 14',
    'M12 17h.01',
  ],
  requests: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  approvals: [
    'M9 11l3 3L22 4',
    'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
  ],
  usage: ['M3 3v18h18', 'M7 15l4-4 3 3 6-6'],
  logs: [
    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
    'M14 2v6h6',
    'M8 13h8',
    'M8 17h8',
    'M8 9h2',
  ],
  nodes: ['M2 4h20v6H2z', 'M2 14h20v6H2z', 'M6 7h.01', 'M6 17h.01'],
  runners: ['M5 3l14 9-14 9z'],
  updates: ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5', 'M12 8v5l3 2'],
  accounts: [
    'M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8z',
    'M15.5 7.5l3 3L22 7l-3-3',
  ],
  messaging: ['M4 4h16v12H5.2L4 17.2z', 'M8 9h8', 'M8 12h5'],
  integrations: ['M9 2v6', 'M15 2v6', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v5'],
  git: [
    'M6 3v12',
    'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M18 9a9 9 0 0 1-9 9',
  ],
  person: [
    'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2',
    'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  ],
  robot: [
    'M12 7V3',
    'M9 3h6',
    'M5 7h14v13H5z',
    'M2 11v5',
    'M22 11v5',
    'M9 12h.01',
    'M15 12h.01',
    'M9 16h6',
  ],
  people: [
    'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2',
    'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    'M23 21v-2a4 4 0 0 0-3-3.9',
    'M16 3.1a4 4 0 0 1 0 7.8',
  ],
  projects: [
    'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  ],
  settings: [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  ],
  security: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'],
  setup: [
    'M12 2v4',
    'M12 18v4',
    'M4.9 4.9l2.8 2.8',
    'M16.2 16.2l2.8 2.8',
    'M2 12h4',
    'M18 12h4',
  ],
  up: ['M18 15l-6-6-6 6'],
  down: ['M6 9l6 6 6-6'],
  top: ['M17 11l-5-5-5 5', 'M17 18l-5-5-5 5'],
  bottom: ['M7 13l5 5 5-5', 'M7 6l5 5 5-5'],
  left: ['M15 18l-6-6 6-6'],
  right: ['M9 6l6 6-6 6'],
  first: ['M11 17l-5-5 5-5', 'M18 17l-5-5 5-5'],
  last: ['M13 7l5 5-5 5', 'M6 7l5 5-5 5'],
  calendar: ['M4 5h16v16H4z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  plus: ['M12 5v14', 'M5 12h14'],
  trash: ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  refresh: [
    'M23 4v6h-6',
    'M1 20v-6h6',
    'M3.5 9a9 9 0 0 1 14.9-3.4L23 10',
    'M1 14l4.6 4.4A9 9 0 0 0 20.5 15',
  ],
  menu: ['M3 12h18', 'M3 6h18', 'M3 18h18'],
  'panel-open': ['M3 4h18v16H3zM9 4v16', 'm13 9 3 3-3 3'],
  'panel-close': ['M3 4h18v16H3zM9 4v16', 'm16 9-3 3 3 3'],
  logout: [
    'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4',
    'M16 17l5-5-5-5',
    'M21 12H9',
  ],
  login: [
    'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4',
    'M10 17l5-5-5-5',
    'M15 12H3',
  ],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  link: [
    'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7',
    'M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7',
  ],
  back: ['M19 12H5', 'M12 19l-7-7 7-7'],
  filter: ['M22 3H2l8 9.5V19l4 2v-8.5z'],
  send: ['M22 2L11 13', 'M22 2l-7 20-4-9-9-4z'],
  chat: [
    'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z',
    'M8 11.5h.01',
    'M12 11.5h.01',
    'M16 11.5h.01',
  ],
  attach: [
    'M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5',
  ],
  download: [
    'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
    'M7 10l5 5 5-5',
    'M12 15V3',
  ],
  token: ['M12 2l9 5v10l-9 5-9-5V7z', 'M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0'],
  lock: ['M5 10h14v11H5z', 'M8 10V7a4 4 0 0 1 8 0v3', 'M12 14v3'],
  key: [
    'M11.4 11.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8z',
    'M11.4 11.6L21 2',
    'M15.5 7.5l3 3',
    'M19 4l2 2',
  ],
  sun: [
    'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
    'M12 1v2',
    'M12 21v2',
    'M4.2 4.2l1.4 1.4',
    'M18.4 18.4l1.4 1.4',
    'M1 12h2',
    'M21 12h2',
  ],
  moon: ['M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z'],
  phone: ['M6 2h12v20H6z', 'M11 18h2'],
  browser: ['M2 4h20v16H2z', 'M2 9h20', 'M6 6.5h1', 'M10 6.5h1'],
  monitor: ['M3 4h18v12H3z', 'M8 20h8', 'M12 16v4'],
  flag: ['M5 21V4m0 1c5-5 9 4 15-1v10c-6 5-10-4-15 1'],
  more: ['M5 12h.2M12 12h.2M19 12h.2'],
  grip: ['M9 6h.2M9 12h.2M9 18h.2M15 6h.2M15 12h.2M15 18h.2'],
  rerun: ['M3 12a9 9 0 1 1 3 6M3 5v7h7', 'M11 8l5 4-5 4z'],
  play: ['M5 3l14 9-14 9z'],
  cancel: ['M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0z', 'M9 9l6 6M15 9l-6 6'],
  circleStop: ['M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z', 'M9 9h6v6H9z'],
  stop: ['M6 6h12v12H6z'],
  pause: ['M6 4h4v16H6z', 'M14 4h4v16h-4z'],
  external: [
    'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
    'M15 3h6v6',
    'M10 14L21 3',
  ],
  check: ['M20 6L9 17l-5-5'],
  alert: [
    'M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
    'M12 9v4',
    'M12 17h.01',
  ],
  qr: [
    'M3 3h7v7H3z',
    'M14 3h7v7h-7z',
    'M3 14h7v7H3z',
    'M14 14h3v3h-3z',
    'M20 14v.01',
    'M14 20v.01',
    'M17 20h4v-3',
  ],
  wrench: [
    'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z',
  ],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 16v-4', 'M12 8h.01'],
  trendingDown: ['M2 5l7 7 4-4 9 10', 'M15 18h7v-7'],
  trendingUp: ['M2 19l7-7 4 4 9-10', 'M15 6h7v7'],
  minus: ['M5 12h14'],
  'git-merge': [
    'M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0M20 15a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    'M6 7v10M6 7c0 5 5 8 10 8',
  ],
  history: ['M3 11a9 9 0 1 1 2 7M3 5v6h6', 'M12 7v5l3 2'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  bell: [
    'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9',
    'M13.7 21a2 2 0 0 1-3.4 0',
  ],
  terminal: ['M4 17l6-6-6-6', 'M12 19h8'],
  code: ['M16 18l6-6-6-6', 'M8 6l-6 6 6 6'],
  file: [
    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
    'M14 2v6h6',
  ],
  'hard-drive': [
    'M22 12H2',
    'M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
    'M6 16h.01',
    'M10 16h.01',
  ],
  transfer: ['M16 3l4 4-4 4', 'M20 7H4', 'M8 21l-4-4 4-4', 'M4 17h16'],
  'folder-open': [
    'M3 18V5a2 2 0 0 1 2-2h4l2 3h7a2 2 0 0 1 2 2v2',
    'M3 18l2.4-6.6A2 2 0 0 1 7.3 10H21a1 1 0 0 1 .95 1.3l-2.2 7.3A2 2 0 0 1 17.8 20H5a2 2 0 0 1-2-2z',
  ],
  network: [
    'M16 16h6v6h-6z',
    'M2 16h6v6H2z',
    'M9 2h6v6H9z',
    'M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3',
    'M12 12V8',
  ],
  chip: [
    'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
    'M9 9h6v6H9z',
    'M9 1v3',
    'M15 1v3',
    'M9 20v3',
    'M15 20v3',
    'M20 9h3',
    'M20 14h3',
    'M1 9h3',
    'M1 14h3',
  ],
  sparkles: [
    'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z',
    'M19 3v4',
    'M17 5h4',
    'M5 17v4',
    'M3 19h4',
  ],
});

/** The names of every icon, for pickers and the component catalog. */
export const ICON_NAMES = Object.freeze(Object.keys(PATHS));

/**
 * A stroke icon from the set above.
 *
 * @param {{ name: string, label?: string }} props - Icon name, and `label` to
 * make it meaningful (role=img) instead of decorative
 * @returns {Markup} The SVG
 */
export const Icon = ({ name, label }) => {
  const paths = (PATHS[name] ?? []).map(path => html`<path d=${path} />`);

  return label
    ? html`<svg class="icon" viewBox="0 0 24 24" role="img" aria-label=${label}>
        ${paths}
      </svg>`
    : html`<svg
        class="icon"
        viewBox="0 0 24 24"
        aria-hidden="true"
        focusable="false"
      >
        ${paths}
      </svg>`;
};
