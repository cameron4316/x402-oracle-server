// src/paid-route-guard.ts: a paid handler runs only for the exact method and raw path of its route.
// The end-to-end version of this (a HEAD request against the running server) is in
// scripts/smoke-free-routes.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isExactRoute, rawPath } from '../src/paid-route-guard.js';

const base = 'https://api.hosannaith.com';

test('only the declared method and the exact path count as the paid route', () => {
  assert.equal(isExactRoute('GET', `${base}/reliability?target=https%3A%2F%2Fexample.com%2Fx`, 'GET', '/reliability'), true);
  assert.equal(isExactRoute('GET', `${base}/reliability`, 'GET', '/reliability'), true);
  assert.equal(isExactRoute('POST', `${base}/reliability/batch`, 'POST', '/reliability/batch'), true);

  // The router sends HEAD to the GET handler. It must not count.
  for (const method of ['HEAD', 'head', 'get', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', '']) {
    assert.equal(isExactRoute(method, `${base}/reliability?target=x`, 'GET', '/reliability'), false, method);
  }
  for (const method of ['HEAD', 'GET', 'PUT', 'post']) {
    assert.equal(isExactRoute(method, `${base}/reliability/batch`, 'POST', '/reliability/batch'), false, method);
  }
});

test('any other spelling of the path is not the paid route', () => {
  const spellings = [
    '/reliability/',
    '//reliability',
    '/RELIABILITY',
    '/reliabilit%79',
    '/reliability%2F',
    '/reliability%0A',
    '/reliability%00',
    '/reliability;x=1',
    '/./reliability',
    '/x/../reliability',
    '/reliability/batch',
    '/reliability\\',
    '',
  ];
  for (const path of spellings) {
    assert.equal(isExactRoute('GET', `${base}${path}?target=x`, 'GET', '/reliability'), false, JSON.stringify(path));
  }
});

test('the raw path is taken as sent, without decoding or clean-up', () => {
  assert.equal(rawPath('http://localhost:4021/reliability?target=http://a/b?c#d'), '/reliability');
  assert.equal(rawPath('http://localhost:4021/x/../reliability'), '/x/../reliability');
  assert.equal(rawPath('http://localhost:4021/reliabilit%79#frag'), '/reliabilit%79');
  assert.equal(rawPath('http://localhost:4021'), '/');
  assert.equal(rawPath('http://localhost:4021?target=x'), '/');
  assert.equal(rawPath('/reliability?x=1'), '/reliability');
  assert.equal(rawPath('not a url'), '/');
  // A query string that itself contains "://" does not move where the path starts.
  assert.equal(rawPath('http://h/reliability?target=https://example.com/reliability/batch'), '/reliability');
});
