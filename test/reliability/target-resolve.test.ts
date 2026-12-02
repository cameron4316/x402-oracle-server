// src/checks/reliability/target-resolve.ts: the target rules applied to what a host name resolves
// to, used before a target is enrolled. DNS is faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTargetResolved, describeRefusedTargetsResolved, type Resolver } from '../../src/checks/reliability/target-resolve.js';
import { detectOwnAddresses, setOwnAddresses } from '../../src/checks/reliability/target-url.js';

const table: Record<string, string[]> = {
  'ok.example.com': ['93.184.216.34'],
  'meta.example.com': ['169.254.169.254'],
  'loop.example.com': ['127.0.0.1'],
  'mixed.example.com': ['93.184.216.34', '10.0.0.7'],
  'v6.example.com': ['fd00::1'],
  'self.example.com': ['45.55.90.244'],
};
const lookups: string[] = [];
const dns: Resolver = async (host) => {
  lookups.push(host);
  const found = table[host];
  if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return found.map((address) => ({ address }));
};

test('a name that resolves to a private or reserved address is refused; a public one is kept as sent', async () => {
  assert.deepEqual(await checkTargetResolved('https://ok.example.com/x?a=1', dns), { ok: true, target: 'https://ok.example.com/x?a=1' });
  for (const host of ['meta.example.com', 'loop.example.com', 'mixed.example.com', 'v6.example.com']) {
    const r = await checkTargetResolved(`http://${host}/`, dns);
    assert.equal(r.ok, false, host);
    assert.match((r as { reason: string }).reason, /resolves to a private or reserved address/, host);
  }
});

test("a name that resolves to this machine's own address is refused", async () => {
  try {
    setOwnAddresses(['45.55.90.244']);
    const r = await checkTargetResolved('http://self.example.com:4021/health', dns);
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /resolves to this service itself/);
  } finally {
    setOwnAddresses(detectOwnAddresses());
  }
});

test('the rules that only read the URL still apply first, without a lookup', async () => {
  lookups.length = 0;
  assert.equal((await checkTargetResolved('http://10.0.0.1/', dns)).ok, false);
  assert.equal((await checkTargetResolved('http://localhost/', dns)).ok, false);
  assert.equal((await checkTargetResolved(42, dns)).ok, false);
  assert.equal((await checkTargetResolved('https://8.8.8.8/x', dns)).ok, true); // a literal address is not looked up
  assert.deepEqual(lookups, []);
});

test('a name that does not resolve, or a slow resolver, is not a refusal', async () => {
  assert.equal((await checkTargetResolved('https://gone.example.com/x', dns)).ok, true);
  const never: Resolver = () => new Promise(() => {});
  const started = Date.now();
  assert.equal((await checkTargetResolved('https://slow.example.com/x', never, 50)).ok, true);
  assert.ok(Date.now() - started < 2000, 'the lookup was not cut off at its timeout');
});

test('a list is described in one sentence, or null when every target is allowed', async () => {
  assert.equal(await describeRefusedTargetsResolved([], dns), null);
  assert.equal(await describeRefusedTargetsResolved(['https://ok.example.com/a', 'https://gone.example.com/b'], dns), null);
  const some = await describeRefusedTargetsResolved(['https://ok.example.com/a', 'http://meta.example.com/metadata', 'http://10.0.0.1/'], dns);
  assert.equal(
    some,
    '2 target(s) not accepted: http://meta.example.com/metadata (target host resolves to a private or reserved address); http://10.0.0.1/ (target points at a private or reserved address).',
  );
  // More targets than concurrent lookups: every one is still checked, in order.
  const many = await describeRefusedTargetsResolved(Array.from({ length: 25 }, (_, i) => (i % 5 === 0 ? `http://loop.example.com/${i}` : `https://ok.example.com/${i}`)), dns);
  assert.match(many ?? '', /^5 target\(s\) not accepted: http:\/\/loop\.example\.com\/0 /);
});
