# 古籍影像比对台 · 修复工序签收台

宋版/明版两页高清书影并排同步缩放、方向键连翻找虫蛀的本地比对台，
配修复工序签收台。书页瓦片由服务器现绘现用（手写 PNG 编码器，仓内不放大图包）。

## 运行

```bash
npm start          # http://127.0.0.1:8080
npm test           # 全部测试（API 单元 + 首屏体积 + chromium 端到端）
```

浏览器打开后：首屏只呈古籍清单 → 点选卷册才动态载入双图引擎 →
`←`/`→` 连翻，滚轮缩放（双图同倍），下排签收台落单。
`?legacy=1` 进入旧式对照组，复刻「晚到旧图倒覆 + 位图堆积」。

## 快翻调度取舍与落案

两条思路之间取了**翻页防抖 + 小容量邻页缓存**，但把淘汰与竞态全部收口：

| 风险 | 收口 |
| --- | --- |
| 旧卷在途传输滞留 | 每次换页立刻 `AbortController` 掐断全部在途（含邻页预取），无效传输不滞留 |
| 晚到旧图倒覆 | 解码完成先验代（generation），晚到旧卷立即 `close()` 销毁；呈像只读当前叶键位，结构上杜绝旧卷上屏 |
| 位图堆积撑爆堆 | 三叶容量 LRU（目标叶 + 左右邻叶），淘汰即 `ImageBitmap.close()`；`liveBitmaps` 全程 ≤ 72 |
| 回翻邻页反复重下 | 落定后安静预取左右邻叶入缓存，回翻命中即现 |
| 双图倍率漂移 | 两格画布共用同一 `view.scale`，滚轮任一侧皆同步 |

## 验收工况（chromium 实测）

- 修复版十连快翻：`staleDraws = 0`，停手屏上只现目标叶，`inFlight` 收干为 0
- 十轮百翻收关：堆净增 **0.03 MiB**（红线 16 MiB），失效拉取中止 432 次
- 旧式对照：晚到覆写 216 次、攥位图 264 张——毛病现形，修复版全清零
- 首屏代码 **4701 B**（红线 131 000 B），引擎与书影点选卷册后才载入
- 签收台四路：工艺升版按新版落单、旧投影滞留以服务端版次为准、
  馆长封签/工位排满各自独立立予退回、老回执按号翻查原样不变

## 结构

```
src/server.js            零依赖服务器：静态 + 瓦片 PNG 现合成 + 签收台 API
public/index.html        首屏骨架
public/js/main.js        首屏：只呈古籍清单（动态 import 引擎）
public/js/viewer/        懒加载 chunk：viewer / loader / cache / signoff
public/js/viewer/loader-legacy.js   旧式对照组装载器（?legacy=1）
test/orders.test.js      签收台 API 四路落单与回执不变性
test/size.test.js        首屏 ≤ 131000 B + 引擎懒加载
test/e2e.test.js         chromium 端到端（playwright 驱动）
```

注：本容器为 arm64 无 root，chromium 依赖的 13 个系统库以 deb 解包至
`~/local-libs` 并经 `LD_LIBRARY_PATH` 注入（测试内已自动处理）。
