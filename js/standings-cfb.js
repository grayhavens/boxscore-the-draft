/* ============================================================
   CFB Standings: the real Top 25 (AP's, then CFP's from its first
   ranking: js/cfb-poll.js), plus each drafter's
   combined win percentage across their 3 CFB teams.
   Unlike EPL, TheSportsDB has no real standings data for college
   football — it lumps every team under one umbrella "NCAA Division 1"
   league with no conference breakdown, and that league's table endpoint
   returns genuinely empty (confirmed 2026-09-10, see the migration
   plan). So there's no "League" table view possible here, only "Person".

   Both the Top 25 (computeCfbRankingTable/renderCfbRankingRow) and
   full-roster win-loss records (findCfbRecord — the board card, the
   team page stat strip, and the "Person" combined-win% view) read
   ESPN's hidden API (js/espn.js) now, not TheRundown — see
   docs/espn-migration-plan.md's Phase 2 (rankings) and the CFB phase
   further down that doc (records). Why: TheRundown's daily data-point
   budget is shared across all 8 leagues and can (did, on 2026-09-11)
   run out entirely, taking every CFB view down along with everything
   else on it; ESPN's endpoints have no key and no observed limit, and
   are CORS-open, so they're fetched directly here — no worker proxy
   needed, unlike TheRundown below.

   TheRundown's per-sport team list (cfbRecordsCache) — the same
   endpoint already used to help map rundownTeamId in js/data.js — is
   kept only as a defensive fallback now: findCfbRecord reads it if
   ESPN's own per-team fetch for NDSU (this app's one FCS program, which
   the FBS-only standings endpoint doesn't list) happens to fail on a
   given refresh. In normal operation every CFB team, NDSU included,
   resolves through ESPN — see NDSU_ESPN_TEAM_ID below.
   ============================================================ */
import { leagueOf, TEAM_META, DRAFT_TEAMS } from './data.js';
import { fetchJSON, teamBadgeHtml, abbrFromName, formatWinPct, findCfbTeamKeyByLocation, CFB_ESPN_LOCATION_OVERRIDES, normalizeSchoolName, standingsOwnerHtml, standingsToggleHtml, retryPending, NEUTRAL_BADGE_STYLE } from './utils.js';
import { DASHBOARD_WORKER_BASE, RUNDOWN_SPORT_ID } from './api.js';
import { fetchEspnCfbRankings, fetchEspnCfbCfpRankings, fetchEspnCfbFullStandings, fetchEspnCfbTeamRecord } from './espn.js';
import { CFB_POLLS, keepCfpPoll, cfpPossible } from './cfb-poll.js';
import { renderStandings, standingsDataChanged } from './board.js';
import { cacheGet, cacheSet } from './frozen-cache.js';

import { isFreshAt } from './cache-fresh.js';
const CFB_RECORDS_CACHE_KEY = 'teamDashboardCfbRecordsCache';
// A team's record only changes after that team's own game (at most a
// couple of times a week), far slower than EPL's continuous slate — no
// need for EPL's 15min cadence here. Matches the worker's own
// CACHE_TTL_SECONDS.rundownTeams so both layers agree on freshness.
const CFB_RECORDS_TTL_MS = 60 * 60 * 1000;
export const cfbRecordsCache = { byTeamId: null, error: false, loading: false, fetchedAt: null };
let cfbRecordsPromise = null;

export function cfbRecordsIsFresh(){
  return !!cfbRecordsCache.byTeamId && !!cfbRecordsCache.fetchedAt && isFreshAt(cfbRecordsCache.fetchedAt, CFB_RECORDS_TTL_MS);
}

function saveCfbRecordsCache(){
  try { cacheSet('cfb', CFB_RECORDS_CACHE_KEY, JSON.stringify(cfbRecordsCache)); } catch (e){}
}

export function loadCfbRecordsCache(){
  try {
    const raw = cacheGet('cfb', CFB_RECORDS_CACHE_KEY);
    if(!raw) return;
    const parsed = JSON.parse(raw);
    if(parsed && parsed.byTeamId){
      cfbRecordsCache.byTeamId = parsed.byTeamId;
      cfbRecordsCache.fetchedAt = parsed.fetchedAt || null;
    }
  } catch (e){}
}

