/* Since last time (docs/delight-plan.md, Phase 4): when you come back after
   8 hours or more, one sheet with what happened while you were away. A
   summary card first (your rank, points, newly locked points and your
   teams' record), then up to three one-line highlights: points locking or
   a clinch, postseason games and upsets, a series against one drafter
   ("Drew beat you 5–1"), single games. Got it closes it, and that's it:
   no stack to swipe through and no pill left behind. People check in
   every few days, so it's a short catch-up, shown once per return.

   The pure half (which cards, in what order, what they say) is
   js/since-math.js. Here: gathering the inputs and drawing.

   - Games come from each of your teams' ESPN schedules (one fetch per
     team, however long you were away), for leagues that are scoring now
     (not MLB/WNBA's prior season, scores-only leagues or preseason).
   - The summary and the locks compare today against the last visit
     (`bx-last-seen`: { at, ranks, totals, lockedTotals, locked }), written
     whenever the app is put away. Not the Activity feed: it keeps only the
     group's last 150 events, which a few days can roll past. The feed
     still supplies clinches and a lock's exact points while it has them.

   Never before a group's first draft, while the draft card leads Home, or
   while a draft is live, and never over another open sheet. It waits up
   to RANK_WAIT_MS for the ranks (a rank move is the headline); past that
   it goes up without them. */

import { DRAFT_TEAMS, TEAM_META, LEAGUES, LEAGUE_SCORING, PRIOR_SEASON_DISPLAY_LEAGUES, PRE_DRAFT, isScoresOnly } from './data.js';
import { currentProfileId } from './identity.js';
import { activityEventsSince, buildPointsSnapshot, latestPointsSnapshot, loadActivity, leagueTileHtml } from './activity.js';
import { obLeagueFullName } from './overall.js';
import { FLAT_SCHEDULE_LEAGUES } from './live-data.js';
import { fetchEspnTeamSchedule } from './espn.js';
import { getLockedRuleTeams, isLeagueLocked, leagueLocksSettled } from './season-lock.js';
import { leagueSeasonUnderway } from './league-facts.js';
import { isDraftLiveNow } from './draft-live.js';
import { isDraftUpcoming, isDraftPollOpen } from './draft-schedule.js';
import { ACTIVE_SEASON } from './season.js';
import { lockBodyScroll, openSheetOverlay, isSheetOpen, NEUTRAL_BADGE_STYLE, escapeHtml } from './utils.js';
import { once } from './motion-fx.js';
import {
  updateCardHtml, updateStatsHtml, rankBadgeHtml, tagHtml, activityRowHtml, buttonHtml,
  teamBadgeHtml as uiTeamBadgeHtml, sheetHtml
} from './ui.js';
import { isAwayLongEnough, awayLabel, buildCards } from './since-math.js';

const KEY = 'bx-last-seen';
const TITLE = 'Since last time';
// A game that started this long before the visit could have ended after it.
const GAME_LEAD_MS = 3 * 60 * 60 * 1000;
const SPLASH_WAIT_MS = 4000;
// Ranks wait on every scoring input; past this the summary goes without them.
const RANK_WAIT_MS = 8000;

let checked = false;     // the check has run, so visits may be saved

function loadVisit(){
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    if(v && typeof v.at === 'number') return v;
  } catch (e){}
  return null;
}

// The visit baseline: now, with the newest trustworthy points (or the
// last saved ones while none have loaded this visit).
function saveVisit(){
  if(!checked || !currentProfileId) return;
  const prev = loadVisit() || {};
  const snap = latestPointsSnapshot();
  const pick = k => (snap && snap[k]) || prev[k] || null;
  const visit = { at: Date.now(), ranks: pick('ranks'), totals: pick('totals'), lockedTotals: pick('lockedTotals'), locked: pick('locked') };
  try { localStorage.setItem(KEY, JSON.stringify(visit)); } catch (e){}
}

// ---- Inputs ----

const leagueOf = key => LEAGUES.find(l => l.key === key);
const leagueLabel = key => (leagueOf(key) || { label: key.toUpperCase() }).label;
const drafterName = id => (DRAFT_TEAMS.find(d => d.id === id) || { name: id }).name;
const drafted = k => TEAM_META[k] && !TEAM_META[k].favoriteOnly && TEAM_META[k].draftTeamId;

// Clubs and colleges go by their name; pro teams by nickname ("the Knicks").
function opponentNames(league, e){
  if(league === 'cfb' || league === 'mcbb'){ const n = e.opponentLocation || e.opponentName; return { short: n, name: n }; }
  if(league === 'epl') return { short: e.opponentName, name: e.opponentName };
  const nick = e.opponentNickname || e.opponentName;
  return { short: nick, name: e.opponentNickname ? `the ${nick}` : nick };
}

