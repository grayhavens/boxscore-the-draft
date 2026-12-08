/* ============================================================
   Postseason ladder (Standings → NFL / College FB / College BB / MLB /
   WNBA / NBA / NHL → Postseason), and the team page's Postseason section. Design: the
   "Postseason standings" handoff (Regular | Postseason toggle + Ladder,
   direction 4a/4b), and its NCAA Tournament addendum (option 3a).

   Once a league's playoff field is set, its Standings card gets a
   Regular | Postseason toggle. Regular is the card exactly as it was.
   Postseason is a ladder: every playoff team climbing from the first round
   to Champion, eliminated teams left grayed on the rung where they lost,
   with a scrubber to replay the rounds, a champion moment, and a table of
   each drafter's teams still alive (gold = locked, blue = still in play).
   Tapping a chip opens that team's page, whose Postseason section shows
   what was known at the ladder's stage.

   The bracket is ESPN's (fetchEspnPostseason in js/espn.js), turned into
   each stage's view by the pure js/postseason-math.js. It's only fetched
   while that league's postseason can be on (football December through
   February, the NCAA Tournament March and April, MLB late September
   through November, the NBA and NHL mid-April through June); local dev
   and Pages previews can replay any winter with ?psyear=2025 (the 2025
   MLB postseason, NFL playoffs and CFP, the NCAA Tournament of March
   2026 and the 2026 NBA and NHL playoffs).

   College Basketball differs in a few ways. Its ladder shows only drafted
   teams (68 chips would bury them), on a rung per round, the first rung
   ("Tournament") holding the First Four too and growing rows to fit.
   And its rules also score the drafted teams that missed the field
   (postseasonRuleTeams).

   MLB's and the WNBA's postseasons can be ones that don't count: while the
   league is still showing the season before the draft class's
   (PRIOR_SEASON_DISPLAY_LEAGUES in js/data.js), its ladder, Home card and team pages show the real
   postseason with who drafted each team, but no points anywhere, and say
   so (postseasonScores). Its scoring rules never read it.

   A rung's points show in gold once a team has reached it (in every
   league): they're locked for that team. Only reached rungs are on the
   ladder (topRung), so that's every rung showing.

   At wide widths a league picked on its own gets a bigger ladder
   (ladderWide, DIMS.wide): rung labels on the left, larger chips, each
   game's two chips pulled together on a shared backing, and the drafted
   table beside it instead of under it (postseasonBlockHtml in
   js/board.js). The All overview's narrow cards keep the phone's.

   The ladder is updated in place (paint) while you scrub, so chips move
   with CSS transitions; a full Standings render rebuilds it settled, and
   keepPostseason/restorePostseason carry the live node across one when
   the bracket hasn't changed.
   ============================================================ */
import { TEAM_META, DRAFT_TEAMS, LEAGUES, LEAGUE_SCORING, PRE_DRAFT, PRIOR_SEASON_DISPLAY_LEAGUES, leagueOf } from './data.js';
import { teamBadgeHtml, segmentedControlHtml, findCfbTeamKeyByLocation, NEUTRAL_BADGE_STYLE, EASE_SPRING } from './utils.js';
import { teamBadgeHtml as uiBadgeHtml, tagHtml } from './ui.js';
import { escapeHtml } from './escape.js';
import { fetchEspnPostseason } from './espn.js';
import { findNflTeamKeyByEspnAbbr } from './standings-nfl.js';
import { findCbbTeamKeyByEspnId } from './standings-cbb.js';
import { findFlatTeamKey } from './standings-flat.js';
import { renderStandings, standingsDataChanged } from './board.js';
import { currentProfileId } from './identity.js';
import { canAnimateLive } from './motion.js';
import { fxOn, once, play, pop, later } from './motion-fx.js';
import { allowsGroupOverride } from './groups.js';
import { isWide } from './wide-query.js';
import { isLeagueLocked } from './season-lock.js';
import {
  POSTSEASON_LEAGUES, buildBracket, snapshot, latestStage, ladderLayout, ladderGeometry, topRung, matchups, seriesLine, seriesResultLine, ladderGhosts, finalRound, isMissRule,
  postseasonStarted, currentRoundName, titleGameDate
} from './postseason-math.js';

// The ladder's sizes. Phone: 84px rungs (a rung of two or more rows grows
// to fit them, 8px above and below: ladderGeometry), 40px chips with 26px
// badges, six to a row, evenly spread; the champion's chip as the crown card's logo,
// its badge doubled (52px), centered 42px in from the rung's left and top.
// Wide (a league picked on its own at 900px and up, ladderWide): taller
// rungs, 52px chips with 36px badges, eight to a row, each game's two chips
// side by side on a shared backing (pairGap; 64px tall, so rows are 70px
// apart and two of them never overlap), and the crown's badge 58px,
// centered 54px in. `badgeMid`: the badge's center, px from the chip's top
// (the "v" / series tally sits level with it).
const DIMS = {
  phone: { rungH: 84, rowH: 40, oneRowY: 26, perRow: 6, pairGap: null, chipW: 40, badgeMid: 13, crown: { x: 22, y: 29 }, crownScale: 2 },
  wide: { rungH: 108, rowH: 70, oneRowY: 28, perRow: 8, pairGap: 36, chipW: 52, badgeMid: 18, crown: { x: 28, y: 36 }, crownScale: 1.6 }
};
const dimsOf = wide => wide ? DIMS.wide : DIMS.phone;
const REPLAY_STEP_MS = 1700;
const COUNT_DELAY_MS = 900, COUNT_MS = 900;

// ---- Which season, and when to look ----

// Local dev and Pages previews only (allowsGroupOverride): ?psyear=2025
// replays that season's postseason, and ?psreveal=1 replays the playoffs
// reveal on every load and every visit to the league's tab (on last
// season's postseason unless ?psyear says otherwise).
// Both stick on this device once set (a plain reload drops the query, and
// the preview pane reloads to its bare address); ?psreveal=0 / ?psyear=0
// turns one off again. Golf's major replay (js/golf-view.js) uses it too.
export function previewParam(name){
  try {
    if(!allowsGroupOverride(window.location.hostname)) return null;
    const key = `bxPreview:${name}`;
    const fromUrl = new URLSearchParams(window.location.search).get(name);
    if(fromUrl === '0' || fromUrl === ''){ localStorage.removeItem(key); return null; }
    if(fromUrl){ localStorage.setItem(key, fromUrl); return fromUrl; }
    return localStorage.getItem(key);
  } catch (e){ return null; }
}
const REVEAL_REPLAY = previewParam('psreveal') === '1';

// ESPN names a football season by the year it starts and a college
// basketball, NBA or NHL season by the spring it ends in.
const springSeason = key => key === 'mcbb' || key === 'nba' || key === 'nhl';

// ?psyear names a winter by the year it starts: ?psyear=2025 is the 2025
// NFL playoffs and CFP, the March 2026 NCAA Tournament (ESPN's 2026) and
// the spring 2026 NBA and NHL playoffs, so one replay shows them all. ?psreveal=1 without a ?psyear: last
// winter's.
function previewYear(key){
  let y = Number(previewParam('psyear'));
  if(!(y > 2000)){
    if(!REVEAL_REPLAY) return null;
    y = new Date().getFullYear() - 1;
  }
  return springSeason(key) ? y + 1 : y;
}

// ESPN's season year. Football's playoffs finish in the next calendar
// year, so January and February still belong to last year's season; a
// college basketball season belongs to the spring it ends in, so from
// August on it's next year's.
export function postseasonYear(key){
  const now = new Date();
  const y = now.getFullYear();
  return previewYear(key) ?? (springSeason(key) ? (now.getMonth() >= 7 ? y + 1 : y) : (now.getMonth() < 7 ? y - 1 : y));
}

// Football: December (the CFP field is set early in the month) through
// February (the Super Bowl). The NCAA Tournament: March (Selection
// Sunday) and April (the title game). MLB: from September 25 (the field
// is set in the season's last days) through November (the World Series
// ends by early November). The WNBA: from September 10 through October
// (the Finals end by mid-October). The NBA and NHL: from April 10 (the
// NBA's Play-In starts mid-April) through June. Outside them
// there's no postseason to fetch.
function inWindow(key){
  if(previewYear(key) !== null) return true;
  const now = new Date(), m = now.getMonth();
  if(key === 'mlb') return m === 9 || m === 10 || (m === 8 && now.getDate() >= 25);
  if(key === 'wnba') return m === 9 || (m === 8 && now.getDate() >= 10);
  if(key === 'nba' || key === 'nhl') return m === 4 || m === 5 || (m === 3 && now.getDate() >= 10);
  return (springSeason(key) ? [2, 3] : [11, 0, 1]).includes(m);
}

