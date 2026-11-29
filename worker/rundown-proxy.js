/* ============================================================
   DASHBOARD WORKER (Cloudflare Worker)

   Three unrelated jobs live here, all because they need something
   server-side that GitHub Pages (pure static hosting) can't do:

   1. THERUNDOWN PROXY — TheRundown's API key is personal to your
      account and must never ship in client-side JS (unlike
      TheSportsDB's old public "123" test key) — see
      https://docs.therundown.io/authentication. This holds that key
      server-side as a secret and forwards a small allowlist of
      read-only requests to TheRundown on the dashboard's behalf.

   2. LEAGUE FACTS STORE — the "who won the FA Cup" style facts, manual
      point adjustments, and regular-season locks (js/season-lock.js)
      marked/computed from the dashboard need to be visible to everyone
      looking at the dashboard, not just saved in one person's browser
      (localStorage can't do that). This stores one JSON blob per
      league (three flavors: facts, adjustments, and lock) in Workers
      KV and hands it back to whoever asks. Reads (GET) stay open to
      anyone — every drafter needs to see current facts/adjustments/
      lock state. Writes (PUT) require the X-Admin-Password header to
      match the ADMIN_PASSWORD secret — basic, shared-secret protection
      appropriate for a friend-group
      app, not real per-user auth.

   3. FAVORITES STORE — a lightweight sibling to League Facts above:
      one JSON array of team keys per drafter (js/favorites.js), so a
      favorited team follows that drafter across devices instead of
      living in one browser's localStorage. Unlike League Facts/
      Adjustments, writes are deliberately left open, no
      X-Admin-Password — a drafter's own favorites list isn't shared
      scoring data, so it doesn't need the same protection, and
      requiring the admin password just to star a team would be the
      wrong trust tier for it.

   4. THESPORTSDB PROXY — once on the premium tier, the API key is a
      real paid credential (unlike the free "123" key, which is
      public and meant to be embedded client-side) and must never
      ship in client-side JS either. Forwards a small allowlist of
      team/schedule requests to TheSportsDB's V2 API (header auth,
      https://www.thesportsdb.com/api/v2/json) on the dashboard's
      behalf, plus one V1 (key embedded in the URL path, like the old
      free key) admin route for one-off league lookups. The league
      TABLE route that used to live here (V1's lookuptable.php, for
      EPL standings) is retired — EPL standings moved to ESPN's hidden
      API (js/espn.js), which is CORS-open and needs no proxy at all.
      See docs/espn-migration-plan.md.

   5. NFLVERSE PROXY — nflverse-data (github.com/nflverse/nflverse-data,
      a public GitHub release, no key at all) is the source for NFL
      injuries and real depth-chart data (js/nflverse.js), filling a
      gap ESPN's hidden API doesn't cover (its /teams/{id}/depthchart
      endpoint returns empty for every team — see the comment that used
      to sit next to NFL_POSITION_ORDER in js/team-page.js). This isn't
      here for a private key — GitHub's release assets have no CORS
      headers at all, so a browser fetch fails outright regardless of
      key. Two routes, two different shapes of problem:
        - /nflverse/injuries: the season's injuries CSV is small
          (well under 1MB even late in a season), so this is a normal
          cachedUpstreamFetch pass-through, just parsed to JSON and
          filtered to the latest week server-side.
        - /nflverse/depth-chart: the season's depth-chart CSV is NOT
          small — it's every daily snapshot since the previous
          offseason appended together (500k+ rows, ~50MB, confirmed
          2026-09-17), because nflverse's own pipeline never rewrites
          the file, only appends to it. Downloading/parsing that whole
          thing per request isn't viable. But the file is sorted with
          the newest snapshot FIRST (confirmed live) and one snapshot
          is ~2,200 rows (~300KB) — so this reads the response as a
          stream and stops (cancels the reader) the moment a row's `dt`
          differs from the first row's `dt`, giving the full current
          snapshot for every team without ever downloading the other
          49+MB. See fetchLatestDepthChartSnapshot below — re-verify
          the "newest first" ordering assumption if nflverse ever
          changes their pipeline (that assumption is what makes this
          safe; if it silently flipped, this would instead return the
          OLDEST snapshot, not error out, so it's worth a periodic
          spot-check against a fresh curl of the file's first few rows).

   6. CHAT ROOM — real-time text chat for the whole group (js/chat.js).
      Lives in a Durable Object (worker/chat-room.js, re-exported below
      so wrangler can bind it), not KV: chat needs instant fan-out to
      every open connection, which KV's eventual consistency can't do.
      This file only routes /chat/ws to that one shared room. Same
      no-auth trust tier as favorites, but the WebSocket upgrade does
      check the Origin header so only the dashboard's own pages connect.

   6b. DRAFT ROOM — the live snake draft (js/draft*.js). Same shape as
      the chat room: a Durable Object (worker/draft-room.js) reached at
      /draft/ws?room=<name>, plus a public GET /draft/result?room=<name>[&year=<yyyy>]
      for the finished board (or an archived one) and GET /draft/status?room=<name> (phase and
      whose pick, edge-cached a few seconds) for the "draft is live"
      banner every other page polls, which also carries the scheduled
      start (PUT /draft/schedule, password-gated; setting it alerts the
      group, worker/draft-time-alert.js) and the draft time
      poll (js/draft-poll.js): PUT /draft/poll sets its candidate times
      (password-gated), PUT /draft/vote is a drafter's answer (no-auth,
      Origin-checked). Drafter actions are no-auth (chat's trust
      tier); commissioner actions need an `auth` frame with
      ADMIN_PASSWORD. Its rules are the same js/draft-engine.js the
      draft UI imports — that file lives in the static site's js/
      folder, and wrangler bundles it from here.

   7. KLIPY APP KEY DELIVERY — the chat's GIF picker (js/gifs.js) calls
      KLIPY straight from the browser, which is KLIPY's own rule (see
      that file's header), so this is NOT a proxy: this route only hands
      the app key to the dashboard's own pages at runtime, so it lives in
      a Cloudflare secret (KLIPY_APP_KEY) instead of being committed to a
      public repo, and can be rotated without a redeploy. It doesn't hide
      the key from someone reading their own network traffic — nothing
      browser-direct can — it just keeps it out of git and off origins
      that aren't ours.

   8. NHL GAME CLIPS PROXY — the NHL's own public API (api-web.nhle.com,
      no key) is the source for NHL Game Details' in-app highlight clips
      (js/nhl-clips.js): ESPN's summary carries no NHL video at all
      (checked live 2026-09-22), while the NHL's /v1/score/<date> lists
      every game that day with a clip id on nearly every goal plus a
      3-minute recap id. Like nflverse above, this is here for CORS, not
      a key — api-web.nhle.com sends no CORS headers. One response covers
      every game on a date, so it's trimmed server-side to just the clip
      fields (every viewer opening any game from the same night shares
      one cached upstream call). The clip ids are resolved to playable
      .mp4s by the browser itself, straight from Brightcove — see
      js/nhl-clips.js for why that part isn't proxied or cached.

   9. WEB PUSH — "you're on the clock" and chat alerts on a drafter's
      phone while the app is closed (worker/web-push.js has the protocol
      and storage notes). /push/config hands out the VAPID public key,
      /push/device registers or forgets one device for one drafter, and
      /push/test sends that device a sample alert. The chat and draft
      Durable Objects send the real ones. Same no-auth tier as favorites,
      plus an Origin check.

   10. SYSTEM ADMIN — the platform owner's page at boxscore.space/admin
      (admin.html) talks to /api/admin/*, which this worker also answers
      as a route on boxscore.space itself, behind Cloudflare Access. See
      worker/system-admin.js; the Access check is worker/access-auth.js.
      It can mint a commissioner token for any group
      (worker/commissioner-token.js), which every commissioner check
      here and in the draft room accepts alongside the group's password.

   11. SPOT CLAIMS — /claim takes a request for one of a group's open
      roster spots from the landing page (worker/claims.js); confirming
      one on the admin page fills the spot, and /roster serves the
      confirmed names to the app and landing page (worker/roster.js).
      /interest takes someone's interest in Boxscore itself (no group):
      name, email, start or join, a note (worker/interest.js), listed on
      the admin page's Platform view.

   12. SPORTS — /sports is a group's sports: which it shows scores for
      and which it drafts, with how many picks (worker/sports.js, set on
      the Commissioner page with the commissioner password).

   13. HISTORY — /champions is a group's finished seasons, their final
      standings (worker/champions.js), recorded on the Commissioner page
      and shown on Points -> History.

   GROUPS — every friend-group league (js/groups.js, "The Draft" and the
   ones after it, each on its own <id>.boxscore.space subdomain) shares
   this one worker. Group-owned state — League Facts/adjustments/locks,
   favorites, the activity feed, the chat room, draft rooms and the
   commissioner password — is keyed by the ?group= param the client adds
   (js/group.js). The Draft predates groups, so an absent param means The
   Draft and its keys stay exactly as they always were. Everything else
   here (the proxies and their edge cache) is shared by all groups.

   EDGE CACHING — every proxied GET is cached in Workers' shared edge
   cache (caches.default), keyed on the upstream URL alone, with a TTL
   matched to how fast that data actually changes (see CACHE_TTL_SECONDS
   below). This exists because the client-side TTLs in js/api.js and js/standings-epl.js only
   protect a single browser: with several drafters loading the dashboard
   at once (e.g. everyone checking scores during a Saturday college
   football slate), each browser was independently re-hitting TheRundown
   on its own schedule, multiplying real upstream calls by however many
   tabs were open. That's how 36 "requests" blew a 20,000/day data-point
   budget in one sitting — this collapses concurrent/near-concurrent
   requests for the same data into one upstream fetch, shared by everyone.

   Deploy (from this worker/ directory):
     npx wrangler login
     npx wrangler secret put THERUNDOWN_API_KEY
     npx wrangler secret put SPORTSDB_API_KEY
     npx wrangler secret put ADMIN_PASSWORD
     npx wrangler secret put ADMIN_PASSWORD_<GROUP>   (one per extra group, see js/groups.js)
     npx wrangler secret put KLIPY_APP_KEY   (chat GIFs; unset = GIFs hidden)
     npx wrangler secret put VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY
       (push alerts; `node tools/vapid-keys.mjs` makes the pair; unset = alerts hidden)
     npx wrangler secret put ACCESS_TEAM_DOMAIN / ACCESS_AUD
       (system admin; from the Cloudflare Access application, see CLAUDE.md)
     npx wrangler secret put CLAIM_ALERT_EMAIL
       (where a new spot claim is emailed, via RESEND_API_KEY; unset = no email)
     npx wrangler kv namespace create LEAGUE_FACTS
     (paste the printed id into wrangler.toml's kv_namespaces block)
     npx wrangler deploy
   Then set DASHBOARD_WORKER_BASE in js/worker-base.js to the deployed
   *.workers.dev URL wrangler prints out.
   ============================================================ */

