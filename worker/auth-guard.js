/* ============================================================
   FAILED-GUESS LIMIT for commissioner passwords, per IP.

   Every commissioner check (League Facts and other writes through
   isAuthorized, /admin/verify, the draft room's `auth` frame, the chat's
   @everyone) goes through guardedCommissionerCheck, so a script can't sit
   on any of them trying passwords. The sockets already cap failures per
   socket, but a reconnect resets that; this counts per IP instead, across
   every group and route, with worker/guess-limit.js: AUTH_FAILS_PER_IP
   different wrong passwords in AUTH_FAIL_WINDOW_SECONDS lock the IP out
   of every check, a right password included, until the window passes.

   Only a wrong secret counts, and the same wrong one only once: a device
   with a stale saved password sends it on every reconnect, which mustn't
   lock out everyone on that wifi network. A request with no secret at all
   (an ordinary drafter) costs nothing, not even a KV read.

   KV: authfail:<ip> -> hashed wrong passwords (see worker/guess-limit.js).

   Pure apart from the KV binding passed in, so Node tests can import it
   (tests/auth-guard.test.mjs).
   ============================================================ */
import { checkCommissionerSecret } from './commissioner-token.js';
import { guessLimiter } from './guess-limit.js';

export const AUTH_FAILS_PER_IP = 10;
export const AUTH_FAIL_WINDOW_SECONDS = 15 * 60;

const limiter = guessLimiter({ prefix: 'authfail', max: AUTH_FAILS_PER_IP, windowSeconds: AUTH_FAIL_WINDOW_SECONDS });

export const authFailKey = limiter.key;

// The caller's IP as Cloudflare saw it. A Durable Object gets the same
// header on the upgrade request the worker forwarded to it.
export function clientIp(request){
  return (request && request.headers.get('CF-Connecting-IP')) || 'unknown';
}

// { ok, limited }: ok whether the secret is good for the group, limited
// whether this IP is locked out (ok is then false whatever was sent).
export async function guardedCommissionerCheck(env, ip, supplied, password, group, now = Date.now()){
  if(typeof supplied !== 'string' || !supplied) return { ok: false, limited: false };
  return limiter.attempt(env, ip, supplied, value => checkCommissionerSecret(value, password, group, now), now);
}