// Does this postseason count for points? Not while the league is still
// showing the season before the draft class's (MLB's '26 postseason for
// the '27 class): the ladder and team pages then show no points at all.
export function postseasonScores(key){
  return !PRIOR_SEASON_DISPLAY_LEAGUES.includes(key);
}

// The year the reveal, Home card and labels name the postseason with: the
// class's season when it counts (seasonLabelYear), else ESPN's own.
function shownYear(key){
  return postseasonScores(key) ? seasonLabelYear(key) : postseasonYear(key);
}

// ---- Data ----

const STORE_KEY = 'bxPostseason';
const caches = {};

// One cache per league and season: the current one for the ladder, and
// for an older class its own (postseasonRuleTeams).
function cacheFor(key, year = postseasonYear(key)){
  const id = `${key}:${year}`;
  if(caches[id]) return caches[id];
  const c = { year, data: null, bracket: null, fetchedAt: 0, failedAt: 0, loading: false };
  try {
    const saved = JSON.parse(localStorage.getItem(`${STORE_KEY}:${key}:${year}`));
    if(saved && saved.data){
      c.data = saved.data;
      // Saved before the league logo was part of it, or (the NBA) before
      // the Play-In was: fetch again.
      const noPlayIn = key === 'nba' && saved.data.events.length && !saved.data.events.some(e => /play-in/i.test(e.headline || ''));
      c.fetchedAt = 'logo' in saved.data && !noPlayIn ? saved.fetchedAt || 0 : 0;
      c.bracket = buildBracket(key, saved.data.events, saved.data.seeds);
    }
  } catch (e){}
  caches[id] = c;
  return c;
}

// Quicker while games are on; slow once it's over or before the field is
// set. A past season's (an older class's) is settled: a week.
const PAST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function ttlMs(c, key){
  const b = c.bracket;
  if(b && c.year < postseasonYear(key)) return PAST_TTL_MS;
  if(!b) return 60 * 60 * 1000;
  if(latestStage(b) === finalRound(b.league)) return 6 * 60 * 60 * 1000;
  return b.games.some(g => g.live) ? 2 * 60 * 1000 : 10 * 60 * 1000;
}

const listeners = [];
export function onPostseasonData(fn){ listeners.push(fn); }

// `year`: a past season to load for scoring (an older class's); the
// current one otherwise. Resolves once the fetch it started settles.
export function ensurePostseason(key, scoring = false, year = postseasonYear(key)){
  if(!POSTSEASON_LEAGUES[key] || !(inWindow(key) || scoring)) return Promise.resolve();
  const c = cacheFor(key, year);
  const now = Date.now();
  if(c.loading) return c.loading;
  if(now - c.fetchedAt < ttlMs(c, key) || now - c.failedAt < 5 * 60 * 1000) return Promise.resolve();
  c.loading = fetchEspnPostseason(key, c.year).then(data => {
    c.loading = false;
    if(!data){ c.failedAt = Date.now(); return; }
    c.data = data;
    c.bracket = buildBracket(key, data.events, data.seeds);
    c.fetchedAt = Date.now();
    try { localStorage.setItem(`${STORE_KEY}:${key}:${c.year}`, JSON.stringify({ data, fetchedAt: c.fetchedAt })); } catch (e){}
    standingsDataChanged();
    listeners.forEach(fn => fn(key));
  }, () => { c.loading = false; c.failedAt = Date.now(); });
  return c.loading;
}

// Loads every postseason this class scores from (its own season's, for
// an older class a past one), resolving once each fetch settles. The
// background copy of an older season (js/season-background.js) waits on
// it so its totals don't miss playoff points still loading.
export function loadScoringPostseasons(){
  return Promise.allSettled(Object.keys(POSTSEASON_LEAGUES)
    .filter(key => LEAGUE_SCORING[key] && !PRE_DRAFT && postseasonScores(key) && seasonLabelYear(key) <= postseasonYear(key))
    .map(key => ensurePostseason(key, true, seasonLabelYear(key))));
}

// Whether this class's postseason in a league is being played right now
// (its window is open and the final isn't done), so the league still
// has points to come after its regular season locked. The overlap card
// and checklist (js/season-background.js) list it as still playing.
export function postseasonStillPlaying(key){
  if(!POSTSEASON_LEAGUES[key] || PRE_DRAFT || !postseasonScores(key)) return false;
  const year = seasonLabelYear(key);
  if(year !== postseasonYear(key) || !inWindow(key)) return false;
  const bracket = cacheFor(key, year).bracket;
  return !(bracket && latestStage(bracket) === finalRound(key));
}

