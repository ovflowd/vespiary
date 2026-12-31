/**
 * A project's rules in plain sentences: what Vespiary does there by itself and
 * when it asks a person. It resolves the settings as the server does, and says
 * less where the settings alone cannot tell.
 */

import { plural } from './format.mjs';
import { isFileProject } from './project-sources.mjs';

/**
 * @typedef {object} RuleFacts
 * @property {any} project - The project as `GET /projects/:id` returns it
 * @property {{ minApprovals: number, countOwnApprovals: boolean }} landing -
 * The landing settings of all projects
 * @property {Record<string, any>} mergeQueue - The queue settings of all
 * projects
 * @property {any} swarm - The swarm settings
 * @property {any} messaging - The messaging settings
 * @property {any} gitPolicy - The delivery settings of all projects
 * @property {any[] | null} lanes - The project's merge queues, null when the
 * viewer may not see them or they are not read yet
 * @property {boolean} clusterPushes - Whether cluster nodes push job branches
 */

/** @typedef {{ title: string, lines: string[] }} RuleSection */

/**
 * The settings in force for one project.
 *
 * @param {RuleFacts} facts - What was read
 * @returns {{ rules: { minApprovals: number, countOwnApprovals: boolean },
 * queue: Record<string, any>, review: Record<string, any>,
 * allowsOrchestrator: boolean, orchestrator: boolean }} The landing rules, the
 * queue and review settings, and whether the orchestrator is allowed here and
 * may in fact approve
 */
export const inForce = ({ project, landing, mergeQueue, swarm }) => {
  const overrides = project.providerOverrides ?? {};
  const rules = { ...landing, ...overrides.rules };
  const own = overrides.review ?? {};

  return {
    rules,
    queue: {
      ...mergeQueue,
      ...(overrides.land && { queueReviewedWork: true, ...overrides.land }),
      ...overrides.mergeQueue,
    },
    review: {
      autoFix: true,
      autoQueue: true,
      ...swarm.review,
      ...own,
      enabled: own.enabled ?? swarm.review.enabled,
      maxRounds: own.maxRounds ?? swarm.review.maxRounds,
    },
    allowsOrchestrator: project.orchestratorApproval?.allowed === true,
    orchestrator:
      rules.minApprovals === 1 &&
      project.orchestratorApproval?.allowed === true,
  };
};

/**
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {boolean} Whether an owner can approve landings in advance
 */
const inAdvance = ({ queue }) =>
  ['standing', 'automatic'].includes(queue.approvalMode);

/**
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {string[]} Who approves a landing
 */
const approvers = force => {
  const { rules, queue, orchestrator } = force;
  const many = rules.minApprovals > 1;
  const people = many
    ? `${rules.minApprovals} different people approve each landing.`
    : 'A person approves each landing.';

  return [
    orchestrator
      ? 'The orchestrator may approve a landing once the checks that GitHub requires pass. Where the branch requires none, a person approves.'
      : people,
    many &&
      force.allowsOrchestrator &&
      'The orchestrator does not approve here, because more than one approval is needed.',
    queue.approvalMode === 'standing' &&
      `An owner can also approve in advance, for ${plural(queue.approvalHours ?? 1, 'hour')} at a time.`,
    queue.approvalMode === 'automatic' &&
      'An owner can also let reviewed work land by itself, until somebody stops that.',
    many &&
      inAdvance(force) &&
      'An approval given in advance counts as one of them.',
    rules.countOwnApprovals
      ? 'An approval from somebody who had a part in the work counts.'
      : 'An approval from somebody who had a part in the work does not count, unless they are the only owner who can approve.',
  ].filter(line => typeof line === 'string');
};

/**
 * @param {RuleFacts} facts - What was read
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {string[]} How work of this kind of project reaches its target
 */
const landingLines = ({ project }, force) => {
  if (isFileProject(project)) {
    return [
      'A person approves every change before Vespiary writes it back to the file storage.',
    ];
  }
  if (project.sourceKind !== 'git') {
    return [
      'Jobs work in this folder itself, and the merge queue does not land their work.',
    ];
  }
  if (!force.queue.enabled) {
    return [
      'The merge queue is off for this project, so Vespiary lands nothing here. Approved work stays on its branch.',
    ];
  }
  if (!project.pushBranches) {
    return [
      'The merge queue needs job branches to be pushed, which is off for this project, so Vespiary lands nothing here. Approved work stays on its branch.',
    ];
  }
  const bases = force.queue.baseBranches ?? [];

  return [
    'Reviewed work lands through the merge queue.',
    ...(bases.length ? [`The queue takes work for ${bases.join(', ')}.`] : []),
    ...approvers(force),
  ];
};

/**
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {string[]} What still asks a person where not everything does
 */
const askLines = force => {
  if (!force.orchestrator && !inAdvance(force)) {
    return [];
  }

  return [
    'Work that Vespiary started by itself needs a person if it changes a file that decides how work is checked, such as a pipeline, a hook or instructions for agents.',
    ...(force.orchestrator
      ? [
          'The orchestrator never approves a change to such a file.',
          'The orchestrator leaves work to a person if whoever asked for it may not approve landings here, or nobody can tell who asked.',
          'It also leaves work to a person if a check fails on the target branch too, or a repair waits for a decision.',
        ]
      : []),
  ];
};

/**
 * @param {RuleFacts} facts - What was read
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {boolean} Whether the merge queue takes this project's work
 */
const queueRuns = ({ project }, { queue }) =>
  project.sourceKind === 'git' &&
  Boolean(queue.enabled) &&
  Boolean(project.pushBranches);

/**
 * @param {Record<string, any>} review - The review settings in force
 * @returns {string} How many rounds of fixes a review gets
 */
