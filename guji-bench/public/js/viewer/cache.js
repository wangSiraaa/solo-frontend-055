// 小容量邻页位图缓存：LRU，淘汰即销毁位图，绝不让堆里攥着废图
export class BitmapCache {
  constructor(capacity, { onEvict } = {}) {
    this.capacity = capacity;
    this.onEvict = onEvict;
    this.map = new Map();
  }

  get(key) {
    const v = this.map.get(key);
    if (v) { // 触成最新
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  has(key) {
    return this.map.has(key);
  }

  put(key, bmp) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, bmp);
    while (this.map.size > this.capacity) {
      const [k, v] = this.map.entries().next().value; // 最久未用
      this.map.delete(k);
      this.onEvict?.(k, v);
    }
  }

  clear() {
    for (const [k, v] of this.map) this.onEvict?.(k, v);
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}
