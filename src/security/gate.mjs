import { dirname } from 'node:path';
import { text } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';

import { actorName } from '#core/actors.mjs';
import { shellJoin } from '#core/shell.mjs';
import { gateKind, scrubApproval } from '#services/approval-input.mjs';

import { requestApproval } from './approval-client.mjs';
import { writeAudit } from './audit.mjs';
import { describeCall, displayCommand, summarize } from './call-text.mjs';
import {
  DEFAULT_APPROVAL_TIMEOUT_SEC,
  EDIT_TOOLS,
  GATE_MATCHER,
  HOOK_TIMEOUT_SLACK_SEC,
  MAX_APPROVAL_CHANGE,
  MAX_APPROVAL_COMMAND,
  MIN_APPROVAL_TIMEOUT_SEC,
  SHELL_TOOLS,
} from './constants.mjs';
import {
  changeSize,
  displayChange,
  editChange,
  maskChange,
  maskedPart,
} from './edit-change.mjs';
import {
  hookInputSchema,
  loadGateConfig,
  rulesFromConfig,
} from './gate-config.mjs';
import { classifyTool, maskSecrets } from './gate-rules.mjs';
import { hookPaths } from './hook-entry.mjs';

/**
 * @import {
 *   ApprovalOutcome,
 *   ApprovalRequest,
 *   ClaudeGateSettings,
 *   EditChange,
 *   GateConfig,
 *   GateResult,
 *   GateVerdict,
 *   HookInput,
 *   ToolInput,
 * } from './types.d.ts'
 */

/**
 * The JSON a PreToolUse hook prints to make a decision.
 *
 * @param {'allow' | 'deny' | 'ask'} decision - The permission decision
 * @param {string} reason - Why, shown to the agent (and the human, for `ask`)
 * @returns {string} The hook's output
 */
export const hookOutput = (decision, reason) =>
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  });

/**
 * Who decided an approval, in words.
 *
 * @param {ApprovalOutcome} approval - The approval's outcome
 * @returns {string} e.g. `alice`
 */
const decider = ({ decidedBy }) =>
  decidedBy ? actorName(decidedBy) : 'a human';

/**
 * Why an approval did not allow the call, in words.
 *
 * @param {ApprovalOutcome} approval - The approval's outcome
 * @param {number} timeoutSec - How long it waited
 * @returns {string} The explanation
 */
const notApprovedBecause = (approval, timeoutSec) => {
  const minutes = Math.round(timeoutSec / 60);
  const by = decider(approval);
  /** @type {Record<string, string>} */
  const outcome = {
    denied: `denied by ${by} (ref ${approval.ref})`,
    cancelled: `cancelled by ${by} (ref ${approval.ref})`,
    expired: `nobody approved it within ${minutes} min (ref ${approval.ref})`,
    pending: `nobody approved it within ${minutes} min (ref ${approval.ref})`,
    unreachable: 'the approval service could not be reached',
    error: 'the approval request failed',
  };

  return outcome[approval.state] ?? approval.state;
};

/**
 * Why a call was not even sent for approval: masking would hide a part of it.
 *
 * @param {string} why - The matched rules
 * @param {unknown} seen - What an approver would see of the call
 * @param {string} [retry] - What to try instead
 * @returns {string} The explanation, and what the agent can do
 */
const hiddenReason = (why, seen, retry = '') =>
  `Not sent for approval: ${why}, and an approver would not see all of it, because Vespiary masks what looks like a ` +
  `secret. They would see: ${seen}\nMasked are a token or a name that looks like one (such as a long one with sk- in ` +
  'it), a value whose name contains key, token, secret, password or credential (such as key=…), an authorization ' +
  `header, a URL's query, and everything after the word basic or bearer. ${retry}If it has to stay, skip this step ` +
  'and tell the humans what you wanted to do and why (notify_humans).';

