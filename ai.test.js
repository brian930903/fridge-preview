import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectExpiry, isExpiry, validateRecipes, installAI } from './ai.js';
import express from 'express';
test('只接受明確的有效日期與合法日曆日期', () => {
  assert.ok(isExpiry('2028-02-29', '有效日期 2028.02.29'));
  assert.ok(isExpiry('2027-12-31', 'EXP 2027/12/31'));
  for (const l of [
    'MFG 2027/12/31',
    '製造日期 2027/12/31',
    '最佳賞味期限 2027/12/31',
    '2027.12.31',
    '製造日期 2026 有效日期 2027',
    'EXP',
  ])
    assert.ok(!isExpiry('2027-12-31', l));
  assert.ok(!isExpiry('2027-02-29', 'EXP 2027.02.29'));
});
const recipe = {
  title: '蒸蛋',
  minutes: 18,
  servings: 1,
  category: '配菜',
  difficulty: '簡單',
  ingredients: [{ name: '雞蛋', amount: '1 顆' }],
  seasoning: '水 75 毫升',
  steps: ['打散', '蒸熟'],
};
test('排除無關、重複、格式錯誤或主料缺太多的食譜', () => {
  const stock = new Set(['雞蛋']);
  assert.deepEqual(
    validateRecipes(
      [
        null,
        recipe,
        recipe,
        { ...recipe, title: '甲', minutes: 0 },
        { ...recipe, title: '乙', steps: [] },
        {
          ...recipe,
          title: '丙',
          ingredients: [
            ...recipe.ingredients,
            ...['奶', '肉', '蔥', '蒜'].map((name) => ({ name, amount: '一份' })),
          ],
        },
      ],
      stock,
    ),
    [recipe],
  );
  assert.deepEqual(validateRecipes([recipe], new Set(['白飯'])), []);
});
test('模擬 Gemini，驗證日期及料理端點', async (t) => {
  const app = express();
  const model = {
    models: {
      generateContent: async ({ contents }) => ({
        text: JSON.stringify(
          Array.isArray(contents)
            ? { labels: [{ kind: '製造日期', label: 'MFG 2026-11-10', date: '2026-11-10' }] }
            : { recipes: [recipe] },
        ),
      }),
    },
  };
  installAI(app, model, () => true, express.json());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const post = (route, data) =>
    fetch('http://127.0.0.1:' + server.address().port + '/api/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  assert.equal((await post('recipes', { items: [] })).status, 400);
  assert.equal((await post('date', { image: 'abc' })).status, 400);
  assert.equal((await (await post('date', { image: '/9j/' + 'a'.repeat(120) })).json()).date, '');
  assert.deepEqual((await (await post('recipes', { items: [{ name: '雞蛋' }] })).json()).recipes, [recipe]);
});

test('同一標籤有製造日與有效日只採用後者，兩個期限衝突時留空', () => {
  const mfg = { kind: '製造日期', label: 'MFG 2026/12/20', date: '2026-12-20' };
  const exp = { kind: '有效日期', label: '有效日期 EXP 2027/01/06', date: '2027-01-06' };
  assert.deepEqual(selectExpiry([mfg, exp]), exp);
  assert.equal(selectExpiry([mfg, exp, { ...exp, label: 'EXP 2027/01/05', date: '2027-01-05' }]).date, '');
});