// "10-7" -> {wins:10, losses:7}. Matches a leading W-L prefix rather
// than requiring an exact shape, in case TheRundown ever appends
// something after it — harmless either way since college football
// doesn't have ties.
export function parseWinLossRecord(record){
  const m = /^(\d+)-(\d+)/.exec(record || '');
  return m ? { wins: parseInt(m[1], 10), losses: parseInt(m[2], 10) } : null;
}

export function fetchCfbRecords(){
  if(cfbRecordsCache.loading) return cfbRecordsPromise;
  if(cfbRecordsIsFresh() || retryPending(cfbRecordsCache)) return Promise.resolve();
  const sportId = RUNDOWN_SPORT_ID.cfb;
  if(!DASHBOARD_WORKER_BASE || !sportId) return Promise.resolve();

  cfbRecordsCache.loading = true;
  cfbRecordsPromise = (async () => {
    const data = await fetchJSON(`${DASHBOARD_WORKER_BASE}/teams/${sportId}`);
    cfbRecordsCache.loading = false;
    const teams = data && data.teams;
    if(teams && teams.length){
      const byTeamId = {};
      teams.forEach(t => { byTeamId[t.team_id] = t; });
      cfbRecordsCache.byTeamId = byTeamId;
      cfbRecordsCache.error = false;
      cfbRecordsCache.fetchedAt = Date.now();
      saveCfbRecordsCache();
    } else {
      cfbRecordsCache.failedAt = Date.now();
      // Only flag "no data" if we never had a table to fall back on —
      // same "don't blank out a good cache on a transient miss" rule
      // fetchEplStandingsTable follows in js/standings-epl.js.
      if(!cfbRecordsCache.byTeamId) cfbRecordsCache.error = true;
    }
    standingsDataChanged();
    renderAllCfbCardRecords();

  })();
  return cfbRecordsPromise;
}

// Record (and Top 25 rank, if any) shown on each CFB team's board row —
// reads findCfbRecord below (ESPN-first, TheRundown fallback for the
// one FCS team ESPN's FBS-only standings doesn't cover), just painted
// onto the per-team span rather than re-rendering the whole board (see
// renderRowStatus in js/live-data.js for the same targeted-update
// pattern).
export function cfbRecordLabel(meta){
  const rec = findCfbRecord(meta);
  if(!rec || rec.wins === null) return '';
  const record = `${rec.wins}-${rec.losses}`;
  return typeof rec.ranking === 'number' ? `#${rec.ranking} &middot; ${record}` : record;
}

export function renderCfbCardRecord(teamKey){
  const el = document.getElementById('cfb-record-' + teamKey);
  if(!el) return;
  const label = cfbRecordLabel(TEAM_META[teamKey]);
  el.innerHTML = label ? ` &middot; ${label}` : '';
}

export function renderAllCfbCardRecords(){
  leagueOf('cfb').teams.forEach(renderCfbCardRecord);
}

// ---- Top 25: AP, then CFP (ESPN-sourced — see the file header comment
// and js/cfb-poll.js for when it switches) ----

const ESPN_CFB_RANKINGS_CACHE_KEY = 'teamDashboardEspnCfbRankingsCache';
// Either poll only moves once a week, so this
// could be much longer than an hour — matched to CFB_RECORDS_TTL_MS
// below anyway, since "how fresh does this need to be" mattering less
// than "keep every cache in this file on one predictable rhythm".
const ESPN_CFB_RANKINGS_TTL_MS = 60 * 60 * 1000;
// `poll` is 'ap' or 'cfp' (a cache saved before the CFP switch has none:
// that was always the AP's); `season` is ESPN's season year, so a CFP
// poll only sticks for its own season.
export const espnCfbRankingsCache = { ranks: null, poll: null, season: null, error: false, loading: false, fetchedAt: null };
let espnCfbRankingsPromise = null;

function espnCfbRankingsIsFresh(){
  return !!espnCfbRankingsCache.ranks && !!espnCfbRankingsCache.fetchedAt && isFreshAt(espnCfbRankingsCache.fetchedAt, ESPN_CFB_RANKINGS_TTL_MS);
}

function saveEspnCfbRankingsCache(){
  try { cacheSet('cfb', ESPN_CFB_RANKINGS_CACHE_KEY, JSON.stringify(espnCfbRankingsCache)); } catch (e){}
}

