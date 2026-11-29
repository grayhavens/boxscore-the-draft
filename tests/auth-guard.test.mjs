// Run with: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { guardedCommissionerCheck, clientIp, authFailKey, AUTH_FAILS_PER_IP, AUTH_FAIL_WINDOW_SECONDS } from '../worker/auth-guard.js';
import { makeCommissionerToken } from '../worker/commissioner-token.js';

function fakeEnv(){
  const store = new Map();
  const puts = [];
  return {
    store, puts,
    LEAGUE_FACTS: {
      async get(key, type){ return store.has(key) ? (type === 'json' ? JSON.parse(store.get(key)) : store.get(key)) : null; },
      async put(key, value, opts){ store.set(key, value); puts.push({ key, value, opts }); }
    }
  };
}

const PW = 'right-password';
const check = (env, supplied, ip = '1.2.3.4') => guardedCommissionerCheck(env, ip, supplied, PW, 'thedraft');

test('the right password passes and is never counted', async () => {
  const env = fakeEnv();
  for(let i = 0; i < AUTH_FAILS_PER_IP + 5; i++) assert.deepEqual(await check(env, PW), { ok: true, limited: false });
  assert.equal(env.puts.length, 0);
});

test('no password at all costs nothing, not even a read', async () => {
  const env = fakeEnv();
  env.LEAGUE_FACTS.get = () => { throw new Error('should not read'); };
  assert.deepEqual(await check(env, null), { ok: false, limited: false });
  assert.deepEqual(await check(env, ''), { ok: false, limited: false });
});

test('wrong guesses count per IP and expire after the window', async () => {
  const env = fakeEnv();
  assert.deepEqual(await check(env, 'nope'), { ok: false, limited: false });
  const stored = JSON.parse(env.store.get(authFailKey('1.2.3.4')));
  assert.equal(stored.length, 1);
  assert.ok(!env.store.get(authFailKey('1.2.3.4')).includes('nope'), 'stored hashed, never as typed');
  assert.equal(env.puts[0].opts.expirationTtl, AUTH_FAIL_WINDOW_SECONDS);
  assert.equal(env.store.has(authFailKey('5.6.7.8')), false);
});

test('after the limit every check fails, the right password included', async () => {
  const env = fakeEnv();
  let last;
  for(let i = 0; i < AUTH_FAILS_PER_IP; i++) last = await check(env, `guess-${i}`);
  assert.deepEqual(last, { ok: false, limited: true });
  assert.deepEqual(await check(env, PW), { ok: false, limited: true });
  // Another IP is unaffected.
  assert.deepEqual(await check(env, PW, '5.6.7.8'), { ok: true, limited: false });
});

test('a signed commissioner token still works, and a forged one counts', async () => {
  const env = fakeEnv();
  const token = await makeCommissionerToken(PW, 'thedraft', Date.now() + 60_000);
  assert.deepEqual(await check(env, token), { ok: true, limited: false });
  assert.equal((await check(env, `${token.slice(0, -2)}xx`)).ok, false);
  assert.equal(JSON.parse(env.store.get(authFailKey('1.2.3.4'))).length, 1);
});

test('a stale saved password resent on every reconnect counts once', async () => {
  const env = fakeEnv();
  for(let i = 0; i < AUTH_FAILS_PER_IP * 3; i++) assert.equal((await check(env, 'old-password')).limited, false);
  assert.deepEqual(await check(env, PW), { ok: true, limited: false });
});

test('a burst of parallel password guesses cannot all get through', async () => {
  const env = fakeEnv();
  const results = await Promise.all(Array.from({ length: 300 }, (_, i) => check(env, `guess-${i}`, '7.7.7.7')));
  assert.ok(results.filter(r => !r.limited).length <= AUTH_FAILS_PER_IP * 2);
  assert.ok(JSON.parse(env.store.get(authFailKey('7.7.7.7'))).length <= AUTH_FAILS_PER_IP);
  assert.deepEqual(await check(env, PW, '7.7.7.7'), { ok: false, limited: true });
});

test('clientIp reads CF-Connecting-IP, else unknown', () => {
  assert.equal(clientIp(new Request('https://x.test', { headers: { 'CF-Connecting-IP': '9.9.9.9' } })), '9.9.9.9');
  assert.equal(clientIp(new Request('https://x.test')), 'unknown');
  assert.equal(clientIp(undefined), 'unknown');
});
