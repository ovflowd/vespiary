import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { actorJob, actorOf, actorText, senderText } from '../actors.mjs';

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
    assert.equal(actorText(`token:job ${job}`, titleOf), 'Fix login');
    assert.equal(actorText(`job:${job}`, titleOf), 'Fix login');
    assert.equal(actorText('token:release'), 'release');
    assert.equal(actorJob(`token:job ${job}`), job);
    assert.equal(actorJob('token:release'), null);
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
