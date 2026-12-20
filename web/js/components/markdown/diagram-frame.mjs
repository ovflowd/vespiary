import mermaid from '../../../vendor/mermaid/mermaid.mjs';
import { diagramImage } from './diagram-svg.mjs';
import { MARKDOWN_LIMITS } from './limits.mjs';

/**
 * Applies the dashboard's fixed theme and parser work budgets.
 * @param {Record<string, string>} colors - Resolved dashboard tokens
 * @returns {Record<string, unknown>} The integrator configuration
 */
const config = colors => ({
  startOnLoad: false,
  securityLevel: 'strict',
  suppressErrorRendering: true,
  htmlLabels: false,
  imageLabels: false,
  fontFamily: 'Arial, sans-serif',
  theme: 'base',
  output: { cssVariables: false },
  themeVariables: {
    darkMode: colors.dark === 'true',
    background: colors.surface,
    primaryColor: colors.soft,
    primaryBorderColor: colors.accent,
    primaryTextColor: colors.text,
    textColor: colors.text,
    lineColor: colors.muted,
    secondaryColor: colors.surface,
    tertiaryColor: colors.surface2,
    noteBkgColor: colors.soft,
    noteTextColor: colors.text,
    actorBkg: colors.soft,
    actorTextColor: colors.text,
    labelBoxBkgColor: colors.surface2,
    pie1: colors.accent,
    pie2: colors.info,
    pie3: colors.ok,
    pie4: colors.chart4,
    pie5: colors.danger,
  },
  limits: {
    maxSourceLength: MARKDOWN_LIMITS.diagramChars,
    maxEdges: 200,
    maxNodes: 200,
    maxDepth: 30,
    maxOutputLength: MARKDOWN_LIMITS.diagramSvgChars,
    maxLayoutWork: 100_000,
  },
});

/** Installs the policy before Mermaid's optional automatic startup. */
mermaid.initialize(config({}));

/**
 * Renders one bounded diagram in the opaque-origin frame.
 * @param {MessageEvent} event - Bootstrap message from the embedding dashboard
 */
const render = async event => {
  if (
    event.source !== window.parent ||
    event.origin !== new URL(location.href).origin ||
    event.data?.type !== 'markdown-diagram'
  ) {
    return;
  }
  const port = event.ports[0];
  const { source, palette } = event.data;
  if (!port || typeof source !== 'string') {
    return;
  }
  try {
    if (source.length > MARKDOWN_LIMITS.diagramChars) {
      throw new Error('Diagram source exceeds the rendering limit.');
    }
    if (/^\s*---(?:\s|$)|%%\s*\{/u.test(source)) {
      throw new Error('Diagram configuration directives are disabled.');
    }
    mermaid.initialize(config(palette));
    const { svg } = await mermaid.render('diagram', source);
    port.postMessage(diagramImage(svg));
  } catch (error) {
    port.postMessage({
      error: (error instanceof Error ? error.message : String(error)).slice(
        0,
        400
      ),
    });
  } finally {
    port.close();
  }
};

window.addEventListener('message', render);
