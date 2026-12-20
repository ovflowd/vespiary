/** @type {[string,RegExp][]} */
const classes = [
  [
    'stale concurrent edit',
    /stale(?! (?:lease|retry))|concurrent (?:edit|update|save)|lost update|if-match|optimistic lock|overwrite[sd]? (?:a )?(?:newer|another)/i,
  ],
  ['draft loss', /draft|unsaved (?:change|edit|input)|form reset/i],
  [
    'missing authorization check',
    /authori[sz]|permission|access control|owner.only|role check/i,
  ],
  ['lease/retry race', /\blease|retr(?:y|ied|ies)|requeue|fencing/i],
];

/** Ignore locations that drift between commits and group related component sites.
 * @param {string} text - One complete blocker */
function identity(text) {
  const file =
    text.match(
      /(?<![\w@.-])(?:[\w@.-]+(?:\/[\w@.-]+)+(?=:\d+|\b)|[\w.-]+\.\w+(?=:\d+))/
    )?.[0] ?? '';
  const component = file.includes('/')
    ? file.slice(0, file.lastIndexOf('/'))
    : file;
  const title = text
    .split('\n')[0]
    .replaceAll(/^[\d.)\s]+|[a-f0-9]{40,64}|:\d+/gi, '')
    .trim()
    .toLowerCase();
  const cause = classes.find(([, pattern]) => pattern.test(text))?.[0] ?? title;
  return { file, component, cause };
}

/** @param {string[]} blockers - Report order establishes stable blocker ids */
export function consolidate(blockers) {
  const groups = new Map();
  for (const [index, text] of blockers.entries()) {
    const { component, cause } = identity(text);
    const key = [component, cause].filter(Boolean).join(' — ');
    const ids = groups.get(key) ?? [];
    ids.push(`B${index + 1}`);
    groups.set(key, ids);
  }
  return Array.from(
    groups,
    ([key, ids]) => `${key.slice(0, 160)}: ${ids.join(', ')}`
  );
}

/** @param {string[]} blockers - Current report
 * @param {import('./prompts.mjs').Round} [previous] - Last completed review */
export function recurring(blockers, previous) {
  const fixed = new Set(
    previous?.blockers.flatMap((text, i) => {
      const { file, cause } = identity(text);
      return previous.responses?.[i]?.status === 'fixed'
        ? [JSON.stringify([file, cause])]
        : [];
    })
  );
  return blockers.flatMap((text, i) => {
    const { file, cause } = identity(text);
    return fixed.has(JSON.stringify([file, cause])) ? [`B${i + 1}`] : [];
  });
}
