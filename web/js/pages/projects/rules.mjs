import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { PageHeader } from '../../components/ui/page-header.mjs';
import { api } from '../../lib/api.mjs';
import { clusterPush } from '../../lib/branch-push.mjs';
import { html } from '../../lib/html.mjs';
import { projectRules } from '../../lib/project-rules.mjs';
import { waitingNow } from '../../lib/project-waiting.mjs';
import { useMergeQueue } from '../../lib/queue-resource.mjs';
import { may, QUEUE_OPERATORS } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RuleSection } from '../../lib/project-rules.mjs' */

/** The settings the sentences are built from. */
const SECTIONS = ['landing', 'mergeQueue', 'swarm', 'messaging', 'gitPolicy'];

/**
 * @param {string} id - The project
 * @returns {ReturnType<typeof useResource<any>>} The project and the settings
 * of all projects, kept fresh
 */
const useRuleFacts = id =>
  useResource(
    async signal => {
      const [project, ...settings] = await Promise.all([
        api.get(`/projects/${encodeURIComponent(id)}`, { signal }),
        ...SECTIONS.map(name => api.get(`/settings/${name}`, { signal })),
      ]);
      const values = settings.map((entry, i) => [SECTIONS[i], entry.value]);

      return { project, ...Object.fromEntries(values) };
    },
    [id],
    { events: ['changed.project', 'settings.changed'] }
  );

/**
 * @param {{ section: RuleSection }} props - A section and its sentences
 * @returns {Markup} The card
 */
const Rules = ({ section }) =>
  html`<${Card} title=${section.title}>
    <ul class="stack rule-lines">
      ${section.lines.map(line => html`<li>${line}</li>`)}
    </ul>
  <//>`;

/**
 * @param {{ waiting: ReturnType<typeof waitingNow> }} props - What waits
 * @returns {Markup} The card
 */
const Waiting = ({ waiting }) =>
  html`<${Card} title="Waiting now">
    ${
      waiting.length
        ? html`<ul class="stack rule-lines">
            ${waiting.map(
              item =>
                html`<li key=${item.id}>
                  <strong class="data-string">${item.title}</strong>
                  <div class="small data-string">${item.reason}</div>
                </li>`
            )}
          </ul>`
        : html`<p class="muted">Nothing waits in the merge queue.</p>`
    }
    <p class="small"><a href=${href('/queue?view=merge')}>Merge queue</a></p>
  <//>`;

/**
 * What a project's settings make Vespiary do, to read. Nothing is changed
 * here.
 *
 * @param {{ id: string }} props - The project's id or name
 * @returns {Markup} The page
 */
export const ProjectRulesPage = ({ id }) => {
  const facts = useRuleFacts(id);
  const queues = useMergeQueue();
  const project = facts.data?.project;
  const queued =
    project?.sourceKind === 'git' && may(QUEUE_OPERATORS, project.id);
  const lanes = queued ? (queues.data ?? null) : null;
  const sections = project
    ? projectRules({
        ...facts.data,
        lanes,
        clusterPushes: clusterPush(project.sourceKind),
      })
    : [];

  return html`<${PageHeader}
      title=${project ? `Rules of ${project.name}` : 'Project rules'}
      description="What Vespiary does here by itself, and when it asks a person."
    >
      ${
        project &&
        may('manage', project) &&
        html`<a href=${href(`/projects?edit=${encodeURIComponent(project.id)}`)}
          >Change them</a
        >`
      }
    <//>
    <div class="stack">
      <p class="small"><a href=${href('/projects')}>All projects</a></p>
      <${ErrorNotice} error=${facts.error} retry=${facts.reload} />
      ${!facts.data && !facts.error && html`<${SkeletonCard} label="Loading the rules" />`}
      ${sections.map(section => html`<${Rules} key=${section.title} section=${section} />`)}
      ${lanes && html`<${Waiting} waiting=${waitingNow(lanes, project.id)} />`}
    </div>`;
};
