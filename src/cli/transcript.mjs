import { transcript } from '#web/lib/transcript.mjs';

/** @import { Entry } from '#web/lib/transcript.mjs' */
/** @import { Output } from './types.d.ts' */

/**
 * Repeats the heading when another command has taken its place. Keep
 * redirected output free of terminal controls, including provider colours.
 * @param {string} provider - Job provider
 * @param {(text:string)=>void} write - Output sink
 * @param {Output['style']} [style] - TTY formatter
 * @returns {(chunk:string, final?:boolean)=>void} Stream consumer
 */
export const prettyLogs = (provider, write, style) => {
  /** @type {Entry | undefined} */
  let current;
  return transcript(provider, (row, previous) => {
    if (row.kind === 'command') {
      if (!previous || (previous !== current && row.status !== 'Running')) {
        write(`$ ${row.text}\n`);
      }
      if (!previous || previous === current) {
        current = row;
      }
      if (row.status === 'Running') {
        return;
      }
      if (row.output) {
        write(row.output.endsWith('\n') ? row.output : `${row.output}\n`);
      }
      const duration =
        row.duration === undefined ? '' : ` · ${row.duration} ms`;
      const label = `[${row.status}${duration}]`;
      const badge = style ? style(row.failed ? 'red' : 'green', label) : label;
      current = undefined;
      write(`${badge}\n`);
    } else if (!previous) {
      const prefix = row.kind === 'reasoning' ? 'Reasoning: ' : '';
      write(`${prefix}${row.text}\n`);
    }
  });
};
