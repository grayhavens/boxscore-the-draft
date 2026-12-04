// One standings entry's overall stats (js/espn.js's espnEntryStats), and
// the CBB conference order built on them (js/standings-cbb.js's
// compareCbbConferenceRows).
//
// College standings repeat every stat name once per split (overall, home,
// road, vs AP Top 25, vs ranked, vs conference), told apart only by
// `type`. Keyed by name alone, the last split won: every men's college
// basketball record read as its conference record (0-0 before conference
// play) on Home, the team page and the Drafted view, while the Rank view
// (the poll's own record) was right. Real entry, trimmed
// (tests/fixtures/espn-cbb-standings-entry.json, 2026-12-04): Binghamton,
// 6-4 overall, 2-0 at home, 0-0 in conference.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { espnEntryStats } from '../js/espn.js';

const FIX = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/espn-cbb-standings-entry.json'), 'utf8'));

test('college entry: wins/losses/winPercent are the overall record, not the last split', () => {
  const { stats } = espnEntryStats(FIX);
  assert.equal(stats.wins, 6);
  assert.equal(stats.losses, 4);
  assert.equal(stats.winPercent, 0.6);
});

test('college entry: the conference split is kept on its own', () => {
  const { confStats } = espnEntryStats(FIX);
  assert.equal(confStats.wins, 0);
  assert.equal(confStats.losses, 0);
});

test('order of the splits does not matter', () => {
  const reversed = { ...FIX, stats: [...FIX.stats].reverse() };
  const { stats, confStats } = espnEntryStats(reversed);
  assert.equal(stats.wins, 6);
  assert.equal(stats.losses, 4);
  assert.equal(confStats.wins, 0);
});

test('pro-league entry (one copy of each name): read as before', () => {
  const entry = { stats: [
    { name: 'wins', type: 'wins', value: 9 },
    { name: 'losses', type: 'losses', value: 3 },
    { name: 'otLosses', type: 'otlosses', value: 1 },
    { name: 'overall', type: 'total', summary: '9-3-1' },
    { name: 'clincher', type: 'clincher', value: 2 }
  ] };
  const { stats, confStats } = espnEntryStats(entry);
  assert.deepEqual(stats, { wins: 9, losses: 3, otLosses: 1, overall: undefined, clincher: 2 });
  assert.deepEqual(confStats, {});
});

test('missing or empty stats', () => {
  assert.deepEqual(espnEntryStats({}), { stats: {}, confStats: {} });
  assert.deepEqual(espnEntryStats(null), { stats: {}, confStats: {} });
});

test('CBB conference order: conference win%, then overall win%, then name', async () => {
  // standings-cbb.js imports board.js, which needs a DOM; test the
  // comparator through a copy of its source instead of importing it.
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../js/standings-cbb.js'), 'utf8');
  const body = /export function compareCbbConferenceRows\(a, b\)\{([\s\S]*?)\n\}/.exec(src)[1];
  const compare = new Function('a', 'b', body);
  const rows = [
    { teamName: 'B', confWinPercent: 0, winPercent: 0.9 },
    { teamName: 'A', confWinPercent: 0, winPercent: 0.9 },
    { teamName: 'C', confWinPercent: 1, winPercent: 0.4 },
    { teamName: 'D', confWinPercent: 0, winPercent: 0.2 },
    { teamName: 'E', winPercent: 0.95 }
  ];
  assert.deepEqual(rows.sort(compare).map(r => r.teamName), ['C', 'A', 'B', 'D', 'E']);
});
