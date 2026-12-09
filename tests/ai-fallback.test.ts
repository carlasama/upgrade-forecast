import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { predict } from '../src/engine.ts';
import { renderReport } from '../src/report.ts';

// A stand-in for the Claude API that refuses the way an account without credits does.
test('when Claude is unavailable, the forecast falls back to the heuristic and says why', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }));
  }).listen(0);
  const saved = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const r = await predict({
      pkg: 'dates', from: '2.0.0', to: '3.0.0', ai: true, uses: [],
      notes: { source: 'CHANGELOG', notes: [{ version: '3.0.0', body: '### Breaking Changes\n- Removed `format()`' }] },
    });
    assert.equal(r.extractor, 'heuristic');
    assert.match(r.aiError ?? '', /no credits/);
    assert.ok(r.forecast.changes.length > 0, 'the heuristic still read the notes');
    assert.match(renderReport(r), /keyword heuristic, because Claude was not available: The Claude API account has no credits/);
  } finally {
    server.close();
    for (const [k, v] of [['ANTHROPIC_API_KEY', saved.key], ['ANTHROPIC_BASE_URL', saved.url]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