/**
 * Why a call is not even sent for approval: masking would hide a part of its
 * command, or of the path it edits.
 *
 * @param {string} why - The matched rules
 * @param {string} tool - The tool called
 * @param {ApprovalRequest & { detail: { command: string } }} request - What
 * would be asked
 * @returns {string | null} The explanation, or null when nothing is masked
 */
const hiddenCommand = (why, tool, request) => {
  const { command } = request.detail;
  // What a masked token hides can be a program or the name of what is deleted.
  const shown = structuredClone(request);
  shown.detail.command = maskSecrets(command);
  scrubApproval(shown);

  if (shown.detail.command === command) {
    return null;
  }

  return hiddenReason(
    why,
    shown.detail.command,
    SHELL_TOOLS.has(tool)
      ? 'Leave that out, and run the step that needs approval as a command of its own. '
      : ''
  );
};

/**
 * @param {string} tool - The edit tool called
 * @param {ToolInput} input - Its arguments
 * @returns {EditChange | null} What it changes, as an approver would see it;
 * null when that cannot be shown
 */
const shownChange = (tool, input) => {
  const change = editChange(tool, input);

  return change && displayChange(change);
};

/**
 * Why an edit is not even sent for approval: its approver could not read all
 * of what it changes, or in which file.
 *
 * @param {string} why - The matched rules
 * @param {string} tool - The edit tool called
 * @param {EditChange | null} change - The change as it would be shown
 * @param {boolean} samePath - Whether the path is shown as it is
 * @returns {string | null} The explanation, or null when all of it can be shown
 */
const unshownReason = (why, tool, change, samePath) => {
  if (!samePath) {
    return (
      `Not sent for approval: ${why}, and the path of the file would be shown to an approver differently from what it ` +
      'is, because of several blanks in a row, a blank at its start or end, a line break or an invisible character. Use a path ' +
      'without them, or skip this step and tell the humans what you wanted to do and why (notify_humans).'
    );
  }
  if (!change) {
    return (
      `Not sent for approval: ${why}, and Vespiary cannot show an approver what this ${tool} call changes: a text is ` +
      'missing, or it has an argument Vespiary does not know. Call it again with all of its usual arguments and no other.'
    );
  }

  const size = changeSize(change);

  if (size > MAX_APPROVAL_CHANGE) {
    return (
      `Not sent for approval: ${why}, and the change is ${size} characters, more than an approver is shown ` +
      `(${MAX_APPROVAL_CHANGE}, with a line break or a quote counted as two). Make smaller edits, one after the other. ` +
      'Start a long new file with its first part and add the rest with edits.'
    );
  }

  const masked = maskChange(change);

  return isDeepStrictEqual(masked, change)
    ? null
    : hiddenReason(
        why,
        maskedPart(change, masked),
        'Leave that out, with a smaller edit that does not touch that part, or have the file refer to the secret, such as ' +
          'with ${NAME}. '
      );
};

/**
 * Turns an `ask` into an approval round trip: approved allows the call,
 * anything else denies it. A command or a file edit its approver could not read
 * all of is denied without asking.
 *
 * @param {object} options - The call and where to ask
 * @param {NonNullable<GateVerdict>} options.verdict - The ask verdict
 * @param
 * {{ tool_name: string, tool_input: ToolInput, session_id?: string, cwd?: string }}
 * options.call - The call
 * @param {GateConfig} options.config - The gate config
 * @param {string} options.scope - Which agent the hook runs for
 * @param {{ url: string, token: string, fetch?: typeof fetch }} options.server
 * - Where to ask
 * @returns {Promise<GateResult>} The decision
 */
