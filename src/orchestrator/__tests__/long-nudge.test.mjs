import assert from 'node:assert/strict';
import { it } from 'node:test';

import { listProviders } from '#providers/registry.mjs';

import {
  listMessages,
  queueMessage,
  queuedMessages,
} from '../message-queue.mjs';
import { createTmux } from '../tmux/client.mjs';
import { alerts, enters, finishTurn } from './delivery-fixture.mjs';
import { holdEnter, advanceThenTick } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

const text = `${'Read the entire report and check the queue.\n'.repeat(43)}End of report.`;
const claude = paneFixture('claude-idle-status-line');

const rule = '─'.repeat(90);
const grey = '\x1b[38;2;128;128;128m';
const codexBox = `${grey}${rule}\x1b[0m\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m\n${grey}${rule}\x1b[0m\n  GPT · ~/work\n  ← for agents · ? for shortcuts`;
const example = `${grey}Ask anything… "Fix broken tests"\x1b[0m`;
const openBox = `  ┃\n  ┃  ${example}\n  ┃\n  ┃  Build · Test Demo\n  ╹${'▀'.repeat(89)}\n  shift+tab agents  ctrl+p commands`;

for (const provider of listProviders()) {
  if (!provider.capabilities.interactive) {
    continue;
  }
  it(`delivers a multiline nudge in one paste through ${provider.id}`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    h.provider.paneHints = provider.paneHints;
    const codex = provider.id === 'codex';
    const open = !provider.paneHints.composer;
    const idle = codex ? codexBox : claude;
    tmux.state.pane = open ? openBox : idle;
    let message = '';
    tmux.pasteText = async line => {
      tmux.typed.push({ paste: line });
      message = line;
      if (open) {
        tmux.state.pane = openBox.replace(
          example,
          `\x1b[1m[Pasted ~${line.split('\n').length} lines]\x1b[0m`
        );
      } else if (codex) {
        tmux.state.pane = idle.replace(
          '\x1b[2mAsk Codex to do anything\x1b[0m',
          `[Pasted Content ${line.length} chars]`
        );
      } else {
        tmux.state.pane = idle.replace('❯ ', '❯ [Pasted text #1]');
      }
    };
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      if (open) {
        const history = message
          .split('\n')
          .slice(-10)
          .map(row => `  ┃  ${row}`)
          .join('\n');
        tmux.state.pane = `${history}\n  ┃\n\n${openBox.replace(example, '\x1b[0m').replace('shift+tab', 'esc interrupt  shift+tab')}`;
      } else {
        const reply = codex ? '•' : '⏺';
        const box = codex ? idle : idle.slice(idle.indexOf('──'));
        tmux.state.pane = `${codex ? '›' : '❯'} ${message}\n\n${reply} Done\n\n${box}`;
      }
    };
    await orchestrator.nudge({ by: 'admin', text });
    assert.deepEqual(tmux.typed, [
      { paste: `[message from admin via Vespiary admin] ${text}` },
      ['Enter'],
    ]);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });
}

it('acknowledges a queued paste submitted by hand before the next tick', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const restore = holdEnter(tmux);
  await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
  await orchestrator.tick();
  restore();
  await tmux.sendKeys('Enter');
  await advanceThenTick(h, 4, 60_000);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.deepEqual(remaining, []);
  assert.equal(h.countOf('orchestrator.nudged'), 1);
  assert.equal(
    tmux.typed.filter(entry => typeof entry === 'object' && 'paste' in entry)
      .length,
    1
  );
});

for (const mode of /** @type {const} */ (['tmux', 'headless'])) {
  it(`hides a held paste from older leaders across restart to ${mode}`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    const restore = holdEnter(tmux);
    const { runtime } = orchestrator;
    const key = await queueMessage(runtime, { line: text, by: 'admin' });
    await orchestrator.tick();
    await advanceThenTick(h, 5, 60_000);
    assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
    // Both delivery modes on an old leader select only wake_ keys.
    const keys = await runtime.services.kv.keys(runtime.kv);
    assert.deepEqual(
      keys.filter(entry => entry.startsWith('wake_')),
      []
    );
    const oldEntry = await runtime.kvGet(key);
    assert.equal(oldEntry, undefined);
    const messages = await listMessages(runtime);
    assert.equal(messages[0]?.id, key);
    assert.equal(messages[0]?.state, 'unconfirmed');
    restore();
    await queueMessage(orchestrator.runtime, {
      line: 'next item',
      by: 'admin',
    });
    await orchestrator.tick();
    assert.ok(tmux.typed.includes('next item'));
    await h.services.settings.update('orchestrator', { mode });
    await orchestrator.restart({ by: 'admin' });
    const count = enters(h);
    for (let tick = 0; tick < 3; tick++) {
      await advanceThenTick(h, 1, 60_000);
      if (mode === 'headless') {
        await finishTurn(h);
      }
    }
    assert.equal(enters(h), count);
    assert.ok(
      h.provider.turns.every(turn => !turn.initialPrompt?.includes(text))
    );
    const remaining = await queuedMessages(orchestrator.runtime);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].line, text);
  });
}

