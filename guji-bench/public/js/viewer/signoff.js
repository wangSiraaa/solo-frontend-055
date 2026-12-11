// 修复工序签收台：读当前卷页叶次与修补法落单；
// 独立查馆长封签锁与修复台空额；工艺升版按新版落单，老回执按号翻查原样不变。
const METHODS = ['补洞', '托裱', '溜口', '揭裱'];

export function mountSignoff(container, { vol, getLeaf }) {
  container.innerHTML = `
    <h2>修复工序签收台</h2>
    <div class="row"><span>当前卷叶</span><b data-ref="where"></b></div>
    <div class="row"><span>修补法</span><select data-ref="method">${METHODS.map((m) => `<option>${m}</option>`).join('')}</select></div>
    <div class="row"><span>馆长封签</span><b data-ref="seal">…</b><button type="button" data-act="seal">落锁/解锁</button></div>
    <div class="row"><span>修复台空额</span><b data-ref="bench">…</b></div>
    <div class="row"><span>工艺版次</span><b data-ref="craft">…</b><button type="button" data-act="bump">工艺升版</button></div>
    <button type="button" class="place" data-act="place">落单签收</button>
    <p class="msg" data-ref="msg"></p>
    <div class="row"><span>回执翻查</span><input data-ref="qid" placeholder="回执号 如 R1001"><button type="button" data-act="query">按号翻查</button></div>
    <pre data-ref="receipt"></pre>`;

  const $ = (sel) => container.querySelector(sel);
  const refs = {
    where: $('[data-ref="where"]'), method: $('[data-ref="method"]'),
    seal: $('[data-ref="seal"]'), bench: $('[data-ref="bench"]'), craft: $('[data-ref="craft"]'),
    msg: $('[data-ref="msg"]'), qid: $('[data-ref="qid"]'), receipt: $('[data-ref="receipt"]'),
  };

  let state = null;

  async function refresh() {
    refs.where.textContent = `${vol.title} · 第 ${getLeaf()} 叶`;
    state = await (await fetch('/api/state')).json();
    const me = state.volumes.find((x) => x.id === vol.id);
    refs.seal.textContent = me.sealed ? '已落锁' : '未封';
    refs.bench.textContent = `空 ${state.bench.capacity - state.bench.used} / ${state.bench.capacity}`;
    refs.craft.textContent = `v${me.craftVersion}`;
  }

  function say(text, ok) {
    refs.msg.textContent = text;
    refs.msg.className = `msg ${ok ? 'ok' : 'err'}`;
  }

  function showReceipt(r) {
    refs.receipt.textContent = JSON.stringify(r, null, 2);
    refs.receipt.classList.add('show');
  }

  container.addEventListener('click', async (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (!act) return;
    if (act === 'place') {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ volumeId: vol.id, folio: getLeaf(), method: refs.method.value }),
      });
      const data = await res.json();
      if (res.status === 201) {
        say(`已签收 · 回执号 ${data.receipt.id} · 工艺 v${data.receipt.craftVersion}`, true);
        showReceipt(data.receipt);
      } else {
        say(`退回：${data.message || data.error}`, false);
      }
      await refresh();
    } else if (act === 'seal') {
      const me = state.volumes.find((x) => x.id === vol.id);
      await fetch(`/api/volumes/${vol.id}/seal`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ locked: !me.sealed }),
      });
      await refresh();
    } else if (act === 'bump') {
      await fetch(`/api/volumes/${vol.id}/craft`, { method: 'POST' });
      await refresh();
    } else if (act === 'query') {
      const res = await fetch(`/api/receipts/${encodeURIComponent(refs.qid.value.trim())}`);
      const data = await res.json();
      if (res.status === 200) {
        say(`回执 ${data.receipt.id} · 原样未动`, true);
        showReceipt(data.receipt);
      } else {
        say('查无此号', false);
      }
    }
  });

  refresh();
  return { refresh };
}