// The year the reveal and Home card label the playoffs with: the draft
// class's own season for the league (its card's "'26 Season" → 2026), not
// ESPN's, so it always matches the label on the Standings card. A season
// across two years ("'26/'27") is named, like ESPN does, by the spring
// it ends in.
export function seasonLabelYear(key){
  const years = (leagueOf(key).season || '').match(/'(\d{2})/g) || [];
  const last = years[springSeason(key) ? years.length - 1 : 0];
  return last ? 2000 + Number(last.slice(1)) : postseasonYear(key);
}

// The league's logo for the playoffs reveal, each part as { light, dark }:
// { emblem, wordmark? }. The NFL's, NBA's and NHL's come from ESPN; ESPN has no CFP
// logo, so the College Football Playoff's emblem and wordmark are ours
// (icons/cfp-*.png, cut from the CFP's light and dark artwork).
const CFP_LOGO = {
  emblem: { light: 'icons/cfp-emblem-light.png', dark: 'icons/cfp-emblem-dark.png' },
  wordmark: { light: 'icons/cfp-wordmark-light.png', dark: 'icons/cfp-wordmark-dark.png' }
};
// March Madness is one wide lockup (the NCAA disc, the words and the
// brackets) that reads on both themes: no separate word, no second file.
const NCAA_LOGO = {
  emblem: { light: 'icons/march-madness.png', dark: 'icons/march-madness.png' },
  lockup: true
};
// MLB's postseason lockup (the logo, "Postseason" and the year) is drawn
// for one year, so it's keyed by ESPN's season: a year without one has no
// logo (the title is the words alone). The dark file is the light-on-navy
// artwork with the navy taken out.
const MLB_LOGOS = {
  2026: { emblem: { light: 'icons/mlb-postseason-light.png', dark: 'icons/mlb-postseason-dark.png' }, lockup: true }
};
// The WNBA Playoffs lockup (the logo and the words, no year) is one
// artwork for every year: the league's own on-dark file (white words), and
// ours for light with the white turned black (the orange stays).
const WNBA_LOGO = {
  emblem: { light: 'icons/wnba-playoffs-light.svg', dark: 'icons/wnba-playoffs-dark.svg' },
  lockup: true
};
const LOGO_TITLE = { nfl: 'NFL Playoffs', cfb: 'College Football Playoff', mcbb: 'NCAA Tournament', mlb: 'MLB Postseason', wnba: 'WNBA Playoffs', nba: 'NBA Playoffs', nhl: 'Stanley Cup Playoffs' };
export const postseasonTitle = key => LOGO_TITLE[key] || 'Playoffs';
// One logo part, both themes (CSS shows the one that matches).
export function logoImgsHtml(part){
  return `<img class="ps-logo-dark" src="${escapeHtml(part.dark)}" alt="" draggable="false"><img class="ps-logo-light" src="${escapeHtml(part.light)}" alt="" draggable="false">`;
}

// The ladder's title: the league logo with "Playoffs" (the CFP's own
// wordmark), the stage under it. Just the stage without a logo.
function ladderTitleHtml(key, S){
  const logo = postseasonLogo(key);
  const stage = `<div class="ps-stage">${escapeHtml(S.stageLabel)}</div>`;
  if(!logo) return stage;
  return `
    <div class="ps-brand">
      <div class="ps-brand-row" aria-label="${postseasonTitle(key)}">
        <span class="ps-brand-logo${logo.lockup ? ' lockup' : ''}">${logoImgsHtml(logo.emblem)}</span>
        ${logo.lockup ? '' : `<span class="ps-brand-word${logo.wordmark ? ' mark' : ''}">${logo.wordmark ? logoImgsHtml(logo.wordmark) : S.L.word || 'Playoffs'}</span>`}
      </div>
      ${stage}
    </div>`;
}

export function postseasonLogo(key){
  if(!bracketFor(key)) return null;
  if(key === 'cfb') return CFP_LOGO;
  if(key === 'mcbb') return NCAA_LOGO;
  if(key === 'mlb') return MLB_LOGOS[postseasonYear(key)] || null;
  if(key === 'wnba') return WNBA_LOGO;
  const logo = cacheFor(key).data && cacheFor(key).data.logo;
  return logo ? { emblem: logo } : null;
}

export function bracketFor(key){
  if(!POSTSEASON_LEAGUES[key] || !inWindow(key)) return null;
  return cacheFor(key).bracket;
}

// Scoring's own read of the bracket (getLeagueRuleTeams in js/league-facts.js):
// the teams that have earned one of the league's postseason rules, so those
// points need no commissioner mark. Reaching a round or winning the title can't
// be undone, so these are Locked the moment ESPN has the game final. Unlike
// the ladder it isn't limited to December through February: once the league's
// regular season is locked it keeps fetching (the saved copy then serves
// every visit), so a March total doesn't drop the Super Bowl. null = this rule
// isn't one ESPN can answer (or no data yet): the caller uses the marks alone.
// Only the class whose season is the one ESPN is serving.
// The NCAA's miss rule ("Don't make NCAA tournament") is every drafted
// team of the league that isn't in the field, from the moment it's set.
export function postseasonRuleTeams(key, rule){
  if(!POSTSEASON_LEAGUES[key] || PRE_DRAFT || !postseasonScores(key)) return null;
  // The class's own postseason: the current one, or for an older class
  // a past one, loaded by year. One that hasn't come yet counts nothing.
  const year = seasonLabelYear(key);
  const current = postseasonYear(key);
  if(year > current) return null;
  if(year < current || isLeagueLocked(key)) ensurePostseason(key, true, year);
  const bracket = cacheFor(key, year).bracket;
  if(!bracket) return null;
  const s = snapshot(bracket, latestStage(bracket), { rules: LEAGUE_SCORING[key].rules, ownerOf: ownerOf(key) });
  if(isMissRule(key, rule)){
    const inField = new Set(s.teams.map(t => t.teamKey).filter(Boolean));
    return leagueOf(key).teams.filter(k => TEAM_META[k] && TEAM_META[k].draftTeamId && !TEAM_META[k].favoriteOnly && !inField.has(k));
  }
  if(!s.milestones.some(m => m.label === rule.label)) return null;
  return s.teams.filter(t => t.teamKey && t.milestones.find(m => m.label === rule.label).got).map(t => t.teamKey);
}

// The pro leagues whose drafted teams are found by nickname (exact, so
// "Nets" never matches "Hornets").
const FLAT_LEAGUES = ['mlb', 'wnba', 'nba', 'nhl'];
function ownerOf(key){
  return t => {
    const teamKey = key === 'nfl' ? findNflTeamKeyByEspnAbbr(t.abbr) : key === 'mcbb' ? findCbbTeamKeyByEspnId(t.id)
      : FLAT_LEAGUES.includes(key) ? findFlatTeamKey(key, t.name) : findCfbTeamKeyByLocation(t.location);
    const meta = teamKey && TEAM_META[teamKey];
    if(!meta) return null;
    return { teamKey, owner: PRE_DRAFT || meta.favoriteOnly ? null : meta.draftTeamId };
  };
}

// A postseason that doesn't count (postseasonScores) is read with no
// rules: no milestones, nothing locked or in play.
export function snap(key, stage){
  const scoring = LEAGUE_SCORING[key];
  return snapshot(bracketFor(key), stage, {
    rules: scoring && postseasonScores(key) ? scoring.rules : [],
    ownerOf: ownerOf(key),
    drafters: DRAFT_TEAMS.map(d => ({ id: d.id, name: d.name })),
    me: currentProfileId
  });
}

// The teams with a chip on the ladder (and in the reveal): every team in
// the field, but for the NCAA's 68 only the drafted ones (before the first
// draft, the ones in this class's pool).
export function ladderTeams(key, S){
  if(key !== 'mcbb') return S.teams;
  return S.teams.filter(t => t.owner || (PRE_DRAFT && t.teamKey && !TEAM_META[t.teamKey].favoriteOnly));
}

// ---- Per-league view state ----

// phase: null until picked (then it follows the default rule below).
// stage: null follows the latest completed round.
// spot: the spotlighted drafter.
const ui = {};
const uiFor = key => ui[key] || (ui[key] = { phase: null, stage: null, spot: null });

function stageOf(key){
  const latest = latestStage(bracketFor(key));
  const s = uiFor(key).stage;
  return s === null || s > latest ? latest : s;
}

// Has this device seen the league's playoffs reveal (js/postseason-reveal.js)
// for this season? Until it has, the card stays the plain regular one.
// With ?psreveal=1 it's remembered only until the league's tab is left
// (replayReveals) or the page reloads, and never stored.
const revealKey = key => `bxPsReveal:${key}:${postseasonYear(key)}`;
const replaySeen = new Set();
export function revealSeen(key){
  if(REVEAL_REPLAY) return replaySeen.has(key);
  try { return localStorage.getItem(revealKey(key)) === '1'; } catch (e){ return true; }
}
export function markRevealSeen(key){
  if(REVEAL_REPLAY){ replaySeen.add(key); return; }
  try { localStorage.setItem(revealKey(key), '1'); } catch (e){}
}
export function replayReveals(){
  if(REVEAL_REPLAY) replaySeen.clear();
}

// The guide's Replay rows (js/guide.js, on window to keep the guide out of
// this module's import graph): this class's leagues whose reveal has played
// on this device this season, and playing one again, which forgets it was
// seen and opens the league as the Home card does.
window.playoffRevealsSeen = () => REVEAL_REPLAY ? [] : LEAGUES.map(l => l.key).filter(key => bracketFor(key) && revealSeen(key));
window.replayPlayoffsReveal = key => {
  try { localStorage.removeItem(revealKey(key)); } catch (e){}
  window.openPlayoffs(key);
};

// The playoff field is set (ESPN has a bracket): the card header makes
// room for the toggle.
export function postseasonFieldSet(key){
  return !!bracketFor(key);
}

// 'reg' | 'post', or null when there's no toggle: no field yet, or (on
// the league's own Standings tab) the reveal hasn't introduced it yet, so
// it can play there. On the All tab (`inAll`) there's no reveal: the card
// has its toggle from the moment the field is set. Either way the card
// opens on Postseason.
export function postseasonPhase(key, inAll = false){
  if(!bracketFor(key) || !(inAll || revealSeen(key))) return null;
  return uiFor(key).phase || 'post';
}

// The Home banner's tap (openPlayoffs in js/board.js): straight to the
// ladder at its latest round, whatever the card was last left on. The
// first time, the reveal plays there instead and ends on it.
export function openPostseason(key){
  stopReplay();
  cancelCount();
  const u = uiFor(key);
  u.phase = 'post';
  u.stage = null;
  u.spot = null;
}

// The ladder at the field set (where the reveal's badges land).
export function showFieldSet(key){
  uiFor(key).stage = latestStage(bracketFor(key)) === 0 ? null : 0;
}

// The ladder at its latest round (a reveal cut short ends here).
export function showLatest(key){
  uiFor(key).stage = null;
}

// The reveal takes a toggle tap mid-flight (it ends there and applies it).
let phaseTap = null;
export function onPostseasonPhaseTap(fn){ phaseTap = fn; }

function setPhase(key, phase){
  if(phaseTap && phaseTap(key, phase)) return;
  stopReplay();
  cancelCount();
  uiFor(key).phase = phase;
  renderStandings();
}
window.psPhase_nfl = v => setPhase('nfl', v);
window.psPhase_cfb = v => setPhase('cfb', v);
window.psPhase_mcbb = v => setPhase('mcbb', v);
window.psPhase_mlb = v => setPhase('mlb', v);
window.psPhase_wnba = v => setPhase('wnba', v);
window.psPhase_nba = v => setPhase('nba', v);
window.psPhase_nhl = v => setPhase('nhl', v);

// Picking another league on Standings brings each ladder back to its
// latest round.
export function resetPostseasonStages(){
  stopReplay();
  cancelCount();
  Object.values(ui).forEach(u => { u.stage = null; u.spot = null; });
}

// ---- Markup ----

const nameOf = (t, key) => (t.teamKey ? TEAM_META[t.teamKey].name : POSTSEASON_LEAGUES[key].byLocation ? t.location : t.name) || t.abbr;

export function badgeOf(t){
  if(t.teamKey) return teamBadgeHtml(TEAM_META[t.teamKey]);
  return uiBadgeHtml({ crestSrc: t.logo, name: t.displayName || t.name, style: NEUTRAL_BADGE_STYLE, text: t.abbr });
}

export function ownerLabel(t){
  if(PRE_DRAFT) return '';
  return t.mine ? 'You' : t.ownerName || '—';
}

export function postseasonToggleHtml(key, phase = postseasonPhase(key)){
  if(!phase) return '';
  return `<div class="ps-phase">${segmentedControlHtml([{ key: 'reg', label: 'Regular' }, { key: 'post', label: 'Postseason' }], phase, `psPhase_${key}`)}</div>`;
}

function rungClass(k, S){
  const frontier = S.champ && S.stage === S.N ? S.N : S.stage;
  return k === frontier ? (k === S.N ? 'frontier champ' : 'frontier') : k < frontier ? 'below' : 'above';
}

// Only rungs someone has reached show (topRung); one above them waits
// just over the ladder's top, so it slides down into place as it appears.
function rungClasses(k, S, top){
  const crowned = k === S.N && S.champ && S.stage === S.N;
  return `ps-rung ${rungClass(k, S)}${k > top ? ' unset' : ''}${k === S.N ? ' title-rung' : ''}${crowned ? ' crowned' : ''}`;
}
// Where each rung sits and how tall it is (ladderGeometry: the NCAA's
// first rung grows a row for every six drafted teams on it).
function rungStyle(k, geo){
  return `transform:translateY(${geo.tops[k]}px);height:${geo.heights[k]}px`;
}

function rungPts(k, S){
  const m = S.milestones.filter(x => k === S.N ? x.win : !x.win && (x.reach === k + 1 || (k === 0 && x.reach === 0)));
  return m.length ? `+${m.reduce((s, x) => s + x.pts, 0)}` : '';
}

// The wide ladder (DIMS.wide, rung labels on the left, the drafted table
// beside it) is for a league picked on its own at 900px and up; the All
// overview's narrow cards keep the phone's.
export function ladderWide(inAll){
  return !inAll && isWide();
}

// The ladder's teams, rungs and chip spots at this stage. A series league
// also has its ghosts (ladderGhosts): `shown`, the ones for the series
// over at this stage, take a spot on their round beside the team they
// beat; `ghosts` is every one the latest stage has, so the ladder keeps a
// chip for each and the ones not shown yet wait, hidden, on their
// winner's spot (ghostSpot).
// The NBA's Play-In stage shows just the Play-In (`hideByes`): seeds 1-6
// keep a chip, `waiting` (hidden) on their First Round spot above the
// ladder, so moving on to the field brings them in.
function ladderOf(key, S, D){
  const teams = ladderTeams(key, S).map(t => S.L.hideByes && t.bye ? { ...t, waiting: true } : t);
  const shown = ladderGhosts(teams, S);
  const ghosts = S.isLatest ? shown : ladderGhosts(teams, snap(key, S.latest));
  const visible = teams.filter(t => !t.waiting);
  const placed = visible.concat(shown);
  const top = topRung(visible);
  const opts = { rungH: D.rungH, rowH: D.rowH, perRow: D.perRow, pairGap: D.pairGap, top, games: S.games, sides: S.L.sides || null };
  const layout = list => ladderLayout(list, { ...opts, oneRowY: D.oneRowY, crown: D.crown, champRung: S.N });
  const pos = layout(placed);
  // The waiting take no room: their spot is the one they'd have with everyone in.
  if(visible.length < teams.length){
    const all = layout(teams.concat(shown));
    teams.forEach(t => { if(t.waiting) pos[t.id] = all[t.id]; });
  }
  return {
    teams, ghosts, shown: new Set(shown.map(g => g.id)), top,
    geo: ladderGeometry(placed, { ...opts, rungs: S.N + 1 }), pos
  };
}

// A chip spot's x, from the ladder's left: its share of the chip lane
// (`--ps-lane-x` is where the lane starts, past the wide layout's rung
// labels) plus any px offset.
const LANE = '(100cqw - var(--ps-label-w))';
const laneX = (fx, px) => `calc(var(--ps-lane-x) + ${LANE} * ${fx.toFixed(4)} + ${px}px)`;

// One chip's look at this stage: its classes and where it sits.
function chipView(t, pos, spot, D){
  const p = pos[t.id];
  const out = !t.alive;
  const scale = t.champion ? D.crownScale : out ? 0.88 : 1;
  const cls = ['ps-chip'];
  if(out) cls.push('out');
  if(t.justOut) cls.push('just-out');
  if(t.champion) cls.push('champ');
  if(t.mine) cls.push('mine');
  if(spot && t.owner !== spot) cls.push('dim');
  if(t.teamKey) cls.push('tap');
  if(t.ghostOf) cls.push('ghost');
  if(t.waiting) cls.push('waiting');
  const x = p.x != null ? `${p.x}px` : laneX(p.fx, (p.dx || 0) - D.chipW / 2);
  return { cls: cls.join(' '), transform: `translate(${x}, ${p.y}px) scale(${scale})` };
}

// A ghost's look: on its round's spot once its series is over at this
// stage, else hidden on its winner's spot, so it appears where the winner
// was as the winner moves up (and goes back into it on a scrub down).
function ghostView(t, L, spot, D){
  if(L.shown.has(t.id)) return chipView(t, L.pos, spot, D);
  const p = L.pos[t.ghostOf];
  if(!p) return null;
  const v = chipView(t, { [t.id]: p }, spot, D);
  return { ...v, cls: `${v.cls} off` };
}

// A small gray "v" between the two sides of each game still to play, so the
// pairs read as matchups without boxing anything in. A series still being
// played puts its tally there instead once a game is in ("1-0", read left
// to right like the chips, the leader's number brighter), with the red
// live dot above it while one of its games is on. On the wide ladder the
// pair also shares a soft backing, so a game reads as one unit.
// A series that's over keeps its pair on the round where it was played
// (the winner's ghost beside the team it beat) and its final count
// between them, the winner's number brighter.
function pairsHtml(teams, S, pos, D){
  return matchups(teams, S.games).map(pair => {
    const pa = pos[pair[0].id], pb = pos[pair[1].id];
    if(!pa || !pb || pa.y !== pb.y || pa.x != null || pb.x != null) return '';
    const fx = (pa.fx + pb.fx) / 2, dx = ((pa.dx || 0) + (pb.dx || 0)) / 2;
    const at = (w, dy) => `transform:translate(${laneX(fx, dx - w / 2)}, ${pa.y + dy}px)`;
    const bg = D.pairGap ? `<span class="ps-pair-bg" style="${at(D.pairGap * 2 + D.chipW + 12, -6)}"></span>` : '';
    const g = pair.game;
    const s = g.final && g.need ? { top: g.scoreA, bot: g.scoreB, wins: { [g.a]: g.scoreA || 0, [g.b]: g.scoreB || 0 } } : g.series;
    const dy = D.badgeMid - 6;
    // While a game is on, the red dot opens it in Game Details (the same
    // sheet a Scores card opens), through whichever side is a drafted team.
    const openKey = g.live && g.liveId ? (pair.find(t => t.teamKey) || {}).teamKey : null;
    const tag = (cls, w, inner, label) => openKey
      ? `<button type="button" class="${cls} live tap" style="${at(w, dy)}" onclick="openGameDetail('${openKey}','${escapeHtml(g.liveId)}')" aria-label="${escapeHtml(label)}">${inner}</button>`
      : `<span class="${cls}${g.live ? ' live' : ''}" style="${at(w, dy)}"${label ? ` role="img" aria-label="${escapeHtml(label)}"` : ''}>${inner}</span>`;
    if(!s || !(s.top || s.bot)) return `${bg}${tag('ps-vs', 12, 'v', openKey ? 'Live game, open score' : '')}`;
    const [l, r] = (pa.fx - pb.fx || (pa.dx || 0) - (pb.dx || 0)) < 0 ? pair : [pair[1], pair[0]];
    const wl = s.wins[l.ghostOf || l.id], wr = s.wins[r.ghostOf || r.id];
    const n = (w, o) => `<b${w > o ? ' class="lead"' : ''}>${w}</b>`;
    const said = g.final ? seriesResultLine({ winner: (wl > wr ? l : r), won: Math.max(wl, wr), lost: Math.min(wl, wr) }) : seriesLine(g);
    return `${bg}${tag('ps-vs ps-tally', 28, `${n(wl, wr)}–${n(wr, wl)}`, openKey ? `${said}. Live, open score` : said)}`;
  }).join('');
}

function chipHtml(key, t, pos, spot, D, v = chipView(t, pos, spot, D)){
  const tap = t.teamKey ? ` onclick="psTeam('${key}','${t.ghostOf || t.id}');openTeamPage('${t.teamKey}','standings',this)"` : '';
  return `
    <${t.teamKey ? 'button type="button"' : 'div'} class="${v.cls}" data-team="${t.id}" style="transform:${v.transform}"${tap} aria-label="${escapeHtml(nameOf(t, key))}">
      <span class="ps-chip-badge">${badgeOf(t)}</span>
      <span class="ps-chip-owner">${escapeHtml(ownerLabel(t))}</span>
    </${t.teamKey ? 'button' : 'div'}>`;
}

// The champion card's contents come from the finished bracket, so they
// don't change while scrubbing; only whether it's showing does.
function champInfo(key){
  const F = snap(key, finalRound(key));
  const t = F.champ;
  if(!t) return null;
  const owner = t.owner ? F.drafters.find(d => d.id === t.owner) : null;
  const final = F.games.find(g => g.round === F.N);
  return {
    t,
    title: key === 'nfl' ? `${(final && final.note) || 'Super Bowl'} champions` : F.L.champTitle,
    // Just whose team it is ("You" in gold for your own); each drafter's
    // total stays in the drafted table below.
    ownerLine: owner ? (owner.me ? 'You' : owner.name) : 'Undrafted',
    mine: !!(owner && owner.me),
    // What winning the title itself is worth (the rule for the final win);
    // nothing for a postseason that doesn't count.
    pts: owner && postseasonScores(key) ? F.milestones.filter(m => m.win).reduce((n, m) => n + m.pts, 0) : null
  };
}

// The Champion rung's crown card: once there's a champion, the rung becomes
// it, the champion's own chip (doubled) as its logo, then the title, the
// team, its owner and what the title win itself is worth, counting up.
function crownHtml(key, S){
  const c = champInfo(key);
  if(!c) return '';
  const show = S.stage === S.N && !!S.champ;
  return `
    <div class="ps-crown">
      <div class="ps-crown-text">
        <div class="ps-champ-eyebrow">${escapeHtml(c.title)}</div>
        <div class="ps-champ-name">${escapeHtml(nameOf(c.t, key))}</div>
        <div class="ps-champ-owner${c.mine ? ' me' : ''}">${escapeHtml(c.ownerLine)}</div>
      </div>
      ${c.pts !== null && !PRE_DRAFT ? `<div class="ps-champ-pts" data-target="${c.pts}">+${show ? c.pts : 0}</div>` : ''}
    </div>`;
}

function scrubHtml(key, S){
  // Each stop is named for the row it highlights (the rung the alive teams
  // have reached at that stage): Field, then the next round, … Champ.
  // The NBA's start at its Play-In (`stops`).
  const stops = S.L.stops || ['Field', ...S.L.roundShort.slice(1), 'Champ'];
  return `
    <div class="ps-scrub" data-ps-scrub="${key}" role="slider" tabindex="0" aria-label="Replay the postseason"
      aria-valuemin="0" aria-valuemax="${S.latest}" aria-valuenow="${S.stage}" aria-valuetext="${escapeHtml(S.stageLabel)}" style="--f:${S.stage / S.N}">
      <div class="ps-rail"></div>
      <div class="ps-fill"></div>
      <div class="ps-thumb"></div>
      <div class="ps-stops">${stops.map((l, i) => `<span class="${i === S.stage ? 'on' : ''}${i > S.latest ? ' later' : ''}">${l}</span>`).join('')}</div>
    </div>`;
}

function replayLabel(key){
  return replaying && replaying.key === key ? 'Stop' : 'Replay ▸';
}

// MLB's halves (`sides`): a small AL / NL label over each column of the
// ladder, lined up with its chip lane (the rung labels' width kept clear).
// They fade out once the champion is crowned: the crown card spans both.
const sidesClass = S => `ps-sides${S.stage === S.N && S.champ ? ' gone' : ''}`;
function sidesHtml(S){
  return S.L.sides ? `<div class="${sidesClass(S)}" aria-hidden="true">${S.L.sides.map(x => `<span>${escapeHtml(x)}</span>`).join('')}</div>` : '';
}

// The card body under the Standings header while Postseason is picked.
// `wide`: the wide ladder (ladderWide).
export function postseasonCardHtml(key, wide = false){
  maybeRevealChampion(key);
  const S = snap(key, stageOf(key));
  const spot = uiFor(key).spot;
  const D = dimsOf(wide);
  const L = ladderOf(key, S, D);
  const { teams, top, geo, pos } = L;
  const rungs = S.L.rungs.map((_, i) => S.N - i).map(k => `
    <div class="${rungClasses(k, S, top)}" data-rung="${k}" style="${rungStyle(k, geo)}">
      <div class="ps-rung-label"><span>${S.L.rungs[k]}</span><span class="ps-rung-pts">${rungPts(k, S)}</span></div>
      ${k === S.N ? crownHtml(key, S) : ''}
    </div>`).join('');
  return `
    <div class="ps${wide ? ' ps-wide' : ''}" data-ps="${key}" data-sig="${sigOf(key, wide)}">
      <div class="ps-head">
        ${ladderTitleHtml(key, S)}
        ${S.latest > 0 ? `<button type="button" class="ps-replay" onclick="psReplay('${key}')">${replayLabel(key)}</button>` : ''}
      </div>
      ${sidesHtml(S)}
      <div class="ps-ladder${S.L.sides ? ' sided' : ''}" style="height:${geo.height}px">
        ${rungs}
        <div class="ps-pairs">${pairsHtml(teams.filter(t => !t.waiting).concat(L.ghosts.filter(g => L.shown.has(g.id))), S, pos, D)}</div>
        ${teams.map(t => chipHtml(key, t, pos, spot, D)).join('')}
        ${L.ghosts.map(g => { const v = ghostView(g, L, spot, D); return v ? chipHtml(key, g, pos, spot, D, v) : ''; }).join('')}
        ${teams.length ? '' : '<div class="ps-empty">No drafted teams made the field.</div>'}
      </div>
      ${scrubHtml(key, S)}
    </div>`;
}

// The All overview's card at wide widths: rows, like its table cards, so
// every card in the grid is the same height (a ladder's height follows
// the league's rounds). The title, the champion when there is one, then
// the drafted teams in the field, furthest along first: seed, the round
// each is in (or went out in) and what it's banked. No owner column: who
// drafted whom is the league's own view (its drafted table). Up to OVERVIEW_ROWS, plus
// the viewer's own further down after a dashed gap, as the table cards
// do. "Full details" (js/board.js) opens the league's ladder. Phones keep
// the ladder (postseasonCardHtml).
const OVERVIEW_ROWS = 5;
export function postseasonOverviewHtml(key){
  const S = snap(key, latestStage(bracketFor(key)));
  const scores = postseasonScores(key) && !PRE_DRAFT;
  const field = ladderTeams(key, S).filter(t => PRE_DRAFT || t.owner)
    .sort((a, b) => b.alive - a.alive || b.rung - a.rung || (a.seed ?? 99) - (b.seed ?? 99));
  const top = field.slice(0, OVERVIEW_ROWS);
  const mine = field.slice(OVERVIEW_ROWS).filter(t => t.mine);
  const row = t => {
    // The round by name ("Out · Final"), not the ladder's short labels.
    const where = t.champion ? 'Champion' : t.alive ? S.L.rungs[t.rung] : `Out · ${t.outPlayIn ? 'First Four' : S.L.rungs[t.rung]}`;
    const open = t.teamKey ? ` clickable" onclick="openTeamPage('${t.teamKey}', 'standings', this)` : '';
    return `
      <div class="standings-row st-row ps-ov-row${t.alive ? '' : ' out'}${open}">
        <div class="standings-rank">${t.seed ?? ''}</div>
        ${badgeOf(t)}
        <div class="team-main"><div class="team-name">${escapeHtml(nameOf(t, key))}</div></div>
        <span class="ps-ov-where">${escapeHtml(where)}</span>
        ${scores ? `<span class="ps-ov-pts">${t.banked ? `+${t.banked}` : ''}</span>` : ''}
      </div>`;
  };
  const c = champInfo(key);
  const crown = c ? `
    <div class="ps-ov-crown">
      ${badgeOf(c.t)}
      <div class="ps-crown-text">
        <div class="ps-champ-eyebrow">${escapeHtml(c.title)}</div>
        <div class="ps-champ-name">${escapeHtml(nameOf(c.t, key))}</div>
        <div class="ps-champ-owner${c.mine ? ' me' : ''}">${escapeHtml(c.ownerLine)}</div>
      </div>
      ${c.pts !== null && !PRE_DRAFT ? `<div class="ps-champ-pts">+${c.pts}</div>` : ''}
    </div>` : '';
  const rows = field.length
    ? top.map(row).join('') + (mine.length ? '<div class="st-gap" aria-hidden="true"></div>' + mine.map(row).join('') : '')
    : '<div class="no-live-note">No drafted teams made the field.</div>';
  return `
    <div class="ps-ov" data-ps-ov="${key}">
      <div class="ps-head">${ladderTitleHtml(key, S)}</div>
      ${crown}
    </div>
    <div class="ps-ov-rows">${rows}</div>`;
}

// Every drafter with a team in the field, ranked by the postseason points
// their teams have earned between them (then what's still in play): all
// of those teams, the ones still alive first and the eliminated ones
// dimmed. A postseason that doesn't count has no points columns (most
// teams left first), and its note says so instead of explaining the colors.
function draftedRowsHtml(key, S){
  const spot = uiFor(key).spot;
  const scores = postseasonScores(key);
  const rows = S.drafters.filter(d => d.inField).sort((a, b) => scores
    ? b.banked - a.banked || b.inPlay - a.inPlay || b.alive.length - a.alive.length
    : b.alive.length - a.alive.length || b.teams.length - a.teams.length);
  const teamHtml = t => `<span class="ps-dteam${t.alive ? '' : ' out'}">${badgeOf(t)}</span>`;
  const rowsHtml = rows.map(d => `
    <button type="button" class="ps-drow${spot === d.id ? ' on' : ''}${d.me ? ' me' : ''}" onclick="psSpot('${key}','${d.id}')" aria-pressed="${spot === d.id}">
      <span class="ps-dname">${d.me ? 'You' : escapeHtml(d.name)}</span>
      <span class="ps-dteams">${[...d.alive, ...d.teams.filter(t => !t.alive)].map(teamHtml).join('')}</span>
      ${scores ? `<span class="ps-dbank">${d.banked ? `+${d.banked}` : '0'}</span>
      <span class="ps-dplay">${d.inPlay ? `+${d.inPlay}` : ''}</span>` : ''}
    </button>`).join('');
  return {
    table: rowsHtml || '<div class="ps-dempty">No drafted teams made the field.</div>',
    note: scores ? 'Points earned this postseason. Gold is locked; blue is still in play. Dimmed teams are out.' : `Dimmed teams are out. The ${postseasonYear(key)} postseason doesn’t count for points.`
  };
}

// The drafted table under (or beside) the ladder: what each drafter's
// postseason teams have earned, tap one to spotlight their chips.
// Nothing before the first draft.
export function postseasonDraftedHtml(key){
  if(PRE_DRAFT) return '';
  const S = snap(key, stageOf(key));
  if(!S.drafters.some(d => d.inField)) return '';
  const { table, note } = draftedRowsHtml(key, S);
  return `
    <div class="ps-drafted" data-ps-drafted="${key}">
      <div class="ps-drafted-head"><span>Postseason points</span><span>Tap to spotlight</span></div>
      <div class="ps-drafted-table">${table}</div>
      <div class="ps-drafted-note">${note}</div>
    </div>`;
}

// ---- Updating in place ----

function paint(key){
  const el = document.querySelector(`.ps[data-ps="${key}"]`);
  if(!el){ if(replaying && replaying.key === key) stopReplay(); return; }
  const S = snap(key, stageOf(key));
  const spot = uiFor(key).spot;
  const D = dimsOf(el.classList.contains('ps-wide'));
  const L = ladderOf(key, S, D);
  const { teams, top, geo, pos } = L;
  el.querySelector('.ps-stage').textContent = S.stageLabel;
  el.querySelector('.ps-ladder').style.height = `${geo.height}px`;
  const sides = el.querySelector('.ps-sides');
  if(sides) sides.className = sidesClass(S);
  const replay = el.querySelector('.ps-replay');
  if(replay) replay.textContent = replayLabel(key);
  el.querySelectorAll('.ps-rung').forEach(r => {
    const k = Number(r.dataset.rung);
    r.className = rungClasses(k, S, top);
    r.style.transform = `translateY(${geo.tops[k]}px)`;
    r.style.height = `${geo.heights[k]}px`;
  });
  const pairs = el.querySelector('.ps-pairs');
  const pairsNow = pairsHtml(teams.filter(t => !t.waiting).concat(L.ghosts.filter(g => L.shown.has(g.id))), S, pos, D);
  if(pairs && pairs.dataset.html !== pairsNow){
    pairs.innerHTML = pairsNow;
    pairs.dataset.html = pairsNow;
  }
  // A ghost coming into view is a winner moving up: its echoes follow it.
  const advancing = L.ghosts.filter(g => {
    const chip = el.querySelector(`.ps-chip[data-team="${g.id}"]`);
    return chip && chip.classList.contains('off') && L.shown.has(g.id);
  }).map(g => g.ghostOf);
  const from = Object.fromEntries(advancing.map(id => {
    const chip = el.querySelector(`.ps-chip[data-team="${id}"]`);
    return [id, chip && chip.style.transform];
  }));
  teams.forEach(t => {
    const chip = el.querySelector(`.ps-chip[data-team="${t.id}"]`);
    if(!chip) return;
    const v = chipView(t, pos, spot, D);
    chip.className = v.cls;
    chip.style.transform = v.transform;
  });
  L.ghosts.forEach(g => {
    const chip = el.querySelector(`.ps-chip[data-team="${g.id}"]`);
    const v = chip && ghostView(g, L, spot, D);
    if(!v) return;
    chip.className = v.cls;
    chip.style.transform = v.transform;
  });
  advancing.forEach(id => moveAheadFx(el, id, from[id]));
  const show = S.stage === S.N && !!S.champ;
  const pts = el.querySelector('.ps-champ-pts');
  if(pts && !counting) pts.textContent = `+${show ? pts.dataset.target : 0}`;
  const scrub = el.querySelector('.ps-scrub');
  scrub.style.setProperty('--f', S.stage / S.N);
  scrub.setAttribute('aria-valuenow', S.stage);
  scrub.setAttribute('aria-valuetext', S.stageLabel);
  scrub.querySelectorAll('.ps-stops span').forEach((s, i) => s.classList.toggle('on', i === S.stage));
  const drafted = document.querySelector(`.ps-drafted[data-ps-drafted="${key}"]`);
  if(drafted){
    const { table, note } = draftedRowsHtml(key, S);
    drafted.querySelector('.ps-drafted-table').innerHTML = table;
    drafted.querySelector('.ps-drafted-note').innerHTML = note;
  }
}

// A winner moving up a round: a few fading copies of its badge trail it
// from the spot it won on (where its ghost now sits) to its new one, each
// a beat behind the last, on the chip's own spring. Transform and opacity
// only, and nothing at all without motion (fxOn); the chip itself moves
// either way.
const ECHOES = [0.4, 0.24, 0.12];
const ECHO_MS = 640, ECHO_STEP_MS = 60;
function moveAheadFx(el, id, from){
  const chip = el.querySelector(`.ps-chip[data-team="${id}"]`);
  const ladder = el.querySelector('.ps-ladder');
  if(!fxOn() || !chip || !ladder || !from || from === chip.style.transform) return;
  const to = chip.style.transform;
  ECHOES.forEach((o, i) => {
    const echo = document.createElement('span');
    echo.className = 'ps-echo';
    echo.setAttribute('aria-hidden', 'true');
    echo.innerHTML = chip.querySelector('.ps-chip-badge').outerHTML;
    echo.style.transform = from;
    ladder.insertBefore(echo, chip);
    const delay = (i + 1) * ECHO_STEP_MS;
    play(echo, [{ transform: from, opacity: o }, { transform: to, opacity: o * 0.6, offset: 0.7 }, { transform: to, opacity: 0 }],
      { duration: ECHO_MS + 200, delay, easing: EASE_SPRING, fill: 'both' });
    later(ECHO_MS + 200 + delay + 40, () => echo.remove());
  });
  pop(chip.querySelector('.ps-chip-badge'), { scale: 1.14, duration: 520 });
}

function setStage(key, s){
  const latest = latestStage(bracketFor(key));
  s = Math.max(0, Math.min(latest, s));
  const prev = stageOf(key);
  if(s === prev) return;
  uiFor(key).stage = s === latest ? null : s;
  if(prev === finalRound(key)) cancelCount();
  paint(key);
  if(s === finalRound(key)) playChampion(key);
}

window.psSpot = (key, id) => {
  const u = uiFor(key);
  u.spot = u.spot === id ? null : id;
  paint(key);
};

// ---- Replay ----

let replaying = null; // { key, timer }

function stopReplay(){
  if(!replaying) return;
  clearInterval(replaying.timer);
  const { key } = replaying;
  replaying = null;
  const btn = document.querySelector(`.ps[data-ps="${key}"] .ps-replay`);
  if(btn) btn.textContent = replayLabel(key);
}

// Step the ladder from the field set up to the latest round, one round
// every REPLAY_STEP_MS: the Replay button, and the end of the playoffs
// reveal (which climbs from the field set to wherever the playoffs are).
export function replayPostseason(key){
  stopReplay();
  const latest = latestStage(bracketFor(key));
  if(!latest) return;
  replaying = { key, timer: null };
  if(stageOf(key) === 0) paint(key);
  else setStage(key, 0);
  replaying.timer = setInterval(() => {
    const s = stageOf(key);
    // The ladder went away mid-climb (another view): it's back on the
    // latest round next time.
    if(!document.querySelector(`.ps[data-ps="${key}"]`)){ uiFor(key).stage = null; stopReplay(); return; }
    if(s >= latest){ stopReplay(); return; }
    setStage(key, s + 1);
    if(s + 1 >= latest) stopReplay();
  }, REPLAY_STEP_MS);
  const btn = document.querySelector(`.ps[data-ps="${key}"] .ps-replay`);
  if(btn) btn.textContent = replayLabel(key);
}

window.psReplay = key => {
  if(replaying && replaying.key === key){ stopReplay(); return; }
  replayPostseason(key);
};

// ---- Scrubber: drag or tap to the nearest stop, arrow keys too ----

let drag = null;
function stageAt(scrub, x){
  const r = scrub.getBoundingClientRect();
  return Math.round(((x - r.left - 14) / Math.max(1, r.width - 28)) * finalRound(scrub.dataset.psScrub));
}
document.addEventListener('pointerdown', e => {
  const scrub = e.target.closest && e.target.closest('.ps-scrub');
  if(!scrub) return;
  stopReplay();
  drag = { key: scrub.dataset.psScrub, id: e.pointerId };
  try { scrub.setPointerCapture(e.pointerId); } catch (err){}
  setStage(drag.key, stageAt(scrub, e.clientX));
});
document.addEventListener('pointermove', e => {
  if(!drag || e.pointerId !== drag.id) return;
  // A release that never reached us (the pointer left the window, say):
  // a hover with no button down ends the drag instead of scrubbing.
  if(!e.buttons){ drag = null; return; }
  const scrub = document.querySelector(`.ps-scrub[data-ps-scrub="${drag.key}"]`);
  if(scrub) setStage(drag.key, stageAt(scrub, e.clientX));
});
const endDrag = e => { if(drag && e.pointerId === drag.id) drag = null; };
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);
document.addEventListener('keydown', e => {
  const scrub = e.target.closest && e.target.closest('.ps-scrub');
  if(!scrub) return;
  const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
  if(!d) return;
  e.preventDefault();
  stopReplay();
  setStage(scrub.dataset.psScrub, stageOf(scrub.dataset.psScrub) + d);
});