it('settles a late manual submission after an inconclusive history and an alert', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const idle = tmux.state.pane;
  const restore = holdEnter(tmux);
  await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
  await orchestrator.tick();
  tmux.state.pane = idle;
  await advanceThenTick(h, 3, 60_000);
  assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
  restore();
  tmux.state.pane = `> ${text}\n\n⏺ Done\n\n> `;
  await advanceThenTick(h, 2, 60_000);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.deepEqual(remaining, []);
  assert.equal(h.countOf('orchestrator.nudged'), 1);
  assert.equal(enters(h), 3);
});

it('reports uncertainty to the sender and alerts without submitting an edited Claude paste', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const provider = listProviders().find(item => item.id === 'claude');
  assert.ok(provider);
  h.provider.paneHints = provider.paneHints;
  tmux.state.pane = claude;
  const edited = claude.replace('❯ ', '❯ [Pasted text #1] my draft');
  tmux.pasteText = async line => {
    tmux.typed.push({ paste: line });
    tmux.state.pane = edited;
  };
  await assert.rejects(
    orchestrator.nudge({ by: 'admin', text }),
    /Delivery uncertain/u
  );
  await advanceThenTick(h, 3, 60_000);
  assert.equal(alerts(h, 'orchestrator.nudge_pending'), 1);
  assert.equal(tmux.typed.length, 1);
  assert.equal(tmux.state.pane, edited);
});

it('retries Enter on a long single-line Claude chip without pasting twice', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const provider = listProviders().find(item => item.id === 'claude');
  assert.ok(provider);
  h.provider.paneHints = provider.paneHints;
  tmux.state.pane = claude;
  const line = 'x'.repeat(1544);
  await queueMessage(orchestrator.runtime, { line, by: 'admin' });
  tmux.pasteText = async payload => {
    tmux.typed.push({ paste: payload });
    tmux.state.pane = claude
      .replace('❯ ', '❯ [Pasted text #1]')
      .replace(/⏵⏵.*/u, 'paste again to expand');
  };
  tmux.sendKeys = async (...keys) => {
    tmux.typed.push(keys);
    if (enters(h) === 2) {
      tmux.state.pane = `❯ ${line}\n\n⏺ Done\n\n${claude.slice(claude.indexOf('──'))}`;
    }
  };
  await orchestrator.tick();
  assert.deepEqual(tmux.typed, [{ paste: line }, ['Enter'], ['Enter']]);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.deepEqual(remaining, []);
});