// Wrangler needs the Durable Object class exported from the entry module.
export { ChatRoom } from './chat-room.js';
export { DraftRoom } from './draft-room.js';

import { LEGACY_GROUP_ID, isKnownGroup, drafterIdsFor, adminSecretName } from '../js/groups.js';
import { pushEnabled, parseSubscription, parsePrefs, saveDevice, removeDevice, loadDevices, sendPush, pushToDrafters } from './web-push.js';
import { pointsAlerts } from './points-alert.js';
import { handleChampions } from './champions.js';
import { guardedCommissionerCheck, clientIp, AUTH_FAIL_WINDOW_SECONDS } from './auth-guard.js';
import { parseFavorites, MAX_FAVORITES_BODY_BYTES } from './favorites.js';
import { handleSystemAdmin } from './system-admin.js';
import { handleClaim, loadClaims, dismissClaim, confirmClaim, addPerson, editSpot } from './claims.js';
import { handleInterest, loadInterest, dismissInterest } from './interest.js';
import { handleRoster, loadAssigned, releaseSpot, effectiveDrafters } from './roster.js';
import { handleSports } from './sports.js';
import { gateRequest, handleAccessCheck } from './access-code.js';
import { handleGolfSeason, handleGolfNews } from './golf.js';
import { handleNews, refreshNews } from './news.js';
import { runEspnProbe } from './espn-probe.js';
import { parseSample, recordSample, handlePointsHistory } from './points-history.js';
import { logAdminAction, commissionerNote } from './admin-log.js';

const RUNDOWN_BASE = 'https://api.therundown.io/api/v2';
const SPORTSDB_V2_BASE = 'https://www.thesportsdb.com/api/v2/json';
const SPORTSDB_V1_BASE = 'https://www.thesportsdb.com/api/v1/json';
const NFLVERSE_RELEASES_BASE = 'https://github.com/nflverse/nflverse-data/releases/download';
const NHLE_BASE = 'https://api-web.nhle.com/v1';

// nflverse names its injuries/depth_charts release assets by the season
// they cover (e.g. depth_charts_2026.csv), and that file appears (and
// starts filling with real data) as soon as the new league year opens
// in March — confirmed live: depth_charts_2026.csv's earliest rows are
// dated 2026-03-22. So the cutover to the new season's filename tracks
// March, not September (when games actually start), avoiding a manual
// yearly bump.
function currentNflverseSeason(){
  const now = new Date();
  return now.getUTCMonth() >= 2 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
}

// Update this list if the dashboard's deployed origin changes (e.g. a
// custom domain). The localhost entry is only here for local dev preview
// and is harmless in production — it just lets a local `python -m
// http.server` load this worker too.
const ALLOWED_ORIGINS = [
  'https://boxscorethedraft.pages.dev',
  'https://boxscore.space',       // the landing page (spot claims)
  'https://www.boxscore.space',
  'http://localhost:8934'
];

// Cloudflare Pages also serves every branch/preview deploy from its own
// throwaway subdomain (e.g. https://<hash>.boxscorethedraft.pages.dev) —
// match those too so preview deployments aren't broken by CORS. Each
// friend-group league gets its own subdomain of boxscore.space (e.g.
// https://thedraft.boxscore.space), all served by the same Pages project.
const ALLOWED_ORIGIN_SUFFIXES = ['.boxscorethedraft.pages.dev', '.boxscore.space'];

// League keys that are allowed to have a facts blob — mirrors the
// leagueKey values in js/data.js. Keeping an allowlist here (rather
// than accepting any string) keeps the KV keyspace bounded.
const KNOWN_LEAGUES = ['epl', 'nfl', 'nba', 'nhl', 'mlb', 'wnba', 'cfb', 'mcbb', 'pga'];

// A request's group (js/groups.js): ?group=, absent meaning The Draft.
// null for an unknown group, which every group-owned route rejects rather
// than folding into a key, keeping the keyspace bounded.
function requestGroup(url){
  const group = url.searchParams.get('group');
  if(group === null) return LEGACY_GROUP_ID;
  return isKnownGroup(group) ? group : null;
}

function isAllowedOrigin(origin){
  return ALLOWED_ORIGINS.includes(origin) ||
    (origin.startsWith('https://') && ALLOWED_ORIGIN_SUFFIXES.some(suffix => origin.endsWith(suffix)));
}

function corsHeaders(origin){
  return {
    'Access-Control-Allow-Origin': isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
    'Vary': 'Origin'
  };
}

function json(data, status, headers){
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' }
  });
}

// Basic shared-secret check for every write (PUT) to the League Facts
// store, and for /admin/verify — see the header comment's LEAGUE FACTS
// STORE section for why this is deliberately simple rather than real
// per-user auth. env.ADMIN_PASSWORD is unset in any environment that
// hasn't run `wrangler secret put ADMIN_PASSWORD` yet; treat that as
// "nothing can authorize" rather than silently allowing every write.
// Each group has its own password secret (adminSecretName in js/groups.js),
// and the system admin page can mint a signed stand-in for it
// (worker/commissioner-token.js).
// Every check is behind the per-IP failed-guess limit (worker/auth-guard.js).
function commissionerCheck(request, env, group){
  return guardedCommissionerCheck(env, clientIp(request), request.headers.get('X-Admin-Password'), env[adminSecretName(group)], group);
}