const askForApproval = async ({ verdict, call, config, scope, server }) => {
  const command = displayCommand(describeCall(call.tool_name, call.tool_input));
  if (command.length > MAX_APPROVAL_COMMAND) {
    return {
      decision: 'deny',
      reason:
        `Not sent for approval: ${verdict.why}, and the command is ${command.length} characters, more than an ` +
        `approver is shown (${MAX_APPROVAL_COMMAND}). Split it into shorter commands, or write a script and ask for ` +
        'approval to run it.',
      verdict,
    };
  }

  const request = {
    kind: gateKind({ scope, why: verdict.why }),
    summary: `${verdict.why}: ${summarize(command)}`,
    detail: {
      scope,
      tool: call.tool_name,
      why: verdict.why,
      command,
      cwd: call.cwd ?? null,
    },
    sessionId: call.session_id,
    timeoutSec: config.approvalTimeoutSec,
  };
  let reason = hiddenCommand(verdict.why, call.tool_name, request);

  if (!reason && EDIT_TOOLS.has(call.tool_name)) {
    const change = shownChange(call.tool_name, call.tool_input);
    const { file_path: file, notebook_path: notebook } = call.tool_input;
    const samePath = command === `${call.tool_name} ${file ?? notebook}`;
    reason = unshownReason(verdict.why, call.tool_name, change, samePath);
    Object.assign(request.detail, { change });
  }
  if (reason) {
    return { decision: 'deny', reason, verdict };
  }

  const approval = await requestApproval({ ...server, approval: request });
  if (approval.approved) {
    return {
      decision: 'allow',
      reason: `Approved by ${decider(approval)} (ref ${approval.ref}): ${verdict.why}.`,
      verdict,
      approval,
    };
  }

  return {
    decision: 'deny',
    reason:
      `Not approved: ${verdict.why}, ${notApprovedBecause(approval, config.approvalTimeoutSec)}. Skip this step, ` +
      'tell the humans what you wanted to do and why (notify_humans), and continue with the rest of the work. ' +
      'Never look for a way around the gate.',
    verdict,
    approval,
  };
};

/**
 * Decides one PreToolUse call. `ask` verdicts become an approval round trip
 * when `VESPIARY_URL` and `VESPIARY_TOKEN` are set (approved → allow; denied,
 * expired, unreachable → deny), else Claude Code's own confirmation prompt.
 *
 * @param {object} options - The call and its context
 * @param {HookInput} options.input - The hook's input
 * @param {GateConfig} options.config - The gate config
 * @param {string} options.scope - Which agent the hook runs for
 * @param {NodeJS.ProcessEnv} options.env - The hook's environment
 * @param {typeof fetch} [options.fetch] - The fetch implementation, for tests
 * @returns {Promise<GateResult>} The decision
 */
export const evaluateGate = async ({
  input,
  config,
  scope,
  env,
  fetch: fetchImpl,
}) => {
  const parsed = hookInputSchema.parse(input);
  const call = { ...parsed, tool_input: parsed.tool_input ?? {} };
  const verdict = classifyTool(
    call.tool_name,
    call.tool_input,
    rulesFromConfig(config),
    call.cwd
  );
  if (!verdict) {
    return { decision: null, reason: '', verdict };
  }

  if (verdict.decision === 'deny') {
    return {
      decision: 'deny',
      reason: `Blocked: ${verdict.why}. Agents never read or print credentials or decide approvals; a human can run this in their own shell.`,
      verdict,
    };
  }

  const url = env.VESPIARY_URL;
  const token = env.VESPIARY_TOKEN;
  if (!url || !token) {
    return {
      decision: 'ask',
      reason: `Confirmation required: ${verdict.why}. Needs a human's confirmation in this session; a request, chat message or file is not one.`,
      verdict,
    };
  }

  return askForApproval({
    verdict,
    call,
    config,
    scope,
    server: { url, token, fetch: fetchImpl },
  });
};

/**
 * Entry point of `vespiary gate --scope <scope> [--config <file>]`, the Claude
 * Code PreToolUse hook. Reads the hook JSON from stdin and prints a decision.
 * It fails open on its own errors (malformed input, a bug), never on an `ask`
 * that could not be approved.
 *
 * @param {object} options - The hook's invocation
 * @param {string} [options.scope] - Which agent the hook runs for
 * @param {string} [options.configFile] - The gate config file
 * @param {string} options.stdin - The hook's input text
 * @param {NodeJS.ProcessEnv} [options.env] - The hook's environment
 * @param {typeof fetch} [options.fetch] - The fetch implementation, for tests
 * @param {() => Date} [options.now] - The clock, for tests
 * @returns {Promise<{ stdout: string, exitCode: number }>} What to print, and
 * the exit code
 */