for (const payload of ['one line', 'line one\nline two']) {
  it(`preserves an uncertain direct nudge (${JSON.stringify(payload)})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    holdEnter(tmux);
    await assert.rejects(
      orchestrator.nudge({ by: 'admin', text: payload }),
      /Delivery uncertain/u
    );
    const draft = tmux.state.pane;
    assert.notEqual(draft, 'Claude\n\n> \n');
    await advanceThenTick(h, 4, 60_000);
    assert.equal(tmux.state.pane, draft);
    assert.ok(
      !tmux.typed.some(entry => Array.isArray(entry) && entry[0] === 'C-u')
    );
  });
}

for (const scenario of /** @type {const} */ ([
  'new prompt refused',
  'new prompt replied',
  'fenced reply before refusal',
  'fenced reply before indented refusal',
  'limit quoted inside fenced reply',
  'identical prompt replaced by refusal',
  'wrapped refusal with changed reset',
  'old refusal only',
])) {
  it(`replays only a newly refused Claude turn (${scenario})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    const idle = tmux.state.pane;
    const paste =
      scenario === 'wrapped refusal with changed reset' ||
      scenario === 'old refusal only';
    const line = paste ? text : 'a queued admin nudge';
    const notice = "⎿  You've hit your weekly limit";
    const oldRefusal = `${notice}\n   · resets Dec 19, 12am (UTC)`;
    const indent =
      scenario === 'fenced reply before indented refusal' ? '  ' : '';
    const refusal =
      scenario === 'wrapped refusal with changed reset'
        ? `${notice}\n   · resets Jan 3, 12am (UTC)`
        : indent + oldRefusal;
    const quoted = scenario === 'limit quoted inside fenced reply';
    const fencedReply = `⏺ \`\`\`text\n${notice}\n  \`\`\`\n\n`;
    const responses = {
      'new prompt replied': '⏺ I started processing your request.\n',
      'fenced reply before refusal': fencedReply,
      'fenced reply before indented refusal': fencedReply,
      'limit quoted inside fenced reply': fencedReply,
    };
    const replay =
      scenario === 'new prompt refused' ||
      scenario === 'identical prompt replaced by refusal' ||
      scenario === 'wrapped refusal with changed reset';
    if (scenario === 'identical prompt replaced by refusal') {
      tmux.state.pane = `> ${line}\n\n⏺ Earlier reply.\n\n> `;
    } else if (paste) {
      tmux.state.pane = `> ${line}\n\n${oldRefusal}\n\n> another prompt\n\n⏺ Done.\n\n> `;
    }
    const send = tmux.sendKeys;
    const pasteText = tmux.pasteText;
    if (paste) {
      tmux.pasteText = async payload => {
        tmux.typed.push({ paste: payload });
        tmux.state.pane += `[Pasted text +${payload.split('\n').length - 1} lines]`;
      };
    }
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      const response =
        scenario in responses
          ? responses[/** @type {keyof typeof responses} */ (scenario)]
          : '';
      tmux.state.pane = `> ${line}\n\n${response}${quoted ? '' : refusal}\n\n> `;
    };
    await queueMessage(orchestrator.runtime, { line, by: 'admin' });
    await orchestrator.tick();
    const messages = await listMessages(orchestrator.runtime);
    const held = replay ? 'queued' : 'unconfirmed';
    assert.deepEqual(
      messages.map(message => message.state),
      quoted ? [] : [held]
    );
    assert.equal(enters(h), 1);
    tmux.sendKeys = send;
    tmux.pasteText = pasteText;
    tmux.state.pane = idle;
    await orchestrator.restart({ by: 'admin' });
    await advanceThenTick(h, 3, 60_000);
    assert.equal(
      tmux.typed.filter(
        entry =>
          entry === line ||
          (typeof entry === 'object' &&
            'paste' in entry &&
            entry.paste === line)
      ).length,
      replay ? 2 : 1
    );
    const remaining = await queuedMessages(orchestrator.runtime);
    assert.equal(remaining.length, Number(!replay && !quoted));
  });
}

const claudeComposer = claude.slice(claude.indexOf('──'));

/**
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Test harness
 */
const useClaudePaste = h => {
  const provider = listProviders().find(item => item.id === 'claude');
  assert.ok(provider);
  h.provider.paneHints = provider.paneHints;
  h.tmux.state.pane = claude;
  h.tmux.pasteText = async line => {
    h.tmux.typed.push({ paste: line });
    const pane = h.tmux.state.pane;
    const composer = pane.lastIndexOf('❯ ');
    h.tmux.state.pane = `${pane.slice(0, composer)}${pane.slice(composer).replace('❯ ', '❯ [Pasted text #1]')}`;
  };
};

/**
 * @param {string} crop - Where the capture starts relative to the paste
 * @returns {{payload:string, fullTail:string, tail:string}} Pasted text and captured rows
 */
const claudeCrop = crop => {
  if (crop.startsWith('wrapped')) {
    const padded = crop.includes('padded with spaces');
    const wrapped = Array.from({ length: padded ? 96 : 100 }, (_, i) =>
      `Column ${i} in the single-line report. `.padEnd(40, padded ? ' ' : '.')
    );
    const single = crop === 'wrapped single line';
    const line = wrapped.join('');
    const fullTail = wrapped.slice(single ? -4 : -64).join('\n');
    return {
      payload: single ? line : `Report heading\n${line}`,
      fullTail,
      tail:
        single || crop.endsWith('intact row') ? fullTail : fullTail.slice(9),
    };
  }
  const rows = Array.from(
    { length: 160 },
    (_, i) => `Review report row ${i + 1}.`
  );
  if (crop === 'prompt-like continuation') {
    rows[80] += ' > continued text';
  }
  const fullTail = rows
    .slice(-80)
    .map(row => `  ${row}`)
    .join('\n');
  let tail = fullTail;
  if (crop === 'clipped row') {
    tail = fullTail.slice(9);
  } else if (crop === 'prompt-like continuation') {
    tail = fullTail.slice(fullTail.indexOf('>'));
  }
  return { payload: rows.join('\n'), fullTail, tail };
};