async function isAuthorized(request, env, group){
  return (await commissionerCheck(request, env, group)).ok;
}

/* ---- Adding a new league or upstream endpoint: keep this scalable ----
   1. If the credential behind it is private/paid (not a public test
      key like TheSportsDB's old "123"), it MUST be proxied through
      this Worker, never shipped in client JS — add a new proxyTo/
      handle function pair mirroring the ones below.
   2. Every new upstream fetch MUST go through cachedUpstreamFetch, not
      a bare fetch() — add its TTL to CACHE_TTL_SECONDS below rather
      than hardcoding a number inline. Pick that TTL to match whatever
      TTL you're also about to use client-side (see the matching
      checklist next to RUNDOWN_CACHE_TTL_MS in js/api.js) — one
      freshness decision, not two that can quietly drift apart.
   3. Add the new league's key to KNOWN_LEAGUES only if it needs the
      League Facts feature (shared cross-viewer marks) — most new
      leagues won't need this on day one.
   4. If an endpoint's real response shape is unverified (no confirmed
      docs, or docs that don't match reality — see the V1/V2 standings
      note above), curl it directly with a real key and confirm the
      shape before any client code gets built against it. */

// How long each upstream shape is trusted in the edge cache before a
// fresh fetch is made — matched to the client-side TTLs (RUNDOWN_CACHE_TTL_MS
// in js/api.js, TEAM_INFO_TTL_MS in js/live-data.js, EPL_STANDINGS_TTL_MS in
// js/standings-epl.js) so this layer never serves staler data than a single
// browser would already tolerate; it only stops N browsers from each
// re-fetching the same
// thing independently.
const CACHE_TTL_SECONDS = {
  rundownEvents: 60,           // a day's slate barely changes minute to minute
  rundownTeams: 60 * 60,       // one-off/occasional lookups, not polled on a schedule
  sportsdbTeam: 24 * 60 * 60,  // sport/founded/stadium/colors — effectively static
  sportsdbSchedule: 60,        // last-result / next-fixture, refreshed on the same cadence as rundownEvents
  nflverseInjuries: 2 * 60 * 60,   // practice reports land a few times during a game week (Wed-Fri), not continuously
  nflverseDepthChart: 3 * 60 * 60, // teams post depth-chart moves less often than injury reports
  nhlScore: 5 * 60                 // goal clips/recap land over the hour or so after each goal/final horn
};

// Shared building block for every proxy below: check the edge cache
// first (keyed on the upstream URL only — never the incoming request,
// whose Origin header varies per caller and would otherwise fragment
// the cache key for no reason), and on a miss fetch + cache the result
// for ttlSeconds before returning it. ctx.waitUntil lets the cache
// write finish after the response has already gone back to the client.
async function cachedUpstreamFetch(upstreamUrl, ttlSeconds, fetchOptions, ctx){
  const cache = caches.default;
  const cacheKey = new Request(upstreamUrl, { method: 'GET' });

  const cached = await cache.match(cacheKey);
  if(cached) return cached;

  const upstream = await fetch(upstreamUrl, fetchOptions);
  if(upstream.ok){
    const toReturn = new Response(upstream.body, upstream);
    const toCache = toReturn.clone();
    toCache.headers.set('Cache-Control', `public, max-age=${ttlSeconds}`);
    ctx.waitUntil(cache.put(cacheKey, toCache));
    return toReturn;
  }
  // Never cache an error response — a transient upstream failure
  // shouldn't get pinned in the shared cache for everyone.
  return upstream;
}

async function proxyToRundown(rundownPath, env, headers, ttlSeconds, ctx){
  const upstream = await cachedUpstreamFetch(`${RUNDOWN_BASE}${rundownPath}`, ttlSeconds, {
    headers: { 'X-TheRundown-Key': env.THERUNDOWN_API_KEY }
  }, ctx);
  const body = await upstream.text();
  return new Response(body, {
    status: upstream.status,
    headers: { ...headers, 'Content-Type': 'application/json' }
  });
}

async function handleRundownEvents(request, url, env, headers, ctx){
  if(request.method !== 'GET'){
    return new Response('Method not allowed', { status: 405, headers });
  }

  // Only forward the shapes we need right now:
  //   /events/{sportId}/{yyyy-mm-dd}  ->  TheRundown's
  //   /sports/{sportId}/events/{yyyy-mm-dd}
  // Extend this allowlist deliberately rather than proxying
  // arbitrary paths — the key behind it is a paid resource.
  const match = url.pathname.match(/^\/events\/(\d+)\/(\d{4}-\d{2}-\d{2})$/);
  if(!match) return new Response('Not found', { status: 404, headers });
  const [, sportId, date] = match;
  // market_ids=1 (moneyline only) — we only ever read team/score/status
  // off this response, never odds, so this trims the market/price rows
  // TheRundown would otherwise bundle in by default. TheRundown's free
  // tier meters by "data points" (not request count) and a full
  // multi-sportsbook markets payload burns through that budget fast —
  // confirmed 2026-09-10 when 36 unfiltered requests exhausted the
  // 20,000/day cap. Effectiveness of this filter is unverified until
  // the next UTC day's quota resets. The edge cache above (see
  // CACHE_TTL_SECONDS) also now collapses every viewer's request for
  // the same sportId+date into one upstream call instead of one per
  // browser, which is the bigger lever on that same budget.
  return proxyToRundown(`/sports/${sportId}/events/${date}?market_ids=1`, env, headers, CACHE_TTL_SECONDS.rundownEvents, ctx);
}

async function handleRundownTeams(request, url, env, headers, ctx){
  if(request.method !== 'GET'){
    return new Response('Method not allowed', { status: 405, headers });
  }

  // /teams/{sportId} -> TheRundown's /sports/{sportId}/teams
  // Two uses: (1) one-off/occasional — building & spot-checking the
  // rundownTeamId mapping in js/data.js — and (2) the CFB Standings tab
  // (js/standings-cfb.js's fetchCfbRecords), which reads the "record" field this
  // response carries per team. TheSportsDB has no real standings data
  // for college football (see the migration plan), so this is the
  // actual source for that view — one shared fetch for the whole
  // league, same as eplStandingsCache, not one call per team.
  const match = url.pathname.match(/^\/teams\/(\d+)$/);
  if(!match) return new Response('Not found', { status: 404, headers });
  const [, sportId] = match;
  return proxyToRundown(`/sports/${sportId}/teams`, env, headers, CACHE_TTL_SECONDS.rundownTeams, ctx);
}

async function proxyToSportsDbV2(sportsdbPath, env, headers, ttlSeconds, ctx){
  const upstream = await cachedUpstreamFetch(`${SPORTSDB_V2_BASE}${sportsdbPath}`, ttlSeconds, {
    headers: { 'X-API-KEY': env.SPORTSDB_API_KEY }
  }, ctx);
  const body = await upstream.text();
  return new Response(body, {
    status: upstream.status,
    headers: { ...headers, 'Content-Type': 'application/json' }
  });
}

async function proxyToSportsDbV1(sportsdbPath, env, headers, ttlSeconds, ctx){
  // V1 takes the key as a URL segment (same shape as the old public
  // "123" key), not a header — this just substitutes the real premium
  // key in that same slot. The key ends up embedded in the edge cache's
  // key too, but that cache is internal to this Worker (never exposed
  // to a caller), so it's the same exposure as the outbound fetch itself.
  const upstream = await cachedUpstreamFetch(`${SPORTSDB_V1_BASE}/${env.SPORTSDB_API_KEY}${sportsdbPath}`, ttlSeconds, {}, ctx);
  const body = await upstream.text();
  return new Response(body, {
    status: upstream.status,
    headers: { ...headers, 'Content-Type': 'application/json' }
  });
}

