// 旧式装载器（对照组，?legacy=1 启用）：复刻被修掉的毛病——
// 不掐在途旧卷、不验代、晚到旧图直接盖屏、位图只进不出。
// 仅用于在浏览器里验证「晚绘覆写 + 位图堆积」，修复版请走 loader.js。
export function createLegacyLoader({ vol, eds, tileN, metrics, drawTile }) {
  const store = new Map(); // 无界、从不销毁：位图堆积
  let gen = 0;

  const keyOf = (ed, p, t) => `${vol.id}:${ed}:${p}:${t}`;
  const urlOf = (ed, p, t) => `/tile/${vol.id}/${ed}/${p}/${t}.png`;

  function load(p) {
    gen++;
    for (const ed of eds) {
      for (let t = 0; t < tileN; t++) {
        metrics.inFlight++;
        metrics.fetched++;
        fetch(urlOf(ed, p, t))
          .then((r) => r.blob())
          .then((b) => createImageBitmap(b))
          .then((bmp) => {
            metrics.decoded++;
            metrics.liveBitmaps++;
            store.set(keyOf(ed, p, t), bmp);
            drawTile(p, ed, t, bmp); // 无论此刻停在哪叶，到了就画 → 晚到旧图倒覆
          })
          .catch(() => {})
          .finally(() => { metrics.inFlight--; });
      }
    }
  }

  return {
    interrupt() { /* 旧式不掐任何在途请求 */ },
    load,
    dispose() {},
    store,
    get(key) { return store.get(key); },
    get gen() { return gen; },
  };
}
