// 浏览器端到端：谷歌浏览器内核（chromium）下验证
//   · 修复版：零旧卷覆写、失效拉取及时中止、双图同倍、十轮连翻堆净增 ≤ 16 MiB
//   · 旧式对照（?legacy=1）：未掐旧请求的晚绘覆写与位图堆积
//   · 首屏只呈古籍清单，点选卷册才载入双图引擎
//   · 签收台 UI 全流程
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { chromium } from 'playwright';
import { startServer } from '../src/server.js';

const MIB = 1024 * 1024;
let srv, base, browser;

before(async () => {
  srv = await startServer(0);
  base = `http://127.0.0.1:${srv.port}`;
  const lib = `${os.homedir()}/local-libs`;
  browser = await chromium.launch({
    args: [
      '--no-sandbox', '--disable-dev-shm-usage',
      '--enable-precise-memory-info', '--js-flags=--expose-gc',
    ],
    env: {
      ...process.env,
      LD_LIBRARY_PATH: `${lib}/lib/aarch64-linux-gnu:${lib}/usr/lib/aarch64-linux-gnu:${process.env.LD_LIBRARY_PATH || ''}`,
    },
  });
});

after(async () => {
  await browser?.close();
  await srv?.close();
});

const reset = () => fetch(`${base}/api/reset`, { method: 'POST' });

async function newPage() {
  const page = await browser.newPage();
  page.setDefaultTimeout(30000);
  return page;
}

async function openViewer(page, { legacy = false, vol = 0 } = {}) {
  await page.goto(legacy ? `${base}/?legacy=1` : base);
  await page.waitForSelector('.shelf .vol');
  await page.click(`.shelf .vol >> nth=${vol}`);
  await page.waitForSelector('canvas[data-ed="song"]');
  if (legacy) {
    // 旧式无落定信号：等首叶位图进账且在途排空
    await page.waitForFunction(() => window.__bench && window.__bench.liveBitmaps > 0);
    await page.waitForFunction(() => window.__bench.inFlight === 0);
  } else {
    await page.waitForFunction(() => window.__bench && window.__bench.settledPage === 0);
  }
}

async function rapidFlip(page, times, gap = 25) {
  for (let i = 0; i < times; i++) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(gap);
  }
}

async function waitNewSettle(page, prevSeq) {
  await page.waitForFunction((s) => window.__bench.settleSeq > s, prevSeq);
}

const bench = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__bench)));

// ---------------------------------------------------------------- 首屏与懒加载
test('首屏只呈古籍清单，点选卷册才载入双图引擎与书影', async () => {
  await reset();
  const page = await newPage();
  await page.goto(base);
  await page.waitForSelector('.shelf .vol');

  const count = await page.locator('.shelf .vol').count();
  assert.ok(count >= 10, '十余卷在册');
  assert.equal(await page.locator('canvas').count(), 0, '首屏无书影画布');

  const jsBefore = await page.evaluate(() =>
    performance.getEntriesByType('resource').filter((e) => e.name.endsWith('.js')).map((e) => e.name));
  assert.deepEqual(jsBefore.map((n) => n.split('/').pop()), ['main.js'], '首屏只载 main.js');

  await page.click('.shelf .vol >> nth=0');
  await page.waitForSelector('canvas[data-ed="song"]');
  const jsAfter = await page.evaluate(() =>
    performance.getEntriesByType('resource').filter((e) => e.name.endsWith('.js')).map((e) => e.name));
  assert.ok(jsAfter.some((n) => n.includes('/js/viewer/viewer.js')), '点选后引擎才载入');
  await page.close();
});

// ---------------------------------------------------------------- 修复版快翻
test('修复版：十连快翻零旧卷覆写，失效拉取及时中止，停手只现目标叶', async () => {
  await reset();
  const page = await newPage();
  await openViewer(page);

  const seq = await page.evaluate(() => window.__bench.settleSeq);
  await rapidFlip(page, 10);
  await waitNewSettle(page, seq);

  let m = await bench(page);
  assert.equal(m.settledPage, 10, '停在第十叶');
  assert.equal(m.lastDrawnPage, 10, '屏上只现目标叶');
  assert.equal(m.staleDraws, 0, '零晚到旧图倒覆');
  assert.equal(m.errors, 0, '装载管线无差错');
  assert.ok(m.liveBitmaps > 0, '目标叶位图确已解码入缓存');
  assert.ok(m.liveBitmaps <= m.cacheCap, `位图 ${m.liveBitmaps} 不超缓存红线 ${m.cacheCap}`);

  await page.waitForFunction(() => window.__bench.inFlight === 0);
  m = await bench(page);
  assert.equal(m.inFlight, 0, '无效传输不滞留');
  assert.ok(m.liveBitmaps <= m.cacheCap, '预取收干后位图仍守红线');
  await page.close();
});

test('修复版：双图滚轮缩放倍率同步', async () => {
  await reset();
  const page = await newPage();
  await openViewer(page);

  const box = await page.locator('canvas[data-ed="song"]').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(60);
  }
  let m = await bench(page);
  assert.ok(m.paneScale.song > 1, '滚轮放大生效');
  assert.equal(m.paneScale.song, m.paneScale.ming, '宋明两图倍率同步');

  const box2 = await page.locator('canvas[data-ed="ming"]').boundingBox();
  await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
  await page.mouse.wheel(0, 480);
  await page.waitForTimeout(120);
  m = await bench(page);
  assert.equal(m.paneScale.song, m.paneScale.ming, '明版侧滚轮亦同步');
  await page.close();
});