function scoringLeague(league){
  return !!FLAT_SCHEDULE_LEAGUES[league] && !PRIOR_SEASON_DISPLAY_LEAGUES.includes(league)
    && !isScoresOnly(league) && leagueSeasonUnderway(league) !== false;
}

// Your games that started after `from`, from each team's ESPN schedule.
async function myGames(me, from){
  const leagues = [...new Set(Object.keys(TEAM_META).filter(k => drafted(k) === me).map(k => TEAM_META[k].leagueKey))].filter(scoringLeague);
  const lists = await Promise.all(leagues.map(async league => {
    const cfg = FLAT_SCHEDULE_LEAGUES[league];
    await cfg.ensureStandings();
    // Every drafted team in the league by ESPN id, to name the drafter you played.
    const byId = {}, mine = [];
    (leagueOf(league) || { teams: [] }).teams.filter(drafted).forEach(k => {
      const row = cfg.findRow(TEAM_META[k]);
      if(!row) return;
      byId[String(row.id)] = k;
      if(drafted(k) === me) mine.push({ teamKey: k, espnId: row.id });
    });
    const scheds = await Promise.all(mine.map(t => fetchEspnTeamSchedule(cfg.sportPath, t.espnId).catch(() => null)));
    const out = [];
    scheds.forEach((sched, i) => (sched ? sched.recent : []).forEach(e => {
      const at = new Date(e.date).getTime();
      if(!(at > from) || e.seasonType === 1 || e.ownScore === null || e.oppScore === null || isNaN(e.ownScore)) return;
      const teamKey = mine[i].teamKey;
      const oppKey = byId[String(e.opponentId)];
      const oppDrafter = oppKey && drafted(oppKey) !== me ? drafted(oppKey) : null;
      const names = opponentNames(league, e);
      out.push({
        id: e.id, teamKey, league, leagueLabel: leagueLabel(league), teamName: TEAM_META[teamKey].name,
        own: e.ownScore, opp: e.oppScore, oppName: names.name, oppShort: oppKey ? TEAM_META[oppKey].name : names.short,
        oppDrafter, oppDrafterName: oppDrafter ? drafterName(oppDrafter) : '',
        isHome: e.isHome, detail: e.statusDetail, at, postseason: e.seasonType === 3,
        ownRank: e.ownRank || null, oppRank: e.oppRank || null
      });
    }));
    return out;
  }));
  // Two of your own teams playing each other show once.
  const seen = new Set();
  return lists.flat().filter(g => !seen.has(g.id) && seen.add(g.id));
}

// Your biggest placement a lock froze, for its card's title.
function lockBest(me, league){
  const scoring = LEAGUE_SCORING[league];
  if(!scoring) return null;
  const best = scoring.rules.filter(r => r.rankAuto && r.pts > 0)
    .map(r => ({ r, t: getLockedRuleTeams(league, r.label).find(t => drafted(t) === me) }))
    .filter(x => x.t)
    .sort((a, b) => b.r.pts - a.r.pts)[0];
  return best ? { teamKey: best.t, teamName: TEAM_META[best.t].name, label: best.r.label } : null;
}

// Leagues that locked since the visit with a team of yours in them: the
// visit's lock state against today's, plus the feed's lock events (which
// carry the exact points) while it still has them.
function locksSince(prev, me, events){
  const owns = league => Object.keys(TEAM_META).some(k => drafted(k) === me && TEAM_META[k].leagueKey === league);
  const found = {};
  events.filter(e => e.type === 'lock' && e.myPts > 0).forEach(e => { found[e.league] = { pts: e.myPts, at: e.ts }; });
  if(prev.locked && leagueLocksSettled()){
    LEAGUES.forEach(l => {
      if(prev.locked[l.key] === false && isLeagueLocked(l.key) && owns(l.key) && !found[l.key]) found[l.key] = { pts: null, at: Date.now() };
    });
  }
  return Object.keys(found).map(league => ({
    league, leagueLabel: leagueLabel(league), leagueName: obLeagueFullName(league),
    pts: found[league].pts, at: found[league].at, best: lockBest(me, league)
  }));
}