for (const [crop, outcome] of /** @type {const} */ ([
  ['complete row', 'completed reply'],
  ['complete row', 'usage refusal'],
  ['complete row', 'reply after a running capture'],
  ['complete row', 'old reply only'],
  ['complete row', 'newer unrelated prompt'],
  ['complete row', 'unrelated tail'],
  ['clipped row', 'completed reply'],
  ['clipped row', 'usage refusal'],
  ['clipped row', 'old reply only'],
  ['clipped row', 'newer unrelated prompt'],
  ['clipped row', 'unrelated tail'],
  ['clipped row', 'unrelated first fragment'],
  ['prompt-like continuation', 'completed reply'],
  ['prompt-like continuation', 'usage refusal'],
  ['prompt-like continuation', 'old reply only'],
  ['prompt-like continuation', 'newer unrelated prompt'],
  ['wrapped single line', 'completed reply'],
  ['wrapped single line', 'usage refusal'],
  ['wrapped single line', 'old reply only'],
  ['wrapped single line', 'newer unrelated prompt'],
  ['wrapped single line', 'too few wrapped rows'],
  ['wrapped final line after a heading', 'completed reply'],
  ['wrapped final line after a heading', 'usage refusal'],
  ['wrapped final line after a heading', 'old reply only'],
  ['wrapped final line after a heading', 'newer unrelated prompt'],
  ['wrapped final line after a heading', 'too few wrapped rows'],
  ['wrapped final line padded with spaces', 'completed reply'],
  ['wrapped final line padded with spaces', 'usage refusal'],
  ['wrapped final line padded with spaces', 'old reply only'],
  ['wrapped final line padded with spaces', 'newer unrelated prompt'],
  ['wrapped final line padded with spaces', 'too few wrapped rows'],
  [
    'wrapped final line padded with spaces from an intact row',
    'completed reply',
  ],
])) {
  it(`tracks a cropped Claude paste (${crop}, ${outcome})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    useClaudePaste(h);
    const fixture = claudeCrop(crop);
    const { fullTail } = fixture;
    let { payload, tail } = fixture;
    if (crop.endsWith('intact row')) {
      payload = `Report heading\n${fullTail.replaceAll('\n', '')}`;
      // The first retained row is a Claude continuation, not a crop within it.
      tail = `  ${fullTail}`;
    }
    const refusal = outcome === 'usage refusal';
    const response = refusal
      ? "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)"
      : '⏺ Done with the report.';
    if (outcome === 'old reply only') {
      tmux.state.pane = `> An earlier report\n${fullTail}\n\n${response}\n\n${claudeComposer}`;
    }
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      let visible = tail;
      if (outcome === 'unrelated tail') {
        visible = tail.replace('row 160', 'row 999');
      } else if (outcome === 'unrelated first fragment') {
        visible = tail.replace(/^.+/u, 'Unrelated fragment');
      } else if (outcome === 'too few wrapped rows') {
        visible = tail.split('\n').slice(-2).join('\n');
      }
      const first =
        outcome === 'reply after a running capture' ? '✻ Thinking…' : response;
      const newer =
        outcome === 'newer unrelated prompt'
          ? '❯ A different prompt\n\n⏺ A different reply.\n\n'
          : '';
      tmux.state.pane = `${visible}\n\n${first}\n\n${newer}${claudeComposer}`;
    };
    await queueMessage(orchestrator.runtime, { line: payload, by: 'admin' });
    await orchestrator.tick();
    if (outcome === 'reply after a running capture') {
      await advanceThenTick(h, 1, 60_000);
      const pending = await listMessages(orchestrator.runtime);
      assert.equal(pending[0]?.state, 'unconfirmed');
      tmux.state.pane = `${tail}\n\n${response}\n\n${claudeComposer}`;
    }
    await advanceThenTick(h, 3, 60_000);
    const remaining = await listMessages(orchestrator.runtime);
    assert.deepEqual(
      remaining.map(message => message.state),
      outcome === 'completed reply' ||
        outcome === 'reply after a running capture'
        ? []
        : [refusal ? 'queued' : 'unconfirmed']
    );
    assert.deepEqual(tmux.typed, [{ paste: payload }, ['Enter']]);
  });
}

const footerStart = '✻ Sautéed for 1h 55m 50s';
const completionFooters = {
  'before separator': `${footerStart}\n · done 12:25 PM`,
  'before done': `${footerStart} ·\n done 12:25 PM`,
  'before clock': `${footerStart} · done\n 12:25 PM`,
  'before meridiem': `${footerStart} · done 12:25\n PM`,
};

for (const [fence, ending, outcome, wrap] of /** @type {const} */ ([
  ['```', 'unclosed fence', 'completed reply'],
  ['~~~', 'unclosed fence', 'usage refusal'],
  ['```', 'closed fence', 'completed reply'],
  ['~~~', 'closed fence', 'usage refusal'],
  ['```', 'quoted footer', 'held'],
  ['```', 'wrapped footer', 'completed reply', 'before separator'],
  ['~~~', 'wrapped footer', 'usage refusal', 'before clock'],
  ['```', 'wrapped footer', 'completed reply', 'before done'],
  ['~~~', 'wrapped footer', 'usage refusal', 'before done'],
  ['```', 'wrapped footer', 'completed reply', 'before meridiem'],
  ['```', 'indented wrapped footer', 'held', 'before done'],
  ['~~~', 'wrapped footer inside a paragraph', 'held', 'before done'],
])) {
  it(`tracks the next Claude turn (${fence}, ${ending}, ${outcome}${wrap ? `, ${wrap}` : ''})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    useClaudePaste(h);
    const quoted = ending === 'quoted footer' || ending.startsWith('indented');
    const footer = wrap ? completionFooters[wrap] : '✻ Worked for 1m 5s';
    const close = ending === 'closed fence' ? `\n  ${fence}` : '';
    const history = `❯ Earlier report\n\n⏺ ${fence}text\n  Old reply.${close}`;
    tmux.state.pane = `${history}\n\n${footer}\n\n${claudeComposer}`;
    const refusal = outcome === 'usage refusal';
    const response = refusal
      ? "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)"
      : `⏺ ${fence}text\n  New reply.\n  ${fence}\n\n✻ Worked for 2m`;
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      const completion = quoted ? `  ${footer}` : footer;
      const gap = ending.endsWith('paragraph') ? '\n' : '\n\n';
      const reply =
        outcome === 'held' ? '  Still inside the first fence.' : response;
      tmux.state.pane = `${history}${gap}${completion}\n\n❯ ${text}\n\n${reply}\n\n${claudeComposer}`;
    };
    await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
    await orchestrator.tick();
    await advanceThenTick(h, 3, 60_000);
    const remaining = await listMessages(orchestrator.runtime);
    const expected = {
      'completed reply': [],
      'usage refusal': ['queued'],
      held: ['unconfirmed'],
    };
    assert.deepEqual(
      remaining.map(message => message.state),
      expected[outcome]
    );
    assert.deepEqual(tmux.typed, [{ paste: text }, ['Enter']]);
  });
}

for (const [capture, wrap, placement] of /** @type {const} */ ([
  ['full prompt', 'before separator', 'standalone'],
  ['full prompt', 'before done', 'standalone'],
  ['full prompt', 'before clock', 'standalone'],
  ['full prompt', 'before meridiem', 'standalone'],
  ['cropped prompt', 'before clock', 'standalone'],
  ['cropped prompt', 'before done', 'standalone'],
  ['full prompt', 'before done', 'indented'],
  ['cropped prompt', 'before done', 'without blank row'],
  ['cropped prompt', 'before done', 'old footer'],
  ['cropped prompt', 'before done', 'newer prompt'],
])) {
  it(`tracks a Claude footer-only reply (${capture}, ${wrap}, ${placement})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    useClaudePaste(h);
    const { payload, fullTail, tail } = claudeCrop(
      'wrapped final line after a heading'
    );
    const prompt = capture === 'full prompt' ? `❯ ${payload}` : tail;
    const footer = completionFooters[wrap];
    if (placement === 'old footer') {
      tmux.state.pane = `❯ Earlier report\n${fullTail}\n\n${footer}\n\n${claudeComposer}`;
    }
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      const gap = placement === 'without blank row' ? '\n' : '\n\n';
      const indent = placement === 'indented' ? '  ' : '';
      const newer = placement === 'newer prompt' ? '❯ Another prompt\n\n' : '';
      tmux.state.pane = `${prompt}${gap}${indent}${footer}\n\n${newer}${claudeComposer}`;
    };
    await queueMessage(orchestrator.runtime, { line: payload, by: 'admin' });
    await orchestrator.tick();
    await advanceThenTick(h, 3, 60_000);
    const remaining = await listMessages(orchestrator.runtime);
    assert.deepEqual(
      remaining.map(message => message.state),
      placement === 'standalone' ? [] : ['unconfirmed']
    );
    assert.deepEqual(tmux.typed, [{ paste: payload }, ['Enter']]);
  });
}