test('修复版：十轮连翻收关，堆净增 ≤ 16 MiB，失效拉取有中止记录', async () => {
  await reset();
  const page = await newPage();
  await openViewer(page);

  await page.evaluate(() => window.gc());
  const heapBefore = await page.evaluate(() => performance.memory.usedJSHeapSize);

  for (let r = 0; r < 10; r++) {
    const seq = await page.evaluate(() => window.__bench.settleSeq);
    await rapidFlip(page, 10);
    await waitNewSettle(page, seq);
  }
  await page.waitForFunction(() => window.__bench.inFlight === 0);

  await page.evaluate(() => window.gc());
  await page.waitForTimeout(150);
  await page.evaluate(() => window.gc());
  const heapAfter = await page.evaluate(() => performance.memory.usedJSHeapSize);

  const m = await bench(page);
  const growth = heapAfter - heapBefore;
  console.log(`  十轮百翻后堆净增 ${(growth / MIB).toFixed(2)} MiB，活位图 ${m.liveBitmaps}，中止拉取 ${m.aborted} 次`);
  assert.ok(growth <= 16 * MIB, `堆净增 ${(growth / MIB).toFixed(2)} MiB 越过 16 MiB 红线`);
  assert.ok(m.liveBitmaps <= m.cacheCap, '位图不超缓存红线');
  assert.ok(m.aborted > 0, '翻页打断邻页预取，失效拉取被及时中止');
  assert.equal(m.staleDraws, 0, '全程零旧卷覆写');
  assert.equal(m.inFlight, 0, '收关无滞留传输');
  await page.close();
});

// ---------------------------------------------------------------- 旧式对照组
test('旧式对照：未掐旧请求，晚绘覆写与位图堆积现形', async () => {
  await reset();
  const page = await newPage();
  await openViewer(page, { legacy: true });

  await rapidFlip(page, 10);
  await page.waitForFunction(() => window.__bench && window.__bench.inFlight === 0, null, { timeout: 45000 });

  const m = await bench(page);
  console.log(`  旧式：晚到覆写 ${m.staleDraws} 次，攥位图 ${m.liveBitmaps} 张（缓存红线 ${m.cacheCap}）`);
  assert.ok(m.staleDraws > 0, '旧式必有晚到旧图倒覆');
  assert.ok(m.liveBitmaps > m.cacheCap, '旧式位图只进不出，远超红线');
  await page.close();
});

// ---------------------------------------------------------------- 签收台 UI
test('签收台：读当前卷叶落单，升版、封签、工位、回执翻查全流程', async () => {
  await reset();
  const page = await newPage();
  await openViewer(page, { vol: 1 }); // v02

  // 翻三叶 → 第 4 叶
  const seq = await page.evaluate(() => window.__bench.settleSeq);
  await rapidFlip(page, 3);
  await waitNewSettle(page, seq);
  await page.waitForFunction(() => /第 4 叶/.test(document.querySelector('[data-ref="where"]').textContent));

  // 选修补法落单 → v1
  await page.selectOption('[data-ref="method"]', '托裱');
  await page.click('[data-act="place"]');
  await page.waitForFunction(() => /已签收/.test(document.querySelector('[data-ref="msg"]').textContent));
  let msg = await page.textContent('[data-ref="msg"]');
  assert.match(msg, /工艺 v1/);
  const receipt1 = JSON.parse(await page.textContent('[data-ref="receipt"]'));
  assert.equal(receipt1.folio, 4, '读当前叶次落单');
  assert.equal(receipt1.method, '托裱');

  // 工艺升版 → 同卷再落单按 v2
  await page.click('[data-act="bump"]');
  await page.waitForFunction(() => document.querySelector('[data-ref="craft"]').textContent === 'v2');
  await page.click('[data-act="place"]');
  await page.waitForFunction(() => /工艺 v2/.test(document.querySelector('[data-ref="msg"]').textContent));

  // 老回执按号翻查，原样不变
  await page.fill('[data-ref="qid"]', receipt1.id);
  await page.click('[data-act="query"]');
  await page.waitForFunction(() => /原样未动/.test(document.querySelector('[data-ref="msg"]').textContent));
  const old = JSON.parse(await page.textContent('[data-ref="receipt"]'));
  assert.equal(old.craftVersion, 1, '老工序回执不被升版改动');

  // 馆长封签落锁 → 立予退回
  await page.click('[data-act="seal"]');
  await page.waitForFunction(() => document.querySelector('[data-ref="seal"]').textContent === '已落锁');
  await page.click('[data-act="place"]');
  await page.waitForFunction(() => /退回：馆长封签落锁/.test(document.querySelector('[data-ref="msg"]').textContent));

  // 解锁后把修复台填满 → 工位排满立予退回
  await page.click('[data-act="seal"]');
  await page.waitForFunction(() => document.querySelector('[data-ref="seal"]').textContent === '未封');
  await page.evaluate(async () => {
    for (let i = 0; i < 2; i++) { // 已有 2 单占 2 位，再占 2 位即满
      await fetch('/api/orders', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ volumeId: 'v03', folio: 1, method: '补洞' }),
      });
    }
  });
  await page.click('[data-act="place"]');
  await page.waitForFunction(() => /退回：修复台工位排满/.test(document.querySelector('[data-ref="msg"]').textContent));
  await page.close();
});
