import { Markdown } from '../components/markdown.mjs';
import { SkeletonText } from '../components/skeleton.mjs';
import { Card } from '../components/ui/card.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { html } from '../lib/html.mjs';
import { useResource } from '../lib/use-resource.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The part of the guide for people who write: the page has a title of its own,
 * and how to extend the renderer is for the docs.
 *
 * @param {string} source - docs/markdown.md
 * @returns {string} Its text for the dashboard
 */
export const forWriters = source =>
  source
    .replace(/^# .*\n+/, '')
    .replace(/\n## Add a reference type\n[^]*$/, '\n');

/**
 * Reads the bundled dashboard guide.
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<string>} The guide source
 */
const guide = async signal => {
  const response = await fetch('/ui/help/markdown.md', { signal });
  if (!response.ok) {
    throw new Error('Could not load the Markdown guide.');
  }
  const source = await response.text();
  return forWriters(source);
};

/** Shows the same guide shipped with the standalone documentation.
 * @returns {Markup} The Markdown guide with loading and fetch error states
 */
export const MarkdownHelpPage = () => {
  const resource = useResource(guide, []);
  return html`<${PageHeader} title="Markdown guide" />
    <${Card} label="Markdown guide">
      ${resource.loading ? html`<${SkeletonText} count=${12} />` : null}
      ${resource.error ? html`<${ErrorNotice} error=${resource.error} retry=${resource.reload} />` : null}
      ${resource.data ? html`<${Markdown} source=${resource.data} anchorPrefix="help" copyHeadingLinks />` : null}
    <//>`;
};
