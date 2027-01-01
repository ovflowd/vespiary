import { cutText } from '#core/text.mjs';

import { ALERT_CHARS, REQUEST_TITLE_CHARS, TITLE_CHARS } from './constants.mjs';
import { jobTitle, short } from './progress-lines.mjs';
import { answerRequest, oneLine, openPage, safeLabel, todo } from './style.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Project, Services } from '#services/types.d.ts' */

/**
 * @param {unknown} data - The alert's data
 * @returns {boolean} Whether the token guard raised it
 */
export const isOfToken = data =>
  String(/** @type {any} */ (data)?.kind).startsWith('token.');

/**
 * The chat text of an alert: its title with the subject, unless the producer
 * wrote a broadcast text of its own, which keeps its lines. Titles and security
 * texts can name what a job or a repository chose, so each stays on one line.
 *
 * @param {Record<string, any>} data - The alert event's public data
 * @returns {string} The text, clipped for chat
 */
const alertText = data => {
  // Who called and what was tried stand under the title.
  if (isOfToken(data)) {
    const lines = [data.alertTitle, data.text].filter(Boolean).map(oneLine);

    return cutText(lines.join('\n'), ALERT_CHARS);
  }
  const security = data.kind === 'security';
  const broadcast = Boolean(data.broadcast && data.text);

  if (data.alertTitle && !security && !broadcast) {
    const titled = [data.subjectTitle, data.alertTitle].filter(Boolean);

    return cutText(oneLine(titled.join(' · ')), ALERT_CHARS);
  }
  const text = String(data.text ?? data.kind ?? 'alert');

  return cutText(broadcast && !security ? text : oneLine(text), ALERT_CHARS);
};

// Not inside a link or a path, where the whole id is needed.
const FULL_ID = /(?<![/\w-])[jr]_[a-z0-9]{20,30}(?![/\w-])/gi;

/**
 * The project of an alert about a project itself. It only names it: these
 * alerts go to the owners.
 *
 * @param {Services} services - Projects
 * @param {VespiaryEvent} event - The `alert` event
 * @returns {Promise<Project | null>} The project, when it still exists
 */
const subjectProject = async (services, { subjectKind, subjectId }) => {
  if (subjectKind !== 'project' || !subjectId) {
    return null;
  }
  // Looking one up refuses broken settings, which some of these alerts report.
  const projects = await services.projects.list();
  return projects.find(project => project.id === subjectId) ?? null;
};

/**
 * What an alert is about: the project and what happened, behind each other. The
 * job's id stands in for a title that chat cannot show.
 *
 * @param {Record<string, any>} data - The alert's public data
 * @param {{ jobId: string | null, title: string | null, project?: string }} about
 * - The job, its title when chat can show it, and the project's name
 * @returns {string} One line, or two with the job's id
 */
const whatLine = (data, { jobId, title, project }) => {
  const what = alertText(title ? { ...data, subjectTitle: null } : data);
  const where = project && safeLabel(project, TITLE_CHARS);
  const line = (
    where && !what.includes(where) ? `${where} · ${what}` : what
  ).replaceAll(FULL_ID, id => short(id));
  return jobId && !title && !line.includes(short(jobId))
    ? `${line}\nJob ${short(jobId)}`
    : line;
};

/**
 * What to do about an alert, or where to look.
 *
 * @param {string} line - What happened, which can say what to do itself
 * @param {{ category: string, jobId?: string, requestId?: string,
 * publicUrl: string | null | undefined }} alert - What it is about
 * @returns {string | null} The last line, when there is anything to do
 */
const nextLine = (line, { category, jobId, requestId, publicUrl }) => {
  if (requestId) {
    return answerRequest(publicUrl, requestId);
  }
  if (category === 'warnings' && jobId) {
    return todo(openPage(publicUrl, `/jobs/${jobId}`, 'the job'));
  }
  if (category !== 'errors' && category !== 'questions') {
    return null;
  }
  if (line.includes(`\n${todo('')}`)) {
    return publicUrl
      ? `[See Alerts](${new URL('/alerts', publicUrl).href})`
      : null;
  }
  return todo(openPage(publicUrl, '/alerts', 'Alerts'));
};

/**
 * What happened, in which project and to which job or request, and where to
 * look when a person has to. Full ids become the short ones chat uses
 * everywhere.
 *
 * @param {Services} services - Settings, jobs and projects
 * @param {VespiaryEvent} event - The `alert` event
 * @param {{ data: Record<string, any>, category: string, project: Project | null }} alert
 * - Its public data, chat category and the project of its job
 * @returns {Promise<{ title: string | null, text: string }>} The title of the
 * job or request and the body
 */
export const alertBody = async (
  services,
  event,
  { data, category, project }
) => {
  const jobId = [data.jobId, event.subjectId].find(
    id => typeof id === 'string' && id.startsWith('j_')
  );
  let title = null;
  if (jobId) {
    const known = await jobTitle(services, jobId);
    title = safeLabel(data.subjectTitle ?? known, TITLE_CHARS);
  }
  const requestId = data.kind === 'request.blocker' && data.requestId;
  if (requestId) {
    const request = await services.requests.get(requestId);
    title = safeLabel(request.title, REQUEST_TITLE_CHARS);
  }
  let about = project;
  if (!about) {
    about = await subjectProject(services, event);
  }
  const line = whatLine(data, { jobId, title, project: about?.name });

  const { publicUrl } = await services.settings.get('instance');
  // A token is allowed and revoked where the tokens are, not under Alerts.
  const next = isOfToken(data)
    ? todo(openPage(publicUrl, '/system', 'API tokens under System'))
    : nextLine(line, { category, jobId, requestId, publicUrl });
  return { title, text: next ? `${line}\n${next}` : line };
};