async function handleSportsDb(request, url, env, headers, ctx){
  if(request.method !== 'GET'){
    return new Response('Method not allowed', { status: 405, headers });
  }

  // Deliberately narrow allowlist — extend it only as new pieces of
  // js/api.js actually need them, same discipline as the TheRundown
  // routes above. Paths chosen from TheSportsDB's V2 docs; response
  // shapes were unverified as of writing (see the migration plan) —
  // curl these directly to confirm before building any client code
  // against them.
  let match;

  // /sportsdb/search-team/{name} -> TheSportsDB's /search/team/{name}
  // One-off/occasional use, same as /teams/{sportId} above: building &
  // spot-checking the sportsdbId mapping for new teams in js/data.js
  // (currently College Football), not called on every app load. Routed
  // through here (premium key, its own rate limit) rather than hitting
  // the free "123" test key directly — that key is shared globally by
  // every developer using TheSportsDB's demo tier and gets saturated
  // fast, confirmed 2026-09-10 while looking up CFB team IDs.
  if((match = url.pathname.match(/^\/sportsdb\/search-team\/([^/]+)$/))){
    return proxyToSportsDbV2(`/search/team/${match[1]}`, env, headers, CACHE_TTL_SECONDS.sportsdbTeam, ctx);
  }
  // /sportsdb/leagues-by-sport/{sport} -> TheSportsDB's V1
  // search_all_leagues.php?s={sport} — one-off admin lookup, same
  // reasoning as search-team above: used to check what leagues/
  // divisions actually exist for a sport (e.g. whether individual CFB
  // conferences are modeled as their own league, distinct from the
  // umbrella "NCAA Division 1") before building any client code
  // around an assumption about the data.
  if((match = url.pathname.match(/^\/sportsdb\/leagues-by-sport\/([^/]+)$/))){
    return proxyToSportsDbV1(`/search_all_leagues.php?s=${match[1]}`, env, headers, CACHE_TTL_SECONDS.sportsdbTeam, ctx);
  }
  if((match = url.pathname.match(/^\/sportsdb\/team\/(\d+)$/))){
    return proxyToSportsDbV2(`/lookup/team/${match[1]}`, env, headers, CACHE_TTL_SECONDS.sportsdbTeam, ctx);
  }
  if((match = url.pathname.match(/^\/sportsdb\/schedule-next\/(\d+)$/))){
    return proxyToSportsDbV2(`/schedule/next/team/${match[1]}`, env, headers, CACHE_TTL_SECONDS.sportsdbSchedule, ctx);
  }
  if((match = url.pathname.match(/^\/sportsdb\/schedule-previous\/(\d+)$/))){
    return proxyToSportsDbV2(`/schedule/previous/team/${match[1]}`, env, headers, CACHE_TTL_SECONDS.sportsdbSchedule, ctx);
  }

  return new Response('Not found', { status: 404, headers });
}

// Minimal CSV -> array-of-objects parser. Deliberately not a general-
// purpose one (no quoted-field/embedded-comma handling) — verified live
// against real injuries/depth_charts rows (player names, injury
// descriptions, position labels) that none of the fields nflverse
// actually populates in these two files contain a comma or a quote.
// Re-verify that assumption before reusing this for any other
// nflverse file.
function parseCsv(text){
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  if(!lines.length) return [];
  const headers = lines[0].split(',');
  return lines.slice(1).map(line => {
    const cells = line.split(',');
    const row = {};
    headers.forEach((h, i) => { row[h] = cells[i] !== undefined ? cells[i] : ''; });
    return row;
  });
}

function groupByTeam(rows){
  const byTeam = {};
  rows.forEach(row => {
    const team = row.team;
    if(!team) return;
    (byTeam[team] || (byTeam[team] = [])).push(row);
  });
  return byTeam;
}

// /nflverse/injuries — the whole season file is small enough (well
// under 1MB, confirmed live) to proxy+cache wholesale like any other
// route here, then parse+filter to the latest week server-side so the
// client only ever gets "this week's report", not every week back to
// preseason.
async function handleNflverseInjuries(request, env, headers, ctx){
  if(request.method !== 'GET'){
    return new Response('Method not allowed', { status: 405, headers });
  }
  const season = currentNflverseSeason();
  const upstream = await cachedUpstreamFetch(
    `${NFLVERSE_RELEASES_BASE}/injuries/injuries_${season}.csv`,
    CACHE_TTL_SECONDS.nflverseInjuries,
    {},
    ctx
  );
  if(!upstream.ok){
    return json({}, 200, headers);
  }
  const rows = parseCsv(await upstream.text());
  const latestWeek = rows.reduce((max, r) => Math.max(max, parseInt(r.week, 10) || 0), 0);
  const latest = rows.filter(r => (parseInt(r.week, 10) || 0) === latestWeek);
  return json(groupByTeam(latest), 200, headers);
}

// /nhl/score/<YYYY-MM-DD> — see the header comment's NHL GAME CLIPS PROXY
// section. The date is the NHL's own (US Eastern) game date, same as
// its gameDate field. `threeMinRecap` arrives as a page path
// ("/video/buf-at-pit-recap-6405393386112"), not an id — its trailing
// number IS the Brightcove video id (confirmed live against the
// right-rail endpoint's numeric gameVideo.threeMinRecap for the same
// game), so it's extracted here once rather than by every client.
async function handleNhlScore(request, url, headers, ctx){
  if(request.method !== 'GET'){
    return new Response('Method not allowed', { status: 405, headers });
  }
  const match = url.pathname.match(/^\/nhl\/score\/(\d{4}-\d{2}-\d{2})$/);
  if(!match) return new Response('Not found', { status: 404, headers });

  const upstream = await cachedUpstreamFetch(`${NHLE_BASE}/score/${match[1]}`, CACHE_TTL_SECONDS.nhlScore, {}, ctx);
  if(!upstream.ok) return json({ games: [] }, 200, headers);

  const data = await upstream.json();
  const recapId = path => {
    const m = /(\d{6,})$/.exec(path || '');
    return m ? m[1] : null;
  };
  const side = t => ({ name: (t && t.name && t.name.default) || null, abbrev: (t && t.abbrev) || null });
  const games = (Array.isArray(data && data.games) ? data.games : []).map(g => ({
    startTimeUTC: g.startTimeUTC || null,
    awayTeam: side(g.awayTeam),
    homeTeam: side(g.homeTeam),
    recapClip: recapId(g.threeMinRecap),
    goals: (Array.isArray(g.goals) ? g.goals : []).map(goal => ({
      period: goal.period || null,
      periodType: (goal.periodDescriptor && goal.periodDescriptor.periodType) || null,
      timeInPeriod: goal.timeInPeriod || null,
      scorer: (goal.name && goal.name.default) || null,
      teamAbbrev: goal.teamAbbrev || null,
      strength: goal.strength || null,
      clip: goal.highlightClip ? String(goal.highlightClip) : null
    }))
  }));
  return json({ games }, 200, headers);
}

