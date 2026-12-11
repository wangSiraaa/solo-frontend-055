// 古籍影像比对台 · 本地服务器
// 零依赖：静态资源 + 书页瓦片现合成 PNG（仓内不放大图包）+ 修复工序签收台 API
import http from 'node:http';
import zlib from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../public', import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

// ---------------------------------------------------------------- 卷目与状态
const TITLES = [
  '史记', '汉书', '庄子', '楚辞', '说文解字', '资治通鉴',
  '梦溪笔谈', '本草纲目', '茶经', '九章算术', '乐府诗集', '水经注',
];

function initialState() {
  return {
    volumes: TITLES.map((t, i) => ({
      id: `v${String(i + 1).padStart(2, '0')}`,
      title: `${t}（宋明对校本）`,
      pages: 16 + ((i * 7) % 25), // 16..40 叶
      sealed: false,              // 馆长封签锁
      craftVersion: 1,            // 修复工艺版次
    })),
    bench: { capacity: 4, used: 0 }, // 修复台工位
    receipts: new Map(),             // id -> 回执（落单后不再改动）
    seq: 1001,
  };
}

// ---------------------------------------------------------------- PNG 编码
// 手写最小 PNG 编码器（zlib 取自 node 内置），瓦片现绘现用
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function pngEncode(rgb, w, h) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8 位 RGB
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0; // 滤波器 None
    rgb.copy(raw, y * stride + 1, y * w * 3, (y + 1) * w * 3);
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- 瓦片现合成
function hash32(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TILE = 512;

function makePainter(buf, w, h) {
  const px = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
  };
  return {
    fill([r, g, b]) {
      for (let i = 0; i < w * h * 3; i += 3) {
        buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
      }
    },
    rect(x0, y0, rw, rh, color, alpha = 1) {
      for (let y = y0; y < y0 + rh; y++) {
        for (let x = x0; x < x0 + rw; x++) {
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = (y * w + x) * 3;
          buf[i] = Math.round(buf[i] * (1 - alpha) + color[0] * alpha);
          buf[i + 1] = Math.round(buf[i + 1] * (1 - alpha) + color[1] * alpha);
          buf[i + 2] = Math.round(buf[i + 2] * (1 - alpha) + color[2] * alpha);
        }
      }
    },
    ellipse(cx, cy, rx, ry, color) {
      for (let y = Math.floor(cy - ry); y <= cy + ry; y++) {
        for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
          const dx = (x - cx) / rx, dy = (y - cy) / ry;
          if (dx * dx + dy * dy <= 1) px(x | 0, y | 0, color);
        }
      }
    },
  };
}

// 同一 (卷,版,叶,瓦) 永远合成同一张影：栏框、竖排字块、虫蛀、牌记码
function tilePng(volId, ed, page, t) {
  const rnd = mulberry32(hash32(`${volId}|${ed}|${page}|${t}`));
  const buf = Buffer.alloc(TILE * TILE * 3);
  const p = makePainter(buf, TILE, TILE);
  p.fill(ed === 'song' ? [234, 223, 195] : [244, 238, 221]); // 宋版泛黄，明版略白
  const ink = ed === 'song' ? [47, 42, 36] : [58, 51, 43];
  // 栏框
  p.rect(8, 8, TILE - 16, 3, ink, 0.55);
  p.rect(8, TILE - 11, TILE - 16, 3, ink, 0.55);
  p.rect(8, 8, 3, TILE - 16, ink, 0.55);
  p.rect(TILE - 11, 8, 3, TILE - 16, ink, 0.55);
  // 竖排字块（从右往左六列）
  const cols = 6, rows = 9;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      if (rnd() < 0.18) continue; // 阙字
      const gw = 40 + ((rnd() * 8) | 0), gh = 40 + ((rnd() * 8) | 0);
      const x = Math.round(TILE - 60 - c * ((TILE - 100) / cols) - gw / 2);
      const y = Math.round(30 + r * ((TILE - 70) / rows));
      p.rect(x, y, gw, gh, ink, 0.55 + rnd() * 0.4);
    }
  }
  // 虫蛀
  const worms = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < worms; i++) {
    p.ellipse(40 + rnd() * (TILE - 80), 40 + rnd() * (TILE - 80), 6 + rnd() * 22, 4 + rnd() * 16, [91, 74, 51]);
  }
  // 牌记码：底部红条以方格明暗编出 卷/叶/瓦 号，肉眼可辨翻叶
  const code = [+volId.slice(1) || 0, page + 1, t, ed === 'song' ? 0 : 1];
  p.rect(14, TILE - 44, TILE - 28, 30, [122, 31, 31], 0.9);
  for (let i = 0; i < 32; i++) {
    const bit = (code[(i / 8) | 0] >> (i % 8)) & 1;
    if (bit) p.rect(22 + i * 14, TILE - 38, 10, 18, [244, 238, 221], 0.95);
  }
  return pngEncode(buf, TILE, TILE);
}