// ---- Champion moment ----

let counting = null; // { raf, timer }

function cancelCount(){
  if(!counting) return;
  cancelAnimationFrame(counting.raf);
  clearTimeout(counting.timer);
  counting = null;
}

// The champion springs up into the Champion rung's crown card, growing into
// its logo (CSS). Once it has landed,
// a soft gold bloom swells behind its crest and three thin rings ripple out
// from the crest's center, one pass each, while the crest gives a gentle
// pop and the Champion rung, now the crown card, pops and lights up while
// the title's points count up in it.
// Every time stage 4 is reached. The bloom and rings are transform and
// opacity only (smooth on the compositor), placed from the crest's landed
// position so they never chase a moving chip; reduced motion skips them.
const LAND_MS = 900; // the chip's 250ms delay + its spring settling
function playChampion(key){
  const el = document.querySelector(`.ps[data-ps="${key}"]`);
  const chip = el && el.querySelector('.ps-chip.champ');
  if(!chip || !canAnimateLive()) return;
  const crest = chip.querySelector('.ps-chip-badge');
  later(LAND_MS, () => {
    if(!crest.isConnected || !chip.classList.contains('champ') || !fxOn()) return;
    const ladder = el.querySelector('.ps-ladder');
    const lr = ladder.getBoundingClientRect(), cr = crest.getBoundingClientRect();
    const fx = document.createElement('div');
    fx.className = 'ps-fx';
    fx.setAttribute('aria-hidden', 'true');
    fx.style.transform = `translate(${cr.left - lr.left + cr.width / 2}px, ${cr.top - lr.top + cr.height / 2}px)`;
    fx.innerHTML = '<span class="ps-bloom"></span>' + '<span class="ps-ring"></span>'.repeat(3);
    ladder.insertBefore(fx, ladder.querySelector('.ps-chip'));
    const anims = [
      play(fx.querySelector('.ps-bloom'), [
        { opacity: 0, transform: 'scale(0.4)' },
        { opacity: 1, transform: 'scale(1.15)', offset: 0.35 },
        { opacity: 0, transform: 'scale(1.8)' }
      ], { duration: 1300, fill: 'both' }),
      ...[...fx.querySelectorAll('.ps-ring')].map((ring, i) => play(ring, [
        { opacity: 0.9, transform: 'scale(1)' },
        { opacity: 0, transform: 'scale(2.3)' }
      ], { duration: 1400, delay: i * 240, fill: 'both' }))
    ];
    pop(crest, { scale: 1.1, duration: 560 });
    // The Champion rung pops: the whole box swells a little and springs back
    // while it lights up, an extra layer of gold with a gold edge and a soft
    // glow outside it fading in and out under its label (opacity only).
    const rung = el.querySelector(`.ps-rung[data-rung="${finalRound(key)}"]`);
    if(rung){
      const base = rung.style.transform || 'none';
      const at = k => base === 'none' ? `scale(${k})` : `${base} scale(${k})`;
      anims.push(play(rung, [
        { transform: at(1) }, { transform: at(1.045), offset: 0.3 }, { transform: at(0.995), offset: 0.7 }, { transform: at(1) }
      ], { duration: 760, easing: 'ease-out' }));
      const flash = document.createElement('span');
      flash.className = 'ps-rung-flash';
      rung.prepend(flash);
      const a = play(flash, [{ opacity: 0 }, { opacity: 1, offset: 0.3 }, { opacity: 0 }], { duration: 1200, fill: 'both' });
      anims.push(a);
      if(a) a.finished.then(() => flash.remove(), () => flash.remove());
      else flash.remove();
    }
    Promise.all(anims.map(a => a && a.finished)).then(() => fx.remove(), () => fx.remove());
  });
  const pts = el.querySelector('.ps-champ-pts');
  if(!pts) return;
  cancelCount();
  const target = Number(pts.dataset.target) || 0;
  pts.textContent = '+0';
  counting = { raf: 0, timer: 0 };
  counting.timer = setTimeout(() => {
    const t0 = performance.now();
    const tick = now => {
      const p = Math.min(1, (now - t0) / COUNT_MS);
      if(pts.isConnected) pts.textContent = `+${Math.round(target * (1 - Math.pow(1 - p, 3)))}`;
      if(p < 1) counting.raf = requestAnimationFrame(tick);
      else counting = null;
    };
    counting.raf = requestAnimationFrame(tick);
  }, COUNT_DELAY_MS);
}