export function loadEspnCfbRankingsCache(){
  try {
    const raw = cacheGet('cfb', ESPN_CFB_RANKINGS_CACHE_KEY);
    if(!raw) return;
    const parsed = JSON.parse(raw);
    if(parsed && parsed.ranks){
      espnCfbRankingsCache.ranks = parsed.ranks;
      espnCfbRankingsCache.poll = parsed.poll || 'ap';
      espnCfbRankingsCache.season = parsed.season || null;
      espnCfbRankingsCache.fetchedAt = parsed.fetchedAt || null;
    }
  } catch (e){}
}

export function fetchEspnCfbRankingsCached(){
  if(espnCfbRankingsCache.loading) return espnCfbRankingsPromise;
  if(espnCfbRankingsIsFresh() || retryPending(espnCfbRankingsCache)) return Promise.resolve();

  espnCfbRankingsCache.loading = true;
  espnCfbRankingsPromise = (async () => {
    let result = keepCfpPoll(await fetchEspnCfbRankings(), espnCfbRankingsCache);
    // Still the AP's while the CFP could have ranked: this device may
    // just never have seen the CFP's (the site feed drops it after its
    // last ranking), so ask ESPN's core API for this season's.
    if(result && result.poll === 'ap' && cfpPossible()){
      result = (await fetchEspnCfbCfpRankings(result.season)) || result;
    }
    espnCfbRankingsCache.loading = false;
    if(result && result.ranks && result.ranks.length){
      espnCfbRankingsCache.ranks = result.ranks;
      espnCfbRankingsCache.poll = result.poll;
      espnCfbRankingsCache.season = result.season;
      espnCfbRankingsCache.error = false;
      espnCfbRankingsCache.fetchedAt = Date.now();
      saveEspnCfbRankingsCache();
    } else {
      espnCfbRankingsCache.failedAt = Date.now();
      // Same "don't blank out a good cache on a transient miss" rule as
      // cfbRecordsCache/fetchEplStandingsTable.
      if(!espnCfbRankingsCache.ranks) espnCfbRankingsCache.error = true;
    }
    standingsDataChanged();
  })();
  return espnCfbRankingsPromise;
}

// A ranked team's ESPN "location" (e.g. "North Dakota State") is compared against
// this app's own TEAM_META[...].name (e.g. "NDSU") to find a drafted
// match — most are verbatim-identical (see docs/espn-migration-plan.md's
// Pilot Results), but a handful aren't, so those get a manual override
// (CFB_ESPN_LOCATION_OVERRIDES, js/utils.js — shared with js/live-now.js's
// Scores-tab matching, since exact-location matching is what keeps
// prefix-colliding schools like "Texas"/"North Texas" apart).

// ESPN's team id for North Dakota State's Bison — resolved once via
// site.web.api.espn.com/apis/site/v2/sports/football/college-football/teams/2449
// (confirmed live 2026-09-11: location "North Dakota State", name
// "Bison"). Needed because NDSU is FCS and never appears in
// fetchEspnCfbFullStandings' FBS-only standings endpoint — this is the
// one drafted CFB team ESPN can't resolve through that endpoint no
// matter how it's parsed, so its record is fetched individually instead
// (fetchEspnCfbTeamRecord) and appended as a plain extra row in
// fetchEspnCfbRecordsCached below.
const NDSU_ESPN_TEAM_ID = '2449';

// ---- Full-roster records (ESPN-sourced, replacing TheRundown for all
// 30 drafted CFB teams — see the file header comment and findCfbRecord
// below) ----

const ESPN_CFB_RECORDS_CACHE_KEY = 'teamDashboardEspnCfbRecordsCache';
// Same hourly cadence as the AP rankings cache above — a team's record
// only changes after its own game, but there's no reason to let this
// one go stale longer just because it's a bigger payload (124 teams).
const ESPN_CFB_RECORDS_TTL_MS = 60 * 60 * 1000;
export const espnCfbRecordsCache = { rows: null, error: false, loading: false, fetchedAt: null };
let espnCfbRecordsPromise = null;

