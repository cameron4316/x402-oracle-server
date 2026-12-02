// Which targets Hosannaith will probe (src/checks/reliability/target-url.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertTarget,
  checkTarget,
  describeRefusedTargets,
  detectOwnAddresses,
  isOwnAddress,
  isRefusedAddress,
  MAX_TARGET_LENGTH,
  setOwnAddresses,
  TargetRejectedError,
} from '../../src/checks/reliability/target-url.js';

const allowed = [
  'https://x402.goplausible.xyz/examples/weather',
  'https://api.example.com/x402?plan=pro',
  'http://example.com:8080/pay',
  'https://8.8.8.8/x',
  'http://172.32.0.1/', // just outside 172.16.0.0/12
  'http://[2606:4700::1111]/',
  'http://[::ffff:8.8.8.8]/',
  'http://example.com./',
];

const refused: Array<[string, RegExp]> = [
  ['http://127.0.0.1:4021/health', /private or reserved/],
  ['http://2130706433/', /private or reserved/], // 127.0.0.1 as a decimal integer
  ['http://0x7f.1/', /private or reserved/], // 127.0.0.1 in hex shorthand
  ['http://017700000001/', /private or reserved/], // 127.0.0.1 in octal
  ['http://169.254.169.254/latest/meta-data', /private or reserved/], // cloud metadata
  ['http://10.1.2.3/', /private or reserved/],
  ['http://172.31.255.255/', /private or reserved/],
  ['http://192.168.1.1/', /private or reserved/],
  ['http://100.64.1.1/', /private or reserved/],
  ['http://0.0.0.0/', /private or reserved/],
  ['http://224.0.0.1/', /private or reserved/],
  ['http://[::1]/', /private or reserved/],
  ['http://[::]/', /private or reserved/],
  ['http://[::ffff:127.0.0.1]/', /private or reserved/],
  ['http://[::ffff:10.0.0.1]/', /private or reserved/],
  ['http://[fe80::1]/', /private or reserved/],
  ['http://[fd00::1]/', /private or reserved/],
  ['http://[64:ff9b::7f00:1]/', /private or reserved/],
  // Other IPv6 forms that carry an IPv4 address inside them.
  ['http://[::ffff:0:169.254.169.254]/metadata/v1.json', /private or reserved/], // IPv4-translated
  ['http://[64:ff9b:1::a9fe:a9fe]/', /private or reserved/], // local-use NAT64
  ['http://[2002:a9fe:a9fe::1]/', /private or reserved/], // 6to4
  ['http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', /private or reserved/], // Teredo
  // Host names with an empty label: resolvers disagree about them, so they are refused outright.
  ['http://169.254.169.254../metadata/v1.json', /not a valid host name/],
  ['http://example..com/', /not a valid host name/],
  ['http://.example.com/', /not a valid host name/],
  ['http://example.com../', /not a valid host name/],
  ['http://localhost:4021/', /not a public host name/],
  ['http://api.localhost/', /not a public host name/],
  ['http://printer.local/', /not a public host name/],
  ['https://api.internal/x', /not a public host name/],
  ['http://intranet/', /not a public host name/],
  ['file:///etc/passwd', /http or https/],
  ['ftp://example.com/', /http or https/],
  ['javascript:alert(1)', /http or https/],
  ['https://user:pass@example.com/', /credentials/],
  ['not a url', /absolute URL/],
  ['/relative/path', /absolute URL/],
  ['', /empty/],
  ['   ', /empty/],
];

test('public http(s) URLs are accepted, exactly as sent (only trimmed)', () => {
  for (const t of allowed) assert.deepEqual(checkTarget(t), { ok: true, target: t }, t);
  assert.deepEqual(checkTarget('  https://example.com/a  '), { ok: true, target: 'https://example.com/a' });
});

test('private, internal, non-http and malformed targets are refused with a reason', () => {
  for (const [t, reason] of refused) {
    const r = checkTarget(t);
    assert.equal(r.ok, false, `${t} should be refused`);
    assert.match((r as { reason: string }).reason, reason, t);
  }
});

test('non-strings and over-long URLs are refused', () => {
  assert.match((checkTarget(42) as { reason: string }).reason, /string/);
  assert.match((checkTarget(null) as { reason: string }).reason, /string/);
  const long = 'https://example.com/' + 'a'.repeat(MAX_TARGET_LENGTH);
  const r = checkTarget(long);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /longer than 2048/);
  assert.ok(r.target.length < 100, 'the echoed target is clipped');
  assert.equal(checkTarget('https://example.com/' + 'a'.repeat(MAX_TARGET_LENGTH - 20)).ok, true);
});

test('assertTarget throws TargetRejectedError for a refused target', () => {
  assert.equal(assertTarget(' https://example.com/x '), 'https://example.com/x');
  assert.throws(() => assertTarget('http://127.0.0.1/'), (e: unknown) => e instanceof TargetRejectedError && /private/.test(e.reason));
});

test('describeRefusedTargets names what a batch may not contain, or returns null', () => {
  assert.equal(describeRefusedTargets([]), null);
  assert.equal(describeRefusedTargets(['https://a.example.com/x', 'https://b.example.com/y']), null);
  const one = describeRefusedTargets(['https://a.example.com/x', 'http://10.0.0.1/x', 42]);
  assert.match(one ?? '', /^2 target\(s\) not accepted: http:\/\/10\.0\.0\.1\/x \(target points at a private or reserved address\); 42 \(target must be a string\)\.$/);
  const many = describeRefusedTargets(Array.from({ length: 8 }, (_, i) => `http://127.0.0.${i + 1}/`));
  assert.match(many ?? '', /^8 target\(s\) not accepted: .*; and 3 more\.$/);
});

test("this machine's own public addresses are refused, in any spelling, on any port", () => {
  try {
    setOwnAddresses(['45.55.90.244', '2604:a880:400:d1::1%eth0', 'not an address']);
    for (const t of [
      'http://45.55.90.244:4021/health',
      'http://45.55.90.244:9229/json',
      'https://45.55.90.244/',
      'http://[::ffff:45.55.90.244]/',
      'http://[::ffff:2d37:5af4]/', // the same address written in hex
      'http://758602484/', // and as a decimal integer
      'http://[2604:a880:400:d1::1]/',
      'http://[2604:A880:0400:00D1:0:0:0:1]/',
    ]) {
      const r = checkTarget(t);
      assert.equal(r.ok, false, `${t} should be refused`);
      assert.match((r as { reason: string }).reason, /this service itself/, t);
    }
    assert.equal(isOwnAddress('45.55.90.244'), true);
    assert.equal(isRefusedAddress('45.55.90.244'), true);
    assert.equal(isOwnAddress('2604:a880:400:d1:0:0:0:1'), true);
    // A neighbouring address is someone else's.
    assert.equal(checkTarget('http://45.55.90.245/').ok, true);
    assert.equal(isRefusedAddress('45.55.90.245'), false);
    // Loopback and private addresses keep their own wording, even though they are on interfaces too.
    setOwnAddresses(['127.0.0.1', '10.0.0.5', '::1']);
    assert.match((checkTarget('http://127.0.0.1/') as { reason: string }).reason, /private or reserved/);
    assert.equal(isOwnAddress('10.0.0.5'), false);
    assert.equal(isRefusedAddress('10.0.0.5'), true);
  } finally {
    setOwnAddresses(detectOwnAddresses());
  }
});

test('the addresses of the local network interfaces are found at load', () => {
  const found = detectOwnAddresses();
  assert.ok(found.includes('127.0.0.1') || found.includes('::1'), `no loopback address among ${found.join(', ')}`);
});
