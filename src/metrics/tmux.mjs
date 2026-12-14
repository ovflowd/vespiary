import { TMUX_SESSION } from '#orchestrator/constants.mjs';
import { createTmuxRunner } from '#orchestrator/tmux.mjs';

/**
 * The orchestrator's tmux pane process, when the session runs on this node.
 * Uses the orchestrator's own tmux runner: the same socket and environment
 * (TMUX_TMPDIR) find the same server.
 *
 * @param {(args: string[]) => Promise<string>} [tmux] - Runs a tmux command and
 * returns its stdout
 * @returns {Promise<number | null>} The pane's pid, or null without a session
 */
export const tmuxPanePid = async (tmux = createTmuxRunner()) => {
  let stdout;
  try {
    stdout = await tmux([
      'list-panes',
      '-t',
      TMUX_SESSION,
      '-F',
      '#{pane_pid}',
    ]);
  } catch {
    return null;
  }

  const pid = Number(stdout.trim().split('\n')[0]);

  return Number.isInteger(pid) && pid > 0 ? pid : null;
};
