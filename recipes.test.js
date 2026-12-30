import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./recipes.js', import.meta.url), 'utf8');
const recipes = runInNewContext(source + '\nbase');

test('內建食譜有 200 道且菜名不重複', () => {
  assert.equal(recipes.length, 200);
  assert.equal(new Set(recipes.map((r) => r.title.trim())).size, recipes.length);
});

test('檢查每道料理的份量、主料、步驟及篩選標籤', () => {
  for (const r of recipes) {
    assert.ok(r.title && r.minutes > 0 && r.servings > 0, r.title);
    assert.ok(r.names.length > 0 && r.names.every((n) => n.trim()), r.title);
    const amounts = r.amounts.split('、');
    assert.equal(amounts.length, r.names.length, r.title);
    assert.ok(amounts.every((a) => a.trim()) && r.seasoning.trim(), r.title);
    assert.ok(r.steps.length >= 2 && r.steps.every((s) => s.trim()), r.title);
    assert.ok(['主食', '配菜', '湯品'].includes(r.category), r.title);
    assert.ok(['簡單', '普通'].includes(r.difficulty), r.title);
  }
});

test('每道都有獨立文章，影片編號有效且不重複', () => {
  const videos = recipes.filter((r) => r.video).map((r) => r.video);
  assert.equal(new Set(recipes.map((r) => r.article)).size, recipes.length);
  for (const r of recipes) assert.ok(Number.isInteger(r.article) && r.article > 0, r.title);
  assert.ok(videos.length >= 188);
  assert.equal(new Set(videos).size, videos.length);
  for (const id of videos) assert.match(id, /^[\w-]{11}$/);
});
