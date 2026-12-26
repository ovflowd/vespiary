import { useEffect } from 'preact/hooks';

import { SkeletonCard } from '../../components/skeleton.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { html } from '../../lib/html.mjs';
import { useDropSettings } from './settings-form.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */

/**
 * An integration once its parts loaded, or a plain message when there is none
 * with this id, also when it was removed while its page is open. The hidden
 * heading is the level above the cards that are titled as items of a list. What
 * was typed for one that is gone goes too: nobody can save it any more.
 *
 * @param
 * {{ id: string, resources: Resource<any>[], found: boolean, children: () => Markup }}
 * props - Its id, what it loads, whether the integration is in it, and its
 * content
 * @returns {Markup} The content, a placeholder or the message
 */
export const Instance = ({ id, resources, found, children }) => {
  const dropSettings = useDropSettings();
  const failed = resources.filter(resource => resource.error);
  const loading = resources.some(resource => resource.loading);
  const gone = !found && !loading && failed.length === 0;
  useEffect(() => {
    if (gone) {
      dropSettings(id);
    }
  }, [gone]);
  /** Loads again all that failed. */
  const retry = () => {
    for (const resource of failed) {
      void resource.reload();
    }
  };

  return html`<${ErrorNotice} error=${failed[0]?.error} retry=${retry} />
    <${Loaded}
      loading=${loading}
      skeleton=${html`<${SkeletonCard} label="Loading integration" />`}
      empty=${!found}
      fallback=${
        failed.length > 0
          ? null
          : html`<${Empty} title="This integration no longer exists"
              >It was removed, or the link is wrong.<//
            >`
      }
    >
      ${
        found
          ? html`<h2 class="sr-only">Status</h2>
              ${children()}`
          : null
      }
    <//>`;
};
