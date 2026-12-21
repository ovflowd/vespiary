import { Markdown } from '../components/markdown.mjs';
import { SkeletonText } from '../components/skeleton.mjs';
import { Card, ErrorNotice, PageHeader } from '../components/ui.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';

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
  return response.text();
};

/** Shows the same guide shipped with the standalone documentation. */
export const MarkdownHelpPage = () => {
  const resource = useResource(guide, []);
  return html`<${PageHeader} title="Writing in the dashboard" />
    <${Card} title="Formatting guide">
      ${resource.loading ? html`<${SkeletonText} count=${12} />` : null}
      ${resource.error ? html`<${ErrorNotice} error=${resource.error} retry=${resource.reload} />` : null}
      ${resource.data ? html`<${Markdown} source=${resource.data} anchorPrefix="help" copyHeadingLinks />` : null}
    <//>`;
};