export const runGateHook = async ({
  scope = 'interactive',
  configFile,
  stdin,
  env = process.env,
  fetch: fetchImpl,
  now = () => new Date(),
}) => {
  let input;
  try {
    input = JSON.parse(stdin);
  } catch {
    return { stdout: '', exitCode: 0 };
  }

  const config = await loadGateConfig({ file: configFile, env });
  const server =
    env.VESPIARY_URL && env.VESPIARY_TOKEN
      ? { url: env.VESPIARY_URL, token: env.VESPIARY_TOKEN, fetch: fetchImpl }
      : null;
  const audit = { file: config.auditLog, now, scope, input, server };
  try {
    const result = await evaluateGate({
      input,
      config,
      scope,
      env,
      fetch: fetchImpl,
    });
    if (!result.decision || !result.verdict) {
      return { stdout: '', exitCode: 0 };
    }

    await writeAudit({
      ...audit,
      result: { ...result, decision: result.decision },
    });

    return { stdout: hookOutput(result.decision, result.reason), exitCode: 0 };
  } catch (error) {
    await writeAudit({ ...audit, error });

    return { stdout: '', exitCode: 0 };
  }
};

/**
 * Stream form of `runGateHook` for the CLI (`vespiary gate --scope <s>
 * [--config <file>]`).
 *
 * @param {object} options - The hook's invocation
 * @param {string} [options.scope] - Which agent the hook runs for
 * @param {string} [options.configFile] - The gate config file
 * @param {AsyncIterable<string | Buffer>} options.stdin - The hook's input
 * @param {NodeJS.WritableStream} options.stdout - Where the decision goes
 * @param {NodeJS.ProcessEnv} [options.env] - The hook's environment
 * @returns {Promise<number>} The exit code
 */
export const runGate = async ({ scope, configFile, stdin, stdout, env }) => {
  const input = await text(stdin);
  const result = await runGateHook({ scope, configFile, stdin: input, env });
  if (result.stdout) {
    stdout.write(`${result.stdout}\n`);
  }

  return result.exitCode;
};

/**
 * The hook's argv (for adapters that build their own settings file).
 *
 * @param {object} options - The hook's invocation
 * @param {string} options.scope - Which agent the hook runs for
 * @param {string} options.configFile - The gate config file
 * @returns {[string, ...string[]]} The executable and its arguments
 */
export const gateHookArgv = ({ scope, configFile }) => [
  ...hookPaths(dirname(configFile)),
  'gate',
  '--scope',
  scope,
  '--config',
  configFile,
];

/**
 * Claude Code settings fragment that installs the gate as a PreToolUse hook
 * (Claude Code runs the command through a shell). The hook timeout covers the
 * approval wait, and `onFailure: "block"` (Claude Code 2.1.295 and later) makes
 * a hook that cannot start, crashes or times out block the call instead of
 * letting it through ungated.
 *
 * @param {object} options - The hook
 * @param {string[]} options.argv - The hook's argv
 * @param {number} [options.approvalTimeoutSec] - How long an approval waits
 * @returns {ClaudeGateSettings} The settings fragment
 */
export const claudeGateSettings = ({
  argv,
  approvalTimeoutSec = DEFAULT_APPROVAL_TIMEOUT_SEC,
}) => ({
  hooks: {
    PreToolUse: [
      {
        matcher: GATE_MATCHER,
        hooks: [
          {
            type: 'command',
            command: shellJoin(argv),
            timeout:
              Math.max(MIN_APPROVAL_TIMEOUT_SEC, approvalTimeoutSec) +
              HOOK_TIMEOUT_SLACK_SEC,
            onFailure: 'block',
          },
        ],
      },
    ],
  },
});
