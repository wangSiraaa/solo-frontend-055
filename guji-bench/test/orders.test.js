// 修复工序签收台 · 四路落单与回执不变性
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.js';

let srv, base;
before(async () => {
  srv = await startServer(0);
  base = `http://127.0.0.1:${srv.port}`;
});
after(() => srv.close());
beforeEach(async () => {
  await fetch(`${base}/api/reset`, { method: 'POST' });
});

const post = (p, body) =>
  fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });

test('正常落单：回执带当前工艺版次、叶次与修补法', async () => {
  const res = await post('/api/orders', { volumeId: 'v01', folio: 3, method: '托裱' });
  assert.equal(res.status, 201);
  const { receipt } = await res.json();
  assert.equal(receipt.craftVersion, 1);
  assert.equal(receipt.folio, 3);
  assert.equal(receipt.method, '托裱');
  assert.match(receipt.id, /^R\d+$/);
});

test('工艺升版：同一卷册按新版落单，老回执原样不变', async () => {
  const r1 = await (await post('/api/orders', { volumeId: 'v01', folio: 3, method: '补洞' })).json();
  await post('/api/volumes/v01/craft');
  const r2 = await (await post('/api/orders', { volumeId: 'v01', folio: 3, method: '补洞' })).json();
  assert.equal(r2.receipt.craftVersion, 2, '升版后落单按新版');
  const q = await (await fetch(`${base}/api/receipts/${r1.receipt.id}`)).json();
  assert.equal(q.receipt.craftVersion, 1, '老工序回执不被升版改动');
});

test('旧投影滞留：客户端带旧版次，仍按服务端当前新版落单', async () => {
  await post('/api/volumes/v01/craft'); // 服务端已升至 v2
  const res = await post('/api/orders', {
    volumeId: 'v01', folio: 1, method: '溜口', craftVersion: 1, // 客户端投影滞留 v1
  });
  assert.equal(res.status, 201);
  const { receipt } = await res.json();
  assert.equal(receipt.craftVersion, 2, '版次以服务端为准');
});

test('馆长封签落锁立予退回，隔壁未封的照常签收', async () => {
  await post('/api/volumes/v01/seal', { locked: true });
  const sealed = await post('/api/orders', { volumeId: 'v01', folio: 1, method: '补洞' });
  assert.equal(sealed.status, 409);
  assert.equal((await sealed.json()).error, 'SEALED');
  const ok = await post('/api/orders', { volumeId: 'v02', folio: 1, method: '补洞' });
  assert.equal(ok.status, 201, '隔壁未封卷册不受牵连');
});

test('工位排满立予退回，与封签各自独立查验', async () => {
  for (let i = 0; i < 4; i++) {
    const res = await post('/api/orders', { volumeId: `v${String(i + 1).padStart(2, '0')}`, folio: 1, method: '补洞' });
    assert.equal(res.status, 201);
  }
  const full = await post('/api/orders', { volumeId: 'v05', folio: 1, method: '补洞' });
  assert.equal(full.status, 409);
  assert.equal((await full.json()).error, 'CAPACITY');
  await post('/api/volumes/v06/seal', { locked: true });
  const both = await post('/api/orders', { volumeId: 'v06', folio: 1, method: '补洞' });
  assert.equal((await both.json()).error, 'SEALED', '封签与工位互不相干');
});

test('回执按号翻查：历经升版与封签后原样不变', async () => {
  const r1 = await (await post('/api/orders', { volumeId: 'v01', folio: 5, method: '揭裱' })).json();
  await post('/api/volumes/v01/craft');
  await post('/api/volumes/v01/seal', { locked: true });
  const q = await (await fetch(`${base}/api/receipts/${r1.receipt.id}`)).json();
  assert.deepEqual(q.receipt, r1.receipt, '回执一字不动');
});
