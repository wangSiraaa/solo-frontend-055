// 首屏代码体积红线：十三万一千字节
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';

const FIRST_SCREEN = ['public/index.html', 'public/styles.css', 'public/js/main.js'];
const LIMIT = 131000;

test('首屏代码压进十三万一千字节', async () => {
  let total = 0;
  for (const f of FIRST_SCREEN) {
    total += (await stat(new URL(`../${f}`, import.meta.url))).size;
  }
  assert.ok(total < LIMIT, `首屏 ${total}B 越过 ${LIMIT}B 红线`);
  console.log(`  首屏合计 ${total} B（红线 ${LIMIT} B）`);
});

test('双图引擎属懒加载 chunk，不计入首屏', async () => {
  const { readFile } = await import('node:fs/promises');
  const main = await readFile(new URL('../public/js/main.js', import.meta.url), 'utf8');
  assert.match(main, /import\(['"]\.\/viewer\/viewer\.js['"]\)/, '引擎必须走动态 import');
  assert.doesNotMatch(main, /import\s+.*viewer\/viewer\.js/, '引擎不得静态引入首屏');
});