function espnCfbRecordsIsFresh(){
  return !!espnCfbRecordsCache.rows && !!espnCfbRecordsCache.fetchedAt && isFreshAt(espnCfbRecordsCache.fetchedAt, ESPN_CFB_RECORDS_TTL_MS);
}

function saveEspnCfbRecordsCache(){
  try { cacheSet('cfb', ESPN_CFB_RECORDS_CACHE_KEY, JSON.stringify(espnCfbRecordsCache)); } catch (e){}
}

export function loadEspnCfbRecordsCache(){
  try {
    const raw = cacheGet('cfb', ESPN_CFB_RECORDS_CACHE_KEY);
    if(!raw) return;
    const parsed = JSON.parse(raw);
    if(parsed && parsed.rows){
      espnCfbRecordsCache.rows = parsed.rows;
      espnCfbRecordsCache.fetchedAt = parsed.fetchedAt || null;
    }
  } catch (e){}
}

export function fetchEspnCfbRecordsCached(){
  if(espnCfbRecordsCache.loading) return espnCfbRecordsPromise;
  if(espnCfbRecordsIsFresh() || retryPending(espnCfbRecordsCache)) return Promise.resolve();

  espnCfbRecordsCache.loading = true;
  espnCfbRecordsPromise = (async () => {
    // NDSU fetched alongside the main FBS standings pull, not after —
    // one extra request, same round-trip, rather than a second render
    // pass once it resolves. If this one team's fetch happens to fail on
    // a given refresh, findCfbRecord's existing TheRundown fallback
    // still covers it that cycle (see that function's own comment).
    const [rows, ndsuRow] = await Promise.all([
      fetchEspnCfbFullStandings(),
      fetchEspnCfbTeamRecord(NDSU_ESPN_TEAM_ID)
    ]);
    espnCfbRecordsCache.loading = false;
    if(rows && rows.length){
      espnCfbRecordsCache.rows = ndsuRow ? [...rows, ndsuRow] : rows;
      espnCfbRecordsCache.error = false;
      espnCfbRecordsCache.fetchedAt = Date.now();
      saveEspnCfbRecordsCache();
    } else {
      espnCfbRecordsCache.failedAt = Date.now();
      // Same "don't blank out a good cache on a transient miss" rule as
      // cfbRecordsCache above.
      if(!espnCfbRecordsCache.rows) espnCfbRecordsCache.error = true;
    }
    standingsDataChanged();
    renderAllCfbCardRecords();
  })();
  return espnCfbRecordsPromise;
}

// Reverse direction of findCfbTeamKeyByLocation — given a drafted
// team's own meta, find its row in the ESPN full-standings cache (NDSU's
// individually-fetched row included — see NDSU_ESPN_TEAM_ID above). The
// override table is checked both ways since a drafted team's own name
// (e.g. "NDSU") is the override's *output*, not its key ("North Dakota State").
// Exported for js/live-data.js too — it's also how fetchTeamBundle
// resolves this team's ESPN id for the schedule fetch; a null return
// (only if a given team's row genuinely never resolves, e.g. a transient
// fetch failure) falls back to the generic TheSportsDB schedule branch
// there instead of getting no schedule at all.
export function findEspnCfbRow(meta){
  const rows = espnCfbRecordsCache.rows;
  if(!rows) return null;
  const reverseOverride = Object.keys(CFB_ESPN_LOCATION_OVERRIDES).find(loc => CFB_ESPN_LOCATION_OVERRIDES[loc] === meta.name);
  const wanted = normalizeSchoolName(reverseOverride || meta.name);
  return rows.find(row => normalizeSchoolName(row.location) === wanted) || null;
}

// The real win-loss record (and Top 25 rank, AP or CFP, if any) for a drafted
// CFB team — ESPN first (NDSU's individually-fetched row included),
// falling back to TheRundown's cfbRecordsCache only if a given team's
// row genuinely isn't there, which in normal operation doesn't happen
// for any drafted team, NDSU included.
export function findCfbRecord(meta){
  const espnRow = findEspnCfbRow(meta);
  if(espnRow){
    const rankRow = (espnCfbRankingsCache.ranks || []).find(r => normalizeSchoolName(r.location) === normalizeSchoolName(espnRow.location));
    return { wins: espnRow.wins, losses: espnRow.losses, ranking: rankRow ? rankRow.rank : null };
  }
  const rec = meta.rundownTeamId ? (cfbRecordsCache.byTeamId || {})[meta.rundownTeamId] : null;
  if(rec && rec.record){
    const parsed = parseWinLossRecord(rec.record);
    return {
      wins: parsed ? parsed.wins : null,
      losses: parsed ? parsed.losses : null,
      ranking: typeof rec.ranking === 'number' ? rec.ranking : null
    };
  }
  return null;
}

