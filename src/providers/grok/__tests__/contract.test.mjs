import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createOutputCollector } from '#executor/output-collector.mjs';
import { classifyPane } from '#orchestrator/pane.mjs';

import { CODEX_PANE_HINTS } from '../../codex/constants.mjs';
import { GROK_PANE_HINTS } from '../constants.mjs';
import { detectGrok } from '../detect.mjs';
import { parseGrokLine } from '../parser.mjs';
import { grokWindows, probeGrok } from '../probes.mjs';

it('runs Grok file prompts and distinguishes a limit, sign-in failure and crash', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'fake-grok-'));
  for (const [name, message] of Object.entries({
    success: '',
    auth: 'Not signed in',
    limit: 'Usage limit reached',
    failed: 'crash',
  })) {
    const command = join(dir.path, name);
    await writeFile(
      command,
      `#!${process.execPath}
 import {readFileSync} from 'node:fs';
 const args=process.argv;
 if(args.includes('--version')){console.log('grok 1.0.116');process.exit(0);}
 if(args.includes('--help')){console.log('--prompt-file --permission-mode --cwd streaming-json');process.exit(0);}
 if(args.includes('usage')){
 console.log(JSON.stringify({kind:'weekly',usedPercent:92,resetsAt:1900000000}));
 process.exit(0);
 }
 if(!readFileSync(args[args.indexOf('--prompt-file')+1],'utf8').includes('OK')||!args.includes('dontAsk')||!args.includes('streaming-json'))process.exit(3);
 const error=${JSON.stringify(message)};
 if(error==='crash')process.exit(2);
 if(error){console.log(JSON.stringify({type:'error',message:error}));process.exit(1);}
 console.log(JSON.stringify({type:'text',data:'OK'}));
 console.log(JSON.stringify({type:'end',stopReason:'end_turn'}));
`,
      { mode: 0o700 }
    );
    const detected = await detectGrok({
      command,
      settings: { via: 'cli' },
      env: {},
    });
    assert.equal(detected.installed, true);
    const result = await probeGrok({}, command);
    assert.equal(result, name);
    const windows = await grokWindows({ GROK_HOME: dir.path }, command);
    assert.equal(windows[0].resetsAt, 1900000000000);
  }
});

it('recognizes Grok and Codex terminal states before typing', () => {
  assert.equal(
    classifyPane('Sign in to Grok', GROK_PANE_HINTS).screen,
    'login'
  );
  assert.equal(classifyPane('❯ ', GROK_PANE_HINTS).ready, true);
  assert.equal(
    classifyPane(
      'Error: Usage limit reached',
      GROK_PANE_HINTS
    ).limited?.text.includes('limit'),
    true
  );
  assert.equal(classifyPane('Working (10s)', CODEX_PANE_HINTS).busy, true);
  assert.equal(classifyPane('› ', CODEX_PANE_HINTS).ready, true);
  assert.equal(
    classifyPane('Would you like to run this command?', CODEX_PANE_HINTS)
      .dialog,
    true
  );
});

it('preserves a terminal Grok error even on a clean process exit', () => {
  for (const event of [
    { type: 'error', message: 'Not signed in' },
    { type: 'end', error: 'Usage limit reached' },
  ]) {
    const collector = createOutputCollector(parseGrokLine);
    collector.push(Buffer.from(JSON.stringify(event)));
    collector.flush();
    assert.equal(collector.result().isError, true);
    assert.equal(collector.result().lastError, event.message ?? event.error);
  }
});