for (const [fence, ending, capture] of /** @type {const} */ ([
  ['```', 'closing fence', 'full prompt'],
  ['~~~', 'closing fence', 'full prompt'],
  ['```', 'completion footer', 'full prompt'],
  ['~~~', 'completion footer', 'full prompt'],
  ['```', 'quoted completion', 'full prompt'],
  ['~~~', 'quoted completion', 'full prompt'],
  ['```', 'completion footer', 'cropped prompt'],
  ['~~~', 'completion footer', 'cropped prompt'],
  ['```', 'wrapped completion footer', 'full prompt'],
  ['~~~', 'wrapped completion footer', 'cropped prompt'],
  ['```', 'quoted completion', 'cropped prompt'],
  ['~~~', 'quoted completion', 'cropped prompt'],
  ['```', 'newer prompt completion', 'full prompt'],
  ['~~~', 'newer prompt completion', 'cropped prompt'],
])) {
  it(`tracks a late manual Claude reply (${fence}, ${ending}, ${capture})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    useClaudePaste(h);
    const restore = holdEnter(tmux);
    await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
    await orchestrator.tick();
    tmux.state.pane = claude;
    await advanceThenTick(h, 3, 60_000);
    assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
    restore();
    const notice = "⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)";
    const prompt =
      capture === 'full prompt'
        ? `❯ ${text}`
        : text.split('\n').slice(-20).join('\n');
    const transcript = `${prompt}\n\n⏺ ${fence}text\n${notice}`;
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      tmux.state.pane = `${transcript}\n\n✻ Thinking…\n\n${claudeComposer}`;
    };
    const presses = enters(h);
    await tmux.sendKeys('Enter');
    await advanceThenTick(h, 1, 60_000);
    const streaming = await listMessages(orchestrator.runtime);
    assert.equal(streaming[0]?.state, 'unconfirmed');
    const end = {
      'closing fence': `  ${fence}`,
      'completion footer': '\n✻ Worked for 1m 5s',
      'wrapped completion footer':
        '\n✻ Sautéed for 1h 55m 50s · done\n 12:25 PM',
      'quoted completion': '\n  ✻ Worked for 1m 5s',
      'newer prompt completion': '\n❯ Another prompt\n\n✻ Worked for 1m 5s',
    }[ending];
    tmux.state.pane = `${transcript}\n${end}\n\n${claudeComposer}`;
    await advanceThenTick(h, 3, 60_000);
    const remaining = await listMessages(orchestrator.runtime);
    assert.deepEqual(
      remaining.map(message => message.state),
      ending === 'closing fence' || ending.endsWith('completion footer')
        ? []
        : ['unconfirmed']
    );
    assert.equal(enters(h), presses + 1);
    assert.deepEqual(
      tmux.typed.filter(entry => typeof entry === 'object' && 'paste' in entry),
      [{ paste: text }]
    );
  });
}

for (const submission of ['automatic Enter', 'late manual Enter']) {
  it(`keeps a queued Claude receipt through a permission prompt (${submission})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    useClaudePaste(h);
    const dialog = `❯ ${text}\n\n Bash(echo hello)\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n enter to confirm · esc to cancel`;
    const showDialog = async (/** @type {string[]} */ ...keys) => {
      tmux.typed.push(keys);
      tmux.state.pane = dialog;
    };
    const manual = submission === 'late manual Enter';
    const restore = manual ? holdEnter(tmux) : null;
    if (!manual) {
      tmux.sendKeys = showDialog;
    }
    await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
    await orchestrator.tick();
    if (manual) {
      tmux.state.pane = claude;
      await advanceThenTick(h, 3, 60_000);
      assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
      restore?.();
      await showDialog('Enter');
    }
    const inputs = tmux.typed.slice();
    await advanceThenTick(h, 4, 60_000);
    assert.equal(tmux.state.pane, dialog);
    assert.deepEqual(tmux.typed, inputs);
    const waiting = await listMessages(orchestrator.runtime);
    assert.deepEqual(
      waiting.map(item => item.state),
      ['unconfirmed']
    );
    assert.equal(h.countOf('orchestrator.nudged'), 0);

    tmux.state.pane = `❯ ${text}\n\n⏺ Done.\n\n✻ Worked for 1m 5s\n\n${claudeComposer}`;
    await advanceThenTick(h, 3, 60_000);
    const remaining = await listMessages(orchestrator.runtime);
    assert.deepEqual(remaining, []);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    assert.deepEqual(tmux.typed, inputs);
  });
}

