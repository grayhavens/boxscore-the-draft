/* ============================================================
   GUESS LIMIT: how many different wrong secrets one IP may try.

   Shared by the commissioner password check (worker/auth-guard.js) and the
   group invite code gate (worker/access-code.js). It counts DISTINCT wrong
   values, not wrong requests: a device with a stale saved password or an
   old invite code repeats the same wrong value on every call and every
   reconnect, which would otherwise lock out a whole wifi network after a
   rotation, while a script guessing has to send a new value each time.
   Once an IP has `max` different wrong values inside the window, every
   attempt from it fails, a right one included, so a script can't learn
   the moment it guessed right. The window restarts with each new wrong
   value.

   Values are stored hashed (SHA-256, first 16 hex characters), never as
   typed: a wrong password is often the right one with a typo.

   KV: <prefix>:<ip> -> ["<hash>", ...], expiring windowSeconds after the
   latest new wrong value.

   Bursts: every check-and-add on an IP's record happens in one synchronous
   step on an object shared by the requests in this isolate, and attempts
   still in flight count against the limit (up to `max` more), so a burst
   of parallel guesses can't all read "no failures yet" and get through.
   Across isolates and data centers it leans on KV, which is eventually
   consistent: a spread-out attacker gets a few extra tries, not millions.

   The record is cached per isolate for CACHE_MS, so a right secret costs
   at most one KV read per IP per half minute. No secret at all costs
   nothing; callers don't call in that case.
   ============================================================ */

const CACHE_MS = 30 * 1000;
const MAX_CACHED_IPS = 2000;
const enc = new TextEncoder();

async function hashValue(value){
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value)));
  return Array.from(digest.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('');
}

// One limiter per kind of secret. `isRight(value)` may be async.
export function guessLimiter({ prefix, max, windowSeconds }){
  // Per env (one per isolate in production, a fresh one per test), then per IP.
  const caches = new WeakMap();
  const key = ip => `${prefix}:${ip}`;

  function cacheFor(env){
    let cache = caches.get(env);
    if(!cache){ cache = new Map(); caches.set(env, cache); }
    return cache;
  }

  async function record(env, ip, now){
    const cache = cacheFor(env);
    let entry = cache.get(ip);
    if(!entry || now - entry.at > CACHE_MS){
      if(cache.size >= MAX_CACHED_IPS) cache.clear();
      entry = { at: now, wrong: new Set(), pending: 0 };
      entry.ready = env.LEAGUE_FACTS.get(key(ip), 'json').then(stored => {
        if(Array.isArray(stored)) stored.forEach(h => typeof h === 'string' && entry.wrong.add(h));
      }, () => {});
      cache.set(ip, entry);
    }
    await entry.ready;
    return entry;
  }

  // { ok, limited }: ok whether the value is right, limited whether this IP
  // is locked out (ok is then false whatever was sent).
  async function attempt(env, ip, value, isRight, now = Date.now()){
    const hash = await hashValue(value);
    const entry = await record(env, ip || 'unknown', now);
    // From here to the first await is one synchronous step.
    if(entry.wrong.size >= max || entry.wrong.size + entry.pending >= max * 2) return { ok: false, limited: true };
    entry.pending++;
    let ok = false;
    try { ok = !!await isRight(value); } finally { entry.pending--; }
    if(ok) return { ok: true, limited: false };
    if(!entry.wrong.has(hash) && entry.wrong.size < max){
      entry.wrong.add(hash);
      try {
        await env.LEAGUE_FACTS.put(key(ip || 'unknown'), JSON.stringify([...entry.wrong]), { expirationTtl: windowSeconds });
      } catch (e){
        // KV refuses rapid writes to one key; the in-memory count still holds.
      }
    }
    return { ok: false, limited: entry.wrong.size >= max };
  }

  return { attempt, key };
}
