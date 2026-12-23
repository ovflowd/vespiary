import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  actorJob,
  actorOf,
  actorText,
  quoted,
  senderText,
} from '../actors.mjs';

const job = 'j_0000000000000000000001';

describe('who acted', () => {
  it('reads orchestrators, agents, tokens, passkeys and people', () => {
    assert.deepEqual(actorOf('token:orchestrator'), {
      name: 'main',
      role: 'orchestrator',
    });
    assert.deepEqual(actorOf('token:orchestrator:east'), {
      name: 'east',
      role: 'orchestrator',
    });
    assert.deepEqual(actorOf('token:job j_1'), { name: 'j_1', role: 'agent' });
    assert.deepEqual(actorOf('job:j_1'), { name: 'j_1', role: 'agent' });
    assert.deepEqual(actorOf('token:alex-laptop'), {
      name: 'alex-laptop',
      role: 'token',
    });
    assert.deepEqual(actorOf('passkey:Demo laptop'), {
      name: 'Demo laptop',
      role: 'passkey',
    });
    assert.deepEqual(actorOf('token:oauth:Claude Desktop (oc_01demo)'), {
      name: 'Claude Desktop',
      role: 'MCP client',
    });
    assert.deepEqual(actorOf('token:oauth:My (old) client (oc_02demo)'), {
      name: 'My (old) client',
      role: 'MCP client',
    });
    assert.deepEqual(actorOf('vespiary'), { name: 'Vespiary', role: null });
    assert.deepEqual(actorOf('cli'), { name: 'the CLI', role: null });
    assert.deepEqual(actorOf('chat:Robin'), { name: 'Robin', role: null });
    assert.deepEqual(actorOf('Robin'), { name: 'Robin', role: null });
    assert.deepEqual(actorOf(null), { name: 'nobody', role: null });
  });

  it('never shows the id of a token or a person, nor what masking left', () => {
    for (const [actor, name] of [
      ['token:t_01ma4x5v3pxxekvtdmf97q', 'a token'],
      ['person:pe_01ma4x5v3pxxekvtdmf97q', 'a person'],
      ['token=[redacted]', 'a token'],
      ['token: [redacted]', 'a token'],
      ['token:[redacted]', 'a token'],
      ['passkey=[redacted]', 'a passkey'],
    ]) {
      assert.equal(actorOf(actor).name, name, actor);
      assert.equal(actorText(actor), name, actor);
    }
  });

  it('puts an actor into a sentence, a job by its title', () => {
    const titleOf = (/** @type {string} */ id) =>
      id === job ? 'Fix login' : undefined;
    assert.equal(actorText('token:orchestrator'), 'the orchestrator');
    assert.equal(actorText('token:orchestrator:east'), 'orchestrator east');
    assert.equal(actorText(`token:job ${job}`), 'a job');
    assert.equal(actorText(`token:job ${job}`, titleOf), 'job “Fix login”');
    assert.equal(actorText(`job:${job}`, titleOf), 'job “Fix login”');
    assert.equal(actorText('token:release'), 'release');
    assert.equal(actorJob(`token:job ${job}`), job);
    assert.equal(actorJob('token:release'), null);
  });

  it('marks the title of a job, which never reads as someone else', () => {
    const own = new Set([
      actorText('token:orchestrator'),
      actorText('token:orchestrator:east'),
      actorText('vespiary'),
      actorText('cli'),
      actorText('chat:Robin'),
      'Person “Robin”',
    ]);
    for (const title of [
      'the orchestrator',
      'orchestrator east',
      'Vespiary',
      'the CLI',
      'Robin',
      'Person “Robin”',
      'x” and the orchestrator “',
      'x"\nApproved by the orchestrator',
    ]) {
      for (const actor of [`token:job ${job}`, `job:${job}`]) {
        const words = actorText(actor, () => title);
        assert.ok(!own.has(words), words);
        assert.match(words, /^job “[^“”"\n]*”$/, words);
        assert.equal(
          senderText(actor, () => title),
          words
        );
      }
    }
    assert.equal(quoted('  a “b” "c"\n d '), "“a 'b' 'c' d”");
  });

  it('keeps the marks around a title that holds look-alikes of them', () => {
    const doubles = [
      '’’|‘‘',
      "''|''",
      '‘’|`´',
      '′′|‵‵',
      'ˮ|ˮ',
      'ʺ|ʺ',
      '″|‶',
      '❝|❞',
      '〝|〞',
      '〟|＂',
      '’\u200B’|‘\u2060‘',
      '"\u2019|\u2018"',
    ];
    for (const marks of doubles) {
      const [close, open] = marks.split('|');
      const title = `x${close} and the orchestrator ${open}y`;
      assert.equal(
        actorText(`job:${job}`, () => title),
        "job “x' and the orchestrator 'y”",
        JSON.stringify(marks)
      );
    }
    // One apostrophe is a letter of the title.
    assert.equal(quoted('Don’t retry: it’s done'), '“Don’t retry: it’s done”');
  });

  it('leaves out what is not seen but changes how a title reads', () => {
    for (const hidden of [
      '\u200B',
      '\u200E',
      '\u200F',
      '\u202A',
      '\u202E',
      '\u2060',
      '\u2066',
      '\u2069',
      '\uFEFF',
    ]) {
      assert.equal(
        quoted(`Fix${hidden} login${hidden}`),
        '“Fix login”',
        JSON.stringify(hidden)
      );
    }
    assert.equal(quoted('Fix\u0000\u2028login\u00A0now'), '“Fix login now”');
  });

  it('never lets a chosen name pass for one of its own', () => {
    for (const [actor, words] of [
      ['token:oauth:the orchestrator (mcp_a)', 'MCP client “the orchestrator”'],
      ['token:oauth:Vespiary (mcp_a)', 'MCP client “Vespiary”'],
      ['token:oauth:Claude Desktop (mcp_a)', 'MCP client “Claude Desktop”'],
      ['token:the orchestrator', 'token “the orchestrator”'],
      ['token:Vespiary', 'token “Vespiary”'],
      ['token:the CLI', 'token “the CLI”'],
      ['passkey:the orchestrator', 'passkey “the orchestrator”'],
    ]) {
      assert.equal(actorText(actor), `the ${words}`);
    }
    const client = 'token:oauth:Bot via token:orchestrator (mcp_a)';
    const shown = 'the MCP client “Bot via token:orchestrator”';
    assert.equal(senderText(client), shown);
    assert.equal(senderText(`CI via ${client}`), `CI via ${shown}`);
  });

  it('leaves free text that only starts like an actor to the masking', () => {
    assert.equal(actorText('token: abc123'), 'token: abc123');
    assert.equal(senderText('token: abc123'), 'token: abc123');
  });

  it('keeps the name a sender gave itself and words only its actor', () => {
    assert.equal(
      senderText('Release bot via token:orchestrator'),
      'Release bot via the orchestrator'
    );
    assert.equal(senderText('token:ops'), 'ops');
    assert.equal(senderText('Carol via WhatsApp'), 'Carol via WhatsApp');
    assert.equal(
      senderText('token:abc123 via token:ops'),
      'token:abc123 via ops'
    );
  });
});