// ---------------------------------------------------------------- 工具
function send(res, code, obj, headers = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'content-type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- 服务器
export async function startServer(port = 0) {
  let state = initialState();
  const metrics = { tiles: 0, abortedTiles: 0 };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const path = u.pathname;

    // ---- 书页瓦片：现绘现用，带网络抖动；客户端掐断即停手
    if (path.startsWith('/tile/')) {
      const m = path.match(/^\/tile\/([\w-]+)\/(song|ming)\/(\d+)\/(\d+)\.png$/);
      if (!m) return send(res, 404, { error: 'BAD_TILE' });
      const [, vol, ed, page, t] = m;
      metrics.tiles++;
      res.on('close', () => { if (!res.writableEnded) metrics.abortedTiles++; });
      const delay = 25 + Math.floor(Math.random() * 110); // 模拟网速抖动
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return; // 在途被掐，不再绘
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(tilePng(vol, ed, +page, +t));
      }, delay);
      return;
    }

    // ---- 签收台 API
    if (path === '/api/volumes' && req.method === 'GET') {
      return send(res, 200, { volumes: state.volumes });
    }
    if (path === '/api/state' && req.method === 'GET') {
      return send(res, 200, { volumes: state.volumes, bench: state.bench });
    }
    if (path === '/api/reset' && req.method === 'POST') {
      state = initialState();
      return send(res, 200, { ok: true });
    }
    let m;
    if ((m = path.match(/^\/api\/volumes\/([\w-]+)\/seal$/)) && req.method === 'POST') {
      const v = state.volumes.find((x) => x.id === m[1]);
      if (!v) return send(res, 404, { error: 'NO_VOLUME' });
      const body = await readBody(req);
      v.sealed = !!body.locked;
      return send(res, 200, { volume: v });
    }
    if ((m = path.match(/^\/api\/volumes\/([\w-]+)\/craft$/)) && req.method === 'POST') {
      const v = state.volumes.find((x) => x.id === m[1]);
      if (!v) return send(res, 404, { error: 'NO_VOLUME' });
      v.craftVersion += 1; // 工艺升版：此后落单按新版，老回执不动
      return send(res, 200, { volume: v });
    }
    if (path === '/api/orders' && req.method === 'POST') {
      const body = await readBody(req);
      const v = state.volumes.find((x) => x.id === body.volumeId);
      if (!v) return send(res, 404, { error: 'NO_VOLUME' });
      if (!Number.isInteger(body.folio) || body.folio < 1 || body.folio > v.pages) {
        return send(res, 422, { error: 'BAD_FOLIO' });
      }
      // 封签与工位各自独立查验，任一不过立予退回
      if (v.sealed) return send(res, 409, { error: 'SEALED', message: '馆长封签落锁，立予退回' });
      if (state.bench.used >= state.bench.capacity) return send(res, 409, { error: 'CAPACITY', message: '修复台工位排满，立予退回' });
      state.bench.used += 1;
      // 工艺版次以服务端当前为准：客户端旧投影滞留不影响按新版落单
      const receipt = Object.freeze({
        id: `R${state.seq++}`,
        volumeId: v.id,
        title: v.title,
        folio: body.folio,
        method: String(body.method || '补洞'),
        craftVersion: v.craftVersion,
        at: new Date().toISOString(),
      });
      state.receipts.set(receipt.id, receipt);
      return send(res, 201, { receipt });
    }
    if ((m = path.match(/^\/api\/receipts\/(R\d+)$/)) && req.method === 'GET') {
      const r = state.receipts.get(m[1]);
      if (!r) return send(res, 404, { error: 'NO_RECEIPT' });
      return send(res, 200, { receipt: r }); // 按号翻查，原样不变
    }

    // ---- 静态资源
    let fp = path === '/' ? '/index.html' : path;
    fp = normalize(join(ROOT, fp));
    if (!fp.startsWith(ROOT)) return send(res, 403, 'forbidden');
    try {
      const data = await readFile(fp);
      res.writeHead(200, { 'content-type': MIME[extname(fp)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      send(res, 404, 'not found');
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    server,
    port: server.address().port,
    metrics,
    close: () => new Promise((r) => server.close(r)),
  };
}

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  const { port } = await startServer(process.env.PORT ? +process.env.PORT : 8080);
  console.log(`古籍影像比对台 → http://127.0.0.1:${port}`);
}
