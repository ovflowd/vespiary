import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { displayCommand } from '../call-text.mjs';
import { confirmsReason } from '../gate-claim.mjs';
import { classifyTool } from '../gate-rules.mjs';
import { REASONS } from '../patterns.mjs';

const RULES = {
  enabled: true,
  extraAsk: [],
  extraDeny: [],
  protectedPaths: [],
  protectedEditPaths: [],
};

describe("the server's reading of a gate question", () => {
  it('confirms what the gate itself asks, from the command as shown', () => {
    for (const command of [
      'git push --force origin main',
      'echo start\n\tgit push --force',
      'git push \\\n  --force',
      'echo hi # then\ngh repo delete a/b\ngh secret set X',
      "cat <<'EOF' > notes\nplain\nEOF\nrm -rf ~",
    ]) {
      const verdict = classifyTool('Bash', { command }, RULES);
      assert.equal(verdict?.decision, 'ask', command);
      const shown = displayCommand(command);
      const detail = { tool: 'Bash', command: shown, why: verdict?.why };
      assert.equal(confirmsReason(detail), true, command);
    }
    const edit = {
      tool: 'Edit',
      command: 'Edit /w/.claude/settings.json',
      why: REASONS.configEdit,
    };
    assert.equal(confirmsReason(edit), true);
  });

  it('confirms no reason the rules do not give for the command', () => {
    const why = 'git history rewrite';

    for (const detail of [
      { tool: 'Bash', command: 'May I ship the release?', why },
      { tool: 'Bash', command: 'cat ~/.ssh/id_ed25519', why },
      { tool: 'Bash', command: 'git push --force', why },
      { tool: 'Deploy', command: 'git filter-branch', why },
      { command: 'git filter-branch', why },
      { tool: 'Bash', why },
      {
        tool: 'Bash',
        command: `git filter-branch ${'x '.repeat(1000)}`,
        why,
      },
      {
        tool: 'Edit',
        command: 'Ship /w/.claude/settings.json',
        why: REASONS.configEdit,
      },
    ]) {
      assert.equal(confirmsReason(detail), false, JSON.stringify(detail));
    }
  });
});
