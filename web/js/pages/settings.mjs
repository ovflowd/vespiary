import { useMemo } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { Notice } from '../components/notice.mjs';
import { SettingsAccess, SettingsMatches } from '../components/schema-form.mjs';
import { SettingsNav, SettingsSearch } from '../components/settings-nav.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { TabPanel } from '../components/tabs.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin, managerAccess } from '../lib/rights.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import {
  humanize,
  SECTION_DESCRIPTIONS,
  SECTION_LINKS,
} from '../lib/settings-labels.mjs';
import {
  searchSettings,
  settingPaths,
  settingsIndex,
  settingsPath,
} from '../lib/settings-search.mjs';
import { loadSection } from '../lib/settings.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { CapacitySettings } from './settings/capacity.mjs';
import { DashboardSettings } from './settings/dashboard.mjs';
import { MergeProjects } from './settings/merge-project.mjs';
import { SectionEditor, useSectionTabs } from './settings/section-editor.mjs';
import { SignInSettings } from './settings/sign-in.mjs';
import { StandingAnswers } from './settings/standing-answers.mjs';
import { StandingApprovals } from './settings/standing-approvals.mjs';
import { SetupAdvanced } from './setup/action.mjs';

/** @import { Markup, Resource } from '../types.d.ts' */
/** @import { SettingsMatches as Matches } from '../lib/settings-search.mjs' */

/** No search: nothing is marked. */
const NO_MATCHES = new Set();

/** @param {ReturnType<typeof useSectionTabs>} tabs - The form shown
 * @returns {string[]} How the command line reads it and sets each of its values */
const sectionCommands = ({ path, target }) => [
  `vespiary config get ${path}`,
  ...settingPaths(target.schema, path).map(
    key => `vespiary config set ${key} <value>`
  ),
];

/**
 * What a section holds, with a link to what it applies to.
 *
 * @param {{ section: string }} props - The open section
 * @returns {Markup} The line under the title
 */
const SectionDescription = ({ section }) => {
  const link = SECTION_LINKS[section];

  return html`<p class="muted">
    ${SECTION_DESCRIPTIONS[section] ?? ''}${' '}
    ${link ? html`<a class="nowrap" href=${href(link.path)}>${link.label}</a>` : null}
  </p>`;
};

/**
 * The editor of the open section, or a note when there is no such section.
 *
 * @param
 * {{ sections: Record<string, any>, current: string, tab?: string, query: string, matches: Matches | null }}
 * props - Schemas by section, the open one and the entry tab the path names,
 * the search and what it matched
 * @returns {Markup} The card
 */
const SectionCard = ({ sections, current, tab, query, matches }) => {
  const exists = Object.hasOwn(sections, current);
  const entry = useResource(
    () => (exists ? loadSection(current) : Promise.resolve(undefined)),
    [current, exists],
    {
      events: ['settings.changed'],
      intervalMs: current === 'swarm' ? 60_000 : undefined,
    }
  );
  const here = matches?.sections.get(current);
  const tabs = useSectionTabs({
    section: current,
    schema: sections[current],
    tab,
    query,
    matches: here,
  });
  if (!exists) {
    return html`<${Card}>
      <${Empty} title=${`There is no settings section named “${current}”`}>
        <p>Pick a section from the list.</p>
      <//>
    <//>`;
  }

  if (entry.loading) {
    return html`<${SkeletonCard}
      shape="form"
      count=${current === 'swarm' ? 2 : 1}
      label=${`Loading ${humanize(current)}`}
    />`;
  }
  return html`<${Card}
      title=${current === 'mergeQueue' ? 'Merge queue defaults' : humanize(current)}
      actions=${html`<${CliCommands} commands=${sectionCommands(tabs)} />`}
    >
      <${SectionDescription} section=${current} />
      ${
        matches && !here && matches.sections.size > 0
          ? html`<${Notice}
              ><p>Nothing in this section matches “${query}”.</p><//
            >`
          : null
      }
      <${SettingsMatches.Provider} value=${matches?.paths ?? NO_MATCHES}>
        <${SectionEditor}
          section=${current}
          tabs=${tabs}
          matches=${here}
          entry=${entry}
        />
      <//>
    <//>
    ${current === 'swarm' && html`<${CapacitySettings} entry=${entry} />`}
    ${current === 'mergeQueue' && html`<${MergeProjects} />`}`;
};

/**
 * @param {Parameters<typeof SectionCard>[0]} props - Active settings section
 * @returns {Markup} The settings panel selected by the current route
 */