for (const interruption of [
  'capture error',
  'new draft',
  'load-buffer error',
  'paste-buffer error',
]) {
  it(`releases only an unwritten reservation (${interruption})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    const { runtime } = orchestrator;
    const idle = tmux.state.pane;
    const payload = 'line one\nline two';
    const key = await queueMessage(runtime, { line: payload, by: 'admin' });
    const capture = tmux.capture;
    const paste = tmux.pasteText;
    /** @type {string[]} */
    const commands = [];
    if (interruption.endsWith('buffer error')) {
      tmux.pasteText = createTmux({
        run: async args => {
          commands.push(args[0]);
          if (interruption === `${args[0]} error`) {
            throw new Error(interruption);
          }
          return '';
        },
      }).pasteText;
    } else {
      tmux.capture = async options => {
        const held = await runtime.kvGet(`held:${key}`);
        if (held) {
          tmux.capture = capture;
          if (interruption === 'capture error') {
            throw new Error(interruption);
          }
          tmux.state.pane = '> a new human draft';
        }
        return capture(options);
      };
    }
    if (interruption === 'new draft') {
      await orchestrator.tick();
      assert.equal(tmux.state.pane, '> a new human draft');
    } else {
      await assert.rejects(orchestrator.tick(), { message: interruption });
    }
    const held = interruption === 'paste-buffer error';
    const expectedCommands = interruption.endsWith('buffer error')
      ? ['load-buffer']
      : [];
    if (held) {
      expectedCommands.push('paste-buffer');
    }
    assert.deepEqual(commands, expectedCommands);
    assert.deepEqual(tmux.typed, []);
    const messages = await listMessages(runtime);
    assert.equal(messages[0]?.state, held ? 'unconfirmed' : 'queued');
    tmux.pasteText = paste;
    tmux.state.pane = idle;
    await orchestrator.tick();
    assert.equal(enters(h), held ? 0 : 1);
    const remaining = await queuedMessages(runtime);
    assert.equal(remaining.length, Number(held));
  });
}

for (const payload of ['before\tafter', 'before\tafter\nsecond\tline']) {
  it(`types and verifies OpenCode tab separators (${JSON.stringify(payload)})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    const provider = listProviders().find(item => item.id === 'opencode');
    assert.ok(provider);
    h.provider.paneHints = provider.paneHints;
    tmux.state.pane = openBox;
    let message = '';
    /** @param {string} line - Text the terminal receives */
    const echo = line => {
      message = line;
      const visible = line.replaceAll('\t', '').replaceAll('\n', '\n  ┃  ');
      tmux.state.pane = openBox.replace(example, `\x1b[1m${visible}\x1b[0m`);
    };
    tmux.sendLine = async line => {
      tmux.typed.push(line);
      echo(line);
    };
    tmux.pasteText = async line => {
      tmux.typed.push({ paste: line });
      echo(line);
    };
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      const history = message
        .split('\n')
        .map(row => `  ┃  ${row}`)
        .join('\n');
      tmux.state.pane = `${history}\n\n${openBox.replace(example, '\x1b[0m').replace('shift+tab', 'esc interrupt  shift+tab')}`;
    };
    await orchestrator.nudge({ by: 'admin', text: payload });
    assert.equal(
      message,
      `[message from admin via Vespiary admin] ${payload.replaceAll('\t', ' ')}`
    );
    assert.equal(enters(h), 1);
  });
}