// /nflverse/depth-chart — see the header comment's NFLVERSE PROXY
// section for why this can't be a plain cachedUpstreamFetch pass-
// through. Reads the upstream response as a stream and stops as soon
// as a row's `dt` differs from the very first data row's `dt` (the
// file is newest-snapshot-first), so this only ever pulls down one
// day's ~300KB snapshot rather than the full ~50MB history — bounded
// regardless of whether the range hint below is honored.
async function fetchLatestDepthChartSnapshot(season){
  const upstreamUrl = `${NFLVERSE_RELEASES_BASE}/depth_charts/depth_charts_${season}.csv`;
  // Range is an optimization, not a requirement — the streaming
  // early-cancel below is what actually bounds the work if this isn't
  // honored (e.g. dropped across the redirect to GitHub's signed
  // asset URL).
  const upstream = await fetch(upstreamUrl, { headers: { Range: 'bytes=0-1048576' } });
  if(!upstream.ok && upstream.status !== 206){
    return [];
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let header = null;
  let latestDt = null;
  const rows = [];
  const SAFETY_ROW_CAP = 5000; // ~2x a full 32-team snapshot — a real stop condition should hit first

  try {
    while(rows.length < SAFETY_ROW_CAP){
      const { done, value } = await reader.read();
      if(value) buffered += decoder.decode(value, { stream: true });

      let newlineIdx;
      while((newlineIdx = buffered.indexOf('\n')) !== -1){
        const line = buffered.slice(0, newlineIdx).replace(/\r$/, '');
        buffered = buffered.slice(newlineIdx + 1);
        if(!line) continue;

        if(!header){
          header = line.split(',');
          continue;
        }
        const cells = line.split(',');
        const row = {};
        header.forEach((h, i) => { row[h] = cells[i] !== undefined ? cells[i] : ''; });

        if(latestDt === null) latestDt = row.dt;
        if(row.dt !== latestDt){
          await reader.cancel();
          return rows;
        }
        rows.push(row);
      }

      if(done) return rows;
    }
  } finally {
    try { await reader.cancel(); } catch(e){}
  }
  return rows;
}

async function handleNflverseDepthChart(request, env, headers, ctx){
  if(request.method !== 'GET'){
    return new Response('Method not allowed', { status: 405, headers });
  }

  const cache = caches.default;
  // Synthetic cache key (this route has no meaningful upstream URL to
  // key on the way cachedUpstreamFetch does — the real upstream is
  // read as a bounded stream, not passed through) — same "shared
  // across every caller" intent as everywhere else in this file.
  const cacheKey = new Request('https://nflverse-cache.internal/depth-chart', { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if(cached) return new Response(cached.body, { status: 200, headers: { ...headers, 'Content-Type': 'application/json' } });

  const rows = await fetchLatestDepthChartSnapshot(currentNflverseSeason());
  const body = JSON.stringify(groupByTeam(rows));
  const toCache = new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS.nflverseDepthChart}` } });
  ctx.waitUntil(cache.put(cacheKey, toCache));
  return json(groupByTeam(rows), 200, headers);
}

// Draft classes ("seasons", see js/seasons/index.js in the static site)
// namespace their KV keys. The legacy 2026 class predates the ?season=
// param and keeps its original un-namespaced keys, so an absent or
// 2026 param must map to exactly the key that was always used — no
// migration. Anything that isn't a plain 4-digit year is rejected
// rather than folded into a key, keeping the keyspace bounded.
// Groups work the same way: The Draft keeps the bare prefix, any other
// group gets `<prefix>@<group>` (e.g. facts@seasonticket:epl).
const LEGACY_SEASON = '2026';
function kvGroupPrefix(prefix, group){
  return group === LEGACY_GROUP_ID ? prefix : `${prefix}@${group}`;
}
function kvSeasonKey(url, group, prefix, id){
  const season = url.searchParams.get('season');
  const base = kvGroupPrefix(prefix, group);
  if(season === null || season === LEGACY_SEASON) return `${base}:${id}`;
  if(!/^\d{4}$/.test(season)) return null;
  return `${base}:${season}:${id}`;
}

// Shared by handleLeagueFacts and handleAdjustments — both are "one JSON
// object per league, in the LEAGUE_FACTS KV namespace, GET public / PUT
// password-gated", just under a different key prefix and PUT body shape.
async function handleKvBlob(request, url, env, group, leagueKey, headers, kvKeyPrefix, validateBody){
  if(!KNOWN_LEAGUES.includes(leagueKey)){
    return new Response('Not found', { status: 404, headers });
  }
  const kvKey = kvSeasonKey(url, group, kvKeyPrefix, leagueKey);
  if(!kvKey) return new Response('Bad season', { status: 400, headers });

  if(request.method === 'GET'){
    const stored = await env.LEAGUE_FACTS.get(kvKey, 'json');
    return json(stored || {}, 200, headers);
  }

  if(request.method === 'PUT'){
    if(!await isAuthorized(request, env, group)){
      return new Response('Unauthorized', { status: 401, headers });
    }
    let body;
    try {
      body = await request.json();
    } catch (e){
      return new Response('Invalid JSON body', { status: 400, headers });
    }
    if(!body || typeof body !== 'object' || Array.isArray(body) || !validateBody(body)){
      return new Response('Expected a JSON object', { status: 400, headers });
    }
    await env.LEAGUE_FACTS.put(kvKey, JSON.stringify(body));
    await logCommissionerWrite(env, group, url, kvKeyPrefix);
    return json(body, 200, headers);
  }

  return new Response('Method not allowed', { status: 405, headers });
}

// Expected shape: { [ruleLabel]: [teamKey, ...] }. The client (which
// knows each rule's exclusive/rankAuto behavior) computes the full
// object and PUTs it wholesale — this just stores whatever it's given,
// so keep the validation limited to "is this the shape we expect".
function handleLeagueFacts(request, url, env, group, leagueKey, headers){
  return handleKvBlob(request, url, env, group, leagueKey, headers, 'facts', () => true);
}

// Expected shape: { [teamKey]: { pts: number, note: string } } — a flat
// manual point delta per team for whatever a rule can't express, plus a
// short note so a future viewer knows why. Same wholesale-PUT contract
// as facts above.
function handleAdjustments(request, url, env, group, leagueKey, headers){
  return handleKvBlob(request, url, env, group, leagueKey, headers, 'adjustments', body =>
    Object.values(body).every(v => v && typeof v === 'object' && typeof v.pts === 'number')
  );
}

// Expected shape: { lockedAt: isoString, rules: { [ruleLabel]: [teamKey,
// ...] } } — a one-time frozen snapshot of a league's rankAuto rules,
// written once its regular season is confirmed over (js/season-lock.js)
// so those rules stop reading the live ESPN table (which moves into the
// postseason, then next season's 0-0 table, after that point). Same
// wholesale-PUT contract as facts/adjustments above — the client
// computes the full object and PUTs it, this just stores whatever shape
// it expects. An empty {} is valid for both directions: as a GET
// response it means "never locked yet" (handleKvBlob already returns
// that for any key with nothing stored); as a PUT body it's
// unlockLeague's own "clear the lock" request (js/season-lock.js) —
// the safety valve for an accidental Force Lock, same admin-gated write
// as everything else here.
function handleSeasonLock(request, url, env, group, leagueKey, headers){
  return handleKvBlob(request, url, env, group, leagueKey, headers, 'lock', body =>
    Object.keys(body).length === 0 ||
    (typeof body.lockedAt === 'string' && body.rules && typeof body.rules === 'object' && !Array.isArray(body.rules))
  );
}

// Open GET/PUT, unlike handleKvBlob above — see the header comment's
// FAVORITES STORE section for why this deliberately skips the
// X-Admin-Password gate. Expected PUT body: a plain array of team keys
// (js/data.js's TEAM_META keys); the client computes the full list and
// PUTs it wholesale. Being open, it's bounded by worker/favorites.js:
// at most 8 KB, 100 keys, each shaped like a team key.
async function handleFavorites(request, url, env, group, draftTeamId, headers){
  if(!drafterIdsFor(group).includes(draftTeamId)){
    return new Response('Not found', { status: 404, headers });
  }
  const kvKey = kvSeasonKey(url, group, 'favorites', draftTeamId);
  if(!kvKey) return new Response('Bad season', { status: 400, headers });

  if(request.method === 'GET'){
    const stored = await env.LEAGUE_FACTS.get(kvKey, 'json');
    return json(Array.isArray(stored) ? stored : [], 200, headers);
  }

  if(request.method === 'PUT'){
    // Open route, so the body is bounded (worker/favorites.js): a small
    // array of team-key-shaped strings, each once.
    const length = Number(request.headers.get('Content-Length'));
    if(length > MAX_FAVORITES_BODY_BYTES) return new Response('Too large', { status: 413, headers });
    const parsed = parseFavorites(await request.text());
    if(parsed.error) return new Response(parsed.error, { status: parsed.status, headers });
    await env.LEAGUE_FACTS.put(kvKey, JSON.stringify(parsed.list));
    return json(parsed.list, 200, headers);
  }

  return new Response('Method not allowed', { status: 405, headers });
}

// Every drafter in a group connects to the same room; The Draft's is the
// original "main".
function chatRoomStub(env, group){
  const name = group === LEGACY_GROUP_ID ? 'main' : `group:${group}`;
  return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(name));
}

// WebSocket upgrades aren't subject to CORS, so a browser will happily
// open one from any origin — check Origin ourselves, same allowlist as
// every other route here.
function handleChatSocket(request, env, group){
  if(request.headers.get('Upgrade') !== 'websocket'){
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  if(!isAllowedOrigin(request.headers.get('Origin') || '')){
    return new Response('Forbidden', { status: 403 });
  }
  return chatRoomStub(env, group).fetch(request);
}

// The live draft room (worker/draft-room.js, js/draft*.js). One Durable
// Object per room name — "main" is the real draft, and the commissioner
// can spin up throwaway rooms (?room=mock-1) to rehearse. Rooms are
// created on first use, so the name is restricted to a small safe
// alphabet rather than trusted. Origin-checked like the chat socket.
// Rooms belong to a group: The Draft's keep their bare names, any other
// group's are `<group>/<room>` so two groups' "main" never meet. The
// object itself only ever sees the bare room name plus ?group= (it reads
// both off the socket URL), so isMockRoom etc. work unchanged.
function draftRoomStub(url, env, group){
  const room = url.searchParams.get('room') || 'main';
  if(!/^[a-z0-9-]{1,32}$/.test(room)) return null;
  const name = group === LEGACY_GROUP_ID ? room : `${group}/${room}`;
  return env.DRAFT_ROOM.get(env.DRAFT_ROOM.idFromName(name));
}

function handleDraftSocket(request, url, env, group){
  if(request.headers.get('Upgrade') !== 'websocket'){
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  if(!isAllowedOrigin(request.headers.get('Origin') || '')){
    return new Response('Forbidden', { status: 403 });
  }
  const stub = draftRoomStub(url, env, group);
  return stub ? stub.fetch(request) : new Response('Bad room', { status: 400 });
}

// Public read, like league facts: the finished board as JSON, for the
// export script that turns it into the next season's data file.
async function handleDraftResult(request, url, env, group, headers){
  if(request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers });
  const stub = draftRoomStub(url, env, group);
  if(!stub) return new Response('Bad room', { status: 400, headers });
  // ?year= rides along: an archived finished board (worker/draft-room.js's archiveBoard).
  const target = new URL('/result', url);
  target.search = url.search;
  const upstream = await stub.fetch(new Request(target, { method: 'GET' }));
  return new Response(upstream.body, { status: upstream.status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// Every open tab polls this (js/draft-live.js), so a short edge cache
// collapses them into one Durable Object call per few seconds.
const DRAFT_STATUS_TTL_SECONDS = 5;
async function handleDraftStatus(request, url, env, group, headers, ctx){
  if(request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers });
  const stub = draftRoomStub(url, env, group);
  if(!stub) return new Response('Bad room', { status: 400, headers });
  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: 'GET' });
  let body;
  const cached = await cache.match(cacheKey);
  if(cached){
    body = await cached.text();
  } else {
    const upstream = await stub.fetch(new Request(new URL('/status', url), { method: 'GET' }));
    if(!upstream.ok) return new Response('Draft room unavailable', { status: 502, headers });
    body = await upstream.text();
    ctx.waitUntil(cache.put(cacheKey, new Response(body, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${DRAFT_STATUS_TTL_SECONDS}` }
    })));
  }
  return new Response(body, { headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// A Commissioner page write that says what it did (?note=, written by
// js/admin.js and the modules it calls) goes in the system admin page's
// log for that group. Writes without one (a lock's snapshot backfill)
// aren't logged. The note is only read after the password check passed.
async function logCommissionerWrite(env, group, url, what){
  const text = commissionerNote(url.searchParams.get('note'));
  if(text) await logAdminAction(env, { who: 'Commissioner', group, action: `commissioner-${what}`, text });
}

// The live draft's scheduled start, set from the Commissioner page
// (js/admin.js). Same password gate as facts; the room stores it and
// hands it back on /draft/status. Drops this room's edge-cached status so
// the change shows on the next poll rather than up to 5s later.
async function handleDraftSchedule(request, url, env, group, headers){
  if(request.method !== 'PUT') return new Response('Method not allowed', { status: 405, headers });
  if(!await isAuthorized(request, env, group)) return new Response('Unauthorized', { status: 401, headers });
  const stub = draftRoomStub(url, env, group);
  if(!stub) return new Response('Bad room', { status: 400, headers });
  const res = await putToDraftRoom(stub, url, '/schedule', await request.text(), headers);
  if(res.ok) await logCommissionerWrite(env, group, url, 'schedule');
  return res;
}

// A write to the room that changes what /draft/status says: forwards it
// (query included: the room reads ?room= and ?group= off it), then drops
// the room's edge-cached status (see handleDraftSchedule).
async function putToDraftRoom(stub, url, path, body, headers){
  const upstream = await stub.fetch(new Request(new URL(path + url.search, url), { method: 'PUT', body }));
  const statusUrl = new URL(url);
  statusUrl.pathname = '/draft/status';
  await caches.default.delete(new Request(statusUrl.toString(), { method: 'GET' }));
  return new Response(upstream.body, { status: upstream.status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// The draft time poll's candidate times (js/draft-poll.js), set from the
// Commissioner page. Same gate as the schedule.
async function handleDraftPoll(request, url, env, group, headers){
  if(request.method !== 'PUT') return new Response('Method not allowed', { status: 405, headers });
  if(!await isAuthorized(request, env, group)) return new Response('Unauthorized', { status: 401, headers });
  const stub = draftRoomStub(url, env, group);
  if(!stub) return new Response('Bad room', { status: 400, headers });
  const res = await putToDraftRoom(stub, url, '/poll', await request.text(), headers);
  if(res.ok) await logCommissionerWrite(env, group, url, 'poll');
  return res;
}

// A drafter's answer to that poll, from Home's draft card. Same no-auth
// trust tier as favorites and draft picks: an Origin check, and the
// drafter has to be one of this group's.
async function handleDraftVote(request, url, env, group, headers){
  if(request.method !== 'PUT') return new Response('Method not allowed', { status: 405, headers });
  if(!isAllowedOrigin(request.headers.get('Origin') || '')) return new Response('Forbidden', { status: 403, headers });
  const stub = draftRoomStub(url, env, group);
  if(!stub) return new Response('Bad room', { status: 400, headers });
  const text = await request.text();
  let body;
  try { body = JSON.parse(text); } catch (e){ body = null; }
  if(!body || !drafterIdsFor(group).includes(body.drafter)) return new Response('Unknown drafter', { status: 400, headers });
  return putToDraftRoom(stub, url, '/vote', text, headers);
}

// Runtime delivery of the KLIPY app key — see the header comment's KLIPY
// APP KEY DELIVERY section for why this isn't a proxy. Origin-checked like
// the chat socket: a browser on one of our own pages always sends Origin
// on this cross-origin fetch, so a missing or foreign one gets nothing.
// A missing secret answers { appKey: null }, which the client treats as
// "GIFs off" rather than an error. `no-store` so a rotated key is picked
// up on the next page load instead of lingering in an HTTP cache.
function handleGifConfig(request, env, headers){
  if(request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers });
  if(!isAllowedOrigin(request.headers.get('Origin') || '')){
    return new Response('Forbidden', { status: 403, headers });
  }
  return json({ appKey: env.KLIPY_APP_KEY || null }, 200, { ...headers, 'Cache-Control': 'no-store' });
}

// ---- Web push (see worker/web-push.js) ----

// The VAPID public key a browser subscribes with; null means push isn't
// set up on this worker and the Settings toggle stays hidden.
function handlePushConfig(request, env, headers){
  if(request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers });
  return json({ publicKey: pushEnabled(env) ? env.VAPID_PUBLIC_KEY : null }, 200, { ...headers, 'Cache-Control': 'no-store' });
}

async function readPushBody(request, group){
  let body;
  try { body = await request.json(); } catch (e){ return null; }
  if(!body || typeof body !== 'object' || !drafterIdsFor(group).includes(body.drafter)) return null;
  return body;
}

// PUT { drafter, subscription, prefs: { chat, draft } } registers (or
// updates) this device; DELETE { drafter, endpoint } forgets it.
async function handlePushDevice(request, env, group, headers){
  if(!pushEnabled(env)) return new Response('Push not configured', { status: 404, headers });
  if(!isAllowedOrigin(request.headers.get('Origin') || '')) return new Response('Forbidden', { status: 403, headers });
  if(request.method !== 'PUT' && request.method !== 'DELETE') return new Response('Method not allowed', { status: 405, headers });
  const body = await readPushBody(request, group);
  if(!body) return new Response('Bad request', { status: 400, headers });

  if(request.method === 'DELETE'){
    if(typeof body.endpoint !== 'string') return new Response('Bad request', { status: 400, headers });
    await removeDevice(env, group, body.drafter, body.endpoint);
    return json({ ok: true }, 200, headers);
  }
  const sub = parseSubscription(body.subscription);
  if(!sub) return new Response('Bad subscription', { status: 400, headers });
  await saveDevice(env, group, body.drafter, sub, parsePrefs(body.prefs));
  return json({ ok: true }, 200, headers);
}

// POST { drafter, endpoint }: a sample alert to that one registered
// device, so a drafter can check alerts work without waiting for a real one.
async function handlePushTest(request, env, group, headers){
  if(!pushEnabled(env)) return new Response('Push not configured', { status: 404, headers });
  if(!isAllowedOrigin(request.headers.get('Origin') || '')) return new Response('Forbidden', { status: 403, headers });
  if(request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers });
  const body = await readPushBody(request, group);
  if(!body) return new Response('Bad request', { status: 400, headers });
  const device = (await loadDevices(env, group, body.drafter)).find(d => d.endpoint === body.endpoint);
  if(!device) return new Response('Not registered', { status: 404, headers });
  const status = await sendPush(env, device, {
    kind: 'test', title: 'Boxscore', body: 'Alerts are on for this device.', url: './?view=settings', tag: 'test'
  }, { ttl: 60 });
  if(status === 404 || status === 410) await removeDevice(env, group, body.drafter, body.endpoint);
  return json({ ok: status >= 200 && status < 300, status }, 200, headers);
}

// ---- Activity feed (rule-change log) ----
//
// The browser is the only place scoring logic exists (standings -> who
// holds a division lead -> drafter points), so detection happens there
// (js/activity.js): an open app diffs today's scoring state against the
// last shared snapshot and PUTs whatever changed. This route only stores
// and serves it — one KV blob { snapshot, events } under a single key.
//
// The PUT is a compare-and-swap: the client sends the snapshot.dataAt it
// diffed FROM as `base`, and it only lands if that is still the stored
// one. Two people opening the app at once would otherwise both log the
// same change; here the second gets a 409 and simply re-reads. Same
// no-auth trust tier as favorites (an Origin check only, no admin
// password) — the worst a caller can do is add a bogus feed line.
// One blob per group and season (?season=, like every season-scoped
// route): The Draft's first season is the original key. Two seasons are
// in play at once after a draft, until last season is recorded
// (js/season-overlap.js), and each keeps its own feed. A landed PUT can
// also carry the day's points sample for the Race chart
// (worker/points-history.js).
function activityKey(group, season = null){
  const base = kvGroupPrefix('activity', group);
  return season === null || season === LEGACY_SEASON ? `${base}:state` : `${base}:${season}:state`;
}
const ACTIVITY_MAX_EVENTS = 150;
const ACTIVITY_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;
const ACTIVITY_EVENT_TYPES = ['rule', 'bonus', 'rank', 'lock'];

function cleanStr(v, max){
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function cleanActivityEvent(e, drafterIds){
  if(!e || typeof e !== 'object') return null;
  if(!ACTIVITY_EVENT_TYPES.includes(e.type)) return null;
  if(typeof e.ts !== 'number' || !isFinite(e.ts)) return null;
  const id = cleanStr(e.id, 80);
  if(!id) return null;
  const deltas = (Array.isArray(e.deltas) ? e.deltas : []).slice(0, 10)
    .filter(d => d && drafterIds.includes(d.id) && Number.isInteger(d.pts))
    .map(d => ({ id: d.id, pts: d.pts, prov: !!d.prov }));
  const moves = (Array.isArray(e.moves) ? e.moves : []).slice(0, 10)
    .filter(m => m && drafterIds.includes(m.id) && Number.isInteger(m.from) && Number.isInteger(m.to))
    .map(m => ({ id: m.id, from: m.from, to: m.to }));
  return {
    id, type: e.type, ts: e.ts,
    league: KNOWN_LEAGUES.includes(e.league) ? e.league : '',
    title: cleanStr(e.title, 140), sub: cleanStr(e.sub, 140),
    // Rendered into an inline onclick by every client, so only key-shaped values.
    teamKey: /^[a-z0-9_-]{1,60}$/i.test(e.teamKey || '') ? e.teamKey : '',
    drafterId: drafterIds.includes(e.drafterId) ? e.drafterId : '',
    deltas, moves
  };
}

async function handleActivity(request, url, env, group, headers, waitUntil){
  const season = url.searchParams.get('season');
  if(season !== null && !/^\d{4}$/.test(season)) return new Response('Bad season', { status: 400, headers });
  const key = activityKey(group, season);
  const drafterIds = drafterIdsFor(group);
  if(request.method === 'GET'){
    const stored = await env.LEAGUE_FACTS.get(key, 'json');
    return json(stored || { snapshot: null, events: [] }, 200, { ...headers, 'Cache-Control': 'no-store' });
  }

  if(request.method === 'PUT'){
    if(!isAllowedOrigin(request.headers.get('Origin') || '')){
      return new Response('Forbidden', { status: 403, headers });
    }
    let body;
    try {
      body = await request.json();
    } catch (e){
      return new Response('Invalid JSON body', { status: 400, headers });
    }
    const snap = body && body.snapshot;
    if(!snap || typeof snap !== 'object' || typeof snap.dataAt !== 'number' || JSON.stringify(snap).length > 60000){
      return new Response('Invalid snapshot', { status: 400, headers });
    }
    const incoming = (Array.isArray(body.events) ? body.events : []).slice(0, 40).map(e => cleanActivityEvent(e, drafterIds)).filter(Boolean);

    const stored = (await env.LEAGUE_FACTS.get(key, 'json')) || { snapshot: null, events: [] };
    const storedAt = stored.snapshot ? stored.snapshot.dataAt : null;
    const base = typeof body.base === 'number' ? body.base : null;
    if(base !== storedAt || (storedAt !== null && snap.dataAt <= storedAt)){
      return json(stored, 409, headers);
    }

    const seen = new Set(stored.events.map(e => e.id));
    const cutoff = Date.now() - ACTIVITY_MAX_AGE_MS;
    const events = incoming.filter(e => !seen.has(e.id)).concat(stored.events)
      .filter(e => e.ts >= cutoff)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, ACTIVITY_MAX_EVENTS);
    const next = { snapshot: snap, events };
    await env.LEAGUE_FACTS.put(key, JSON.stringify(next));
    // "My points" alerts (worker/points-alert.js) for what this PUT added,
    // after the response: an alert failing must never fail the write.
    const added = incoming.filter(e => !seen.has(e.id));
    if(added.length && pushEnabled(env)){
      // An older season's (body.older, its id) alerts say which season.
      const older = typeof body.older === 'string' && /^\d{4}$/.test(body.older) ? body.older : null;
      waitUntil(Promise.all(pointsAlerts(added, drafterIds, Date.now(), stored.events, { season: older }).map(({ drafterId, payload }) =>
        pushToDrafters(env, group, [drafterId], 'points', payload, { ttl: 6 * 60 * 60, urgency: 'normal', topic: 'points' })
      )).catch(e => console.warn('[activity] points alerts failed', e)));
    }
    // The day's Race chart sample (worker/points-history.js). Best effort:
    // the feed write above already landed.
    const sample = parseSample(body.sample, drafterIds);
    if(sample){
      try {
        await recordSample(env, kvGroupPrefix('history', group), sample, snap.dataAt);
      } catch (e){
        console.warn('[activity] history sample failed', e);
      }
    }
    return json(next, 200, headers);
  }

  return new Response('Method not allowed', { status: 405, headers });
}

export default {
  // An exception anywhere below (an upstream fetch that throws, a KV
  // hiccup) would otherwise surface as a bare 500 without CORS headers,
  // which the browser reports as an opaque network error.
  async fetch(request, env, ctx){
    try {
      return await route(request, env, ctx);
    } catch (e){
      console.error('[worker] unhandled', e);
      return new Response('Upstream error', { status: 502, headers: corsHeaders(request.headers.get('Origin') || '') });
    }
  },

  // The daily cron in wrangler.toml: one small batch of Perigon searches
  // (worker/news.js), kept well under the free tier's monthly cap, and one
  // ESPN request to see whether ESPN still refuses Workers
  // (worker/espn-probe.js, shown on the system admin page).
  async scheduled(event, env, ctx){
    ctx.waitUntil(refreshNews(env, ctx, { cachedUpstreamFetch }).catch(e => console.error('[news] refresh failed', e)));
    ctx.waitUntil(runEspnProbe(env).catch(e => console.error('[espn-probe] failed', e)));
  }
};

async function route(request, env, ctx){
  const url = new URL(request.url);

  // The system admin API has its own auth (Cloudflare Access) and no CORS
  // in production — see worker/system-admin.js.
  if(url.pathname.startsWith('/api/admin/')){
    return handleSystemAdmin(request, url, env, {
      draftRoomStub, chatRoomStub, activityKey, loadClaims, dismissClaim, confirmClaim, addPerson, editSpot, loadAssigned, releaseSpot, effectiveDrafters,
      loadInterest, dismissInterest,
      historyPrefix: group => kvGroupPrefix('history', group)
    });
  }

  const origin = request.headers.get('Origin') || '';
  const headers = corsHeaders(origin);

  if(request.method === 'OPTIONS'){
    return new Response(null, { headers });
  }

  // Interest in Boxscore from the landing page: the platform's, no group.
  if(url.pathname === '/interest') return handleInterest(request, env, headers, { isAllowedOrigin, json, waitUntil: p => ctx.waitUntil(p) });

  // Everything down to the proxies below is group-owned state.
  const group = requestGroup(url);
  const isGroupRoute = url.pathname === '/admin/verify' || url.pathname === '/activity' || url.pathname === '/points/history' ||
    url.pathname === '/chat/ws' || url.pathname.startsWith('/draft/') ||
    url.pathname === '/push/device' || url.pathname === '/push/test' || url.pathname === '/claim' || url.pathname === '/roster' ||
    url.pathname === '/sports' || url.pathname === '/champions' || url.pathname === '/news/refresh' || url.pathname === '/access/check' || /^\/(facts|adjustments|lock|favorites)\//.test(url.pathname);
  if(isGroupRoute && !group) return new Response('Bad group', { status: 400, headers });

  // The group's invite code (worker/access-code.js). Left open on purpose:
  // the check itself, the claim form, roster and sports (the landing page and boot
  // need them before anyone has a code), and the password-only verify.
  const isGated = isGroupRoute && !['/access/check', '/claim', '/roster', '/sports', '/admin/verify', '/news/refresh'].includes(url.pathname);
  if(isGated){
    const denied = await gateRequest(env, group, url, headers, clientIp(request));
    if(denied) return denied;
  }

  if(url.pathname === '/access/check') return handleAccessCheck(request, url, env, group, headers, { json, ip: clientIp(request) });

  if(url.pathname === '/admin/verify'){
    if(request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers });
    // 429 once this IP has guessed wrong too often, so the sign-in can
    // say to wait rather than "Incorrect password".
    const { ok, limited } = await commissionerCheck(request, env, group);
    return ok ? json({ ok: true }, 200, headers)
      : limited ? new Response('Too many tries', { status: 429, headers: { ...headers, 'Retry-After': String(AUTH_FAIL_WINDOW_SECONDS) } })
      : new Response('Unauthorized', { status: 401, headers });
  }

  if(url.pathname === '/chat/ws') return handleChatSocket(request, env, group);

  if(url.pathname === '/draft/ws') return handleDraftSocket(request, url, env, group);

  if(url.pathname === '/draft/result') return handleDraftResult(request, url, env, group, headers);

  if(url.pathname === '/draft/status') return handleDraftStatus(request, url, env, group, headers, ctx);

  if(url.pathname === '/draft/schedule') return handleDraftSchedule(request, url, env, group, headers);

  if(url.pathname === '/draft/poll') return handleDraftPoll(request, url, env, group, headers);

  if(url.pathname === '/draft/vote') return handleDraftVote(request, url, env, group, headers);

  if(url.pathname === '/gif/config') return handleGifConfig(request, env, headers);

  if(url.pathname === '/push/config') return handlePushConfig(request, env, headers);

  if(url.pathname === '/push/device') return handlePushDevice(request, env, group, headers);

  if(url.pathname === '/push/test') return handlePushTest(request, env, group, headers);

  if(url.pathname === '/activity') return handleActivity(request, url, env, group, headers, p => ctx.waitUntil(p));

  if(url.pathname === '/points/history') return handlePointsHistory(request, url, env, kvGroupPrefix('history', group), headers, { json });

  if(url.pathname === '/claim') return handleClaim(request, env, group, headers, { isAllowedOrigin, json, waitUntil: p => ctx.waitUntil(p) });

  if(url.pathname === '/roster') return handleRoster(request, env, group, headers, { json });

  if(url.pathname === '/sports') return handleSports(request, url, env, group, headers, { json, isAuthorized, draftRoomStub });

  if(url.pathname === '/champions'){
    return handleChampions(request, url, env, group, headers, {
      json, isAuthorized,
      drafterIds: drafterIdsFor(group),
      prefix: kvGroupPrefix('champions', group),
      // Every device with alerts on, whichever switches (like the draft time).
      push: payload => ctx.waitUntil(pushToDrafters(env, group, drafterIdsFor(group), null, payload, { ttl: 24 * 60 * 60, topic: 'champion' })),
      log: text => ctx.waitUntil(logAdminAction(env, { who: 'Commissioner', group, action: 'commissioner-history', text }))
    });
  }

  const factsMatch = url.pathname.match(/^\/facts\/([a-z]+)$/);
  if(factsMatch) return handleLeagueFacts(request, url, env, group, factsMatch[1], headers);

  const adjustmentsMatch = url.pathname.match(/^\/adjustments\/([a-z]+)$/);
  if(adjustmentsMatch) return handleAdjustments(request, url, env, group, adjustmentsMatch[1], headers);

  const lockMatch = url.pathname.match(/^\/lock\/([a-z]+)$/);
  if(lockMatch) return handleSeasonLock(request, url, env, group, lockMatch[1], headers);

  const favoritesMatch = url.pathname.match(/^\/favorites\/([a-z]+)$/);
  if(favoritesMatch) return handleFavorites(request, url, env, group, favoritesMatch[1], headers);

  if(url.pathname.startsWith('/sportsdb/')) return handleSportsDb(request, url, env, headers, ctx);

  if(url.pathname === '/nflverse/injuries') return handleNflverseInjuries(request, env, headers, ctx);

  if(url.pathname === '/nflverse/depth-chart') return handleNflverseDepthChart(request, env, headers, ctx);

  if(url.pathname.startsWith('/nhl/score/')) return handleNhlScore(request, url, headers, ctx);

  // PGA Tour season results, condensed (worker/golf.js).
  if(url.pathname.startsWith('/golf/season/')) return handleGolfSeason(request, url, env, headers, ctx, { cachedUpstreamFetch, json });

  if(url.pathname === '/golf/news') return handleGolfNews(request, url, headers, ctx, { cachedUpstreamFetch, json });

  // Perigon news, filled by the daily cron (scheduled() in the default export).
  if(url.pathname.startsWith('/news/')) return handleNews(request, url, env, ctx, headers, { json, isAuthorized, cachedUpstreamFetch, group });

  if(url.pathname.startsWith('/teams/')) return handleRundownTeams(request, url, env, headers, ctx);

  return handleRundownEvents(request, url, env, headers, ctx);
}
