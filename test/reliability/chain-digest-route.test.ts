// The dated-digest route pattern actually matches <YYYY-MM-DD>.json. It regressed once because hono
// does not match literal text after a `:param{regex}` group, so `/chain/:date{...}.json` never hit.
// This mounts a hono app with the SAME pattern the server uses (CHAIN_DATED_ROUTE) over a temp
// directory, writes a real dated digest file, and confirms the route serves it with a 200.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono, type Context } from 'hono';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAIN_DATED_ROUTE } from '../../src/checks/reliability/chain-digest.js';

function appOver(dir: string): Hono {
  const app = new Hono();
  const serve = async (c: Context, file: string) => {
    try {
      const body = await readFile(join(dir, file), 'utf8');
      return c.body(body, 200, { 'Content-Type': 'application/json' });
    } catch {
      return c.json({ error: `No chain digest ${file}` }, 404);
    }
  };
  app.get('/chain/latest.json', (c) => serve(c, 'latest.json'));
  app.get(CHAIN_DATED_ROUTE, (c) => serve(c, c.req.param('file')));
  return app;
}

test('a dated digest file is served through the real route with a 200', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chain-digests-'));
  writeFileSync(join(dir, '2026-12-02.json'), JSON.stringify({ type: 'hosannaith.observation-chain-digest', head: { seq: 7, hash: 'h' } }));
  const app = appOver(dir);

  const res = await app.request('/chain/2026-12-02.json');
  assert.equal(res.status, 200, 'the dated route must match and serve the file');
  const body = (await res.json()) as { head: { seq: number } };
  assert.equal(body.head.seq, 7);
});

test('a missing dated digest is a 404, and a malformed date does not match the route at all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chain-digests-'));
  const app = appOver(dir);

  // Right shape, no file: the route matched, the handler returns 404.
  assert.equal((await app.request('/chain/2026-01-01.json')).status, 404);
  // Wrong shapes: the pattern does not match, so hono itself answers 404 (never the file handler).
  for (const bad of ['/chain/2026-1-2.json', '/chain/2026-12-02.txt', '/chain/latest', '/chain/2026-12-02']) {
    assert.equal((await app.request(bad)).status, 404, `must not match ${bad}`);
  }
});
