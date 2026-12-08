# Architecture

Two deployables: a **static site** (repo root, Cloudflare Pages) and a **Cloudflare Worker** (`worker/`).
Pure logic in `js/` is shared by the browser, the worker (wrangler bundles it) and Node tests.

## Main flow

```
                      ┌────────────────────────── browser (iOS PWA / desktop) ──────────────────────────┐
 <group>.boxscore.space│ index.html → js/board.js (boot) → js/group.js (which group, from hostname)        │
                      │   js/access.js (invite code)  js/roster.js (confirmed names)  js/data.js (season) │
                      │   views: Home · Scores · Chat · Standings · Points · team page · Settings · Draft │
                      │   scoring is computed HERE from ESPN tables + League Facts                        │
                      └──────┬───────────────────────┬──────────────────────────┬───────────────────────┘
                             │ direct, no key, CORS   │ direct (KLIPY's rule)     │ ?group=&gc= on every group call
                             ▼                        ▼                           ▼
                    ESPN site API            api.klipy.com (GIFs)     Cloudflare Worker (worker/rundown-proxy.js)
                    standings, schedules,                             ├─ KV LEAGUE_FACTS: facts, adjustments, locks,
                    live games, golf                                  │  favorites, activity, roster, sports, push subs,
                                                                      │  points history, champions, claims, admin log
                                                                      ├─ DO ChatRoom  (/chat/ws, WebSocket, SQLite)
                                                                      ├─ DO DraftRoom (/draft/ws?room=, SQLite, alarms)
                                                                      ├─ edge-cached proxies: TheRundown, TheSportsDB,
                                                                      │  nflverse, NHL api-web, ESPN golf season
                                                                      └─ outbound: Web Push (VAPID), Resend email
 boxscore.space/admin ──(Cloudflare Access)──▶ /api/admin/* (zone route on the same worker)
```

- Scoring lives only in the browser. The worker stores what the browser computes (Activity PUT carries the points
  sample) and what the commissioner marks (facts, adjustments, locks).
- Group state is keyed by `?group=<id>`; The Draft (`thedraft`) sends none and uses un-namespaced keys.

## Modules (static site, `js/`)

- **Loaded on first use, not at launch** (`docs/lazy-load-plan.md`): the draft room (`draft.js` and its files), the
  Commissioner console (`admin.js`, `draft-prep.js`), other groups' draft classes (`seasons/index.js` loads only the
  active group's registry, with a top-level `await`; The Draft's stays static as every group's team catalog), the
  guide's stills (`landing-explainer.js`), ESPN's team lists. Never import `admin.js` statically.
  `tests/launch-graph.test.mjs` (walking imports with `tools/launch-graph.mjs`) keeps these off the launch, holds the
  launch to a budget (115 modules, 1,700 KB, 5 round trips; 108 / 1,620 KB / 5 on 2026-10-18), and fails when a
  launch or first-use module is missing from `SHELL_FILES` (`js/seasons/espn-teams.js` is left out on purpose).
- **Launch hints:** on every launch after a device's first (a `bx-launched` flag in `localStorage`), an inline script just before `board.js` in
  `index.html` adds a `modulepreload` for every launch module, deepest first, so the five-level import chain arrives
  in about one round trip (the gain on a phone is still to be measured; `docs/optimization-report.md`). Not on a
  first visit, where they'd crowd out the CSS. The list is generated (`node tools/launch-graph.mjs --write-hints`)
  and the launch-graph test fails when it drifts.
- **Boot / shell:** `board.js` (entry, `switchView`, Home), `group.js`, `access.js`, `roster.js`, `group-sports.js`,
  `motion.js`, `launch-splash.js`, `page-header.js`, `wide.js` + `wide-query.js` (wide layout), `app-update.js`
  (updates while open), `sw.js` (root).
- **Content:** `data.js` (resolves the active season class), `seasons/*.js` (`the-draft.js`, `2026.js`, `pre-draft.js`,
  `pga.js`, `index.js`), `groups.js` (group registry, shared with worker), `sports.js`.
- **Data fetch:** `espn.js` (ESPN), `api.js` (worker calls, TTL caches), `live-data.js` (team strips, Game Details,
  background refresh), `golf.js` / `golf-api.js`, `nflverse.js`, `nhl-clips.js`, `mlb-stats.js`, `frozen-cache.js`,
  `cache-fresh.js`.
- **Views:** `live-now.js` (Scores), `standings-*.js` (+ shared `standings-flat.js` for NBA/NHL/MLB), `overall.js`
  (Points), `race.js`, `activity.js`, `history.js`, `compare.js`, `team-page.js`, `chat.js`, `settings.js`,
  `guide.js`, `admin.js` (Commissioner), `draft.js` (+ `draft-*.js`), `since.js`, `golf-view.js`.
- **Scoring:** `league-facts.js`, `season-lock.js`, `season-phase.js`, `lines.js`, `scoring-sheet.js`, `rank.js`.
- **Pure (tested):** `draft-rules.js`, `draft-engine.js`, `draft-poll.js`, `draft-sheets.js`, `xlsx.js`,
  `chat-mentions.js`, `lines-math.js`, `race-math.js`, `since-math.js`, `gestures.js`, `team-wide-math.js`,
  `standings-cols.js`, `team-schedule.js` (a failed schedule fetch is null, never "no games"), `activity-snapshot.js`, `scores-status.js`, `refresh-cadence.js`.
- **UI kit:** `ui.js` (leaf), `icons.js`, `escape.js`, `sheet.js`, `motion-fx.js`, `utils.js`. Every sheet opens and closes
  through `openSheetOverlay` / `closeSheetOverlay` (`sheet.js`), which make it a labelled modal dialog, move focus into
  it and back to its opener, and keep the rest of the page `inert` while it's the topmost open sheet.
  Home's team rows and Scores' game cards (`teamRowHtml`, `gameCardHtml`) are `role="button"` with `tabindex="0"`,
  named by their own text; a keydown listener in `board.js` clicks them on Enter and Space, and a card's crest buttons
  leave the focus order.
- **Other pages:** `landing.js` + `landing-explainer.js` (`landing.html`), `system-admin.js` (`admin.html`).

## Worker routes (`worker/rundown-proxy.js` → `route()`)

| Route | Purpose | Auth |
|---|---|---|
| `GET /access/check` | invite code status `{required, ok}` | public |
| `GET /admin/verify` | check commissioner password/token | password header |
| `GET/PUT /facts/<lg>`, `/adjustments/<lg>`, `/lock/<lg>` | League Facts store | PUT: `X-Admin-Password` |
| `GET/PUT /favorites/<drafter>` | favorites per drafter | open (Origin-checked); PUT bounded by `worker/favorites.js`: 8 KB, 100 team-key-shaped strings |
| `GET/PUT /activity` | activity feed + points sample (triggers points alerts), one per season (`?season=`) | group code |
| `GET /points/history` | daily points samples | group code |
| `/chat/ws` | ChatRoom WebSocket | Origin check + group code |
| `/draft/ws`, `GET /draft/result`, `GET /draft/status` | DraftRoom socket, final board, phase (edge-cached 5s) | commissioner frames need `auth` |
| `PUT /draft/schedule`, `PUT /draft/poll`, `PUT /draft/vote` | draft time, time poll, a vote | schedule/poll: password |
| `GET /gif/config` | KLIPY app key | own origins only |
| `GET /push/config`, `/push/device`, `/push/test` | Web Push setup | Origin check |
| `POST /claim`, `GET /roster` | spot claims, confirmed names | public, rate-limited per IP |
| `GET/PUT /sports` | group's shown/drafted sports | PUT: password |
| `GET/PUT/DELETE /champions` | season history | writes: password |
| `/sportsdb/*`, `/teams/*`, fallthrough | TheSportsDB / TheRundown proxies | key held server-side |
| `GET /news/<league>`, `POST /news/refresh` | Perigon "More news" per league (KV), run one batch now | GET: public; POST: password |
| `/nflverse/injuries`, `/nflverse/depth-chart` | nflverse CSV → JSON (CORS proxy) | none |
| `/nhl/score/<date>` | NHL clip ids (CORS proxy) | none |
| `/golf/season/<year>` | condensed FedEx Cup events, stored in KV. **Currently 502s: ESPN returns 403 to Workers (2026-10-15), so the browser builds the season itself (`buildGolfSeason`, `js/golf-api.js`) and this route is unused** | none |
| `/golf/news` | BBC, Golf.com, CBS, Yahoo and ESPN golf RSS merged, cached 30 min, as `{ articles: [{title,url,source,at,text}] }`; the page filters by golfer name (Google News 503s Workers) | none |
| `/api/admin/*` | system admin (`worker/system-admin.js`) | Cloudflare Access JWT |

Group routes are gated by the invite code (`?gc=`) except `/access/check`, `/claim`, `/roster`, `/sports`,
`/admin/verify`. Origins allowed: `boxscorethedraft.pages.dev`, `boxscore.space`, `*.boxscore.space`,
`*.boxscorethedraft.pages.dev`, `http://localhost:8934`.

Worker files: `chat-room.js`, `draft-room.js` (Durable Objects), `web-push.js`, `points-alert.js`,
`draft-time-alert.js`, `claims.js`, `roster.js`, `sports.js`, `champions.js`, `points-history.js`, `golf.js`,
`chat-game.js`, `access-code.js`, `access-auth.js`, `commissioner-token.js`, `auth-guard.js`, `guess-limit.js`, `favorites.js`, `system-admin.js`, `admin-log.js`,
`welcome-email.js`.

## External services

