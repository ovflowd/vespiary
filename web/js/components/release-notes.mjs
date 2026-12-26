import { useMemo, useState } from 'preact/hooks';

import { calendarDate } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { releaseOrder, sectionsFor } from '../lib/release-notes.mjs';
import { countWords } from './count-label.mjs';
import { CheckField } from './fields/check-field.mjs';
import { SearchField } from './fields/search-field.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';
import { Markdown } from './markdown.mjs';
import { imageTarget } from './markdown/urls.mjs';
import { Badge } from './ui/badge.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Release, Section } from '../lib/release-notes.mjs' */
/** @import { Reference } from './markdown/types.d.ts' */
/** @import { Tone } from '../types.d.ts' */

/** @type {Record<string,[Tone,string]>} */
const labels = {
  added: ['ok', 'plus'],
  changed: ['info', 'edit'],
  fixed: ['warn', 'check'],
  security: ['danger', 'security'],
};

/**
 * Resolve references only against a known repository or an explicit link.
 * @param {Reference} ref - Markdown reference
 * @param {string} [repo] - GitHub owner and repository
 * @returns {{ href: string; label: string } | { href: string; label?: undefined } | null} Resolve references only against a known repository or an explicit link.
 */
const reference = ({ kind, value }, repo) => {
  if (kind === 'url') {
    const link =
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/(\d+)|commit\/([a-f\d]{7,40}))\/?$/i.exec(
        value
      );
    return link
      ? { href: value, label: link[1] ? `#${link[1]}` : link[2].slice(0, 7) }
      : null;
  }
  if (kind === 'issue') {
    const [target, id] = value.split('#');
    return target || repo
      ? { href: `https://github.com/${target || repo}/issues/${id}` }
      : null;
  }
  return repo && kind === 'commit' && /[a-f]/i.test(value)
    ? {
        href: `https://github.com/${repo}/commit/${value}`,
        label: value.slice(0, 7),
      }
    : null;
};

/**
 * A version and its publication date, when the source provides one.
 * @param {{release:Release, installed?:string|null, fresh:boolean}} props - Version metadata
 * @returns {Markup} Markup for the row, or no content when hidden.
 */
const Version = ({ release, installed, fresh }) => {
  const url = imageTarget(release.url ?? '');
  const at = Date.parse(release.date ?? '');
  let time = null;
  if (Number.isFinite(at)) {
    time = /^\d{4}-\d{2}-\d{2}$/.test(release.date ?? '')
      ? html`<time datetime=${release.date}
          >${calendarDate(release.date ?? '')}</time
        >`
      : html`<${Time} exact at=${at} />`;
  }
  return html`<div class="row release-version">
    <${Badge}>${release.version}<//>
    ${installed && releaseOrder(release.version, installed) === 0 ? html`<${Badge} tone="info">Current<//>` : null}
    ${fresh ? html`<${Badge} tone="ok">New<//>` : null}
    ${sectionsFor(release, '', true).length ? html`<${Badge} tone="danger" icon="security">Security<//>` : null}
    ${url ? html`<a href=${url} target="_blank" rel="noopener noreferrer">${time ?? 'View release'}</a>` : time}
  </div>`;
};

/**
 * @param {{section:Section,repo?:string}} props - One group of changes
 * @returns {Markup} Markup for the release section, or no content when hidden.
 */
const Changes = ({ section, repo }) => {
  const style = labels[section.label.toLowerCase()];
  return html`<div class="release-section">
    ${style ? html`<${Badge} tone=${style[0]} icon=${style[1]}>${section.label}<//>` : null}
    <${Markdown}
      source=${section.source}
      variant="compact"
      resolveReference=${(/** @type {Reference} */ ref) => reference(ref, repo)}
    />
  </div>`;
};

/**
 * @param {Release[]} releases - History
 * @param {string} query - Search text
 * @param {boolean} security - Security entries only
 * @param {string|null} [since] - Comparison version
 * @returns {{ release: Release; sections: Section[]; fresh: boolean }[]} Release notes with sections and an indicator for versions newer than the comparison version.
 */
const matching = (releases, query, security, since) =>
  releases.flatMap(release => {
    const sections = sectionsFor(release, query, security);
    const fresh = Boolean(since && releaseOrder(release.version, since) > 0);
    return (query.trim() || security) && !sections.length
      ? []
      : [{ release, sections, fresh }];
  });

/**
 * @param {{query:string,setQuery:(value:string)=>void,security:boolean,setSecurity:(value:boolean)=>void}} props - What narrows the notes
 * @returns {Markup} Markup for “Search release notes”.
 */
const NoteFilters = ({ query, setQuery, security, setSecurity }) =>
  html`<div class="row">
    <${SearchField}
      label="Search release notes"
      placeholder="Search release notes"
      value=${query}
      onChange=${setQuery}
    />
    <${CheckField}
      label="Security fixes only"
      checked=${security}
      onChange=${setSecurity}
    />
  </div>`;

/**
 * @param {{filtering:boolean,reset:()=>void}} props - Whether a filter hides the notes
 * @returns {Markup} Markup for “No matching changes”.
 */
const NoNotes = ({ filtering, reset }) =>
  filtering
    ? html`<${FilteredEmpty} title="No matching changes" onReset=${reset} />`
    : html`<p class="muted" role="status">No release notes supplied.</p>`;

/**
 * A newest-first timeline. The previous installation can differ from the
 * running version when showing the dialog immediately after an upgrade.
 * @param {{releases:Release[],installed?:string|null,since?:string|null,repo?:string,searchable?:boolean}} props - History and comparison
 * @returns {Markup} Markup for the note filters, or no content when hidden.
 */
export const ReleaseNotes = ({
  releases,
  installed,
  since = installed,
  repo,
  searchable = false,
}) => {
  const [query, setQuery] = useState('');
  const [security, setSecurity] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const filtering = Boolean(query.trim() || security);
  const results = useMemo(
    () => matching(releases, query, security, since),
    [releases, query, security, since]
  );
  const count = results.filter(row => row.fresh).length;
  const visible =
    expanded || filtering ? results : results.slice(0, Math.max(1, count));
  const hidden = results.length - visible.length;
  return html`<div class="release-notes">
    ${count ? html`<strong>What's new since your version (${since})</strong>` : null}
    ${searchable && html`<${NoteFilters} ...${{ query, setQuery, security, setSecurity }} />`}
    ${
      !visible.length &&
      html`<${NoNotes}
        filtering=${filtering}
        reset=${() => {
          setQuery('');
          setSecurity(false);
        }}
      />`
    }
    ${visible.map(
      ({ release, sections, fresh }) =>
        html`<div class="release-entry">
          <${Version}
            release=${release}
            installed=${installed}
            fresh=${fresh}
          />
          ${sections.length ? sections.map(section => html`<${Changes} section=${section} repo=${repo} />`) : html`<p class="muted">No release notes supplied.</p>`}
        </div>`
    )}
    ${hidden ? html`<button type="button" class="small" onClick=${() => setExpanded(true)}>Show ${hidden} earlier ${countWords(hidden, 'version')}</button>` : null}
  </div>`;
};
