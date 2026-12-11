// 首屏：只呈古籍清单。双图引擎与书影在点选具体卷册后才载入。
const app = document.getElementById('app');

async function boot() {
  const res = await fetch('/api/volumes');
  const { volumes } = await res.json();
  app.innerHTML = '';
  const list = document.createElement('ul');
  list.className = 'shelf';
  for (const v of volumes) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'vol';
    btn.dataset.id = v.id;
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = v.title;
    const m = document.createElement('span');
    m.className = 'm';
    m.textContent = `${v.pages} 叶 · 工艺 v${v.craftVersion}${v.sealed ? ' · 已封签' : ''}`;
    btn.append(t, m);
    btn.addEventListener('click', () => openVolume(v.id));
    li.appendChild(btn);
    list.appendChild(li);
  }
  app.appendChild(list);
}

async function openVolume(id) {
  app.innerHTML = '';
  const tip = document.createElement('p');
  tip.className = 'loading';
  tip.textContent = '双图引擎载入中…';
  app.appendChild(tip);
  // 引擎代码按需载入
  const { mountViewer } = await import('./viewer/viewer.js');
  const res = await fetch('/api/volumes');
  const { volumes } = await res.json();
  const vol = volumes.find((x) => x.id === id);
  app.innerHTML = '';
  mountViewer(app, vol, { onExit: boot });
}

boot();