// Your cards. Ranks get RANK_WAIT_MS to settle; past that the summary
// goes without them.
async function gather(prev, me){
  const snapP = buildPointsSnapshot().catch(() => null);
  const [snap, games] = await Promise.all([
    Promise.race([snapP, new Promise(r => setTimeout(r, RANK_WAIT_MS, null))]),
    myGames(me, prev.at - GAME_LEAD_MS).catch(() => []),
    loadActivity().catch(() => null)
  ]);
  const events = activityEventsSince(prev.at, me).map(e => ({ ...e, leagueLabel: e.league ? leagueLabel(e.league) : '' }));
  const clinches = events.filter(e => e.type === 'rule' && e.myPts > 0 && (e.clinch || /clinch a playoff spot$/.test(e.title)));
  const locks = locksSince(prev, me, events);
  const rows = snap && snap.ranks && snap.totals
    ? DRAFT_TEAMS.filter(d => snap.ranks[d.id]).map(d => ({
      id: d.id, name: d.name, rank: snap.ranks[d.id], total: snap.totals[d.id],
      locked: snap.lockedTotals ? snap.lockedTotals[d.id] : 0
    }))
    : null;
  return buildCards({
    games, clinches, locks, drafterName,
    summary: { me, prev, rows, at: Date.now() }
  });
}

// ---- Rendering ----

function initials(name){
  return String(name || '?').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
}

// The summary card: your rank as its badge (before ranks load, your initials).
function summaryHtml(card){
  const badgeHtml = card.rank ? rankBadgeHtml({ n: card.rank }) : uiTeamBadgeHtml({ text: initials(drafterName(currentProfileId)), style: NEUTRAL_BADGE_STYLE });
  const statsHtml = card.stats && card.stats.length ? updateStatsHtml({ stats: card.stats }) : '';
  return updateCardHtml({ color: 'var(--accent)', badgeHtml, title: card.title, body: card.body, corner: card.corner || '', statsHtml });
}

// A highlight: one compact row, its league's tile (a series against one
// drafter can span leagues, so it shows their initials), the title and
// one line.
function highlightHtml(card){
  const league = card.league || (card.teamKey && TEAM_META[card.teamKey] && TEAM_META[card.teamKey].leagueKey);
  const tileHtml = card.kind === 'series'
    ? `<span class="act-tile person">${escapeHtml(initials(drafterName(card.drafterId)))}</span>`
    : league ? leagueTileHtml(league) : '<span class="act-tile person"></span>';
  return activityRowHtml({
    compact: true,
    tileHtml,
    title: card.title,
    bodyHtml: card.body ? `<span class="act-sub">${escapeHtml(card.body)}</span>` : '',
    rightHtml: card.locked ? tagHtml({ label: 'Locked', variant: 'locked' }) : ''
  });
}

// Draft first, always: the draft card leads Home, or the room is live.
function draftLeads(){
  return !!ACTIVE_SEASON.preDraft || isDraftUpcoming() || isDraftPollOpen() || isDraftLiveNow();
}

function openSheet(cards, awayMs){
  const overlay = document.getElementById('modal-overlay');
  const content = document.getElementById('modal-content');
  if(!overlay || !content || isSheetOpen(overlay)) return;
  const [head, ...rest] = cards;
  const highlights = rest.length ? `<div class="ob-card act-group">${rest.map(highlightHtml).join('')}</div>` : '';
  content.innerHTML = sheetHtml({
    title: TITLE,
    sub: `Away ${awayLabel(awayMs)}`,
    onclose: 'closeModalSheet()',
    bodyCls: 'since-sheet',
    html: summaryHtml(head) + highlights + buttonHtml({ label: 'Got it', onclick: 'closeModalSheet()' })
  });
  openSheetOverlay(overlay);
  lockBodyScroll();
}

// ---- Boot ----

function splashGone(){
  if(!document.getElementById('launch-splash')) return Promise.resolve();
  return new Promise(resolve => {
    window.addEventListener('bx-splash-done', resolve, { once: true });
    setTimeout(resolve, SPLASH_WAIT_MS);
  });
}

async function check(){
  const prev = loadVisit();
  const me = currentProfileId;
  // No baseline yet (this device's first visit), or back too soon.
  if(!me || PRE_DRAFT || !prev || !isAwayLongEnough(prev.at, Date.now())) return;

  const [{ cards }] = await Promise.all([gather(prev, me), splashGone()]);
  if(!cards.length || draftLeads()) return;
  const overlay = document.getElementById('modal-overlay');
  if(isSheetOpen(overlay) || !once(`since:${prev.at}`)) return;
  openSheet(cards, Date.now() - prev.at);
}

export function startSince(){
  check().catch(e => console.warn('[Since] check failed', e)).finally(() => {
    checked = true;
    saveVisit();
  });
  document.addEventListener('visibilitychange', () => {
    if(document.visibilityState === 'hidden') saveVisit();
  });
}
