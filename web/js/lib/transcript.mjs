import {
  claudeBlocks,
  claudeFailed,
  parseItem,
  parseJsonLine,
} from './provider-lines.mjs';
import { awaitsCredential, redactText as clean } from './redact.mjs';

/**
 * @typedef {object} Entry
 * @property {'message'|'command'|'reasoning'|'tool'|'plain'} kind
 * @property {number} [key] - Stable across command updates and tail eviction
 * @property {string} text
 * @property {string} [output]
 * @property {string} [stderr]
 * @property {string} [status]
 * @property {boolean} [failed]
 * @property {number} [duration]
 */

/**
 * Removes the shell wrapper without interpreting shell syntax.
 * @param {unknown} value - Command line
 * @returns {string} Script as entered
 */
const script = value => {
  const line = clean(value);
  const match = /^(?:\S*\/)?(?:bash|sh|zsh) -l?c (['"])(.*)\1$/su.exec(line);
  return match
    ? match[2].replaceAll("'\\''", "'").replaceAll(`'"'"'`, "'")
    : line;
};

/** @typedef {{push:(entry:Entry,id?:unknown,done?:boolean)=>void,pending:Map<string,Entry>,lastMessage:string}} State */

/** @param {Record<string,any>} event - Codex event
 * @param {State} state - Active stream */
const codex = (event, { push, pending }) => {
  if (event.type === 'turn.failed') {
    push({
      kind: 'plain',
      failed: true,
      text: `Turn failed: ${
        clean(event.error?.message ?? event.error) || 'Unknown error'
      }`,
    });
    return;
  }
  const item = event.item;
  if (
    !item ||
    !['item.started', 'item.updated', 'item.completed'].includes(event.type)
  ) {
    return;
  }
  const done = event.type === 'item.completed';

  if (item.type === 'command_execution') {
    const entry = commandResult(
      item.exit_code,
      item.status === 'failed',
      item.duration_ms,
      { output: item.aggregated_output, stderr: item.stderr }
    );
    push(
      {
        kind: 'command',
        text: script(item.command) || pending.get(item.id)?.text || 'Shell',
        ...entry,
        status: done ? entry.status : 'Running',
      },
      item.id,
      done
    );
  } else {
    codexActivity(item, parseItem(item), push, done);
  }
};

/**
 * @param {Record<string,any>} item - Non-command item
 * @param {ReturnType<typeof parseItem>} parsed - Provider event
 * @param {State['push']} push - Row sink
 * @param {boolean} done - Completed item
 */
const codexActivity = (item, parsed, push, done) => {
  if (item.type === 'file_change') {
    if (done) {
      fileChanges(item.changes, push);
    }
  } else if (parsed?.type === 'tool') {
    push(
      {
        kind: 'tool',
        text: [clean(parsed.name), clean(item.arguments?.path ?? item.query)]
          .filter(Boolean)
          .join(' '),
      },
      item.id,
      done
    );
  } else if (done && item.type === 'reasoning') {
    push({ kind: 'reasoning', text: clean(item.text) });
  } else if (done && parsed?.type === 'text') {
    push({ kind: 'message', text: clean(parsed.text) });
  } else if (parsed?.message) {
    push({ kind: 'plain', text: clean(parsed.message) });
  }
};

/**
 * @param {unknown} changes - Codex patch entries
 * @param {State['push']} push - Row sink
 */
const fileChanges = (changes, push) => {
  if (Array.isArray(changes)) {
    for (const change of changes) {
      push({
        kind: 'tool',
        text: `${clean(change?.kind) || 'Edit'} ${clean(change?.path)}`,
      });
    }
  }
};

/** @param {Record<string,any>} event - Claude event
 * @param {State} state - Active stream */
const claude = (event, { push, pending, lastMessage }) => {
  const result = clean(event.result);
  if (event.type === 'result' && claudeFailed(event)) {
    const reason = [clean(event.subtype), result].filter(Boolean).join(': ');
    push({
      kind: 'plain',
      failed: true,
      text: reason ? `Failed: ${reason}` : 'Failed',
    });
  } else if (event.type === 'result' && result && result !== lastMessage) {
    push({ kind: 'message', text: result });
  }
  if (event.type !== 'assistant' && event.type !== 'user') {
    return;
  }
  for (const block of claudeBlocks(event.message)) {
    if (block?.type === 'tool_result') {
      const previous = pending.get(block.tool_use_id);
      if (previous?.kind !== 'command') {
        continue;
      }
      push({ ...previous, ...claudeResult(event, block) }, block.tool_use_id);
    } else if (event.type === 'assistant') {
      assistantBlock(block, push);
    }
  }
};

/**
 * Some Bash failures report their exit code only in the first result line.
 * @param {Record<string,any>} block - Claude tool result
 * @returns {number|undefined} Explicit exit code
 */
const reportedExitCode = block => {
  if (!block.is_error || typeof block.content !== 'string') {
    return undefined;
  }
  const match = /^Exit code (\d+)(?:\r?\n|$)/u.exec(block.content);
  return match ? Number(match[1]) : undefined;
};

/**
 * @param {Record<string,any>} event - Claude user event
 * @param {Record<string,any>} block - Bash result
 * @returns {Partial<Entry>} Command updates
 */
const claudeResult = (event, block) => {
  const result = event.tool_use_result ?? {};
  const output = Array.isArray(block.content)
    ? block.content
        .map((/** @type {any} */ part) => clean(part?.text))
        .join('\n')
    : block.content;
  return commandResult(
    result.exitCode ?? result.exit_code ?? reportedExitCode(block),
    Boolean(block.is_error),
    result.durationMs ?? result.duration_ms ?? event.duration_ms,
    { output, stderr: result.stderr }
  );
};

/**
 * @param {Record<string,any>} block - Assistant content
 * @param {State['push']} push - Row sink
 */
const assistantBlock = (block, push) => {
  if (block?.type === 'text') {
    push({ kind: 'message', text: clean(block.text) });
  }
  if (block?.type === 'thinking') {
    push({ kind: 'reasoning', text: clean(block.thinking) });
  }
  if (block?.type === 'tool_use') {
    const input = block.input;
    if (block.name === 'Bash') {
      push(
        { kind: 'command', text: script(input?.command), status: 'Running' },
        block.id,
        false
      );
    } else {
      push({
        kind: 'tool',
        text: [clean(block.name), clean(input?.file_path ?? input?.path)]
          .filter(Boolean)
          .join(' '),
      });
    }
  }
};

/**
 * @param {unknown} code - Exit code if reported
 * @param {boolean} error - Provider failure flag
 * @param {unknown} duration - Elapsed milliseconds
 * @param {{output:unknown,stderr:unknown}} streams - Combined output and optional error stream
 * @returns {Partial<Entry>} Command updates
 */
const commandResult = (code, error, duration, { output, stderr }) => {
  const failed = error || (Number.isInteger(code) && code !== 0);
  let status = failed ? 'Failed' : 'Completed';
  if (Number.isInteger(code)) {
    status = `exit ${code}`;
  }
  return {
    failed,
    status,
    output: clean(output),
    ...(stderr ? { stderr: clean(stderr).trimEnd() } : {}),
    duration:
      typeof duration === 'number' && Number.isFinite(duration)
        ? duration
        : undefined,
  };
};
/**
 * Matches results to starts, including interleaved Claude tool calls. Each
 * update carries the previous row so consumers can replace it or print a delta.
 * @param {string} provider - Job provider
 * @param {(entry:Entry, previous?:Entry)=>void} emit - Receives row updates
 * @returns {(chunk:string, final?:boolean)=>void} Feed arbitrary SSE chunks
 */
export const transcript = (provider, emit) => {
  let buffer = '';
  let awaitingCredential = false;
  let lastMessage = '';
  /** @type {Map<string,Entry>} */
  const pending = new Map();

  /**
   * @param {Entry} entry - New row
   * @param {unknown} [id] - Provider item or tool id
   * @param {boolean} [done] - Last update
   */
  const push = (entry, id, done = true) => {
    const key = typeof id === 'string' ? id : '';
    const previous = pending.get(key);
    if (key && !done) {
      pending.set(key, entry);
    } else {
      pending.delete(key);
    }
    if (entry.kind === 'message') {
      lastMessage = entry.text;
    }
    emit(entry, previous);
  };

  /** @param {string} line - Unstructured output, possibly a continued header */
  const plain = line => {
    let text = clean(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (awaitingCredential) {
      text = text.replace(/^(\s*)\S.*/u, '$1[redacted]');
    }
    if (text.trim()) {
      awaitingCredential = awaitsCredential(line);
    }
    push({ kind: 'plain', text });
  };

  return (chunk, final = false) => {
    const lines = (buffer + chunk).split('\n');
    buffer = final ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      if (!line) {
        continue;
      }
      const event = parseJsonLine(line);
      if (!event || (provider !== 'claude' && provider !== 'codex')) {
        plain(line);
        continue;
      }
      awaitingCredential = false;
      if (event.type === 'error') {
        push({
          kind: 'plain',
          text:
            clean(event.message ?? event.error?.message ?? event.error) ||
            'Error',
        });
      } else if (provider === 'claude') {
        claude(event, { push, pending, lastMessage });
      } else {
        codex(event, { push, pending, lastMessage });
      }
    }
  };
};

/**
 * @param {Entry} row - Retained row
 * @returns {number} The character cost of the transcript row including its separator.
 */
const rowSize = row => row.text.length + (row.output?.length ?? 0) + 1;

/**
 * Collects updates in start order, bounding retained output for live jobs.
 * @param {string} provider - Job provider
 * @param {number} [limit] - Approximate character budget
 * @returns {(chunk:string, final?:boolean)=>Entry[]} Snapshot after each chunk
 */
export const transcriptRows = (provider, limit = Infinity) => {
  /** @type {Entry[]} */
  const rows = [];
  let size = 0;
  let sequence = 0;
  const feed = transcript(provider, (row, previous) => {
    row.key = previous?.key ?? sequence++;
    const index = previous ? rows.indexOf(previous) : -1;
    if (index >= 0) {
      size -= rowSize(rows[index]);
      rows[index] = row;
    } else {
      rows.push(row);
    }
    size += rowSize(row);
    while (size > limit && rows.length > 1) {
      size -= rowSize(rows[0]);
      rows.shift();
    }
  });
  return (chunk, final) => {
    feed(chunk, final);
    return rows.slice();
  };
};
