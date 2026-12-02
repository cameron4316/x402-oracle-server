// src/checks/reliability/target-lifecycle.ts: which on-demand targets stay monitored, and the order
// a round takes them in. Also TargetRegistry.remove().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, isExpired, loadStates, note, reconcile, saveStates, standing, type TargetStates } from '../../src/checks/reliability/target-lifecycle.js';
import { TargetRegistry } from '../../src/checks/reliability/targets.js';

const T0 = Date.parse('2026-12-02T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const seeds = new Set(['https://seed.example.com/x']);

test('on the first run every listed target is kept; later arrivals are on demand', () => {
  const first = reconcile(null, ['https://seed.example.com/x', 'https://old.example.com/a'], seeds, T0);
  assert.deepEqual({ ...first }, {
    'https://seed.example.com/x': { firstSeen: iso(T0), lastAskedForPayment: null, kept: true },
    'https://old.example.com/a': { firstSeen: iso(T0), lastAskedForPayment: null, kept: true },
  });
  const later = reconcile(first, ['https://seed.example.com/x', 'https://old.example.com/a', 'https://new.example.com/b'], seeds, T0 + DAY_MS);
  assert.deepEqual(later['https://new.example.com/b'], { firstSeen: iso(T0 + DAY_MS), lastAskedForPayment: null, kept: false });
  assert.equal(later['https://old.example.com/a'].firstSeen, iso(T0), 'a known target keeps its record');
  // An empty saved state is not a first run.
  assert.equal(reconcile({}, ['https://new.example.com/b'], seeds, T0)['https://new.example.com/b'].kept, false);
});

test('a target that leaves the list leaves the state, and one that becomes configured becomes kept', () => {
  const states = reconcile({}, ['https://a.example.com/', 'https://b.example.com/'], seeds, T0);
  const next = reconcile(states, ['https://b.example.com/'], new Set(['https://b.example.com/']), T0 + 1);
  assert.deepEqual(Object.keys(next), ['https://b.example.com/']);
  assert.equal(next['https://b.example.com/'].kept, true);
  // Names that collide with object internals are ordinary targets.
  const odd = reconcile({}, ['__proto__', 'constructor'], seeds, T0);
  assert.equal(odd['__proto__'].kept, false);
  assert.equal(odd['constructor'].kept, false);
});

test('an on-demand target expires only after the whole grace period without asking for payment', () => {
  const grace = 14 * DAY_MS;
  const never = { firstSeen: iso(T0), lastAskedForPayment: null, kept: false };
  assert.equal(isExpired(never, T0 + grace, grace), false);
  assert.equal(isExpired(never, T0 + grace + 1, grace), true);
  // The clock runs from the last payment request, not from when it was added.
  const asked = { firstSeen: iso(T0), lastAskedForPayment: iso(T0 + 10 * DAY_MS), kept: false };
  assert.equal(isExpired(asked, T0 + 20 * DAY_MS, grace), false);
  assert.equal(isExpired(asked, T0 + 24 * DAY_MS + 1, grace), true);
  // Kept targets, unknown targets, a grace of 0 and an unreadable date never expire.
  assert.equal(isExpired({ ...never, kept: true }, T0 + 400 * DAY_MS, grace), false);
  assert.equal(isExpired(undefined, T0, grace), false);
  assert.equal(isExpired(never, T0 + 400 * DAY_MS, 0), false);
  assert.equal(isExpired(never, T0 + 400 * DAY_MS, Number.NaN), false);
  assert.equal(isExpired({ ...never, firstSeen: 'not a date' }, T0 + 400 * DAY_MS, grace), false);
});

test('standing puts kept targets first, then those that have asked for payment, then the rest', () => {
  assert.equal(standing({ firstSeen: iso(T0), lastAskedForPayment: null, kept: true }), 0);
  assert.equal(standing(undefined), 0);
  assert.equal(standing({ firstSeen: iso(T0), lastAskedForPayment: iso(T0), kept: false }), 1);
  assert.equal(standing({ firstSeen: iso(T0), lastAskedForPayment: null, kept: false }), 2);
});

test('only a payment request updates the record', () => {
  const states = reconcile({}, ['https://a.example.com/'], seeds, T0);
  note(states, { target: 'https://a.example.com/', at: iso(T0 + 1000), demandedPayment: false });
  assert.equal(states['https://a.example.com/'].lastAskedForPayment, null);
  note(states, { target: 'https://a.example.com/', at: iso(T0 + 2000), demandedPayment: true });
  assert.equal(states['https://a.example.com/'].lastAskedForPayment, iso(T0 + 2000));
  note(states, { target: 'https://unknown.example.com/', at: iso(T0), demandedPayment: true }); // ignored, no throw
  assert.deepEqual(Object.keys(states), ['https://a.example.com/']);
});

test('the state is saved and read back; a missing or damaged file means "keep everything"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lifecycle-'));
  const file = join(dir, 'nested', 'target-state.json');
  assert.equal(await loadStates(file), null);
  const states: TargetStates = reconcile({}, ['https://a.example.com/'], seeds, T0);
  note(states, { target: 'https://a.example.com/', at: iso(T0 + 5), demandedPayment: true });
  await saveStates(file, states);
  assert.deepEqual({ ...(await loadStates(file)) }, { ...states });
  for (const damaged of ['{ not json', '[]', '"text"', JSON.stringify({ 'https://a.example.com/': { firstSeen: 1, lastAskedForPayment: null, kept: false } }), JSON.stringify({ x: { firstSeen: 'a', lastAskedForPayment: null, kept: 'yes' } })]) {
    writeFileSync(file, damaged);
    assert.equal(await loadStates(file), null, damaged);
  }
  // And a null state makes every current target kept, so nothing is dropped after a damaged file.
  assert.equal(reconcile(null, ['https://a.example.com/'], seeds, T0)['https://a.example.com/'].kept, true);
});

test('the registry removes an on-demand target and never a configured one', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'targets-')), 'targets.json');
  const registry = new TargetRegistry(file, ['https://seed.example.com/x']);
  await registry.enroll('https://a.example.com/');
  await registry.enroll('https://b.example.com/');
  assert.equal(await registry.remove('https://a.example.com/'), true);
  assert.equal(await registry.remove('https://a.example.com/'), false, 'already gone');
  assert.equal(await registry.remove('https://seed.example.com/x'), false);
  assert.deepEqual(await registry.list(), ['https://seed.example.com/x', 'https://b.example.com/']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), ['https://seed.example.com/x', 'https://b.example.com/']);
  // Enrolling it again puts it back.
  assert.equal(await registry.enroll('https://a.example.com/'), true);
});
