/** @typedef {'Target'|'Work'|'Both'|'New'|'Removed'} Source */
/** @typedef {{source:Source, text:string}} Run */

/** Match exact lines by occurrence so repeated lines cannot reuse a match.
 * @param {{main?:string,incoming?:string,resolution?:string}} hunk - Recorded versions
 * @returns {Run[][]} Target, work and (when recorded) resolution */
export function conflictLines({ main = '', incoming = '', resolution }) {
  const versions = [main, incoming];
  if (resolution !== undefined) {
    versions.push(resolution);
  }
  const lines = versions.map(text => text.match(/[^\n]*\n|[^\n]+$/g) ?? []);
  const counts = lines.map(version =>
    Map.groupBy(version, line => line.replace(/\r?\n$/u, ''))
  );
  return lines.map((version, index) => {
    const seen = new Map();
    /** @type {Run[]} */
    const runs = [];
    for (const text of version) {
      const key = text.replace(/\r?\n$/u, '');
      const occurrence = (seen.get(key) ?? 0) + 1;
      seen.set(key, occurrence);
      const [target, work, kept] = counts.map(
        count => (count.get(key)?.length ?? 0) >= occurrence
      );
      /** @type {Source} */
      let source = 'Both';
      if (target !== work) {
        source = target ? 'Target' : 'Work';
      } else if (index === 2 && !target) {
        source = 'New';
      } else if (resolution !== undefined && !kept) {
        source = 'Removed';
      }
      const last = runs.at(-1);
      if (last?.source === source) {
        last.text += text;
      } else {
        runs.push({ source, text });
      }
    }
    return runs;
  });
}