// Every drafted-or-not team in one real conference (e.g. "SEC", "Sun
// Belt" — ESPN's own shortName, see the `conference` field
// fetchEspnCfbFullStandings now carries per row in js/espn.js), ranked
// by win% then name — same shape/sort convention as mcbb's
// computeCbbConferenceStandings (js/standings-cbb.js), used the same
// way here: js/league-facts.js's rankAuto reads this for CFB's "Finish
// last in conference" rule. CFB rows carry no precomputed winPercent
// field (unlike NFL/NBA/etc — see the file header comment), so this
// derives it inline instead.
export function computeCfbConferenceStandings(conference){
  const rows = (espnCfbRecordsCache.rows || []).filter(row => row.conference === conference);
  return rows.sort((a, b) => {
    const pa = (a.wins + a.losses) > 0 ? a.wins / (a.wins + a.losses) : -1;
    const pb = (b.wins + b.losses) > 0 ? b.wins / (b.wins + b.losses) : -1;
    if(pb !== pa) return pb - pa;
    return a.location.localeCompare(b.location);
  });
}

// ranks is already sorted 1-25 by ESPN — nothing left to compute here,
// this just exists so board.js doesn't need to know the cache's shape.
export function computeCfbRankingTable(){
  return espnCfbRankingsCache.ranks || [];
}

export function renderCfbRankingRow(rank){
  const teamKey = findCfbTeamKeyByLocation(rank.location);
  // A ranked-but-undrafted team has no TEAM_META entry (so no SportsDB
  // badge), but ESPN's own logoUrl covers that — same real-crest
  // treatment drafted teams get, teamBadgeHtml's onerror handler falls
  // back to the plain monogram below if it ever fails to load.
  // School name only ("Alabama"), not the full "Alabama Crimson Tide" —
  // keeps undrafted rows consistent with how every drafted CFB team's
  // own TEAM_META.name is styled (school-only) across this app.
  const meta = teamKey ? TEAM_META[teamKey] : {
    name: rank.location || rank.teamName,
    badgeStyle: NEUTRAL_BADGE_STYLE,
    badgeText: abbrFromName(rank.location || rank.teamName),
    badgeUrl: rank.logoUrl || null
  };
  const ownerHtml = standingsOwnerHtml(teamKey, 'cfb');
  // Same two-tier record treatment as the Drafted view's row (see
  // .person-record-chip in css/style.css and renderCfbByDrafterRow
  // below) — the raw W-L record as the bold line, win% called out
  // underneath. The record is the standings' (findCfbRecord for a
  // drafted team, the FBS row by school otherwise), the same one Home,
  // the team page and the Drafted view show; the poll's own record stops
  // at the day the poll came out. The poll's is the fallback while
  // standings load.
  const live = teamKey
    ? findCfbRecord(meta)
    : (espnCfbRecordsCache.rows || []).find(row => normalizeSchoolName(row.location) === normalizeSchoolName(rank.location || ''));
  const parsedRecord = live && live.wins != null ? { wins: live.wins, losses: live.losses } : parseWinLossRecord(rank.record);
  const record = parsedRecord ? `${parsedRecord.wins}-${parsedRecord.losses}` : (rank.record || '');
  const pct = parsedRecord && (parsedRecord.wins + parsedRecord.losses) > 0
    ? parsedRecord.wins / (parsedRecord.wins + parsedRecord.losses)
    : null;
  const recordHtml = `<span class="person-record-primary">${record}</span>${pct !== null ? `<span class="person-record-secondary">${formatWinPct(pct)}</span>` : ''}`;

  return `
    <div class="standings-row ${teamKey ? 'clickable' : ''}" ${teamKey ? `onclick="openTeamPage('${teamKey}', 'standings', this)"` : ''}>
      <div class="standings-rank">${rank.rank}</div>
      ${teamBadgeHtml(meta)}
      <div class="team-main">
        <div class="team-name">${meta.name}</div>
        ${ownerHtml}
      </div>
      <div class="person-record-chip">${recordHtml}</div>
    </div>
  `;
}

