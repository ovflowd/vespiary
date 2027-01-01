import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { scrubText } from '#core/scrub.mjs';
import { ASK, REASONS } from '#security/patterns.mjs';
import {
  approvalRisk,
  GATE_RISKS,
  RISK_LABELS,
} from '#web/lib/approval-risk.mjs';

/**
 * @param {unknown} why - The reasons of a gate question
 * @returns {string} The category of its risk
 */
const category = why =>
  String(approvalRisk({ kind: 'gate', detail: { why } })?.category);

/**
 * @param {Record<string, unknown>} detail - A write back's detail
 * @returns {string | undefined} The category of its risk
 */
const writeCategory = detail =>
  approvalRisk({ kind: 'source.write', detail })?.category;

/**
 * @param {string[] | undefined} choices - What a review loop offers
 * @returns {string | undefined} The category of its risk
 */
const reviewCategory = choices =>
  approvalRisk({ kind: 'approval', detail: { choices } })?.category;

/** Every reason the gate gives in words of its own. */
const reasons = [...Object.values(REASONS), ...ASK.map(([, why]) => why)];

describe('the risk of an approval', () => {
  it('has a rule for every reason of the gate, and no other', () => {
    assert.deepEqual(
      [...GATE_RISKS.keys()].toSorted(),
      [...new Set(reasons)].toSorted()
    );
  });

  it('calls lost work a risk of breakage and the rest security', () => {
    for (const why of [
      'git push that forces, deletes or rewrites',
      'git history rewrite',
      'recursive delete of a home or root directory',
      'docker bulk delete',
      'destructive disk command',
    ]) {
      assert.equal(category(why), 'bugs', why);
    }
    assert.equal(category('gh key administration'), 'security');
  });

  it('takes the security reason of several, and an unknown one for it', () => {
    assert.equal(
      category('git history rewrite; gh key administration'),
      'security'
    );
    for (const why of [
      'matches the configured ask rule rm',
      'git history rewrite; something else',
      undefined,
    ]) {
      assert.equal(category(why), 'security', String(why));
    }
    assert.equal(
      approvalRisk({ kind: 'gate.owner', detail: {} })?.category,
      'security'
    );
  });

  it("says nothing of a requester's own kind", () => {
    for (const kind of ['deploy', 'request', 'constructor', 'toString']) {
      assert.equal(approvalRisk({ kind, detail: {} }), null, kind);
    }
  });

  it('names a write back only when it deletes', () => {
    assert.equal(writeCategory({ files: 2, deletes: 0 }), undefined);
    assert.equal(writeCategory({ files: 2, deletes: 1 }), 'bugs');
    assert.equal(
      approvalRisk(
        { kind: 'source.write', detail: {} },
        { write: { changes: [{ action: 'delete' }] } }
      )?.category,
      'bugs'
    );
  });

  it('names accepting findings only where that is offered', () => {
    assert.equal(reviewCategory(['another', 'land']), 'bugs');
    assert.equal(reviewCategory(undefined), 'bugs');
    assert.equal(reviewCategory(['another']), undefined);
  });

  it('words every risk so that masking leaves a chat line whole', () => {
    const risks = [
      ...GATE_RISKS.values(),
      approvalRisk({ kind: 'gate', detail: { why: 'x' } }),
      approvalRisk({ kind: 'gate', detail: { unconfirmedReason: true } }),
      ...[
        'mcp-server',
        'unsigned-skill',
        'mcp.confirm',
        'issue.write',
        'node.files.fetch',
        'node.files.put',
        'queue.clear',
        'updates.system',
        'approval',
      ].map(kind => approvalRisk({ kind, detail: {} })),
      approvalRisk({ kind: 'mcp-server', detail: { tool: 't' } }),
      approvalRisk({ kind: 'source.write', detail: { deletes: 1 } }),
    ];

    for (const risk of risks) {
      assert.ok(risk, 'a risk');
      const line = `**${RISK_LABELS[risk.category]}**: ${risk.why}`;
      assert.equal(scrubText(line, Infinity), line);
    }
  });
});
