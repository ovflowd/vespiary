import {
  ReferenceMark,
  resolveReference,
} from '../components/reference-chip.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Card, ErrorNotice, PageHeader } from '../components/ui.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';

/**
 * Public mention profile, limited to the directory fields.
 * @param {{id:string}} props - Server-issued mention ID
 */
export const ReferenceProfile = ({ id }) => {
  const resource = useResource(
    signal => resolveReference(`@${id}`, signal),
    [id]
  );
  if (resource.loading) {
    return html`<${SkeletonCard} label="Loading the profile…" />`;
  }
  if (resource.error) {
    return html`<${ErrorNotice}
      error=${resource.error}
      retry=${resource.reload}
    />`;
  }
  const item = resource.data;
  if (!item) {
    return html`<${PageHeader} title="Profile unavailable" />`;
  }
  return html`<${PageHeader} title=${item.title} />
    <${Card} title="Profile">
      <p><${ReferenceMark} item=${item} /> ${item.roles?.join(', ')}</p>
    <//>`;
};