// The first time this device sees a finished postseason's ladder, it opens
// on the final round and the champion climbs in.
let revealPending = null;
function maybeRevealChampion(key){
  const N = finalRound(key);
  if(revealPending || uiFor(key).stage !== null || latestStage(bracketFor(key)) !== N || !fxOn()) return;
  if(!once(`ps-champ:${key}:${postseasonYear(key)}`)) return;
  uiFor(key).stage = N - 1;
  revealPending = setTimeout(() => { revealPending = null; setStage(key, N); }, 700);
}

// ---- Surviving a Standings re-render ----

// The ladder's layout is part of it: crossing 900px builds a fresh one.
function sigOf(key, wide){
  const c = cacheFor(key);
  return `${key}:${c.year}:${c.fetchedAt}:${currentProfileId}:${wide ? 'w' : 'p'}`;
}

// Before Standings rebuilds: the ladders on screen. After: put each one
// back in place of its fresh copy if the bracket is the same, so a chip
// mid-climb or the champion moment isn't cut off.
export function keepPostseason(container){
  return [...container.querySelectorAll('.ps[data-ps]')].map(el => ({ el, drafted: container.querySelector(`.ps-drafted[data-ps-drafted="${el.dataset.ps}"]`) }));
}
export function restorePostseason(container, kept){
  kept.forEach(({ el, drafted }) => {
    const fresh = container.querySelector(`.ps[data-ps="${el.dataset.ps}"]`);
    if(!fresh || fresh.dataset.sig !== el.dataset.sig) return;
    // A reveal cut short leaves its arrival classes behind: drop them.
    el.classList.remove('ps-arriving', 'ps-rungs-in', 'ps-pts-wait');
    fresh.replaceWith(el);
    const freshDrafted = container.querySelector(`.ps-drafted[data-ps-drafted="${el.dataset.ps}"]`);
    if(drafted && freshDrafted) freshDrafted.replaceWith(drafted);
    paint(el.dataset.ps);
  });
}

