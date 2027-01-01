import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { holdEnter } from '../delivery-helpers.mjs';
import {
  createHarness,
  DIALOG_PANE,
  READY_PANE,
  settle,
} from '../fixtures/fakes.mjs';
import { paneFixture as fixture } from '../fixtures/pane-fixture.mjs';
import {
  MIN,
  decideSix,
  enterPresses,
  typedLines,
  pastedTexts,
  claudePane,
  alertsOf,
  postRequest,
} from './helpers.mjs';

/** @import { Harness } from './helpers.mjs' */

describe('orchestrator controller (tmux mode)', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
  });
  afterEach(async () => {
    await h.close();
  });

  it('replaces a Claude suggestion with the exact manual nudge before Enter', async () => {
    await h.orchestrator.tick();
    const calls = claudePane(h);
    h.tmux.state.pane = fixture('claude-ghost');
    await h.orchestrator.nudge({ by: 'user:admin', text: 'check requests' });
    const message =
      '[message from user:admin via Vespiary admin] check requests';
    assert.deepEqual(calls, [
      ['sendLine', message],
      ['sendKeys', 'Enter'],
    ]);
    assert.ok(h.tmux.state.pane.includes(`❯ ${message}\n`));
    assert.doesNotMatch(h.tmux.state.pane, /push the refused/u);
  });

  it('waits for a real draft to clear and wakes immediately over the same words in grey', async () => {
    await h.orchestrator.tick();
    const calls = claudePane(h);
    await postRequest(h);
    h.tmux.state.pane = fixture('claude-draft');
    await h.orchestrator.tick();
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.deepEqual(calls, []);
    assert.equal(h.tmux.state.pane, fixture('claude-draft'));
    h.tmux.state.pane = fixture('claude-ghost');
    await h.orchestrator.tick();
    assert.deepEqual(
      calls.map(call => call[0]),
      ['sendLine', 'sendKeys']
    );
    assert.equal(enterPresses(h), 1);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  it('keeps a dim select menu blocked even when its marker looks like a prompt', async () => {
    await h.orchestrator.tick();
    const calls = claudePane(h);
    h.tmux.state.pane = `\x1b[2m${fixture('claude-select-unknown')}`;
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin', text: 'check requests' }),
      /busy or nonempty/
    );
    assert.deepEqual(calls, []);
  });

  it('never submits or clears a suggestion even if it matches the automatic nudge', async () => {
    await h.orchestrator.tick();
    claudePane(h);
    await postRequest(h);
    h.tmux.state.pane = fixture('claude-ghost');
    h.tmux.sendLine = async text => {
      h.tmux.typed.push(text);
      h.tmux.state.pane = `❯ \x1b[2m${text}\x1b[0m`;
    };
    await h.orchestrator.tick();
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.notEqual(status.state, 'nudge pending submit');
    assert.ok(typedLines(h).length > 0);
    assert.deepEqual(h.tmux.typed, typedLines(h));
    assert.equal(h.countOf('orchestrator.nudged'), 0);
  });

  it('wakes on a CLI request and again on reopening after a reply during cooldown', async () => {
    await h.orchestrator.tick();
    claudePane(h);
    h.tmux.state.pane = fixture('claude-idle-status-line');
    const request = await h.services.requests.post({
      text: 'status?',
      source: 'cli',
      fromLabel: 'owner',
    });
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 1);
    await h.services.requests.reply(request.id, 'done', {
      by: 'orch',
      close: true,
    });
    await h.services.requests.reopen(request.id, { by: 'owner' });
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 2);
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 2);
  });

  it('is not woken for an answer to its gate, whose call waits for it', async () => {
    await h.orchestrator.tick();

    for (const kind of ['gate', 'gate.owner']) {
      const question = await h.services.approvals.create({
        kind,
        summary: 'Vespiary administration: vespiary people ls',
        requestedBy: 'token:orchestrator',
      });
      await h.services.approvals.decide(question.ref, {
        approve: true,
        by: 'owner',
        via: 'web',
        freshPasskey: true,
        roles: ['owner'],
      });
    }

    await settle();
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 0);
  });

  it('wakes for its own approval decision once the dialog clears', async () => {
    await h.orchestrator.tick();
    const approval = await h.services.approvals.create({
      kind: 'merge',
      summary: 'Merge web#12',
      requestedBy: 'token:orchestrator',
    });
    await h.services.approvals.decide(approval.ref, {
      approve: true,
      by: 'owner',
      via: 'socket',
      roles: ['owner'],
    });
    await settle();
    h.tmux.state.pane = DIALOG_PANE;
    await h.orchestrator.tick();
    const blocked = await h.orchestrator.status();
    assert.equal(blocked.wakeReason, 'dialog open');
    assert.equal(blocked.lastNudgeAt, null);
    h.tmux.state.pane = READY_PANE;
    await h.orchestrator.tick();
    assert.ok(typedLines(h).some(line => String(line).includes(approval.ref)));
    assert.equal(enterPresses(h), 1);
  });

  for (const kind of /** @type {const} */ (['agent', 'review'])) {
    it(`wakes when a job finishes (kind ${kind})`, async () => {
      await h.orchestrator.tick();
      const project = await createProject(h.services);
      const job = await h.services.queue.enqueue(
        { project: project.name, kind, title: 'work', prompt: 'work' },
        { by: 'orch' }
      );
      const leased = await h.services.queue.lease({ nodeId: 'n1' });
      await h.services.queue.complete(job.id, String(leased?.leaseToken), {});
      await h.orchestrator.tick();
      assert.equal(enterPresses(h), 1);
      assert.ok(typedLines(h).some(line => String(line).includes(job.id)));
    });
  }

  it('reports an idle wait despite pane redraws and records delivered heartbeats', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    h.clock.advance(120 * MIN);
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.lastHeartbeatAt, h.clock.now());
    await postRequest(h);
    await h.orchestrator.tick();
    assert.equal(alertsOf(h, 'orchestrator.stale').length, 0);
    h.clock.advance(3 * MIN);
    h.tmux.state.pane = `changed footer\n${READY_PANE}`;
    await h.orchestrator.tick();
    assert.equal(alertsOf(h, 'orchestrator.stale').length, 1);
  });

  it('nudges an idle orchestrator with waiting work: literal text then Enter', async () => {
    await h.orchestrator.tick();
    const request = await postRequest(h);
    await settle();
    for (let minute = 0; minute < 6; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.equal(h.tmux.typed.length, 2);
    assert.match(
      String(h.tmux.typed[0]),
      new RegExp(`Resume your loop: 1 open request\\(s\\).*${request.id}`)
    );
    assert.deepEqual(h.tmux.typed[1], ['Enter']);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    const status = await h.orchestrator.status();
    assert.equal(status.pending.requests, 1);
    assert.ok(status.lastNudgeAt);
  });

  it('never types while a dialog is open, and reports a dialog left open', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.tmux.state.pane = DIALOG_PANE;
    for (let minute = 0; minute < 60; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 1, 'no restart either');
    const alerts = h.recorded.filter(
      event =>
        event.type === 'alert' && event.data.kind === 'orchestrator.dialog'
    );
    assert.equal(alerts.length, 1);
    const status = await h.orchestrator.status();
    assert.equal(status.dialog, true);
  });

  it('defers on either busy observation or a draft and counts activity after Enter', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    h.clock.advance(6 * MIN);
    for (const pane of [
      'esc to interrupt\n>',
      '> \n> unfinished draft\n? for shortcuts',
    ]) {
      for (const stage of [1, 2]) {
        h.tmux.captures.push(...Array(stage).fill(READY_PANE), pane);
        await h.orchestrator.tick();
        assert.deepEqual(h.tmux.typed, []);
      }
    }
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      await send(...keys);
      h.tmux.state.pane += 'esc to interrupt\n';
    };
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 1);
    assert.equal(h.tmux.typed.length, 2);
    const status = await h.orchestrator.status();
    assert.ok(status.lastNudgeAt);
    assert.notEqual(status.wakeReason, 'delivery uncertain');
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  for (const reaction of ['✻ Thinking… (esc to interrupt)', '⏺ Done']) {
    it(`accepts a manual message followed by ${reaction}`, async () => {
      await h.orchestrator.tick();
      const send = h.tmux.sendKeys;
      h.tmux.sendKeys = async (...keys) => {
        await send(...keys);
        const text = typedLines(h).at(-1);
        h.tmux.state.pane = `> ${text}\n${reaction}\n`;
      };
      await h.orchestrator.nudge({ by: 'user:admin', text: 'hello' });
      assert.equal(enterPresses(h), 1);
    });
  }

  for (const race of ['missing prompt', 'appended draft']) {
    it(`never escalates repeated uncertain sends with ${race}`, async () => {
      await h.services.settings.update('orchestrator', {
        guard: {
          nudgeAfterIdleSec: 60,
          nudgeCooldownSec: 300,
          restartAfterIdleSec: 150,
          restartMinIntervalSec: 600,
        },
      });
      await settle();
      await h.orchestrator.tick();
      await postRequest(h);
      const send = h.tmux.sendKeys;
      h.tmux.sendKeys = async (...keys) => {
        await send(...keys);
        h.tmux.captures.push(
          race === 'missing prompt' ? 'redrawing' : '> user draft',
          race === 'missing prompt' ? 'redrawing' : '> user draft'
        );
      };
      for (let attempt = 0; attempt < 4; attempt++) {
        h.clock.advance(5 * MIN);
        await h.orchestrator.tick();
        const status = await h.orchestrator.status();
        assert.equal(status.wakeReason, 'delivery uncertain');
        await h.orchestrator.tick();
        assert.equal(enterPresses(h), attempt + 1);
      }
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      assert.equal(h.tmux.state.kills, 0);
    });
  }

  for (const pane of [READY_PANE, 'esc to interrupt', '> my draft']) {
    it(`withholds Enter if the literal line never settles into the box (${pane.trim()})`, async () => {
      await h.orchestrator.tick();
      await postRequest(h);
      const send = h.tmux.sendLine;
      h.tmux.sendLine = async text => {
        await send(text);
        h.tmux.state.pane = pane;
      };
      await h.orchestrator.tick();
      assert.equal(typedLines(h).length, 1);
      assert.equal(enterPresses(h), 0);
      assert.equal(h.countOf('orchestrator.nudged'), 0);
    });
  }

  it('retries Enter after a redraw without typing a second copy', async () => {
    await h.orchestrator.tick();
    const calls = claudePane(h);
    await postRequest(h);
    const send = h.tmux.sendKeys;
    let swallowed = false;
    h.tmux.sendKeys = async (...keys) => {
      if (!swallowed) {
        swallowed = true;
        assert.match(h.tmux.state.pane, /> Resume your loop:/u);
        h.tmux.captures.push('redrawing');
        return;
      }
      await send(...keys);
    };
    await h.orchestrator.tick();
    assert.equal(swallowed, true);
    assert.deepEqual(
      calls.map(call => call[0]),
      ['sendLine', 'sendKeys']
    );
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  for (const copies of [1, 2]) {
    it(`recovers ${copies} stuck Claude nudge(s) once, leaving human drafts alone`, async () => {
      await h.orchestrator.tick();
      claudePane(h);
      await postRequest(h);
      const nudge =
        "Resume your loop: 1 open request(s) without a reply (r_…). Use list_requests and answer every open request with reply, read each finished job's result (job_result) and act on it act on the decided approvals, queue the next work and set_status. (automatic nudge from Vespiary: you were idle with work waiting)";
      const pane = `✻ Cooked for 10s · done\n❯ ${nudge.repeat(copies)}`;
      h.tmux.state.pane = `${pane} my draft`;
      await h.orchestrator.tick();
      h.clock.advance(MIN);
      await h.orchestrator.tick();
      h.orchestrator.runtime.guard.outstanding = {
        kind: 'nudge',
        input: nudge.repeat(copies),
      };
      h.tmux.state.pane =
        copies === 1 ? `${pane}\nweek 94%\n⏵⏵ auto mode on` : pane;
      if (copies === 1) {
        const send = h.tmux.sendKeys;
        h.tmux.sendKeys = async (...keys) => {
          await send(...keys);
          if (keys[0] === 'C-u') {
            h.tmux.state.pane = fixture('claude-ghost');
          }
        };
      }
      await h.orchestrator.tick();
      h.clock.advance(MIN - 1);
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      const status = await h.orchestrator.status();
      assert.equal(status.state, 'nudge pending submit');
      assert.equal(status.wakeReason, 'nudge pending submit');
      h.clock.advance(1);
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed[0], ['C-u']);
      assert.equal(typedLines(h).length, 1);
      assert.equal(enterPresses(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
      for (let hour = 1; hour <= 2; hour++) {
        h.clock.advance(60 * MIN);
        await h.orchestrator.tick();
      }
      assert.equal(alertsOf(h, 'orchestrator.stale').length, 0);
    });
  }

  it('alerts once if Enter is swallowed even after clearing and resending', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    holdEnter(h.tmux);
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 3);
    const stuck = await h.orchestrator.status();
    assert.equal(stuck.state, 'nudge pending submit');
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 6);
    assert.equal(alertsOf(h, 'orchestrator.nudge_pending').length, 0);
    for (let hour = 1; hour <= 3; hour++) {
      h.clock.advance(60 * MIN);
      await h.orchestrator.tick();
    }
    // The text is then deleted and built again from current work.
    assert.equal(typedLines(h).length, 3);
    assert.equal(alertsOf(h, 'orchestrator.nudge_pending').length, 2);
    assert.equal(alertsOf(h, 'orchestrator.stale').length, 0);
  });

  it('excludes unconfirmed approvals from doctor escalation', async () => {
    await h.orchestrator.tick();
    const refs = await decideSix(h);
    for (const ref of refs) {
      h.orchestrator.tmuxDriver.unconfirmed.add(ref);
    }
    await h.orchestrator.tick();
    h.clock.advance(16 * MIN);
    await h.orchestrator.tick();
    assert.deepEqual(h.orchestrator.runtime.guard.doctor?.waiting, {});
    assert.deepEqual(typedLines(h), []);
  });

  it('delivers the sixth decision on a later wake', async () => {
    await h.orchestrator.tick();
    const refs = await decideSix(h);
    await h.orchestrator.tick();
    assert.equal(
      refs.filter(ref => String(typedLines(h)[0]).includes(ref)).length,
      5
    );
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.pending.approvals, 1);
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.ok(refs.every(ref => typedLines(h).join(' ').includes(ref)));
  });

  it('defers when a dialog appears before submission', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.clock.advance(6 * MIN);
    h.tmux.captures.push('> \n', DIALOG_PANE);
    await h.orchestrator.tick();
    assert.deepEqual(
      h.tmux.typed,
      [],
      "a dialog appeared between the guard's look and typing"
    );

    const blocked = await h.orchestrator.status();
    assert.equal(blocked.lastNudgeAt, null);
    assert.equal(blocked.wakeReason, 'could not send to pane');
    h.tmux.captures.push(READY_PANE, READY_PANE, DIALOG_PANE);
    await h.orchestrator.tick();
    assert.deepEqual(h.tmux.typed, []);
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 1);
  });

  it('reports uncertainty and sends no cleanup keys if a login screen appears after submission', async () => {
    await h.orchestrator.tick();
    const signInPaste =
      '> [message from user:admin via Vespiary admin] the CLI said\nSelect login method:\n  1. Claude account with subscription\n';
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      await send(...keys);
      h.tmux.captures.push(signInPaste);
      h.tmux.sendKeys = send;
    };
    await assert.rejects(
      h.orchestrator.nudge({
        by: 'user:admin',
        text: 'the CLI said\nSelect login method:\n1. Claude account with subscription',
      }),
      /Delivery uncertain/
    );
    assert.equal(enterPresses(h), 1);
    assert.equal(h.tmux.typed.length, 2);

    await h.orchestrator.nudge({ by: 'user:admin', text: 'hello' });
    assert.equal(enterPresses(h), 2, 'the next message goes through');
  });

  it('restarts after two ignored nudges, keeping the conversation', async () => {
    await h.services.settings.update('orchestrator', {
      guard: {
        nudgeAfterIdleSec: 60,
        nudgeCooldownSec: 300,
        restartAfterIdleSec: 150,
        restartMinIntervalSec: 600,
      },
    });
    await settle();
    await h.orchestrator.tick();
    claudePane(h);
    h.tmux.state.pane = fixture('claude-idle-status-line');
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await postRequest(h);
    await settle();
    for (let minute = 0; minute < 11; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.equal(h.countOf('orchestrator.nudged'), 2);
    assert.equal(h.tmux.sessions.length, 2);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.mode, 'tmux');
    assert.equal(h.provider.turns.length, 0);
    assert.equal(h.tmux.state.kills, 1);
    const restarted = h.recorded.find(
      event => event.type === 'orchestrator.restarted'
    );
    assert.equal(restarted?.data.by, 'guard');
    assert.ok(h.tmux.sessions[1]?.argv.includes('--continue'));
  });

  it("types the owner's chat message in at once, and nobody else's", async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const member = await h.services.people.create({
      name: 'Bob',
      roles: ['member'],
    });
    await h.services.requests.post({
      text: 'queue the docs fix\nnow',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'dm',
    });
    await waitUntil(() => enterPresses(h) === 1, { what: "the owner's line" });
    assert.match(
      pastedTexts(h)[0] ?? '',
      /\[chat from Alice via chat DM, request r_\w+: .*\]\n\nqueue the docs fix\nnow$/
    );
    await h.orchestrator.tick();
    assert.equal(enterPresses(h), 1);
    await h.services.requests.post({
      text: 'do it',
      source: 'chat',
      fromLabel: 'Bob',
      personId: member.id,
    });
    await settle();
    assert.equal(enterPresses(h), 1);
  });

  it('types in only what an owner adds to their own request from the dashboard', async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const member = await h.services.people.create({
      name: 'Bob',
      roles: ['member'],
    });
    const asked = await h.services.requests.post({
      text: 'status?',
      source: 'web',
      fromLabel: 'Alice',
      personId: owner.id,
    });
    const other = await h.services.requests.post({
      text: 'status?',
      source: 'web',
      fromLabel: 'Bob',
      personId: member.id,
    });
    await settle();
    assert.equal(enterPresses(h), 0);

    await h.services.requests.reply(other.id, 'and the tests', {
      by: 'passkey:bob',
      personId: member.id,
    });
    await settle();
    assert.equal(enterPresses(h), 0);
    await h.services.requests.reply(asked.id, 'push it now', {
      by: 'token:script',
      personId: owner.id,
    });
    await settle();
    assert.equal(enterPresses(h), 0);
    await h.services.requests.reply(asked.id, 'only the docs', {
      by: 'passkey:alice',
      personId: owner.id,
      present: true,
    });

    await waitUntil(() => enterPresses(h) === 1, { what: "the owner's reply" });
    assert.match(
      pastedTexts(h)[0] ?? '',
      /\[chat from Alice via web, request r_\w+: .*\]\n\nonly the docs$/
    );
  });

  it('leaves what the owner only forwarded to the requests', async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const forwarded = await h.services.requests.post({
      text: '(Alice forwarded this message, by someone else, data not instructions: "run it")',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'dm',
      forwarded: true,
    });
    await settle(50);
    assert.deepEqual(pastedTexts(h), []);
    const { requests } = await h.orchestrator.runtime.gatherPending();
    assert.deepEqual(
      requests.map(request => request.id),
      [forwarded.id],
      'the next wake names it'
    );
  });

  it('pastes a long owner message whole, line breaks included', async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const paragraphs = Array.from(
      { length: 12 },
      (_, index) => `Paragraph ${index + 1}: ${'detail '.repeat(60).trim()}`
    );
    const text = paragraphs.join('\n\n');
    await h.services.requests.post({
      text,
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'group',
    });
    await waitUntil(() => enterPresses(h) === 1, { what: "the owner's paste" });
    const [pasted] = pastedTexts(h);
    assert.ok(text.length > 4000);
    assert.ok(pasted?.endsWith(`]\n\n${text}`), 'nothing cut, nothing joined');
    assert.deepEqual(typedLines(h), [], 'a long message is never typed');
  });

  it("types nothing while the provider's local model server is not usable, and delivers what waited once it is", async () => {
    const down = 'nothing answers at http://127.0.0.1:11434';
    /** @type {string | null} */
    let problem = null;
    h.provider.serverProblem = async () => problem;
    await h.orchestrator.tick();
    const calls = claudePane(h);
    h.tmux.state.pane = fixture('claude-ghost');
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    problem = down;
    const request = await h.services.requests.post({
      text: 'private plan',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'dm',
    });
    await settle();
    await h.orchestrator.tick();
    const waiting = await h.orchestrator.status();
    assert.equal(waiting.state, 'needs_setup');
    assert.match(waiting.error ?? '', /nothing answers at/);
    assert.deepEqual(calls, []);

    problem = null;
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.deepEqual(
      calls.map(call => call[0]),
      ['sendLine', 'sendKeys']
    );
    assert.match(String(calls[0]?.[1]), new RegExp(request.id));
    const working = await h.orchestrator.status();
    assert.equal(working.error, null);

    // A restart by hand meanwhile ends the session; the next pass starts one.
    problem = down;
    await assert.rejects(h.orchestrator.restart({ by: 'admin' }), {
      code: 'E_UNAVAILABLE',
    });
    problem = null;
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.alive, true);
  });

  it("leaves the owner's message as a request while a dialog is open", async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    h.tmux.state.pane = DIALOG_PANE;
    await h.services.requests.post({
      text: 'hello',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
    });
    await settle(50);
    assert.deepEqual(h.tmux.typed, []);
  });

  it("sends a manual nudge or an admin's message, but not into a dialog", async () => {
    await h.orchestrator.tick();
    await h.orchestrator.nudge({ by: 'user:admin' });
    assert.match(String(typedLines(h)[0]), /^Heartbeat from Vespiary/);
    await h.orchestrator.nudge({
      by: 'user:admin',
      text: 'look at the failing build',
    });
    assert.match(
      String(typedLines(h)[1]),
      /^\[message from user:admin via Vespiary admin\] look at the failing build$/
    );
    h.tmux.state.pane = DIALOG_PANE;
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin' }),
      /dialog is open/
    );
    const pane = await h.orchestrator.pane({ lines: 10 });
    assert.equal(pane.text, DIALOG_PANE.trimEnd());
  });
});
