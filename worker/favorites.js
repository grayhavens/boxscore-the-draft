/* ============================================================
   FAVORITES BODY CHECK for PUT /favorites/<drafter> (rundown-proxy.js).

   That route is open on purpose (no password: starring a team is a
   drafter's own business), so what it will store has to be bounded
   instead: a small body, a plain array of team-key-shaped strings, each
   once, at most MAX_FAVORITES of them. Team keys (js/seasons/*.js) are
   lowercase letters, digits and underscores, 29 characters at most today;
   anything else can't be a team and is refused rather than stored. The
   app only ever looks a favorite up by key (isFavorite in
   js/favorites.js), so a key that's the right shape but not a real team
   is harmless; it just never matches.

   Pure, so Node tests can import it (tests/favorites-route.test.mjs).
   ============================================================ */

export const MAX_FAVORITES = 100;
export const MAX_FAVORITES_BODY_BYTES = 8 * 1024;
const TEAM_KEY = /^[a-z0-9_]{1,40}$/;

// { list } with duplicates dropped (first one kept), or { error, status }.
export function parseFavorites(text){
  if(typeof text !== 'string') return { error: 'Expected an array of team keys', status: 400 };
  if(new TextEncoder().encode(text).length > MAX_FAVORITES_BODY_BYTES) return { error: 'Too large', status: 413 };
  let body;
  try { body = JSON.parse(text); } catch (e){ return { error: 'Invalid JSON body', status: 400 }; }
  if(!Array.isArray(body) || !body.every(k => typeof k === 'string' && TEAM_KEY.test(k))){
    return { error: 'Expected an array of team keys', status: 400 };
  }
  const list = [...new Set(body)];
  if(list.length > MAX_FAVORITES) return { error: 'Too many favorites', status: 400 };
  return { list };
}