| Service | Used for | Called from | Auth | Caching / limits |
|---|---|---|---|---|
| ESPN hidden site API (`site.api.espn.com`, `site.web.api.espn.com` for golf) | standings, schedules, live state, summaries, golf | browser (worker for golf season) | none | client memory + localStorage; no published rate limit (none known to the owner); keep calls cached |
| TheRundown | fallback for CFB FCS team and College Basketball | worker | `THERUNDOWN_API_KEY` | edge 60s / 1h; comment cites a 20,000 data-point/day budget |
| TheSportsDB V2 | deprecated fallback in `fetchTeamBundle` | worker | `SPORTSDB_API_KEY` | edge 24h / 60s |
| nflverse-data (GitHub releases) | NFL injuries, depth charts | worker (no CORS upstream) | none | edge 2h / 3h; depth chart read as a stream, newest snapshot only |
| Perigon (`api.perigon.io`) | "More news" beyond ESPN on team pages (proof of concept) | worker, daily cron only | `PERIGON_API_KEY` (query param) | free tier ~150 calls/month: 4 searches/day, KV counter stops at 140; edge 6h |
| NHL `api-web.nhle.com` | highlight clip ids | worker | none | edge 5 min |
| Brightcove | resolve NHL clip ids to .mp4 | browser | none | uncached (signed URLs) |
| KLIPY | chat GIFs | browser (required by KLIPY terms) | app key from `/gif/config` | not cached by rule; Testing keys capped at 100 req/h |
| Web Push services | alerts | worker | VAPID keys | — |
| Resend | claim alert + welcome emails | worker | `RESEND_API_KEY` | — |
| Cloudflare Access | system admin login | edge + worker JWT check | `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | — |
| Google Fonts | Space Grotesk, Manrope | browser | none | — |

## Storage

- **KV `LEAGUE_FACTS`:** all small shared state. Keys are prefixed per group (`push@<group>:<drafter>`,
  `roster@<group>`, `size@<group>`, `sports@<group>`, `access@<group>`, `history@<group>:<season>`, `champions@<group>:seasons`,
  `golf:<year>`, `news@<league>`, `news@meta`, `adminlog`, …). The Draft uses the bare prefix.
- **Durable Objects:** `ChatRoom` (one per group), `DraftRoom` (one per room name: `main`, `mock-1`, `mock-<id>`).
  SQLite-backed; migrations `v1`, `v2` in `wrangler.toml`.
- **Browser:** `localStorage` (identity, settings, caches, admin password, invite code), `sessionStorage` (splash),
  Cache Storage (`sw.js`, `boxscore-v52`).

## Deployment

- **Static site:** Cloudflare Pages project `boxscorethedraft`, Git-connected to `grayhavens/boxscore-the-draft`.
  Pages serves the whole repo, so `_redirects` sends the folders the app never loads (`worker/`, `docs/`, `tools/`,
  `tests/`, `.claude/`, `.github/`) and root files like `CLAUDE.md` to `/`; a new top-level folder the app doesn't load goes there too.
  Production branch `main`; build command, output dir and root dir all empty (serves the repo root as is).
  Preview deployments for every branch and PR (with PR comments), on `<branch>.boxscorethedraft.pages.dev`.
  Custom domains: `boxscore.space`, `www.boxscore.space`, `thedraft.boxscore.space`, `seasonticket.boxscore.space`.
  A new group needs its subdomain added to the Pages project. `boxscore.space` → `landing.html`.
  (Read from the Cloudflare API, 2026-10-03.)
- **Worker:** `cd worker && npx wrangler deploy` (name `team-dashboard-rundown-proxy`, `workers_dev = true`, plus
  zone route `boxscore.space/api/admin/*`). Always deploy the worker **before** the site when a change touches both.
- After a worker address change, update `DASHBOARD_WORKER_BASE` in `js/worker-base.js`.
- Bump `APP_VERSION` (`js/version.js`) for on-screen changes; bump `CACHE_NAME` in `sw.js` when the shell changes.

## Related docs

- `docs/espn-migration-plan.md` — why ESPN is primary; data-source history.
- `docs/draft-room-plan.md`, `docs/draft-day-runbook.md` — draft room design and operations.
- `docs/golf-plan.md` — PGA golfers for Season Ticket.
- `docs/design-system-plan.md`, `docs/motion-plan.md`, `docs/delight-plan.md` — UI plans.
- `docs/points-ux-plan.md`, `docs/points-race-plan.md` — Points tab.

---

## Feature reference

Moved verbatim from the previous `CLAUDE.md` (2026-10-03) so the short CLAUDE.md loses nothing. Read the section
for the feature you're touching. Note: "Three views, one page" below predates Scores, Chat and the team page; the
current views are listed under Modules above.

**Single source of truth for content:** `js/data.js` holds `DRAFT_TEAMS` (the active group's 10 people, from `js/groups.js`),
`TEAM_META` (every team's display info, league, owner, and the IDs used to pull live data),
`LEAGUES` (which teams appear under each league tab and in what order), `LEAGUE_SCORING` (each
league's point rules), and `PRIOR_SEASON_DISPLAY_LEAGUES` (`['mlb', 'wnba']` — see below). Adding
or changing a team/league means editing this file; nothing else hardcodes team/league data.

**Groups (friend-group leagues):** one deployment hosts several fully separate 10-drafter groups, each on
its own subdomain `<id>.boxscore.space` (The Draft is `thedraft`). `js/groups.js` is the registry (drafters,
display name) and is shared with the worker; `js/group.js` resolves the active group from the hostname
(`?group=<id>` also works on localhost and Pages previews only). The bare domain `boxscore.space` (and `www.`) is the
platform, not a group: an inline script at the top of `index.html` sends it to `landing.html` (`js/landing.js`), which
lists the groups in its `LANDING_GROUPS` (only Season Ticket now, the one still recruiting) with a link to each subdomain.
Members get a way home: each group's app writes a `bx-group=<id>` cookie on `.boxscore.space` at boot
(`lastGroupCookie` in `js/groups.js`, from `js/group.js`, not from the hidden `?bg=1` copy; a plain host cookie on
dev / preview hosts; only the group id). The landing reads it (`groupFromCookie`) and shows that group's card, "Your
group", over "Find your group"; with no cookie, a quiet "Already in a group?" row links every group in `js/groups.js`.
Both open with the same splash handoff as the group cards.
A group with `open: true` roster spots in `js/groups.js` shows there as a recruiting card (a spots meter, the draft date from `GET /draft/status`, and "Claim a spot ›" opening a claim form inside the card with name and email, both required; no link into its app until its last spot is filled): `POST /claim` (`worker/claims.js`)
stores the request in KV, rate-limited per IP, with no push alert. Every name that can reach the roster (a claim, an
admin add or rename) goes through `safeName` (`js/groups.js`), which drops angle brackets, ampersands, backticks and
backslashes and turns straight quotes curly, so a name can't carry HTML; `applyRoster` cleans names again on read,
covering older records. Instead of a push alert, the claim emails the platform admin (worker secret
`CLAIM_ALERT_EMAIL`, sent through Resend) who claimed and a link to `boxscore.space/admin?group=<id>`, which opens on that group. The admin page lists claims at the top: **Confirm**
(name editable first) gives the person the group's next open spot with no deploy, under that spot's id, in the
`roster@<group>` KV record (`worker/roster.js`). `applyRoster` in `js/groups.js` is how everything reads it: the
worker's chat/draft alerts, the landing count, and the app, where `js/roster.js` applies it at boot from `group.js`
(top-level await: instant from a localStorage copy, and only a device's first launch waits, up to 1.5s, on `GET
/roster`). **Drafter count:** the Roster card's − / + sets how many drafters a group has (`POST /api/admin/roster/size`,
KV `size@<group>` = `{ size, at }`, served as `size` on `GET /roster`). `applySize` in `js/groups.js` drops spots off the END of the list, and only open ones
(`minDrafters` is the floor), so nobody loses a place; the claim flow, chat/draft alerts, the landing count and `js/roster.js` (which trims the `GROUPS` array in place, so `DRAFT_TEAMS` and the board follow) all read it. Locked
once the group's draft leaves the lobby; a room still in the lobby follows at once (`syncGroupSize` in `worker/draft-room.js`, same `at` guard as caps) and a drawn order is kept: removing a spot just moves everyone behind it up one (growing redoes the lottery). A worker deploy is needed before the site shows the control working.
Name pickers hide still-open spots. The roster table on the admin page labels a spot "Commissioner" when `js/groups.js` marks it `commissioner: true` (a label only), otherwise Named or Confirmed. Undo frees a spot. Under the group cards, "Interested in Boxscore?" takes
someone with no group to join (name, email, start a group or join one, an optional note): `POST /interest`
(`worker/interest.js`), platform-wide rather than a group's, bounded like `/claim`, stored in KV `interest`, emailed
to `CLAIM_ALERT_EMAIL` like a claim, and listed on the admin page's Platform view (and its "Needs attention") with
Dismiss (`POST /api/admin/interest/dismiss`). **Deploy the worker first.** Code says "group" because "league" already
means EPL/NFL/etc. Worker state that belongs to a group — facts/adjustments/locks, favorites, activity, the
chat room, draft rooms, the commissioner password (`ADMIN_PASSWORD_<GROUP>` secret) — is keyed by the
`?group=` param the client adds (`withScopeQuery` / `withGroupQuery`); The Draft sends none and keeps its
original un-namespaced keys. `node tools/export-draft.mjs --group <id>` exports another group's finished draft to
`js/seasons/<group>-<year>.js`, registered in `js/seasons/<group>.js` (made on the first export), `js/seasons/index.js`
(`OTHER_GROUP_SEASONS`) and `sw.js`; a group's first class copies teams and scoring from The Draft's newest class and takes its
year, and adds PGA Tour scoring when the group drafted golfers. A group with an invite code needs `--code <code>`; it's sent as `gc` and kept out of the file. localStorage isn't namespaced by group because each subdomain is its own
origin. A group with no draft class yet gets a pre-draft class (`js/seasons/pre-draft.js`): The Draft's teams with the owners
stripped and every team `favoriteOnly`, so Scores, Standings and team pages work, while `PRE_DRAFT` (`js/data.js`)
hides everything drafter-shaped (owner labels, the Standings "Drafted" toggle, the Scores "Drafted" scope). A group's
optional `caps` in `js/groups.js` (`groupCaps`) picks its sports and picks per sport: its draft rooms take them while
in the lobby (`syncCaps`), and its pre-draft class shows only those leagues (standings modules read leagues through
`leagueOf` in `js/data.js`, so a missing one is empty). The Draft has none and keeps `DEFAULT_CAPS`.
The commissioner can change both on Commissioner → Sports with no deploy (see **Group sports** below). PGA Tour golfers
for Season Ticket are planned in `docs/golf-plan.md`. The ESPN
data and proxy edge cache are shared by every group.

**Group sports** (`js/sports.js`, `worker/sports.js`, `js/group-sports.js`): Commissioner → Sports (`js/admin.js`) sets
each sport to Off, Scores (shown on every tab with nobody owning a team: no picks, no scoring rules, no "Drafted"
toggle, and on Home only once you favorite something) or Draft with 1 to 5 picks each. Stored as `sports@<group>` in KV
(`{ sports: { <league>: 0 | n }, at }`), `PUT /sports` with the commissioner password, `GET /sports` public like
`/roster`. Drafted sports are the group's caps for its next draft room: a room in the lobby reads them on every connect,
and a save also pushes them to the `main` and `mock-1` rooms at once (`at` stops a lagging KV read from undoing a
newer save). The app writes them onto the `GROUPS` entry at boot (`caps` and `shown`, read by `groupCaps` /
`groupShown`), the roster's localStorage-first pattern, so a change shows from the next launch. A pre-draft class shows
drafted and scores-only sports (`preDraftClass(caps, shown)`); a drafted class keeps every league it drafted, since
they still score, and gets scores-only leagues added from the catalog (`withScoresOnly`, marked `scoresOnly` on the
`LEAGUES` entry, `isScoresOnly` in `js/data.js`). No record means `js/groups.js` decides. **Deploy the worker first.**

**Group invite code** (`worker/access-code.js`, `js/access.js`): a light gate that keeps outsiders out of a group's own
state (chat, draft room, activity, favorites, facts, points history, push), with no accounts. One shared code per group
(`access@<group>` in KV, like `maple-river-42`), set from the system admin page's Invite code section: **Make a code**
starts in soft mode (the worker logs a missing or wrong code but lets it through), **Enforce** turns the gate on, and
New code / Remove do what they say. 20 different wrong codes from one IP in an hour lock it out of the gate and
`/access/check` (which then says `limited`, and the gate says to wait) through `worker/guess-limit.js`; an old code
resent by a stale device counts once, and a request with no code isn't a guess. The invite link `https://<group>.boxscore.space/#code=<code>` stores the code on the
device (`js/access.js` takes it from the fragment at boot, from `js/group.js`, and leaves other fragment pieces alone);
a device with no code (the Home Screen app starts from `manifest.json`'s fixed `start_url`, with its own storage) gets a
full-screen prompt for it once. `withGroupQuery` adds `?gc=<code>` to every group call, a query param because a
WebSocket can't set headers. The worker gates every group route in `route()` except `/access/check` (public,
`{ required, ok }`), `/claim`, `/roster` and `/admin/verify`. The static site and ESPN data stay public by nature.
A device that has been let in doesn't wait on the network at boot; the check runs behind it and sends the device back
through the prompt only if the code was rotated or enforcing turned on. The welcome email's link carries the code and
`{code}` spells it out; "Open as commissioner" passes it along in the fragment. Records are cached 30s per worker isolate,
so a change takes up to that long, and already-open chat/draft sockets stay connected until they reconnect.
**Deploy the worker first:** an old worker ignores `gc`, which is harmless, but the admin page needs the new route.

**Three views, one page:** `#view-board` (Teams), `#view-standings`, `#view-overall` — toggled by
`switchView` in `js/board.js`, mirrored into the URL query string (`updateUrlParam` in
`js/utils.js`) so state survives a reload/share. `js/board.js` is the boot/orchestration module: it
imports every per-league standings module plus `live-data.js` and `overall.js`, and is the last
script loaded so every other module's `window.*` exports (used by inline `onclick=` handlers in
generated HTML) are already registered when it runs.
Points (`#view-overall`) has its own Leaderboard | Activity | Race | History switch (`?seg=`); the Leaderboard
segment keeps the key `standings` so older links work, and is labelled Leaderboard so it isn't confused with the
Standings tab (the real tables).

**Per-league standings modules** (`js/standings-{epl,cfb,nfl,nba,nhl,mlb,wnba}.js`) each own one
league's Standings-tab rendering (league table + "by drafter" rollup) and a `Person`/`League`
toggle. NBA/NHL/MLB share a common engine (`createFlatStandingsBoard` in `js/standings-flat.js`) —
those three follow an identical naming convention per league (`espnXStandingsCache`,
`fetchEspnXStandingsCached`, `computeXConferenceStandings`, `renderXStandingsRow`,
`computeXDrafterCombined`, `getXStandingsMode`, etc.), with only the sport-specific bits (fetch
function, conference labels, record formatting) passed in from each thin per-league file. EPL and
CFB predate that shared engine and are bespoke. WNBA has no real division/conference structure worth
modeling, so it was moved off `standings-flat` onto a single flat league-wide ranking shaped like
EPL's instead.

During a league's preseason, ESPN's default standings table is the preseason one (exhibition records),
so `fetchEspnFlatStandings` (`js/espn.js`) asks for `seasontype=2` instead whenever the default comes
back `seasonType` 1: every team reads 0-0 until opening night. Each row carries ESPN's own `season`
year, and the core-API division fetches ask for that year rather than the calendar year; for NBA/NHL,
ESPN's 2027 is 2026-27, so the calendar year used to fetch last season's final division records.

Every standings parser reads a team's stats through `espnEntryStats` (`js/espn.js`): overall-season
stats only. College standings repeat each stat name once per split (home, road, vs AP Top 25, vs
conference), told apart by `type` (`vsconf_wins`); keyed by name alone, CBB records read as the
conference record (0-0 before conference play) everywhere but the Rank view, until 2026-12-04. CBB
rows also carry `confWins`/`confLosses`/`confWinPercent`, which order `computeCbbConferenceStandings`
(conference win%, then overall). The CFB and CBB Rank views show the standings record, not the poll's,
which stops at the day the poll came out; so Home, the team page, Rank and Drafted all show one record.

**CFB records** come from ESPN's FBS standings (`fetchEspnCfbFullStandings`), plus one extra row for
NDSU, the drafted FCS team those standings never list. NDSU's record is read from its team schedule
(`fetchEspnCfbTeamRecord` → `parseEspnScheduleRecord`, tests `tests/espn-team-record.test.mjs`): the
schedule's `team.recordSummary`, or a count of finished games if that field is missing. ESPN's
`/teams/{id}?enable=record` stopped sending CORS headers (2026-10-18) and the schedule path still does.
If NDSU's fetch fails, `findCfbRecord` falls back to TheRundown.

**CFB's Top 25 switches polls** (`js/cfb-poll.js`, tests `tests/cfb-poll.test.mjs`): the AP Top 25
until the College Football Playoff committee's first ranking (early November), then the CFP's for the
rest of that season; never both. No date is hardcoded: ESPN's rankings feed gains a `type: 'cfp'` poll
when the committee ranks (`pickCfbPoll`). The rankings cache records `poll` and `season`, and a CFP
poll sticks for its season (`keepCfpPoll`) so the AP's postseason polls don't flip it back; a device
that never saw one asks ESPN's core API (`/rankings/21`, `fetchEspnCfbCfpRankings`) from November to
January. The labels follow the cache (`cfbPollLabels`): the toggle and the All tab read "AP Top 25" or "CFP Top 25",
the team page's stat "AP poll" or "CFP". Display only: no CFB rule scores off a poll. ESPN's
scoreboard ranks follow the CFP on their own once it exists, which is why the table has to as well.

**Live team data** (`js/live-data.js`) fetches/caches/renders each team's stat strip, recent-form
strip and next match (Home's rows, the team page's stat strip, next game and Recent form) and the Game Details sheet,
plus a staggered background refresh loop (`backgroundRefreshTick`: only the teams on Home and an open team page, each once per 5 minutes near a game and 30 otherwise) so open tabs stay current without hammering any API.
The live sweep's per-league scoreboards refresh every minute while a game is live or within 30 minutes of a start, and
otherwise wait until then (at most 15 minutes): `js/refresh-cadence.js`. Pull to refresh still fetches everything at once. Results
are cached in memory and mirrored to `localStorage` so a previously-viewed team opens instantly,
including across sessions.

**When a scoreboard fetch fails** (`fetchEspnScoreboardCached`, Scores' `fetchDayScoreboard`): the last good copy for
that day stays (its `fetchedAt` unchanged) and the next try waits a minute, or none with pull to refresh. Scores
(`js/scores-status.js`) never calls a day empty when a league failed with nothing kept ("Can't reach scores right
now"), and its count line adds "Updated 9:14 AM" when it shows a copy older than two minutes, or "Some leagues
didn't load".

**Data sources** (see `docs/espn-migration-plan.md` for the full history/rationale):
- **ESPN's hidden site API** (`js/espn.js`, `ESPN_SITE_BASE`) is now the primary source for
  standings, rankings, schedule, and live in-game state for every one of the 8 leagues, College
  Basketball included (added 2026-09-17). No key, open CORS, called directly from the browser — no
  worker proxy involved.
- **NHL's own API** (`api-web.nhle.com`, no key, via the worker's `/nhl/score/<date>` route since it
  has no CORS) supplies NHL Game Details' in-app highlight clips — ESPN's NHL summary carries no
  video. Clip ids are resolved to playable .mp4s straight from Brightcove in the browser
  (`js/nhl-clips.js`), uncached since those URLs are signed and expire. Additive only: ESPN stays
  the source for NHL scores/boxscores.
- **PGA Tour golf** (`docs/golf-plan.md`; a commissioner turns it on per group from the Sports screen; Season Ticket has it on): ESPN too. `js/golf.js` parses (shared with the worker),
  `js/golf-api.js` fetches. The browser builds the FedEx Cup season (`buildGolfSeason`, `js/golf-api.js`): calendar from `?dates=<year>0101` (~12KB), finished events condensed by `updateSeason` (`js/golf.js`) and kept in localStorage (`boxscore-golf-season-<year>`, ~220KB; first run reads ~38 leaderboards six at a time). The worker's `/golf/season/<year>` (`worker/golf.js`) does the same into KV (`golf:<year>`) but ESPN 403s Workers, so it is unused until that clears; the live event comes straight from ESPN. A golfer's page news is ESPN's tour feed filtered by tag (ESPN ignores any per-golfer param) plus "More news": stories from the worker's `/golf/news` RSS merge that name the golfer (`golferStories`, full name or a last name of 6+ letters; hidden if none). Use
  the `site.web.api.espn.com` host: `site.api` answers 403 to the worker's requests. The draft pool's golfers are
  `js/golfers.js` (`node tools/golfer-pool.mjs`); a golfer is league `pga` with `espnAthleteId`, not a team id. Scoring: `golfAuto` rules
  (`js/seasons/pga.js`) resolve in `getLeagueRuleTeams` from `golferAwardCounts` (`js/golf.js`), one entry per occurrence;
  the +5 bonus is `golfBonus` in `js/compare.js`. Majors get a Home card (see **Golf majors on Home**); each golfer
  has a page (see **Golfer page**).
- **TheSportsDB** is deprecated as a source: its only remaining caller is `fetchTeamBundle`'s
  fallback branch in `js/live-data.js`, reached when a team with a `sportsdbId` fails to resolve an
  ESPN row on a given refresh.
- **TheRundown** (paid/metered) is kept only as a defensive per-team fallback for a fetch ESPN itself
  fails to resolve on a given refresh (CFB's one FCS team, and now every College Basketball team) —
  not a primary source for any league; its key is private, so it's always proxied through
  `worker/rundown-proxy.js`, never called directly from client JS.

**`worker/rundown-proxy.js`** (Cloudflare Worker, deployed separately from the static site) does
three things, all because they need a private key or shared server-side state that a static site
can't provide: proxies the TheRundown/TheSportsDB-V2 allowlisted endpoints (holding their private
keys server-side), edge-caches every proxied GET (`caches.default`, TTLs in `CACHE_TTL_SECONDS`) so
concurrent viewers collapse into one upstream call instead of one per browser, and serves the League
Facts KV store. Adding a new upstream call: it MUST go through `cachedUpstreamFetch`, and a private
key must never be added to client JS directly — see the comment block at the top of that file
before adding a new route.

**Group chat** (`js/chat.js` + `worker/chat-room.js`): real-time text chat for the drafters — the Chat tab
(`#view-chat`, `?view=chat`), the center button of the bottom tab bar. It's a
real `.view` that `switchView` toggles (calling `setChatActive` in `js/chat.js`), but unlike the other
views it's `position: fixed`, and while the keyboard is up it's sized from `window.visualViewport` so
the iOS keyboard shrinks it instead of covering the composer; the tab bar hides while the keyboard is up (`html.chat-kb`). Messages fan out through one shared Durable Object (SQLite-backed, WebSocket
Hibernation API) reached at `/chat/ws`; KV can't do this (eventual consistency, no push). Same
no-auth trust tier as favorites — sender is whichever drafter `js/identity.js` says you are. The
socket opens at boot so the tab bar's unread badge is live; reconnects resume via `?after=<lastId>`.
On `localhost` the client talks to `wrangler dev` (`ws://localhost:8787`), never the deployed
worker, so local testing can't post into the real room. The first deploy after adding it runs the
`[[migrations]]` entry in `wrangler.toml` — **deploy the worker before the static site**, or the
Chat tab ships pointing at a room that doesn't exist yet.

**Chat reactions** (Slack-style: several per person, one of each emoji): pressing and holding a message (`LONG_PRESS_MS` from `js/utils.js`, the same hold as `js/gestures.js`) or right-clicking it, like iOS Messages, opens a
row of the seven `REACTION_EMOJI` (👍 👎 😂 😮 😢 🔥 😎 — duplicated in `js/chat.js` and
`worker/chat-room.js`, and the worker rejects anything not in its copy); a tap elsewhere closes it. A bubble's text isn't
selectable (the long press is the picker's), so a tap on a text bubble copies it; tapping a pill under a
message toggles your own. The client sends `{type:'react', from, messageId, emoji}` and the room
answers everyone with that message's full reaction set. Reactions live in their own SQLite table (not
on the message) since they change after it's sent, so the `history` frame always carries a snapshot
of every retained message's reactions — a reconnect (`?after=<lastId>`) fetches no old messages and
would otherwise never see a reaction added to one. **Deploy the worker before the static site:** an
old worker silently ignores `react` frames, so the buttons would do nothing.
The system admin page can delete a message for everyone: the room broadcasts `{type:'deleted', messageId}` and
keeps the deleted ids (pruned with the messages) in the `history` frame's `deleted` list, for the same reason, so a
device that was away drops its cached copy.

**Chat mentions** (`js/chat-mentions.js`, pure and shared with the worker and tests): typing `@` in the composer opens a
list of the group above it, and a sent message carries `mentions`, the drafter ids its text tags (ids, since names have
spaces and a roster confirm can rename a spot). The worker keeps only real drafters (`parseMentions`) in a `mentions`
column. Anyone tagged gets a "Josh mentioned you" alert instead of the chat one (`splitRecipients`), its own `mention`
switch in Settings → Alerts, on by default for a device that never set it (`wantsAlert` in `worker/web-push.js`), and
mention alerts stack apart from chat's in `sw.js`. A message that tags you is outlined in gold and the Chat badge reads
`@` while one is unread. `@everyone` is the commissioner's: offered only on a device with the password saved, sent with
it as `auth`, and dropped by the room (the message still posts) unless `checkCommissionerSecret` passes. **Deploy the
worker first:** an old worker ignores `mentions`, so tags would neither highlight nor alert.

**Shared games in chat** (`js/game-card.js`, `worker/chat-game.js`): Game Details' "Share to chat" button posts the
game right away (no caption step) and jumps to the Chat tab. The message's `game` field is a snapshot of the game
at that moment (league, ESPN event id, state, status, both sides' team key/name/abbr/score), shown as a frozen card that
never changes. A small live line under it shows the game now, but only once the score or state has moved on. It
reads "Final" at the end and then stops. It's looked up from ESPN only while the Chat tab is open, at most once a minute
per game, and cached on the message (`m.gameNow`). The worker validates the snapshot (`parseGame`) and writes the
message's text itself (`gameText`), which older app versions show instead of the card and which is the alert body.
Tapping a card opens its Game Details; like any message, a long press (right-click on desktop) opens its reactions. **Deploy the worker
before the static site:** an old worker rejects a message with no text.

**Push alerts** (`js/push.js`, `worker/web-push.js`, the `push`/`notificationclick` handlers in `sw.js`):
Settings → Alerts lets each device opt into "My draft pick" (you went on the clock in a real, non-mock
draft room), "My points" and "Chat messages" (skipped for anyone with the app on screen: `js/chat.js` sends a
`presence` frame the chat room tracks per socket). "My points" (`worker/points-alert.js`, hidden before a group's
first draft) rides on the Activity PUT: once it lands, each drafter its new events touched gets one alert for the batch
(rank moves only for 1st place, at most once a day), opening Points → Activity. Standard Web Push with VAPID and aes128gcm written
on WebCrypto, no dependencies; subscriptions live in `LEAGUE_FACTS` KV per drafter (`push:<drafter>`,
`push@<group>:<drafter>` for other groups). Needs the worker secrets `VAPID_PUBLIC_KEY` /
`VAPID_PRIVATE_KEY` (`node tools/vapid-keys.mjs` makes a pair; never rotate it casually, since that
drops every device's registration). Without them `/push/config` answers null and the section stays
hidden. iPhones only get web push in the Home Screen app, so Safari shows an "Add to Home Screen
first" row instead. The chat unread count also goes on the Home Screen icon (`navigator.setAppBadge`).
**Deploy the worker before the static site.**

**Chat GIFs** (`js/gifs.js`, `js/gif-picker.js`): a GIF button in the chat composer opens a picker
backed by KLIPY (Tenor's API shut down 2026-06-30). **This is the one upstream that deliberately
breaks the "everything goes through the worker" rule above:** KLIPY's integration requirements say
API requests and media loads must come from the user's browser, and that proxying, caching, or
mirroring needs their prior written approval (developers@klipy.com) — so the browser calls
`api.klipy.com` directly and nothing is edge-cached. Because the browser calls KLIPY itself it
necessarily has the app key, so the key can't be hidden from users — but it's kept out of this public
repo: it's the worker secret `KLIPY_APP_KEY`, fetched at runtime from `/gif/config` (which only answers
our own origins), so it can also be rotated without a redeploy. Set it with
`npx wrangler secret put KLIPY_APP_KEY`; for local `wrangler dev` put `KLIPY_APP_KEY=...` in
`worker/.dev.vars` (gitignored). No key = the GIF button stays hidden. Also required by KLIPY: media
URLs used exactly as returned, results in the order returned, "Search KLIPY" as the search placeholder.
A key in Testing mode is capped at 100 requests/hour across everyone; request Production access (free)
in KLIPY's Partner Panel. A GIF message stores `{slug, url, w, h}`; the worker (`parseGif` in
`worker/chat-room.js`) only accepts https URLs on KLIPY's `static*.klipy.com` hosts.

**Draft room** (`js/draft.js`, `js/draft-client.js`, `js/draft-pool.js`, `worker/draft-room.js`): a live
snake draft for the next season, reached from Settings or `?view=draft[&room=<name>]`.
**New teams show the moment the draft ends** (`js/live-class.js`): when the `main` room reports `done` (the
`/draft/status` poll in `js/draft-live.js`, or the room's own socket), each device fetches `/draft/result`, builds the class
with `js/draft-class.js` (the same builder `tools/export-draft.mjs` uses, so keys match) and stores it in localStorage
(`js/live-class-store.js`); `js/seasons/index.js` boots with it as the newest class. The move into it is a full-screen
"building your season" moment (`js/season-entry.js`, `seasonEntryHtml`): your teams' badges drop into wells as a gold bar
follows the real build (at least 2.6s with motion on), then **Enter Boxscore** reloads onto your Home with the launch
splash replayed, or **Not now** closes it (the next launch opens on the class anyway). It opens by itself anywhere except
the draft room, where the Draft Complete card's "Enter the <year> season" button opens it. The class's
year is the year of its last pick (`finishedAt` on status and result); a room whose year already has a committed class
(or a later one) is ignored, and a change in `seq` (a pick edited afterwards) rebuilds it. The room also archives every
finished board by year in its own storage (`archiveBoard`, listed as `boards` on the status, read with
`/draft/result?year=`), so after it's reset for the next draft a new device still builds last year's class; devices keep
one class per year (`liveDraftClasses`), each built on the one before it (`liveClassChain`). Teams no earlier class had
come from ESPN's team lists as saved in the app (`js/seasons/espn-teams.js`, written by `node tools/espn-teams.mjs` before
each season, loaded only during a build): ESPN's `/teams` can't be read from a browser (no CORS) or from the worker (ESPN
answers Cloudflare 403). The export reads the same copy, so keys match. A team the lists can't place gets a plain entry
from its pool record.
Exporting is now optional: it pins a reviewed copy as a committed file, which then takes over. **Deploy the worker first**
(an old one sends no `finishedAt`, so nothing is built). The rules and state
machine are pure modules shared by the browser, the worker and Node tests (`js/draft-rules.js`,
`js/draft-engine.js`); the `DraftRoom` Durable Object holds the authoritative state and the browser only
sends actions and renders what comes back. Commissioner actions need the admin password, which is only
entered on Settings → Commissioner (`js/admin.js`, `?view=admin`; a device that hasn't signed in sees only a quiet "Commissioner sign-in"
link at the bottom of Settings, and the Commissioner row once it has) — one gate for the draft and scoring; the
room signs its socket in with the password saved there. `js/draft.js` and everything under it load on first open (`setDraftActive` in `js/board.js`), modulepreloaded once the app is idle. The console itself (`js/admin.js`, with `js/draft-prep.js`) also loads on first open (`openAdminPage` in `js/board.js`, skeleton rows meanwhile), modulepreloaded when idle only on a device that has signed in; `js/league-facts.js` and `js/season-lock.js` repaint it through `window.renderAdminPage`, and the system admin page's `#commissioner=<token>` link is saved at boot (`takeCommissionerToken` in `js/utils.js`) wherever it lands (`docs/lazy-load-plan.md`). At 900px and up that page is a full-screen sidebar shell (Draft, then one screen per
league, the `desk*` functions, with `?screen=<league>` in the URL and the phone tab bar hidden). The Group settings screen
(screen key `draft`; "Group" on the phone switch) has a "Before the <next> draft" checklist (`js/draft-prep.js`'s
`commissionerChecklist`): sports and picks, last season's board still in the room (reset stays in the room's bar), the
draft time, the group rehearsal (the `mock-1` room's status), finished leagues still to lock, and a room check run from
the page (status answers, a socket connects, the saved password is accepted; nothing changes in the room). Each row has
its state and the button that goes where it's done. It also leads with
a "Needs attention" list (a paused draft, a passed or near draft time with the lobby unready, a poll everyone answered,
a locked league with postseason rules nobody is marked for), flagged in the sidebar too. Under 900px it keeps the phone
column with a Draft/Scoring switch and league chips. Its writes (marks, adjustments, locks, the draft time and poll) carry
a `?note=` saying what changed (`withNote` in `js/utils.js`), and the worker adds that to the system admin log as
`Commissioner`; a write with no note isn't logged. **Deploy the worker first** (an old one ignores the note). See
`docs/draft-room-plan.md` for the design and phase status. **Deploy the worker before the static site.**
Settings' Draft tile offers Mock Draft or Live Draft (`main`); the Home draft card has both too. Mock Draft opens the drafter's
own room, `mock-<id>` (`personalMockRoom`), which nobody else is sent to and which starts with everyone else as a bot;
the group's shared rehearsal room, `mock-1` (`GROUP_MOCK_ROOM`), is opened from Commissioner → Draft. Mock rooms (`isMockRoom`:
`mock`, `mock-*`) are self-serve — the worker signs every socket in as commissioner — and a Durable Object alarm
drafts for their bots after `config.botSeconds`. In every room, the real one included, the alarm drafts for anyone
whose clock runs out (`autoPickTeam`: their queue, else the best team that fits) and turns their auto-draft on
(`isClockTimeout`, the pick's `timeout`), so they're picked for at once from then on until they switch it off; the real
room also pushes them "Your clock ran out". Undoing a timeout pick turns that auto-draft back off.
**Before the draft** (phase `lobby`) there's no separate lobby page: everyone gets the same room, so they can look over
the board and star a queue early. Available shows the pool Load team pool would send (`previewPool`, the same ids)
until the commissioner loads it; the hero counts down to the live room's scheduled start (`startAt`, from
`js/draft-schedule.js`; mock and rehearsal rooms have none) and says where you pick; the lottery reveal fills the
board's column heads. A green dot after a drafter's name in the board's column heads (and the phone board's rows) shows
who has the room open and on screen (`hereDotHtml`, in the lobby and during the draft, not on a finished board): each socket sends
`{ type: 'presence', from, visible }` on connect, on a profile switch and on every visibility change, kept on the
socket's attachment; the room broadcasts `{ type: 'presence', here }` when it changes and when a socket closes. An
old worker ignores the frame, so no dots show until the worker is deployed.
On a phone during the draft, the clock card says when you pick next ("You pick at 2.06 · 8 picks away",
`nextPickText`) and the Board tab leads with **Up next** (`phoneUpNextHtml`): the picks after the one on the clock
through your next one (at least 5, at most two rounds), yours in gold, above the last three rounds. The pick rail
under the phone's clock card (`railHtml`, `snakeRailHtml`) holds every pick and swipes sideways to look back or ahead;
a pick glides it back to the clock (`railFollow`) unless it was touched in the last 6 seconds (`RAIL_IDLE_MS`).
The lobby setup (Start, lottery, Set order, team pool, clock/bots) is the commissioner bar.
A mock lobby drafts in the live room's order once the live lottery is drawn (until that draft is done): the
Durable Object reads `main`'s order (internal `GET .../order`) on connect and on the automatic first draw and hands it
to the reducer as `ctx.liveOrder`; `state.orderSource` is `'live'`, `'drawn'` (re-run on purpose, kept until a reset)
or unset; `'set'` is an order the commissioner put in by hand (lobby **Set order**, `setOrder { order }`, every
drafter once; clears trades, skips the reveal, and a mock room keeps it like a drawn one). The mock lobby's Random order / Live draft order buttons switch between them (`runLottery { live: true }`,
refused `no_live_order` when the live room has none). **Deploy the worker first:** an old worker just draws a random
order.
**Auto-draft** works in both kinds of room: `state.autoDraft` lists drafters the worker picks for
the moment they go on the clock (`AUTO_DRAFT_SECONDS`, 0.75s: a beat so it reads as a pick), from their queue or else the best team that fits, through the
same alarm (`autoPickLimitMs` in `js/draft-rules.js` picks the delay for any room). Each drafter switches their own
(`setAutoDraft`, no password) from under My queue in the room's right column (the My team tab on phones), before or during the draft; the commissioner can switch anyone's from the live
room's Clock & auto-draft settings. It's kept through a lobby reset, and an auto-drafter gets no "You're on the
clock" alert. Picks it makes carry `auto: true`. **Deploy the worker first:** an old worker rejects `setAutoDraft`.
**Home's stack** (`renderHomeStack` in `js/board.js`, pure `js/home-stack-math.js` tested in
`tests/home-stack-math.test.mjs`, `homeStackHtml` / `linkRowHtml` in `js/ui.js`; plan in `docs/home-priority-plan.md`):
everything above your teams on Home goes into one `#home-stack`, in one written order: the Draft card (never folded), the
champion row (21 days), postseason and golf major cards that count for points, the "still being played" row, then
postseasons that don't count (MLB and WNBA while they show a prior season). Within a tier: under way, then field set,
then the champion week; ties go to one where you still have a team alive, then the league tab order (golf last). At most
two show; the rest fold into a "More right now (N)" row naming them, which opens in place (`openHomeMore`, the folded
items stagger in) and stays open until the next launch. Each source hands in an item (`draftHomeItem`,
`postseasonHomeItems`, `golfMajorHomeItem`, `championHomeItem`, `seasonOverlapHomeItem`); every data update that used
to repaint one slot calls `renderHomeStack` (`js/history.js` and `js/season-background.js` through
`window.renderHomeStack`, since `js/board.js` imports them). The live draft banner, the peek banner and Since last time
are outside it.

**Home draft card** (`draftHomeItem` in `js/board.js`, `js/draft-schedule.js`): before a group's first draft
(`ACTIVE_SEASON.preDraft`) Home leads with the draft's start time (or the time poll) in a highlighted card whose foot, "Enter the draft room",
opens the live room (`main`), then a Mock Draft row; it hides
the empty league sections. Any group gets the same card while a scheduled live draft is still ahead, so The Draft's
next draft shows it too. The commissioner sets the time on Commissioner → Draft (`PUT /draft/schedule`,
password-gated); the live room stores it outside the draft state (a lobby reset keeps it) and returns it as
`scheduledAt` on `GET /draft/status`. Before setting it, the commissioner can run a **draft time poll** (`js/draft-poll.js`,
pure and shared with the worker): two or three candidate times entered on Commissioner → Draft (`PUT /draft/poll`,
password-gated), which the card shows in place of "Date to be set" so each drafter can mark every time they can make, or
"None of these work" (`PUT /draft/vote`, no-auth like favorites). The room stores the poll beside the schedule and sends
it on the same status, so the Commissioner page lists who can make each time, with a Use button that sets it as the
draft time. A set time closes the poll on Home; the answers stay on the Commissioner page until the poll is removed.
Setting or moving the time (not clearing it) sends a push alert to every device in the group with alerts on, whichever
switches are set (`worker/draft-time-alert.js`). The payload carries the timestamp and `sw.js` writes the body in the
phone's own time zone.
The card goes away once the draft goes live (the banner takes over) or is done,
and a pre-draft group's card goes away when its draft is exported into a real class. **Deploy the worker first.**
**Download board** exports the board as an .xlsx (Picks / Board / Rosters sheets, `js/draft-sheets.js`),
written by the dependency-free `js/xlsx.js` in the browser — no worker call. Only the commissioner gets it: in
their bar any time (a mid-draft backup) and on the Draft Complete card once it's done. While a draft is live (phase `draft`), every other page shows a tappable "Draft is live" banner back
into the room (`js/draft-live.js`: top of `.board` and under the Chat header). Off the draft view it
polls the worker's `GET /draft/status` (edge-cached 5s; 20s polls while live, 90s otherwise); an old
worker without that route just means no banner.

**One-time tips** (`js/tips.js`, `tipHtml` in `js/ui.js`): a pill at the top of the screen, once per device
(`bx-tip:<id>`), for the gestures nothing on screen shows: "Hold a message to react" (Chat, once it has messages),
"Swipe to see your other teams" (a team page with more than one of your teams), "Pull down to refresh" (a pull view,
a moment after boot). Touch phones only; never under an open sheet; gone on a tap, on doing the gesture (`tipDone`) or
after 8 s. The guide page also ends with **Replay** rows for each league whose playoffs reveal has played on this
device (`window.playoffRevealsSeen` / `replayPlayoffsReveal` in `js/postseason.js`), which forget it was seen and open
the league as the Home card does.

**Feature guide** (`js/guide.js`): two lists, `SECTIONS` and `APP_ROWS`, feed both the first-run tour (cards in
the welcome sheet right after a new device picks its name; its last card turns on push alerts) and Settings → How
Boxscore works (`#view-guide`, `?view=guide`). Before a group's first draft, Home's Draft section links to it too
(`openGuide('board')`, its back link then says Home; `closeGuide` in `js/board.js`). The page is written for someone who's done a fantasy draft but not this
kind: three numbered sections on what's different (you draft whole teams; teams score on how their season ends; blue
live vs gold locked points), each with a still picture of the app, then "Around the app", one tappable row per tab and
setting. The pictures are the landing page's tour scenes drawn finished (`paintSceneStill` in
`js/landing-explainer.js`) for the group's own picks per league (`groupCaps`, else `DEFAULT_CAPS`), with made-up
rivals' names, so they follow the real components and never show a real drafter. In a phone browser the welcome opens
on the Add to Home Screen steps, and the name pick and tour only follow "Continue in browser", since the Home
Screen app runs the welcome again on its first open. On iPhone, whose Home Screen app also has its own storage, a third
step shows the group's invite code (`accessCode()`, big, with Copy) and says it's asked for once more; Android's
installed app shares Chrome's storage, so it gets neither. The admin page's default welcome email says the same. Tour cards are the entries marked `tour`, with their `tourLead`.
**When a feature ships or changes, update its `APP_ROWS` line** (one sentence; `pre` is the text shown before a
group's first draft, `when` hides a row from groups it doesn't apply to). Keep the page short.

**System admin** (`admin.html`, `js/system-admin.js`, `worker/system-admin.js`): the platform owner's page at
`boxscore.space/admin`. It shows each group's draft, chat, activity, alert devices and secrets (present or missing, never
values), sends test alerts and group announcements, and opens any group as commissioner. Its Platform view has a "Before the next
draft" card (`js/draft-prep.js`'s `ownerChecklist`): the app owner's file-changing steps (saved ESPN team lists, draft
rankings via `DRAFT_RANKS_CHECKED`, season outlooks, golfer pool), each with when it was last done and its command; one
that's due (August through October, not done since July) also goes in Needs attention. **Cloudflare Access** does the
login. It guards `boxscore.space/admin*` and `boxscore.space/api/admin/*`, and the worker answers the latter as a zone
route (`wrangler.toml`; `workers_dev = true` keeps the app's workers.dev address alive). The worker still checks the
Access JWT itself (`worker/access-auth.js`), because the same routes are public on workers.dev. "Open as commissioner"
mints a 12-hour token signed with that group's own password (`worker/commissioner-token.js`). The group app takes it from
the `#commissioner=` URL fragment (`js/admin.js`) and stores it in place of a typed password, and every commissioner
check accepts either. Rotating a group's password cancels its tokens. Every commissioner check (REST writes,
`/admin/verify`, the draft room's `auth` frame, chat's @everyone) goes through `worker/auth-guard.js`: 10 different
wrong passwords from one IP in 15 minutes (`worker/guess-limit.js`, KV `authfail:<ip>`, stored hashed) lock that IP
out of every check, a right password included, until the window passes; a stale saved password resent on every
reconnect counts once. `/admin/verify` answers 429 and the sign-in says to wait. It's the one desktop-first page: a sidebar
picks Platform (health tiles, a "Needs attention" queue, every group in a table, the admin log) or one group (summary
strip, claims, the live draft's setup and time poll answers, one Roster table of every spot with an Edit emails mode for
the named spots, invite code, announcement, welcome email with a live preview, alert devices, chat moderation, that
group's log, commissioner writes included); the screen is `?group=<id>` (`platform` for Platform), so Back and reloads
work; under 900px the sidebar becomes a top bar with a picker. Action results
show as a toast, and it refreshes itself every minute while nothing is being typed. The Roster adds a person to an
open spot with no claim, edits a confirmed spot's name or email, and welcomes one person. **`APP_VERSION` lives in
`js/version.js`** (bump it there), which the worker imports too, so `/status` reports the version the worker was
deployed with and the page flags a worker that's behind the site. Every admin POST that changes or sends something
writes a line to the admin log (`adminlog` in KV, `worker/admin-log.js`). Alert devices are listed by a hashed id and
push service (never the endpoint), with Remove for an old one. Its **Welcome email** section (`worker/welcome-email.js`) emails a group's confirmed people (their claim's
email) and any spot named in `js/groups.js` whose email was added there (`emails@<group>` in KV, never the public
file), through Resend from `admin@boxscore.space` (worker secret `RESEND_API_KEY`, domain verified
in Resend), with replies to the admin's Access email. The admin writes its subject, heading (the big title over the message; the
group's name by default, none if left empty, so it works for any note to the group) and body. `welcome@<group>` in KV records who has had it. Confirming a claim sends it
to that person in the same request (`welcome: { subject, heading, body }` on `/api/admin/claims/confirm`, the section's text as it
stands; a "Send the welcome email" checkbox in the confirm row, on by default). A failed send still confirms, and the
section then offers that person. **Deploy the worker first.** Setup, one time:
1. Zero Trust → Access → Applications → add a self-hosted app for `boxscore.space` with paths `admin` and `api/admin`,
   plus a policy allowing only your email.
2. `npx wrangler secret put ACCESS_TEAM_DOMAIN` (e.g. `<team>.cloudflareaccess.com`) and
   `npx wrangler secret put ACCESS_AUD` (the app's Application Audience tag).
3. Deploy the worker (it adds the zone route), then the static site.

Without those secrets the API answers 503. Locally, the `admin-worker` launch config runs `wrangler dev` with
`ADMIN_DEV_BYPASS=1` (honored only while `ACCESS_AUD` is unset) and test passwords, and `/admin.html` on the preview
server talks to it. The group app still verifies commissioner sign-in against the deployed worker, so a locally minted
token only verifies on the local worker.

**League Facts** (`js/league-facts.js`) is how "who won the cup" / "who got relegated" facts get
shared across every drafter instead of living in one person's `localStorage`: marking a fact once in
a league's Results modal credits every drafter who owns an involved team automatically, stored in
Workers KV (`LEAGUE_FACTS_LEAGUES` allowlist). `rankAuto` scoring rules (in `LEAGUE_SCORING`) skip
manual marking entirely and are instead derived live off a loaded standings table (currently EPL
only — see `getLeagueRuleTeams`). `rankAuto: { eliminated: true }` (WNBA "Missing the playoffs") reads ESPN's
"Eliminated" clincher text, the mirror of `clinched`. Every league is on this model; the older per-team
achievements checklist is retired (`js/board.js` deletes its leftover key at boot).

**Daily robot visit** (`.github/workflows/daily-scoring.yml`, `tools/robot-visit.mjs`, `IS_ROBOT` in `js/season.js`;
plan in `docs/server-scoring-plan.md`): at 13:30 UTC each group's app is opened with `?robot=1` in headless Chromium on
GitHub Actions (Playwright installed in the job only). The page runs the same scoring-only boot as the hidden
older-season copy (`IS_SEASON_BACKGROUND` is true for it), on the newest season: standings, postseasons, locks, then
Activity with its Race sample and points alerts, exactly as a phone would. Then it sets `<html data-robot-done>`
(`done`, or `skipped` when the totals never held still) for the job to wait on. It never draws, connects to chat, or
writes `bx-group` / `bx-last-seen`; it counts only on a group's host or dev/preview hosts (`isRobotVisit` in
`js/groups.js`). Season Ticket's invite code is the `GROUP_CODE_SEASONTICKET` Actions secret, passed as `#code=`. A run
that never finishes fails the job (GitHub emails the owner). Scoring stays in the browser because ESPN answers 403 to
Workers (below).

**ESPN from the worker** (`worker/espn-probe.js`): ESPN has answered every Worker request with 403 since 2026-10-15, so
golf's season is built in the browser and the shared ESPN passthrough (`docs/espn-passthrough-plan.md`) is parked. The
daily cron asks ESPN for one small scoreboard and keeps `{ ok, status, at, since }` in KV (`espn-probe`); the system
admin page's ESPN tile shows "From the worker: blocked (403) since …" or "reachable since …".

**Points history** (`worker/points-history.js`): one sample per Central-time day of every drafter's projected and
locked points, for the Points tab's Race segment (`js/race.js` draws it, `js/race-math.js` is its pure math;
`docs/points-race-plan.md`). Scoring only exists in the browser, so
the sample rides on the Activity PUT (`js/activity.js`) and the worker only validates and stores it
(`history[@<group>]:<season>` in KV, served by `GET /points/history`). A day nobody opens the app has no entry.
Writes are skipped when nothing moved: the app sends no PUT when its snapshot matches the server's in all but
`dataAt` and found no events (`js/activity-snapshot.js`), and `recordSample` leaves a day alone when it already
holds the same numbers. Each PUT was two KV writes against the free plan's 1,000 a day.
**Deploy the worker first.**

**On the line** (`js/lines.js`, pure math in `js/lines-math.js`): how close each drafted team is to every placement
rule that scores ("1 game behind Vikings" for Division title, "2 pts clear of the drop"), in games behind for record
leagues and table points for EPL/NHL. It reads the same ranked tables the rules score from (`rankAutoRowTables` in
`js/league-facts.js`), so it always agrees with Live points. The team page's Path to points (`teamPathToPoints`) puts each
rule's line under it, and a drafter's Points breakdown lists their five closest calls. Clinched / out of reach / stuck / safe use games left and
ignore tiebreakers. Only for a league whose season is under way and not locked.

**Phone chrome** (under 900px; css/style.css, `js/page-header.js`): built to read as a native iOS app. The tab bar is a
glass capsule floating above the home indicator (`--tab-bar-h`, glass tokens in css/tokens.css); one spring lens
(`.tab-pill`, `paintTabPill` in `js/board.js`) sits behind the selected tab's icon and label, the selected glyph fills
or gets heavier, and the selected button carries `aria-current="page"`. `js/page-header.js`, besides the shared logo
and Settings button, builds the title bar: a scroll check (one rect read per frame; `window.updateTitleBar` on view switches) shows a glass bar
with the title small and centered (plus the gear) once the tab view's large title has passed under the status bar, sets
`html.title-bar-on` (which hides `.safe-area-top`), and sticky rows sit under it via `--title-bar-h`. Chat and the
draft room keep their own fixed headers. Type follows the iPhone's Text Size: every `--fs-*` token is in rem on
`font: -apple-system-body` (coarse pointers; 17/16 of the browser default elsewhere), with 11px as the floor and
`tests/type-scale.test.mjs` guarding both.

**Wide layout** (900px and up: iPad landscape and desktop; `js/wide.js`, `js/wide-query.js`, css/style.css "Wide
layout", `docs/desktop-redesign-brief.md`): the same page and views, rearranged; under 900px (phones, iPad Split View,
iPad mini portrait) nothing changes. The bottom tab bar becomes a 68px top header (group name left, Settings right; each
view's own logo and Settings button hide). A fixed 96px team rail (`#wide-rail`) lists the displayed drafter's teams by
league (`setRailDrafter`, called from `renderBoard`, so a peek shows theirs) under "All teams" (Home); the open team
page's team is selected with a gold bar, a team with a game on gets a red dot (repainted every 30s), and ↑/↓ inside the
rail moves to the next item and opens it. Chat is the same `#view-chat` beside the page instead of a tab: a 340px column
from 1280px that collapses to a 52px strip (remembered per device, `bx-chat-collapsed`), and a 380px slide-over with a
scrim from 900–1279px (the Chat nav item, Esc or the scrim close it). `setChatActive(active, { beside })` keeps it
connected and marking messages seen while it shows; a `?view=chat` link at these widths lands on Home with chat beside
it. Tab switches crossfade instead of sliding. The layout's sizes are tokens (`--rail-w`, `--wide-head-h`, `--chat-w`,
`--chat-over-w`). The team page lays out on its own at these widths (`renderWideTeamPage`): a hero band (crest on the
team-color orb and glow, standing, name, owner; the live, next or last game as a match card with the opponent's owner;
the "Your points" card linking to Points; the star), then two columns: Season (record, standing, two key stats, then
home/away and scoring splits) and Schedule; Game by game (the season's margins as bars, last 20, capped per league,
`js/team-wide-math.js`; it stands in for a Last 5 strip), Key players (team leaders where the league has player stats;
otherwise a Full squad link) and On the line (every scoring rule from `teamPathToPoints` with its state and line note;
rules out of play hide behind "Show all N rules", remembered per device as `bx-otl-all`), then Results and News. A back link naming where it returns sits above the band, as on Settings, and
no header tab reads as selected while it (or Full schedule / Full squad) shows; Back crossfades, like the way in. It
fetches everything the phone page's tabs fetch, at once; no swipe, compact bar or row transition. A team with no regular-season games yet gets the reduced page (the band, a
note and the schedule). Crossing 900px (an iPad rotating) rebuilds an open team page in the other layout. Home's league
cards fit as many 300px columns as there's room for. Standings: League-view rows become table rows with real stat
columns from the ESPN rows already loaded (`js/standings-cols.js`: W/D/L, GF/GA/GD and PTS for the EPL; W/L/T, PCT,
PF/PA, DIFF and streak for the NFL; PCT, GB and streak for NBA/WNBA/MLB; OTL and PTS for the NHL) under a header row,
with "Drafted by" as its own column; the cells and header are always in the markup and hidden under 900px. A league
picked on its own renders through `wideLeagueBlockHtml` (the phone's per-league blocks and toggles are untouched, and
share its state): no League | Drafted toggle, the real table and a Drafted panel (the phone's Drafted rows, headed with
the league's +5 bonus) show together, the panel beside a single table (EPL, WNBA, and the AP Top 25 for CFB and CBB)
or under the NFL/NBA/NHL/MLB's two conference tables (`confPairHtml`, side by side) with its rows in two columns.
Divisions | Conference is a small pill in the card's header (`widePillHtml`, the postseason switch's pill style). A narrow
table (container query) drops columns marked to give way (`narrow` under 640px, `tiny` under 480px), and every
Standings row is denser. "All" is an overview at every width, phones included (`overviewBlockHtml`): a compact card per league (in a grid
at wide widths), its
top 5 (conference leagues ranked together, `leagueLeaders`) plus the displayed drafter's teams further down after a
dashed gap (`overviewRows`), and "Full table" opening that league; a league on its Postseason view shows just its ladder
card, without the drafted table, and "Full details" opening that league. At wide widths the overview is a grid of
cards where the cards side by side share a height (each row as tall as its tallest card, "Full table" / "Full details" pinned to the bottom; a card with neither,
like PGA's empty one, keeps its own height), and a league on its Postseason view shows rows there instead of the ladder
(`postseasonOverviewHtml` in `js/postseason.js`): the title, the champion card, then the drafted teams in the field,
furthest along first, with seed, the round each is in or went out in, and points banked (top 5, then yours; no owner column, which the league's own view has). A league picked on its own on its Postseason view gets the wide ladder (`ladderWide`, `DIMS.wide` in
`js/postseason.js`): one full-width card with the ladder and scrubber on the left and the drafted table beside it (stacked
when the card is under 1000px), rung labels and points leading each rung on the left, 52px chips with 36px badges,
eight to a row, each game's two chips pulled together on a shared backing (`pairGap` in `js/postseason-math.js`), MLB's
AL and NL halves split by a line with the World Series on it, and the playoffs reveal's grid kept phone-width and
centered (a last row that isn't full centered under the others; a strip without a league logo centers its title and
"of your teams" line too). On phones the All overview keeps the phone ladder. Crossing 900px re-renders Standings. Scores (`js/live-now.js`): no Live /
Upcoming / Completed filter; the day shows as Live, Upcoming and Final groups at once (each hidden when empty; a game
that just ended stays under Live for its two minutes), each league's games a grid of cards (the phone's card markup
restyled in CSS: the time rail becomes the card's header, the timeline's line and node hide, Live cards run a little
larger), and a Monday-to-Sunday week strip replaces the ‹ › arrows (its ‹ › move a week; "Today" appears when today is
off the strip). Each day's count follows the scope chip; the counts come from the same per-day scoreboards, filled a
day at a time after the slate on screen paints (`fillWeekCounts`, kept in `daySlates` for 15 minutes). Game Details
docks in a sticky column beside the cards (`#live-now-detail`) instead of the sheet: `openGameDetail` moves the same
`#game-detail-content` there (`dockTarget` in `js/live-data.js`) and moves it back to the sheet anywhere else, a click
on another card swaps it, and `syncScoresDetail` (after each paint) outlines the selected card, picks a game when none
is showing (live, then final, then upcoming) and refreshes a live one's box score each minute unless a clip is playing.
The column shows only on a day with a game it can open. Crossing 900px re-renders Scores too. Points (`obWideHtml` in `js/overall.js`): no
segments and no hero card. A strip of your numbers (rank and move, projected, locked, live, the gap to first (or your
lead), the scoring rules button); the leaderboard with a column per scoring league from each row's
`leagues` (a cell is that drafter's points there under a neutral `--heat` tint, red when negative; tapping a cell opens
the breakdown with that league unfolded, `obOpenLeague`), a locked/live bar, Live, Total and the rank move; the Race
chart full width under it (drawing no table of its own there) and History ("Past seasons") under that. Activity sits in
a sticky column on the right; a row tap opens that drafter's breakdown in the column instead of the sheet and push
(`obOpenSheet` and `obOpenDetail` branch on `isWide()`, Back reads "Activity"), and Compare opens there too. Under about
1000px of content the column drops under the table. Rows that moved glide as on the phone. Crossing 900px re-renders
Points. Team color
appears only in crests and the hero's orb and glow; the glow falls back to the second color only for near-black teams
(luminance under 0.04, `glowColor`). Settings (`renderSettingsPage` in `js/identity.js`; rows are `settingsRowHtml` from `js/ui.js`; Preview with fake data sits in its
own Preview section, shown to a signed-in commissioner, to a device that has it on, and with `?dev=1` on dev / preview hosts): two columns instead of one
narrow one, the identity card (bigger, with a Switch button) and the device note and version in a sticky column on the
left, the sections on the right with each section's rows joined into one list; rows and choices get hover states. The
two wrappers (`.set-side`, `.set-main`) are `display: contents` under 900px, so the phone page is unchanged. The draft
room and Commissioner are consoles with their own columns (`html[data-console]`, set by `syncChat` in `js/wide.js`):
the rail steps aside for both; Commissioner's console covers the window, chat included (`chatBeside` is false
there), and the draft room sits under the full-width header and beside chat. The guide lines up at the content's left
edge like every other page. Activity rows, Home's postseason cards, filter chips and segmented controls get hover
states (`(hover: hover)` only).

**Team page** (`js/team-page.js`, `docs/delight-plan.md` Phase 2): where every team tap in the app goes (there's no team peek
modal; a golfer gets the same page, see **Golfer page** below). Tapping a team's crest anywhere (a Home or Standings row, a team on a Scores
card, a Compare team) grows what was tapped into the page, crest, name and owner flying into the hero (`teamSource`
picks the parts), and Back shrinks it back; Points' rule and activity rows, which show no crest, push it in. Back says
where it returns to. A 300px hero (status-bar strip included) with the team
orb, that folds into a fixed compact bar as you scroll (one passive listener writes the view's `--y` and `--p`; the notch
cover is off on this page). A swipe from the left edge goes back, as iOS does in a native app (an installed PWA gets no system back gesture): the page follows the finger off to the right over the screen it returns to, riding the crest transition's fixed layer (`bindEdgeBack`; Full schedule and Full squad have it too, back to the page). Swiping sideways anywhere else on the page (the page follows the finger; a drag that starts in a sideways scroller is left to it) moves through your own teams in Home's order (dots under the hero; off
on a team you don't own), replacing `tp` in the URL so Back still goes where the page came from; pulling it down at the
top stretches it (pull to refresh, `js/pull-refresh.js`, is off on this page for that; the first time a page with more than one of your teams opens, a one-time tip says to swipe). The stat strip is Record / Standing / Points (`teamRecordStanding` in `js/live-data.js`), the next
game card shows the opponent with the date and time (no crest for the team itself), Overview leads with the last five games as bars (every result row is on Full schedule),
then Path to points (`teamPathToPoints` in `js/lines.js`: every rule as locked, live, in reach or off, with On the line's
distance as its note). Path to points is folded to a row of state dots and a count until tapped open; the device
remembers the choice (localStorage `bx-ptp-open`).

**Golfer page** (`js/team-page.js` shell, every golf piece from `js/golf-view.js`): a golfer tap anywhere (`openGolfer`:
a Home or Standings row grows into it, a Scores card's headshot, a leaderboard sheet's row, which closes the sheet) opens the
team page with golf in the team's places. A golfer the group lists is their TEAM_META key; anyone else on a leaderboard is
`golfer:<athleteId>` (`golferPageMeta`, no favorite star, works in `?tp=`). Hero: headshot badge, owner · PGA Tour · flag.
Stat strip: FedEx rank, FedEx points, then Points (a drafted golfer) or Wins. The game card is the week's tournament
(`golferWeekCard`: place and score, red while they're on the course; a tap opens the leaderboard). Tabs: Overview (the
prior-season note, Recent form as the last five finishes, `finishForm` in `js/golf.js`: a made cut up, taller the better,
a missed cut down; Path to points, where a rule hit more than once carries every hit, "2 this season"; News), Stats
(season tiles, then the majors), Results (every event). News is the tour's ESPN feed filtered to stories tagging the
golfer (`golferNews`; the feed ignores athlete filters, roundups tagging more than 4 golfers are left out). Wide: the
band's tag row is the FedEx rank, then Season, Results, Event by event (`gameByGameHtml`) and On the line, news under.
Golfers are in the swipe order and the wide rail with your teams. The page repaints when golf data lands
(`setGolferPageRefresher`).

**Since last time** (`js/since.js`, pure `js/since-math.js`, `docs/delight-plan.md` Phase 4): back after 8 hours or
more, one sheet opens, once per return: "Away N days", a summary card (rank, points and locked points against
`bx-last-seen`, the visit baseline written whenever the app is put away, plus your teams' record), up to three one-line
highlights (locks and clinches, postseason games and upsets, a series against one drafter, single games, from each of
your teams' ESPN schedules) and Got it. Nothing stays behind: no swipe stack, no "N updates" pill (both dropped in
December 2026, when people were checking in every few days and the cards and counts piled up). Off before a group's
first draft, while the draft card leads Home or a draft is live, and never over another open sheet. It waits up to 8s
for the ranks, then goes up without them.

**Activity** (`js/activity.js`, Points → Activity): two short lists, "Your points" (your change on the right) and
"Around the league" (who it moved, as one plain line), eight rows each until Show all; a lock's row is gold-washed. No
unread badge on the segment and no filters. Rank-move events stay in the feed (they drive the 1st-place alert) but
aren't listed; the Leaderboard's arrows show those.

**League history** (`js/history.js`, `js/champions.js`, `worker/champions.js`): Points → History shows the newest
champion, every recorded season's final standings and an all-time table (titles, then top-3 finishes, then average
finish). It's hidden until the first season is recorded. The commissioner records the class on screen (the newest, or
last season from its own page once it finishes after a draft), from today's Points ranking, on Commissioner → History, which only appears once every league is locked (or a season is already
recorded). There's no form for seasons before the app (neither group wanted one); the worker and `js/champions.js`
still accept `source: 'manual'` if that comes back. `champions[@<group>]:seasons` in KV, `GET`/`PUT`/`DELETE /champions` (writes need the
commissioner password). Recording the app's season the first time alerts the whole group (every device with alerts
on), Home shows the champion for 21 days, and champions get a title tag on their Points sheet and breakdown.
**Deploy the worker first.**

**Two seasons at once** (`js/season-overlap.js` pure, tested in `tests/season-overlap.test.mjs`; `js/season-background.js`):
a season runs into the next fall, so after a draft last season's MLB and WNBA are still being played. Last season stays
**in play** until it's recorded in History (or January 1 after the newest draft). Meanwhile the app shows the new season,
and every device on it loads a hidden copy of the app on last season (`index.html?season=<id>&bg=1`,
`IS_SEASON_BACKGROUND` in `js/season.js`) 20s after launch and on return to the foreground, at most every 30 minutes,
cut off after 3 minutes. `js/board.js` boots that copy with only the scoring work: fresh standings, the season's own
postseasons, the lock check, one Activity run, then it posts a summary back (`bxSeasonBgSummary`: standings and the
leagues still playing) and is removed. Each season has its own Activity feed (the worker keys it by `?season=`; The
Draft's first season keeps the original key) and Race history; an older season's points alerts lead with its name
("2026/27 · …") and open it. An older season can lock a league only while ESPN still shows its season of that league
(`canLockFor` in `js/season-lock.js`); playoff results score from the class's own postseason year, loaded from ESPN by year
once the current one has moved on (`postseasonRuleTeams`). Home shows one row while it's in play ("2026/27 is still being
played", your place and what's left, tap to open it); the Commissioner's Group settings checklist starts with it, then
asks to record it once every league is done, opening History on that season, where it's recorded like any other.

**Postseason** (`js/postseason.js`, pure `js/postseason-math.js` tested in `tests/postseason-math.test.mjs` and
`tests/postseason-cbb.test.mjs` / `-mlb` / `-wnba` / `-nba` / `-nhl`, the reveal in `js/postseason-reveal.js`): once ESPN has an NFL, CFP, NCAA men's
Tournament, MLB, WNBA, NBA or NHL bracket (`fetchEspnPostseason` in `js/espn.js`, only fetched December through February for football, March
and April for the NCAA), those Standings cards get a Regular | Postseason toggle. Regular is the old card, untouched;
the card opens on Postseason. Postseason is a ladder of every playoff team: it only shows the rounds someone has reached
(`topRung`), the two sides of each game still to play sit together with a gray "v" between them (`matchups`), eliminated
teams stay grayed on the rung where they lost, a scrubber replays the rounds, and the Champion rung becomes a crown card
(the champion's chip, doubled, as its logo, its owner and the title win's points) with a bloom, ripples and a rung pop.
A rung's points are gold once a team has reached it (in the reveal, once the badges land).
Below it, Postseason points (`postseasonDraftedHtml`): every drafter with a team in the field, ranked by the points
their postseason teams have earned between them (gold locked, blue in play), with all of those teams (the eliminated
ones dimmed); tap one to spotlight their chips. The ladder's title is the league logo with
"Playoffs" (the NFL's shield from ESPN; the CFP's emblem and wordmark from `icons/cfp-*.png`, since ESPN has none).
Points come from the group's own `LEAGUE_SCORING` rules matched by label to a round (`milestonesFor`). They also
score on the Points tab with no commissioner mark: `getLeagueRuleTeams` unions marks with `postseasonRuleTeams`
(`js/postseason.js`), which reads the same bracket for the draft class whose season ESPN is serving. It keeps fetching
past February once the league has locked, so a March total keeps the Super Bowl. Marks stay as an override. A chip opens the team page, whose Overview leads with a Postseason section at
the ladder's stage. The ladder updates in place while you scrub; `keepPostseason`/`restorePostseason` carry it across a
Standings re-render.
The toggle is introduced by the **playoffs reveal**: the first time a device opens that league's Standings tab after the
field is set, a ~10s announcement plays in the card (the logo big, then docked; the seeded field; how many of your teams
are in; a loud toggle that flips to Postseason; the logo and badges flying down into the ladder at the field set). Then
the ladder climbs one round at a time (`replayPostseason`, the Replay button's steps) and stops on the latest round, so a
first look during the semifinals walks through each round before it. Until it has played
(`bxPsReveal:<league>:<year>` in localStorage) there's no toggle. It holds Standings re-renders while it runs
(`postseasonRevealBusy`), ends at once on the latest round on a toggle tap, a league switch or leaving the tab, and
reduced motion skips straight there.
Home shows a gold "NFL Playoffs" card per league (`postseasonHomeItems`, in Home's stack) for the whole
postseason and a week past the title game: the current round in its eyebrow (`currentRoundName`: the round being played or
up next, "First Four", "Champion: …"), the viewer's teams in (before the first game) or left, and their live teams' badges.
A pre-draft group (`PRE_DRAFT`) gets no cards: `renderHomeStack` leaves them out until the draft is in.
A tap (`openPlayoffs`) opens Standings on that league, where the reveal plays the first time (it also plays the first time
that league's Standings tab is opened any other way); after that the tap goes straight to the ladder at its latest round.
On the All tab there's no reveal: a league's card has its toggle, on Postseason, from the moment the field is set. The year label
is the class's own season (`seasonLabelYear`: "'26 Season" → 2026). Local dev and Pages previews replay a past season
with `?psyear=2025`, and `?psreveal=1` replays the reveal on every load and tab visit; both stick on the device until
`?psreveal=0` / `?psyear=0`.
**College Basketball** (`mcbb`) runs on the same code with a few differences. Its ladder shows only drafted teams
(`ladderTeams`), a rung per round (Tournament, Round of 32 … Title game, Champion; 7 scrubber stops), and the First Four
are `playIn` games on the Tournament rung: a loser stays there (`Out · FF`, still in the field), a win doesn't move a team
up. A rung whose chips need three rows or more grows to fit (`ladderGeometry`). The reveal opens on the March Madness lockup
(`icons/march-madness.png`, one file for both themes) with "Selection Sunday · Field of 68" and the drafted field captioned by
region and seed (E2). Besides the four tournament rules, `postseasonRuleTeams` scores the miss rule ("Don't make NCAA
tournament", `isMissRule`) for every drafted team outside the field. ESPN names the season by the spring it ends in, so
`postseasonYear('mcbb')` and `seasonLabelYear('mcbb')` ("'26/'27" → 2027) follow that. `?psyear` names the winter, so
`?psyear=2025` replays the 2025 NFL playoffs and CFP and the March 2026 NCAA Tournament together.
**MLB** (`mlb`) plays series: ESPN's scoreboard only answers one day at a time, so `fetchEspnPostseason('mlb')` loads
every day from Sept 26 to Nov 8 so far (`loadDays`, settled days saved per device as `bxPsDay:mlb:<day>`) plus the
final standings for seeds (`parseNflSeeds(…, 6)`), and `seriesEvents` folds each series' games into one event whose score
is series wins. Seeds 1-2 per league are byes (`byeSeeds`, the NFL's is 1). A series between games is `begun`, so the
round reads as under way, and the team page shows its tally ("Leads 2–1"). On the ladder, once a series has a
game in, its tally replaces the pair's "v" ("1–0", read left to right like the chips, the leader's number brighter,
a red dot above while a game is on; snapshot's `series` at the latest stage only, worded by `seriesLine` for screen
readers), so it costs no room. A series that's over keeps its pair on the rung where it was played: the winner
leaves a ghost (`ladderGhosts`, id `<team>~<round>`, grayed like the team it beat) beside the loser, the final count
between them (`matchups` pairs a ghost with its opponent), so a finished round still says who played whom; the ladder
keeps a chip for every ghost of the latest stage, hidden on its winner's spot until its series is over at the stage
shown. As a winner moves up, a few fading copies of its badge trail it (`moveAheadFx`, `.ps-echo`, only with `fxOn()`).
Finished rounds hold two rows of chips (4 pairs), so the ladder is taller once a round is over. On the wide ladder rows are 70px apart (`DIMS.wide.rowH`, the pair backing is 64px) and a two-row rung grows to fit (`ladderGeometry`), so the NBA's and NHL's eight first-round pairs don't overlap. While a game is on (a single game too, which gets the dot on its "v"), the pair's
mark is a button that calls `openGameDetail` for the live game (`liveId`: `seriesEvents` carries the in-progress
game's id, since a series' own id is its first game's) through whichever side is a drafted team, so the Scores
sheet opens in place; with neither side drafted it stays a plain mark. Any league fed through `seriesEvents` gets it (MLB, WNBA, NBA, NHL). MLB's ladder is also split
into AL / NL columns (`sides`: each half of every rung laid out on its own by `rungRows`, the World Series pair
meeting in the middle) under small AL / NL labels (`sidesHtml`) that fade once a champion is crowned. The lockup is `icons/mlb-postseason-*.png`,
drawn for 2026 only (`MLB_LOGOS` by ESPN year; another year has no logo). Its window is Sept 25 through November.
While MLB is in `PRIOR_SEASON_DISPLAY_LEAGUES` the postseason doesn't count (`postseasonScores`): `snap` reads it with no
rules, so the ladder has no rung points, the crown card no points, the drafted table no points columns, the team page
shows Series won / Counts: No, Home's card adds "Doesn't count for points", the Standings note names the postseason,
labels use ESPN's year, and `postseasonRuleTeams` never answers. Once MLB leaves that list, its rules ("Make LCS",
"Make World Series", "Win World Series") score from the ladder too, alongside `js/playoff-series.js`.
**WNBA** (`wnba`) is loaded the same way (every day from Sept 10 to Oct 31 so far, `bxPsDay:wnba:<day>`, folded by
`seriesEvents`): 8 teams, first round (best of 3), semifinals (5), Finals (7), no conferences and no byes. Its seeds are
league-wide, read from the league-level standings (`standings?level=1`, `parseNflSeeds(…, 8)`). The lockup is
`icons/wnba-playoffs-*.svg` for every year: the dark file is the league's on-dark artwork, the light one ours with its
white turned black (the orange stays). Its window is Sept 10 through October. While the WNBA is in
`PRIOR_SEASON_DISPLAY_LEAGUES` it doesn't count, exactly as MLB above; once it leaves, "Reach the semifinals", "Reach
the Finals" and "Win the Finals" score from the ladder.
**NBA** (`nba`) and **NHL** (`nhl`) are loaded the same way (every day from April 10 to June 30 so far,
`bxPsDay:nba-pi:<day>` / `bxPsDay:nhl:<day>`, folded by `seriesEvents`): 16 teams, four best-of-7 rounds, split into East /
West columns like MLB's AL / NL (`sides`). Seeds are ESPN's per conference from the final standings (`parseNflSeeds`).
The NBA's **Play-In** comes first, as its own round (`NBA_PLAY_IN`): a Play-In rung under First Round and a "Play-In"
scrubber stop before "Field" (`stops`). Its six games ("NBA Play-In - East - 7th Place vs 8th Place", "9th Place vs 10th
Place", "8th Seed Game"; ESPN's `play-in-season`) stay single games (`single`, passed through `seriesEvents` as they are).
Seeds 1-6 skip it (`byeSeeds: 6`) and the Play-In stage shows just the Play-In (`hideByes`: their chips wait, hidden,
above the ladder and drop into First Round at the field; the reveal introduces the Play-In's eight); the 7 v 8 loser plays again (`lifeline`), the
9 v 10 winner stays on the Play-In rung for the 8th Seed Game (`holds`), whose sides a replayed stage hides until that
round is over (`after`). At the Play-In stage its teams show where they finished (`place`, from their first game: the
higher place is at home); from the field on, the final standings' seeds (the Play-In's winners 7 and 8, losers 9 and 10).
A single game over never pairs on the ladder (`matchups`). The NHL pairs by division (1-3 per division plus two wild cards); the ladder only follows the pairings ESPN reports. Both
take their conference finals and final patterns and their rules from `PLAYOFF_SERIES_LEAGUES` in
`js/playoff-series-math.js`, so the ladder and `js/playoff-series.js` (which scores the late rounds before the ladder has
a bracket) can't disagree; both find drafted teams by exact nickname (`findFlatTeamKey`), since a substring match took the
Hornets for the Nets. The title is the league's own logo from ESPN with "Playoffs". ESPN names these seasons by the spring
they end in, like the NCAA's, so `?psyear=2025` replays the 2026 playoffs. Their window is April 10 through June.
**Golf majors on Home** (`golfMajorHomeItem` in `js/golf-view.js`, pure `activeMajor` / `majorPoints` /
`majorGolfers` / `majorLeaders` / `pickWeekEvent` in `js/golf.js`, tested in `tests/golf.test.mjs`; plan in
`docs/golf-majors-plan.md`): a group with PGA Tour on gets a card in Home's postseason stack (after those cards,
`renderHomeStack`, repainted through `onGolfData`) for each major from the Monday of its week until a week after its
last round (`majorWindow`). During the week it reads the live leaderboard (`golfStore.current`); the week after, the
finished major from the condensed season. Eyebrow "Starts Thu" / "Round 3" / "Final"; the leader or winner; for a
drafter in a group whose golf scores (`majorsScore`: drafted, not scores-only, not a prior FedEx season) their golfers
in the field, how many made the cut, and their major points, blue in play then gold. Logos and display names are
`MAJORS` in `js/seasons/pga.js` (`icons/major-*.png`, dark-theme copies where the artwork is dark), matched by ESPN's
event name; an unknown major falls back to ESPN's PGA Tour logo. Hidden before a group's first draft, like the
postseason cards. A tap opens the leaderboard sheet (`openGolfEvent`), which pins the drafter's golfers above the field
with each one's major points. ESPN's scoreboard lists an opposite-field event beside The Open with no major flag on
either, so `fetchCurrentGolfEvent` reads each listed event's leaderboard once in such a week (`weekEventsToCheck`) and
`pickWeekEvent` takes the major, else the main event (`primary`). Local dev and Pages previews replay a major with
`?major=masters|pga|usopen|open&majorphase=pre|live|final&majormine=4` (sticky until `?major=0`), whether or not the
group has golf.

**NBA / NHL / MLB playoff rounds** (`js/playoff-series.js`, pure `js/playoff-series-math.js`, tests against
`tests/fixtures/espn-playoffs-*.json`): "Make conference finals / LCS", "Make the final" and "Win the final" score from
ESPN's scoreboard with no commissioner mark (marks still union in). ESPN answers one day per request (date ranges
400), so it samples every third day of the late rounds, then walks the days after the last final-round game until a
series is won (a game's series tally is only as of that game). The round is the game's note headline ("East Finals -
Game 3"), matched by label like the NFL ladder. Settled days are saved per device (`bxPlayoffDay:<league>:<day>`).
The MLB LCS / World Series headlines are expected, not yet seen. The NBA play-in is its own season type and never counts.
A refresh where any day failed keeps the last full answer (a gap isn't a day nothing happened); same for the bowls.

**College football bowls and conference titles** (`js/cfb-bowls.js`, pure `js/cfb-bowls-math.js`, tests against
`tests/fixtures/espn-cfb-bowls-2025.json`): "Make a bowl game", "Win a bowl game" and "Win conference" score from
ESPN's FBS scoreboard, every day December 1 to January 3 (`js/espn-days.js` saves settled days per device, shared with
the NBA/NHL/MLB rounds). A bowl is a post-season game whose headline says "Bowl" and not "College Football Playoff"
(CFP games, even at a bowl, are the ladder's, and don't count as a bowl); a conference title is a regular-season game
headlined "<Conference> Championship". "Don't make a bowl" stays a commissioner mark: 5-7 teams play in bowls, 6-6
teams get left out, and the feed doesn't say which teams are FBS.

**EPL cups and European spots** (`js/epl-cups.js`, pure `js/epl-cups-math.js`, tests against
`tests/fixtures/espn-epl-cups-2025.json`): "Win League Cup" / "Win FA Cup" read the winner of the final (the
competition's calendar gives the day as text, in a window that ends after the game; kept for good once over), and
"Make Champions League (any stage)" / "Make Europa League" read each UEFA competition's league-phase table
(`apis/v2 .../uefa.*/standings?season=<year>`, hourly, from September). ESPN has no qualifying rounds, so "make" means
the main stage; a club dropped from the Champions League into the Europa League's knockout playoff isn't in that
table. A cup winner replaces any commissioner mark (the rules are exclusive); the others union with marks.
Each table's latest good read is saved per device (`bxEplTable:<slug>:<year>`) and restored at launch; a failed read
keeps the last answer (`foldCupRead`), so an offline launch still credits a club's European spot.

**`PRIOR_SEASON_DISPLAY_LEAGUES` (MLB, WNBA):** these leagues' drafted teams don't start scoring
until each league's next season begins, but ESPN's live endpoints only ever return the season
actually being played right now. Until that next season starts, their Standings tab and team pages
show real, live, but non-scoring results — flagged with a note Banner (`bannerHtml({ note: true })`, accent
styling — this is easy to misread as counting if skimmed) rather than hiding the data. Their team
pages also suppress the season-phase pill (`In-Season`/`Pre-Season`/etc.) entirely, since showing
it would read as if the current season counts. The class lists them; each drops off by itself once the class season's regular season has begun,
by ESPN's calendar as `js/season-phase.js` last saved it (`priorSeasonLeagues` in `js/season-overlap.js`, applied in
`js/data.js` at boot), so nobody edits a class file in the spring. ESPN's season year alone isn't enough: it rolls over
the week after the World Series.

**Motion** (`js/motion.js`, `js/launch-splash.js`): tab switches slide toward the tapped tab and the team
page pushes in and pops back out, both on same-document View Transitions (`navigate(kind, update)`; `html[data-nav]` picks the keyframes in css/style.css). `switchView` and the
team page's open/back functions therefore apply their DOM change asynchronously, inside the transition.
**Live effects** (`js/motion-fx.js`, `docs/motion-plan.md`): moments that react to data: the draft room
(`draftEvents` / `playDraftEvents` in `js/draft.js`) and Scores (`playScoreEffects` in `js/live-now.js`: a goal's "+N",
and the final whistle, after which a just-ended game stays on the Live tab for 2 minutes with a W chip) and Points
(`obPlayFlip` / `obPlayLockIn` in `js/overall.js`: the rank shuffle, and your points locking in) and the team page
(`js/team-page.js`: the orb bloom, stat roll, Path to points and form bars once per open; a rule's state change flips;
from a crest on Home, Standings, Scores or Compare, what was tapped grows into the page and Back shrinks it back). A view compares the state it last rendered with the new one, writes
the DOM, then plays the effect. The first render, a reconnect and a hidden tab show the settled state with no effects,
big moments play once per device (`once`), and every effect ends on exactly what the plain render shows. The
launch splash plays once per cold launch (sessionStorage `bx-splash`) and must stay the first thing in
`<body>`. `landing.html` plays the same splash (once per tab session), landing on its header logo. Everything falls back to the old instant switch without View Transitions or with reduced motion.
Opening a group from the landing page flies the landing logo to the center (`js/landing.js`, `#landing-handoff`)
and navigates with `#splash=handoff`; the group's splash then starts mid-timeline from that built mark (an inline
`<head>` script in `index.html` sets `html.splash-handoff` so the first paint already matches). The splash ground grows out
of the tapped group card as the logo flies (`clip-path`, r20 → the screen's corners).

**Landing page** (`landing.html`, `js/landing.js`, docs/delight-plan.md Phase 5): a hero (lines rise once the splash
hands off), two drifting rows of each league's top-ranked teams (`js/draft-ranks.js`, crests from the pre-draft catalog), "Find your group",
the "How it works" scroll tour (`js/landing-explainer.js`), group cards, and a FAQ whose "Which sports do we play?"
answer is filled from `js/sports.js`. Everything the page says about sports and picks is the platform's standard setup
(`DEFAULT_CAPS` in `js/draft-rules.js`), which a commissioner can change; only the group cards are about real groups. The tour is a sticky mini screen with seven scenes, each a
pure function of scroll progress so it scrubs both ways: the desktop draft room (the mini screen turns into a browser
window at a made-up `yourfriends.boxscore.space`: the landing never shows a real group's address; the real clock card and a corner of the real board, `.dr-grid`, filling with picks across leagues until yours
lands), your board filling the standard setup's slots with crests, team pages swiping through three of your teams in three
leagues (each with its league's real Path to points, `pathToPointsHtml`), Scores (`gameCardHtml`), Chat, Points
(live → locked), and the season race (the Points tab's race card, `.race-*`, replaying to a finish between 80 and
110 points as the standings under it re-sort). The group cards wait for the fresh roster (`loadRoster(id, { fresh: true })`, same 1.5s cap) because the spots count is drawn once; a stale cache would show filled spots as open. Under it, "Your league, your rules" (`sportPicksHtml`) shows the standard setup's
sports with their picks each, and what a commissioner can change. Captions with counts follow the setup. Reduced motion: no
scrubbing; each scene shows its end state and the segments switch steps. Sections rise in the first time they're 35%
in view.

**PWA shell:** `manifest.json` + `sw.js` (network-first with a cached-shell fallback, so the app
still opens offline; a launch whose page takes over 3s runs wholly from the cache, never mixing versions) exist because this runs installed on iOS. `index.html`'s `.safe-area-top` fixed
div exists because the installed PWA's translucent status bar shows real page content through it —
a `position: fixed` cover is required there because sticky-positioned content (the Standings filter
row) can flash through a plain top-padding approach during iOS's scroll repaint.

**Updates while open** (`js/app-update.js`): iOS keeps the app alive for hours, so on a return to the foreground after
30+ minutes away it asks for a new `sw.js`. A new version (`controllerchange`) reloads the page at the next safe moment:
Home, Scores, Standings or Points showing, no sheet open, nothing being typed; never the draft room, chat or a team page.
A lazy `import()` that fails (the draft room, the console, the guide's stills) reloads the same way, or shows a "Boxscore
has an update" banner with Reload. At most one automatic reload a minute.

**Android touches:** the manifest has `any` and `maskable` icons plus app `shortcuts` (Scores, Chat, Standings,
Points); push notifications carry a monochrome `badge-96.png` and a double buzz for draft turns. `js/back-button.js`
(Android only) gives the system Back the on-screen back button's job: it keeps one history entry per open sheet and
pushed page, and a Back closes the top sheet (by clicking its backdrop) or taps the page's `.ob-back`.

**More news (Perigon, proof of concept):** a team page's News section shows ESPN headlines first, then up to four
"More news" stories from Perigon. Perigon's free tier (~150 calls/month) rules out per-team or per-view searches, so
`worker/news.js` runs from a daily cron (`[triggers]` in `wrangler.toml`): it walks 14 fixed search chunks round-robin,
4 per run (about every 3.5 days each). A chunk is one OR query of quoted full team names for a league
(`js/news-math.js` builds the names and chunks; the two college leagues share one bucket), with `category=Sports`.
Articles are matched back to teams by full name, or by a nickname no other team shares, then stored per league in
KV (`news@<league>`, newest 8 per team, 14 days). `news@meta` holds the cursor and this month's call count; every call
counts, failures included, and the batch stops at 140. Browsers read `GET /news/<league>` once per league
(`js/news-more.js`, 15 min). With no `PERIGON_API_KEY`, or an old worker, the section simply doesn't appear. Not
done yet: skipping out-of-season leagues, and Perigon's Monitors (webhook) as a way to spend fewer calls.
To run a batch by hand: `POST /news/refresh` with the commissioner password header (same budget rules); add `?reset=1` to clear stored stories first.
Matching is strict on purpose: Perigon returns every article that mentions a team anywhere, so a team counts only when its full name (or a unique nickname) is in the headline or description, or named twice in the summary. A single passing mention doesn't count.