// ---- Home: the postseason banner ----

// "Field set · 2026"; the NCAA's field is set on Selection Sunday, and the
// NBA's postseason opens with its Play-In.
export function fieldSetEyebrow(key){
  return `${key === 'mcbb' ? 'Selection Sunday' : key === 'nba' ? 'Play-In' : 'Field set'} · ${shownYear(key)}`;
}

// Home leads with a card for each league whose postseason is on, for as
// long as it's on (and a week past the title game, with the champion):
// the league's logo, the round being played or up next in the eyebrow
// ("Sweet 16 · 2027", "Selection Sunday" / "Field set" before the first
// game), "NFL Playoffs", and the viewer's own count: teams in
// before anything's played, teams left after. Their teams still alive
// sit at the right, ringed in gold. A tap opens Standings on that league
// (openPlayoffs in js/board.js), where the reveal plays the first time
// and the ladder opens after that.
// Each card is an item for Home's stack (js/home-stack-math.js): its tier
// (counts for points or not), its state (under way, field set, champion
// week) and whether you still have a team alive decide where it goes.
const CHAMPION_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export function postseasonHomeItems(leagueKeys){
  return leagueKeys.map((key, order) => {
    if(!POSTSEASON_LEAGUES[key]) return null;
    ensurePostseason(key);
    const bracket = bracketFor(key);
    if(!bracket) return null;
    const S = snap(key, latestStage(bracket));
    const round = currentRoundName(bracket);
    // A week of the champion, then gone (a ?psyear replay keeps it).
    const crowned = titleGameDate(bracket);
    if(round === 'Champion' && previewYear(key) === null && crowned && Date.now() - crowned.getTime() > CHAMPION_WEEK_MS) return null;
    const started = postseasonStarted(bracket);
    const mineIn = S.teams.filter(t => t.mine);
    const mine = mineIn.filter(t => t.alive).sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99));
    const logo = postseasonLogo(key);
    const title = postseasonTitle(key);
    const eyebrow = round === 'Champion' ? `${S.stageLabel} · ${shownYear(key)}` : round ? `${round} · ${shownYear(key)}` : fieldSetEyebrow(key);
    // Once there's a champion the eyebrow says it all: no sub line.
    const sub = round === 'Champion' ? ''
      : PRE_DRAFT || !currentProfileId
      ? (started ? `${plural(S.teams.filter(t => t.alive).length, 'team', 'teams')} left` : `${S.teams.length} teams are in`)
      : !mineIn.length ? 'None of your teams made it'
      : !started ? `You have ${plural(mineIn.length, 'team', 'teams')} in`
      : mine.length ? `You have ${plural(mine.length, 'team', 'teams')} left`
      : 'None of your teams left';
    // A postseason that doesn't count says so under the title.
    const noPts = postseasonScores(key) ? '' : 'Doesn’t count for points';
    const html = `
      <button type="button" class="ps-home" onclick="openPlayoffs('${key}')">
        ${logo ? `<span class="ps-home-logo${logo.lockup ? ' lockup' : ''}">${logoImgsHtml(logo.emblem)}</span>` : ''}
        <span class="ps-home-text">
          <span class="ps-home-eyebrow">${escapeHtml(eyebrow)}</span>
          <span class="ps-home-title">${title}</span>
          ${sub ? `<span class="ps-home-sub">${sub}</span>` : ''}
          ${noPts ? `<span class="ps-home-sub">${noPts}</span>` : ''}
        </span>
        ${mine.length ? `<span class="ps-home-teams">${mine.slice(0, 4).map(t => `<span class="ps-home-team">${badgeOf(t)}</span>`).join('')}</span>` : ''}
        <span class="ps-home-go" aria-hidden="true">&rsaquo;</span>
      </button>`;
    return {
      id: `ps:${key}`, tier: noPts ? 'no-points' : 'counts',
      state: round === 'Champion' ? 'done' : started ? 'live' : 'set',
      mineAlive: mine.length > 0, order, title, html
    };
  }).filter(Boolean);
}