const SelectedSettings = props => {
  if (props.current === 'dashboard') {
    return html`<${DashboardSettings} />
      ${isAdmin() && html`<${SignInSettings} />`}`;
  }
  if (props.current === 'standingApprovals' && isAdmin()) {
    return html`<${StandingApprovals} />`;
  }
  if (props.current === 'requests') {
    return html`<${StandingAnswers} />`;
  }
  return html`<${SectionCard} key=${props.current} ...${props} />
    ${props.current === 'instance' && html`<${SetupAdvanced} />`}`;
};

/**
 * The sections shown, with the dashboard and owner-only ones added.
 *
 * @param {Record<string, any>|undefined} schemaSections - Sections of the settings schema
 * @param {boolean} owner - Whether the viewer administers the instance
 * @returns {Record<string, any>} The visible sections
 */
const visibleSections = (schemaSections, owner) => {
  const visible = { ...schemaSections };

  visible.dashboard = {
    type: 'object',
    properties: {
      liveActivityEvents: { type: 'integer' },
      ...(owner && {
        confirmationMinutes: { type: 'integer' },
        sessionTtlHours: { type: 'integer' },
      }),
    },
  };
  if (owner) {
    visible.standingApprovals = { type: 'object', properties: {} };
  }
  return visible;
};

/**
 * The open section, saying what of it only an owner changes.
 *
 * @param
 * {Parameters<typeof SelectedSettings>[0] & { access: ((path: string) => boolean) | null }}
 * props - What the section shows, and what the viewer may change of it
 * @returns {Markup} The panel
 */
const SectionPanel = ({ access, ...shown }) =>
  html`<${TabPanel} id=${`settings-${shown.current}`} class="stack">
    ${
      access &&
      shown.current !== 'dashboard' &&
      html`<p class="muted small">Greyed settings are an owner’s to change.</p>`
    }
    <${SettingsAccess.Provider} value=${access}>
      <${SelectedSettings} ...${shown} />
    <//>
  <//>`;

/**
 * The settings schema as the viewer sees it: an owner's everything, else what
 * the server says a manager reads and changes.
 *
 * @returns
 * {{ schema: Resource<any>, access: ReturnType<typeof managerAccess> | null, sections: ReturnType<typeof visibleSections> }}
 * The request, what may be changed (null for all of it) and the sections
 */
const useVisibleSettings = () => {
  const schema = useResource(
    signal => api.get('/settings/schema', { signal }),
    []
  );
  const owner = isAdmin();
  const access = useMemo(
    () => (owner ? null : managerAccess(schema.data?.managers)),
    [schema.data, owner]
  );
  const sections = useMemo(
    () => visibleSections(schema.data?.sections, owner),
    [schema.data, owner]
  );

  return { schema, access, sections };
};

/**
 * Every runtime setting, per section, with a search through all of them.
 *
 * @param {{ section?: string, tab?: string }} props - The open section and
 * entry tab, from `/settings/:section/:tab`
 * @returns {Markup} The page
 */
export const SettingsPage = ({ section, tab }) => {
  const { schema, access, sections } = useVisibleSettings();
  const names = Object.keys(sections);
  const current = section ?? names[0];
  const query = location.value.query.get('q') ?? '';
  const index = useMemo(() => settingsIndex(sections), [sections]);
  const matches = searchSettings(index, names, query);

  /**
   * Where a section's link leads: its first tab the search matched, if any.
   *
   * @param {string} name - The section
   */
  const select = name => {
    const first = matches?.sections.get(name)?.entries.keys().next().value;

    navigate(settingsPath(name, first, query), {
      replace: true,
      keepFocus: true,
    });
  };

  /** @type {Markup} */
  let body = schema.error
    ? null
    : html`<${SkeletonCard} shape="form" label="Loading settings" />`;
  if (schema.data && current) {
    body = html`<div class="settings-menu">
      <div class="settings-sidebar">
        <${SettingsSearch}
          query=${query}
          onQuery=${(/** @type {string} */ next) => setQuery({ q: next })}
          matches=${matches}
        />
        <${SettingsNav}
          names=${names}
          current=${current}
          matches=${matches}
          onChange=${select}
        />
      </div>
      <${SectionPanel}
        access=${access}
        sections=${sections}
        current=${current}
        tab=${tab}
        query=${query}
        matches=${matches}
      />
    </div>`;
  }

  return html`<${PageHeader}
      title="Settings"
      description="Dashboard preferences apply to this browser. Other changes apply cluster-wide."
    />
    <${ErrorNotice} error=${schema.error} retry=${schema.reload} />
    ${body}`;
};
