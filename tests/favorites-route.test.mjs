// Run with: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFavorites, MAX_FAVORITES, MAX_FAVORITES_BODY_BYTES } from '../worker/favorites.js';

test('a normal list of team keys is kept, duplicates dropped', () => {
  assert.deepEqual(parseFavorites('[]'), { list: [] });
  assert.deepEqual(parseFavorites('["isaac_arsenal","oklahomastate_cbb","isaac_arsenal"]'), { list: ['isaac_arsenal', 'oklahomastate_cbb'] });
});

test('anything not shaped like a team key is refused', () => {
  for(const body of ['{}', '"x"', '[1]', '[""]', '["Arsenal"]', '["a b"]', '["<img>"]', `["${'a'.repeat(41)}"]`, 'nope']){
    assert.equal(parseFavorites(body).status, 400, body);
  }
  assert.equal(parseFavorites(undefined).status, 400);
});

test('too many keys or too big a body is refused', () => {
  const keys = n => JSON.stringify(Array.from({ length: n }, (_, i) => `team_${i}`));
  assert.equal(parseFavorites(keys(MAX_FAVORITES)).list.length, MAX_FAVORITES);
  assert.equal(parseFavorites(keys(MAX_FAVORITES + 1)).status, 400);
  assert.equal(parseFavorites(`["a"${' '.repeat(MAX_FAVORITES_BODY_BYTES)}]`).status, 413);
});