const roundsLine = review => {
  const first = Math.min(review.maxRounds, review.maxTotalRounds);
  const more = review.autoExtend && first < review.maxTotalRounds;

  if (more) {
    return `After ${plural(first, 'round')} it adds ${review.autoExtendRounds} at a time while the work gets better, up to ${review.maxTotalRounds} in all. Then it asks a person.`;
  }
  // Without rounds of its own, the release policy asks past the soft limit.
  if (!review.autoExtend && review.convergence === 'converge') {
    const latest = Math.min(first, review.softLimit + 1);

    return `It asks a person after ${plural(latest, 'round')} at the latest.`;
  }

  return `After ${plural(first, 'round')} it asks a person.`;
};

/**
 * @param {RuleFacts} facts - What was read
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {string[]} Whether reviewed work joins the queue by itself, where
 * that is known: a branch can have a choice of its own
 */
const enrollLines = ({ project, lanes }, { queue, review }) => {
  const waits =
    'Work that passes this review waits until a person adds it to the merge queue.';
  if (!review.autoQueue) {
    return [waits];
  }
  if (!lanes) {
    return [];
  }
  const own = project.providerOverrides?.mergeQueue?.queueReviewedWork;
  const usual = queue.queueReviewedWork || own !== false;
  const each = lanes
    .filter(lane => lane.project === project.id)
    .map(lane => lane.automatic ?? usual);
  const joins = new Set(each.length ? each : [usual]);
  if (joins.size > 1) {
    return [
      'Whether reviewed work joins the merge queue by itself differs between branches.',
    ];
  }

  return joins.has(true)
    ? ['Work that passes this review joins the merge queue by itself.']
    : [waits];
};

/**
 * @param {RuleFacts} facts - What was read
 * @param {ReturnType<typeof inForce>} force - The settings in force
 * @returns {string[]} What happens with finished work
 */
const reviewLines = (facts, force) => {
  const { review } = force;
  if (!review.enabled) {
    return ['Vespiary does not review finished work here by itself.'];
  }
  if (review.paused) {
    return ['Automatic review is paused for all projects.'];
  }

  return [
    'Vespiary reviews finished work by itself.',
    ...(review.autoFix
      ? [
          'It sends the findings back to be fixed.',
          roundsLine(review),
          'It asks sooner when the same problem keeps coming back.',
        ]
      : ['Findings wait for a person.']),
    ...(review.autoShipWhenTriaged && review.convergence === 'converge'
      ? [
          'A second, separate review may decide that what is left need not hold the work back. Vespiary then accepts it with follow-ups, without asking.',
        ]
      : []),
    ...(queueRuns(facts, force) ? enrollLines(facts, force) : []),
    ...(review.autoCleanUp
      ? ['It queues clean-ups of small findings left over by itself.']
      : []),
  ];
};

/**
 * @param {RuleFacts} facts - What was read
 * @returns {string[]} What happens when a check turns red after landing
 */
const repairLines = ({ project }) => {
  if (!project.ci) {
    return [];
  }
  const { ciRepair, ci } = project.providerOverrides ?? {};
  if (ciRepair?.enabled !== true || ci?.observe === false) {
    return ['Vespiary does not repair red checks after landing by itself.'];
  }

  return [
    'When a check turns red after landing, Vespiary repairs broken code by itself, up to 16 jobs a day.',
    'A person approves a repair that changes what CI runs.',
    ...(project.ci.repairsWait ? [`${project.ci.repairsWait}.`] : []),
  ];
};

/** What the delivery settings open for a pushed branch, by `delivery`. */
const PULL_REQUESTS = new Map([
  [
    'pull-request',
    'Vespiary opens a pull request for a finished job’s branch.',
  ],
  [
    'rules',
    'The delivery rules decide which finished jobs get a pull request from Vespiary.',
  ],
]);

/**
 * @param {RuleFacts} facts - What was read
 * @returns {string[]} Where the branches of jobs go
 */
const pushLines = ({ project, clusterPushes, gitPolicy }) => {
  if (project.sourceKind !== 'git') {
    return [];
  }
  if (!clusterPushes && !project.pushBranches) {
    return ['Job branches are not pushed to the Git host.'];
  }
  const delivery =
    project.providerOverrides?.gitPolicy?.delivery ?? gitPolicy.delivery;
  const pull = PULL_REQUESTS.get(delivery);

  return [
    clusterPushes
      ? 'Job branches are pushed to the Git host, because other machines of the cluster fetch them there.'
      : 'Job branches are pushed to the Git host.',
    ...(pull ? [pull] : []),
  ];
};

/**
 * @param {RuleFacts} facts - What was read
 * @returns {string[]} Where somebody learns that Vespiary waits for them
 */
const noticeLines = ({ messaging }) => [
  'What waits for you shows under Approvals and Requests.',
  messaging.channels?.some((/** @type {any} */ channel) => channel.enabled)
    ? 'Chat is connected too, and the notification settings decide what is sent there.'
    : 'No chat is connected to Vespiary.',
];

/**
 * @param {RuleFacts} facts - What was read
 * @returns {RuleSection[]} The sections that say something about the project
 */
export const projectRules = facts => {
  const force = inForce(facts);

  return [
    { title: 'Landing', lines: landingLines(facts, force) },
    {
      title: 'Always left to a person',
      lines: queueRuns(facts, force) ? askLines(force) : [],
    },
    { title: 'Reviews', lines: reviewLines(facts, force) },
    { title: 'Checks after landing', lines: repairLines(facts) },
    { title: 'Pushes', lines: pushLines(facts) },
    { title: 'Who hears about it', lines: noticeLines(facts) },
  ].filter(section => section.lines.length > 0);
};
