import { useState } from 'preact/hooks';

import { downloadBlob } from '../../lib/download.mjs';
import { html } from '../../lib/html.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { CopyButton } from '../buttons/copy-button.mjs';
import { SkeletonText } from '../skeleton.mjs';
import { CodeBlock } from './code.mjs';
import { useDiagram } from './diagram-client.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Diagram as ImportedDiagram } from './diagram-client.mjs' */

/** @typedef {ImportedDiagram} Diagram */

/**
 * Keeps SVG markup in the browser's image context.
 * @param {Diagram} diagram - Filtered SVG
 * @returns {string} Its image URL
 */
const imageUrl = diagram =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(diagram.svg)}`;

/**
 * Rasterizes the SVG image without inserting SVG into the dashboard DOM.
 * @param {Diagram} diagram - Filtered SVG and dimensions
 */
const png = async diagram => {
  const image = new Image();
  image.src = imageUrl(diagram);
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = diagram.width;
  canvas.height = diagram.height;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('PNG export is unavailable.');
  }
  context.drawImage(image, 0, 0);
  canvas.toBlob(blob => {
    if (blob) {
      downloadBlob(blob, 'diagram.png');
    }
  });
};

/**
 * Presents a labeled diagram and keeps the image container scrollable at zoom.
 * @param {{ diagram: Diagram, zoom: boolean }} props - The image and zoom state
 * @returns {Markup} The image region
 */
const Drawing = ({ diagram, zoom }) =>
  html`<div
    class="md-drawing"
    tabindex="0"
    role="region"
    aria-label="Diagram drawing"
  >
    <img
      class=${zoom ? 'md-zoom' : ''}
      src=${imageUrl(diagram)}
      width=${diagram.width}
      height=${diagram.height}
      role="img"
      alt=${diagram.title}
      aria-description=${diagram.description || undefined}
    />
  </div>`;

/**
 * Shows source on error or on request, otherwise reserves drawing space.
 * @param {{source: string, showSource: boolean, zoom: boolean, diagram?: Diagram, error?: string}} view - Diagram state
 * @returns {Markup} The figure body
 */
const diagramBody = ({ source, showSource, zoom, diagram, error }) => {
  if (error || showSource) {
    return html`<${CodeBlock} text=${source} language="mermaid" />`;
  }
  return diagram
    ? html`<${Drawing} diagram=${diagram} zoom=${zoom} />`
    : html`<p class="md-diagram-loading">
        <${SkeletonText} count=${8} label="Rendering diagram…" />
      </p>`;
};

/**
 * Keeps controls at a stable size while Mermaid loads and lays out the drawing.
 * @param {{source: string, diagram?: Diagram, showSource: boolean, toggleSource: () => void, zoom: boolean, toggleZoom: () => void, fullscreen: () => Promise<void> | undefined}} props - Figure controls
 * @returns {Markup} The toolbar
 */
const toolbar = ({
  source,
  diagram,
  showSource,
  toggleSource,
  zoom,
  toggleZoom,
  fullscreen,
}) =>
  html`<figcaption class="md-tools">
    <button
      type="button"
      class="ghost small"
      aria-pressed=${showSource}
      onClick=${toggleSource}
    >
      Show source
    </button>
    <${CopyButton} text=${source} label="Copy source" />
    <button
      type="button"
      class="small"
      disabled=${!diagram}
      onClick=${() => diagram && downloadBlob(new Blob([diagram.svg], { type: 'image/svg+xml' }), 'diagram.svg')}
    >
      Download SVG
    </button>
    <${ActionButton}
      class="small"
      disabled=${!diagram}
      onClick=${() => diagram && png(diagram)}
      >Download PNG<//
    >
    <button
      type="button"
      class="small"
      aria-pressed=${zoom}
      disabled=${!diagram || showSource}
      onClick=${toggleZoom}
    >
      Zoom
    </button>
    <${ActionButton}
      class="small"
      disabled=${!diagram || showSource}
      onClick=${fullscreen}
      >Fullscreen<//
    >
  </figcaption>`;

/**
 * Displays the drawing or source, with export and viewing controls.
 * @param {{ source: string }} props - Mermaid fence body
 * @returns {Markup} The diagram figure
 */
export const Mermaid = ({ source }) => {
  const { host, result } = useDiagram(source);
  const [showSource, setSource] = useState(false);
  const [zoom, setZoom] = useState(false);
  const { diagram, error } = result;

  return html`<figure class="md-diagram">
    <span ref=${host} hidden></span>
    <span class="md-palette" aria-hidden="true"
      >${Array.from({ length: 10 }, () => html`<i></i>`)}</span
    >
    ${
      error
        ? null
        : toolbar({
            source,
            diagram,
            showSource,
            zoom,
            /**
             * Switches between the image and its text alternative.
             * @returns {void} No return value.
             */
            toggleSource: () => setSource(!showSource),
            /**
             * Toggles scrolling at the diagram's natural size.
             * @returns {void} No return value.
             */
            toggleZoom: () => setZoom(!zoom),
            /**
             * Expands the diagram and its controls together.
             * @returns {Promise<void> | undefined} Expands the diagram and its controls together.
             */
            fullscreen: () => host.current?.parentElement?.requestFullscreen(),
          })
    }
    ${error ? html`<p class="md-diagram-error" role="status">${error}</p>` : null}
    ${diagramBody({ source, showSource, zoom, diagram, error })}
  </figure>`;
};
