import { useState } from 'preact/hooks';

import { Markdown } from '../../components/markdown.mjs';
import { ReferenceTextarea } from '../../components/reference-textarea.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { requestDraft } from '../../lib/request-drafts.mjs';
import { deniedReason } from '../../lib/rights.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { Markup, Submission } from '../../types.d.ts' */

/**
 * Job discussion. Uses the same composer suggestions and Markdown as chat.
 * @param {{job:{id:string,projectId:string}}} props - Readable job
 * @returns {Markup} Comments with loading feedback and a control for older
 * entries
 */
export const JobComments = ({ job }) => {
  const id = encodeURIComponent(job.id);
  const comments = useResource(
    signal => api.get(`/jobs/${id}/comments`, { signal }),
    [id],
    { events: ['job.updated'] }
  );
  const { text, setText, discard } = requestDraft(`comment:${id}`);
  const [older, setOlder] = useState(/** @type {any[]} */ ([]));
  const [next, setNext] = useState(
    /** @type {string|null|undefined} */ (undefined)
  );
  const form = useSubmit(async () => {
    await api.post(`/jobs/${id}/comments`, { text });
    discard();
    await comments.reload();
  });
  const loadMore = useSubmit(async () => {
    const page = await api.get(
      `/jobs/${id}/comments?before=${encodeURIComponent(next ?? comments.data?.next ?? '')}`
    );
    setOlder(previous => [...previous, ...page.comments]);
    setNext(page.next);
  });
  const rows = uniqueComments(comments.data?.comments ?? [], older);

  return html`<${Card} title="Comments">
    <${ErrorNotice} error=${comments.error} retry=${comments.reload} />
    <${CommentList} rows=${rows} />
    <div class="stack">
      ${
        (next ?? (next === undefined ? comments.data?.next : null))
          ? html`<${OlderComments} load=${loadMore} />`
          : null
      }
      ${
        deniedReason('request', { id: job.projectId })
          ? null
          : html` <form class="form" onSubmit=${form.onSubmit}>
              <${ReferenceTextarea}
                project=${job.projectId}
                label="Comment"
                text=${text}
                onInput=${setText}
              />
              <${FormError} message=${form.error} />
              <button
                type="submit"
                class="primary"
                disabled=${form.busy || !text.trim()}
              >
                Post comment
              </button>
            </form>`
      }
    </div>
  <//>`;
};

/**
 * @param {{load:Submission}} props - Next page
 * @returns {Markup} The form for loading earlier comments
 */
const OlderComments = ({ load }) =>
  html`<form class="row" onSubmit=${load.onSubmit}>
    <button type="submit" class="secondary" disabled=${load.busy}>
      Older comments
    </button>
    <${FormError} message=${load.error} />
  </form>`;

/**
 * Show discussion using the escaped Markdown renderer.
 * @param {{rows:Array<{id:string,author:string,text:string,createdAt:number}>}} props - Stored comments
 * @returns {Markup} Comment entries with authors and formatted text
 */
export const CommentList = ({ rows }) =>
  html` <ul class="reference-comments">
    ${rows.map(
      item =>
        html`<li key=${item.id}>
          <strong><${UserLink} actor=${item.author} /></strong> ·
          <${Time} at=${item.createdAt} />
          <${Markdown} source=${item.text} />
        </li>`
    )}
  </ul>`;

/**
 * Keep one copy of each comment after a live refresh overlaps pagination.
 * @param {any[]} recent - Newest window
 * @param {any[]} older - Previously loaded comments
 * @returns {typeof recent} One comment per ID across the recent and older pages
 */
const uniqueComments = (recent, older) => [
  ...new Map([...recent, ...older].map(item => [item.id, item])).values(),
];