// ---- Team page: the Postseason section ----

// A chip tap passes its stage to the page it opens (psTeam, then the
// page's own open calls postseasonTeamOpened). Opened any other way, the
// page shows the latest.
let pendingTeam = null, activeTeam = null;
window.psTeam = (key, id) => {
  const t = bracketFor(key) && snap(key, stageOf(key)).byId[id];
  pendingTeam = t && t.teamKey ? { teamKey: t.teamKey, stage: stageOf(key) } : null;
};
export function postseasonTeamOpened(teamKey){
  activeTeam = pendingTeam && pendingTeam.teamKey === teamKey ? pendingTeam : null;
  pendingTeam = null;
}

function stepHtml({ dot, label, html, result = '', tone = '' }){
  return `
    <div class="ps-step">
      <span class="ps-step-dot ${dot}"></span>
      <div class="ps-step-main">
        <div class="ps-step-label">${label}</div>
        <div class="ps-step-title">${html}</div>
      </div>
      <div class="ps-step-result ${tone}">${result}</div>
    </div>`;
}

// What this team's postseason looks like: Status / Locked / In play, its
// path game by game, and each postseason rule as locked, in play or
// missed. Empty for a team outside the field (or out of season).
export function postseasonTeamHtml(teamKey){
  const meta = TEAM_META[teamKey];
  const key = meta && meta.leagueKey;
  if(!POSTSEASON_LEAGUES[key]) return '';
  ensurePostseason(key);
  if(!bracketFor(key)) return '';
  const ctx = activeTeam && activeTeam.teamKey === teamKey ? activeTeam : null;
  const S = snap(key, ctx ? ctx.stage : latestStage(bracketFor(key)));
  const t = S.teams.find(x => x.teamKey === teamKey);
  if(!t) return '';

  const asOf = S.stage < S.latest ? ` · ${S.L.stages[S.stage]}` : '';
  const seed = [t.seed ? `#${t.seed} seed` : '', t.conf, t.record ? `· ${t.record}` : ''].filter(Boolean).join(' ');
  const steps = [stepHtml({ dot: 'field', label: 'Field', html: `<span>${escapeHtml(seed || 'In the field')}</span>`, result: t.isBye ? 'Bye' : '', tone: 'sub' })];
  t.path.forEach(g => {
    const meTop = g.top.team === t;
    const me = meTop ? g.top : g.bot, op = meTop ? g.bot : g.top;
    const label = g.roundName + (g.note && g.note !== g.roundName ? ` · ${g.note}` : '');
    const vs = op.team ? `${badgeOf(op.team)}<span>vs ${escapeHtml(nameOf(op.team, key))}</span>` : '<span>vs TBD</span>';
    if(g.final){
      steps.push(stepHtml({ dot: me.won ? 'win' : 'loss', label: escapeHtml(label), html: vs, result: `${me.won ? 'W' : 'L'} ${me.score}–${op.score}${g.ot ? ' OT' : ''}`, tone: me.won ? 'win' : 'loss' }));
    } else if(g.begun && S.isLatest && S.L.series){
      // A series under way: its tally so far.
      const mine = meTop ? g.scoreA : g.scoreB, theirs = meTop ? g.scoreB : g.scoreA;
      const tally = `${mine > theirs ? 'Leads' : mine < theirs ? 'Trails' : 'Tied'} ${mine}–${theirs}`;
      steps.push(stepHtml({ dot: g.live ? 'live' : 'next', label: escapeHtml(label), html: vs, result: g.live ? `Live · ${tally}` : tally, tone: g.live ? 'live' : 'next' }));
    } else {
      steps.push(stepHtml({ dot: g.live ? 'live' : 'next', label: escapeHtml(label), html: vs, result: g.live ? 'Live' : 'Next', tone: g.live ? 'live' : 'next' }));
    }
  });
  if(t.champion){
    const final = S.games.find(g => g.round === S.N);
    steps.push(stepHtml({ dot: 'champ', label: 'Champion', html: `<span>${key === 'nfl' ? `Won ${escapeHtml((final && final.note) || 'the Super Bowl')}` : escapeHtml(S.L.champTitle)}</span>`, tone: 'accent' }));
  }

  const rules = t.milestones.map(m => `
    <div class="ps-ms${m.possible ? '' : ' missed'}">
      <span class="ps-ms-label">${escapeHtml(m.label)}</span>
      <span class="ps-ms-pts">+${m.pts}</span>
      <span class="ps-ms-state">${m.got ? tagHtml({ label: 'Locked', variant: 'locked' }) : m.possible ? tagHtml({ label: 'In play', variant: 'live' }) : 'Missed'}</span>
    </div>`).join('');

  const cell = (lbl, val, cls) => `<div class="stat-cell"><div class="num ${cls}">${val}</div><div class="lbl">${lbl}</div></div>`;
  // A postseason that doesn't count: the rounds won instead of points,
  // and a plain "No" for whether it counts.
  const scores = postseasonScores(key);
  const won = t.path.filter(g => g.final && (g.top.team === t ? g.top : g.bot).won).length;
  return `
    <div class="modal-section-title">${escapeHtml(scores ? 'Postseason' : `${postseasonYear(key)} Postseason`)}${escapeHtml(asOf)}</div>
    <div class="ps-tp-strip">
      ${cell('Status', escapeHtml(t.status), t.champion ? 'accent' : t.alive ? '' : 'mute')}
      ${scores ? cell('Locked', `+${t.banked}`, 'accent') : cell(S.L.series ? 'Series won' : 'Rounds won', won, '')}
      ${scores ? cell('In play', `+${t.inPlay}`, 'prov') : cell('Counts', 'No', 'mute')}
    </div>
    <div class="ps-tp-card">${steps.join('')}</div>
    ${t.milestones.length ? `<div class="modal-section-title spaced">Postseason points</div><div class="ps-tp-card ps-ms-list">${rules}</div>` : ''}
    <div class="ps-tp-gap"></div>`;
}
