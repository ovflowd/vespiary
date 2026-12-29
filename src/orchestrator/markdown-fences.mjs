/**
 * @param {string} line - Terminal row
 * @returns {string | undefined} Fence marker, including one at the start of a reply
 */
const fenceMarker = line => /^\s*(?:[⏺●•]\s*)?(`{3,}|~{3,})/u.exec(line)?.[1];

/**
 * @param {string[]} lines - Transcript rows
 * @param {{open?:boolean, keepOpener?:boolean, endTurn?:(i:number) => boolean}} [options] - Which fence rows to mask and where a provider turn ends
 * @returns {string[]} Rows outside Markdown code fences
 */
export const withoutCode = (
  lines,
  { open = false, keepOpener = false, endTurn = () => false } = {}
) => {
  const visible = [...lines];
  let fence = '';
  let start = 0;
  for (const [i, line] of lines.entries()) {
    const maskFrom = keepOpener ? start + 1 : start;
    if (fence && endTurn(i)) {
      visible.fill('', maskFrom, i);
      fence = '';
    }
    const marker = fenceMarker(line);
    if (!marker) {
      continue;
    }
    if (!fence) {
      fence = marker;
      start = i;
    } else if (marker.startsWith(fence) && line.trim() === marker) {
      visible.fill('', maskFrom, i + 1);
      fence = '';
    }
  }
  if (fence && open) {
    visible.fill('', start);
  }
  return visible;
};