/**
 * @param {string} message - Visible user turn
 * @returns {string} OpenCode transcript rows
 */
const block = message =>
  message
    .split('\n')
    .map(row => `  ┃  ${row}`)
    .join('\n');

for (const boundary of /** @type {const} */ ([
  'retained scrollback',
  'scrolled past start',
  'wrapped final line after completion',
  'clipped first gutter row after completion',
  'shared suffix after completion',
  'shared suffix before and after completion',
  'old turn only',
  'old completed turn only',
  'wrapped single line after completion',
  'cropped single line after completion',
  'old cropped single line after completion',
  'cropped single line without a reply',
  'single line with only two gutter rows',
])) {
  it(`checks the OpenCode transcript boundary with a repeated suffix (${boundary})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    const provider = listProviders().find(item => item.id === 'opencode');
    assert.ok(provider);
    h.provider.paneHints = provider.paneHints;
    const suffix = 'Review the queue.\nCheck open requests.\nEnd of report.';
    const single = boundary.includes('single line');
    const display = Array.from({ length: 28 }, (_, i) =>
      `OpenCode detail ${i} in a long report. `.padEnd(40, '.')
    );
    const payload = single
      ? display.join('')
      : `${'Long report with details.\n'.repeat(60)}New section\n${suffix}`;
    const earlier = 'Earlier reply\nThe previous turn is done.';
    const cropped = block(display.slice(5).join('\n'));
    const history = `${single ? block(display.join('\n')) : block(`Earlier report\n${suffix}`)}\n  ┃\n\n${earlier}`;
    tmux.state.pane = `${history}\n\n${openBox}`;
    tmux.pasteText = async line => {
      tmux.typed.push({ paste: line });
      const echo = single
        ? `\x1b[1m[Pasted Content ${line.length} chars]\x1b[0m`
        : `\x1b[1m[Pasted ~${line.split('\n').length} lines]\x1b[0m`;
      tmux.state.pane = `${history}\n\n${openBox.replace(example, echo)}`;
    };
    const working = openBox
      .replace(example, '\x1b[0m')
      .replace('shift+tab', 'esc interrupt  shift+tab');
    const completed = `Earlier reply\nThe new turn is done.\n\n${openBox}`;
    const latest = block(`New section\n${suffix}`);
    const shared = block(suffix);
    const wrapped = block(suffix.replace('report.', 're\nport.'));
    const panes = {
      'retained scrollback': `${history}\n\n${latest}\n\n${working}`,
      'scrolled past start': `${latest}\n\n${working}`,
      'wrapped final line after completion': `${wrapped}\n\n${completed}`,
      'clipped first gutter row after completion': `${block(`section\n${suffix}`)}\n\n${completed}`,
      'shared suffix after completion': `${shared}\n\n${completed}`,
      'shared suffix before and after completion': `${shared}\n\n${working}`,
      'old turn only': `${history}\n\n${working}`,
      'old completed turn only': `${wrapped}\n  ┃\n\n${earlier}\n\n${openBox}`,
      'wrapped single line after completion': `${block(display.join('\n'))}\n\n${completed}`,
      'cropped single line after completion': `${cropped}\n\n${completed}`,
      'old cropped single line after completion': `${cropped}\n  ┃\n\n${earlier}\n\n${openBox}`,
      'cropped single line without a reply': `${cropped}\n\n${working}`,
      'single line with only two gutter rows': `${block(display.slice(-2).join('\n'))}\n\n${completed}`,
    };
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      tmux.state.pane = panes[boundary];
    };
    await queueMessage(orchestrator.runtime, { line: payload, by: 'admin' });
    await orchestrator.tick();
    assert.equal(enters(h), 1);
    if (boundary === 'shared suffix before and after completion') {
      const pending = await listMessages(orchestrator.runtime);
      assert.equal(pending[0]?.state, 'unconfirmed');
      tmux.state.pane = panes['shared suffix after completion'];
    } else if (boundary === 'old turn only') {
      tmux.state.pane = panes['old completed turn only'];
    }
    await advanceThenTick(h, 3, 60_000);
    const remaining = await listMessages(orchestrator.runtime);
    assert.deepEqual(
      remaining.map(message => message.state),
      boundary.startsWith('old ') ||
        boundary.endsWith('without a reply') ||
        boundary.endsWith('only two gutter rows')
        ? ['unconfirmed']
        : []
    );
    assert.deepEqual(tmux.typed, [{ paste: payload }, ['Enter']]);
  });
}