// Toggle between the real national Top 25 and each drafter's combined
// record — same idea as eplStandingsMode in js/standings-epl.js.
// Defaults to "ranking" since that's the real external data, matching
// EPL's "table" default.
export let cfbStandingsMode = 'ranking';

export function setCfbStandingsMode(mode){
  cfbStandingsMode = mode;
  renderStandings();
}
window.setCfbStandingsMode = setCfbStandingsMode;

// The labels for the poll on show ({ label: 'AP Top 25' | 'CFP Top 25',
// short: 'AP poll' | 'CFP' }), AP until the CFP's has loaded.
export function cfbPollLabels(){
  return CFB_POLLS[espnCfbRankingsCache.poll] || CFB_POLLS.ap;
}

export function cfbStandingsToggleHtml(){
  const segments = [
    { key: 'ranking', label: cfbPollLabels().label },
    { key: 'byDrafter', label: 'Drafted' }
  ];
  return standingsToggleHtml(segments, cfbStandingsMode, 'setCfbStandingsMode', 'cfb');
}

// Combined win percentage across each drafter's 3 CFB teams — matches
// LEAGUE_SCORING.cfb.bonus ("Best combined win percentage") exactly, so
// whoever's #1 here is also who's currently on track for that bonus.
// Ties on percentage broken by total wins.
export function computeCfbDrafterCombined(){
  const league = leagueOf('cfb');
  // Excludes any favoriteOnly team (see its definition in js/data.js) —
  // a personal add-on outside the real draft must never move a
  // drafter's combined record/bonus standing, only their own board.
  const scoringTeams = league.teams.filter(teamKey => !TEAM_META[teamKey].favoriteOnly);
  const byDrafter = {};
  DRAFT_TEAMS.forEach(d => {
    byDrafter[d.id] = { id: d.id, name: d.name, wins: 0, losses: 0, found: 0, total: 0, teamNames: [] };
  });

  scoringTeams.forEach(teamKey => {
    const meta = TEAM_META[teamKey];
    byDrafter[meta.draftTeamId].total++;
    byDrafter[meta.draftTeamId].teamNames.push(meta.name);
  });

  scoringTeams.forEach(teamKey => {
    const meta = TEAM_META[teamKey];
    const rec = findCfbRecord(meta);
    if(!rec || rec.wins === null) return;
    const bucket = byDrafter[meta.draftTeamId];
    bucket.wins += rec.wins;
    bucket.losses += rec.losses;
    bucket.found++;
  });

  return Object.values(byDrafter)
    .map(b => Object.assign(b, { pct: (b.wins + b.losses) > 0 ? b.wins / (b.wins + b.losses) : null }))
    .sort((a, b) => {
      if(a.found === 0 && b.found === 0) return 0;
      if(a.found === 0) return 1;
      if(b.found === 0) return -1;
      if(b.pct !== a.pct) return b.pct - a.pct;
      return b.wins - a.wins;
    });
}

export function renderCfbByDrafterRow(row, rank){
  const teamsLabel = row.teamNames.join(' · ');
  let note = '';
  if(row.found === 0) note = 'No data yet';
  else if(row.found < row.total) note = `${row.found} of ${row.total} teams reporting`;

  // Two-tier: the raw W-L record as the bold line, win% called out
  // underneath — see .person-record-chip in css/style.css.
  const recordHtml = row.found > 0
    ? `<span class="person-record-primary">${row.wins}-${row.losses}</span>${row.pct !== null ? `<span class="person-record-secondary">${formatWinPct(row.pct)}</span>` : ''}`
    : `<span class="person-record-primary">&mdash;</span>`;

  return `
    <div class="standings-row">
      <div class="standings-rank">${row.found > 0 ? rank : '—'}</div>
      <div class="team-main">
        <div class="team-name">${row.name}</div>
        <div class="team-sub">${teamsLabel}${note ? ' &middot; ' + note : ''}</div>
      </div>
      <div class="person-record-chip">${recordHtml}</div>
    </div>
  `;
}
