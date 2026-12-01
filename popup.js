// ============================================================================
// M3U8 Harvester — 弹窗逻辑
// ============================================================================

const $ = (id) => document.getElementById(id);

const state = {
  settings: null,
  items: [],
  links: [],
  running: false,
  queued: 0,
  active: 0,
  tab: 'links',
  withSource: false,
  lastPick: null,
};

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

async function send(msg) {
  try {
    return await chrome.runtime.sendMessage(msg);
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1600);
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function hostOf(u) {
  try {
    return new URL(u).host || '';
  } catch {
    return '';
  }
}

function short(u, n = 90) {
  if (!u) return '';
  return u.length > n ? u.slice(0, n) + '…' : u;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 兜底：老式 execCommand
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

const STATUS_TEXT = {
  pending: '排队中',
  sniffing: '嗅探中',
  success: '成功',
  failed: '失败',
};

const STATUS_CLASS = {
  pending: 'idle',
  sniffing: 'run',
  success: 'ok',
  failed: 'err',
};

function renderHeader() {
  const dot = document.querySelector('.dot');
  const busy = state.running || state.active > 0 || state.queued > 0;
  dot.classList.toggle('on', busy);

  let sub = '等待嗅探';
  if (busy) {
    const parts = [];
    if (state.active) parts.push(`${state.active} 个页面嗅探中`);
    if (state.queued) parts.push(`${state.queued} 个排队`);
    sub = parts.join(' · ') || '运行中';
  } else if (state.links.length) {
    sub = `已捕获 ${state.links.length} 条链接`;
  }
  $('subtitle').textContent = sub;
  $('subtitle').title = sub;

  $('cnt-links').textContent = String(state.links.length);
  $('cnt-tasks').textContent = String(state.items.length);

  const total = state.items.length;
  const done = state.items.filter((i) => i.status === 'success').length;
  const bad = state.items.filter((i) => i.status === 'failed').length;
  $('task-stat').textContent = total
    ? `${done}/${total} 成功${bad ? ` · ${bad} 失败` : ''}`
    : '队列空闲';

  $('btn-stop').disabled = !busy;
  $('btn-retry').disabled = bad === 0;
  $('btn-clear-tasks').disabled = total === 0;
  $('btn-copy-all').disabled = state.links.length === 0;
  $('btn-export').disabled = state.links.length === 0;
  $('btn-clear-links').disabled = state.links.length === 0;

  $('foot-state').textContent = busy
    ? `运行中：${state.active} 嗅探 / ${state.queued} 排队`
    : total
      ? `已完成 ${done}/${total}`
      : '就绪';
}

function renderLinks() {
  const list = $('links-list');
  list.textContent = '';

  if (!state.links.length) {
    $('links-hint').textContent =
      '还没有捕获到链接。打开一个列表页，或点「扫描当前页」。';
    $('links-hint').style.display = '';
    return;
  }
  $('links-hint').style.display = 'none';

  state.links.forEach((l, i) => {
    const li = document.createElement('li');
    li.className = 'item';

    const head = document.createElement('div');
    head.className = 'item-head';

    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = String(i + 1);

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = l.title || hostOf(l.pageUrl || '') || '视频';
    title.title = l.title || '';

    head.append(idx, title);

    const tag = document.createElement('span');
    tag.className = 'badge ' + (l.weak ? 'warn' : 'ok');
    tag.textContent = l.weak ? '未校验' : '已验证';
    head.appendChild(tag);

    const url = document.createElement('div');
    url.className = 'url';
    url.textContent = short(l.url, 160);
    url.title = l.url;

    const meta = document.createElement('div');
    meta.className = 'meta';
    const src = document.createElement('span');
    src.textContent = '来源 ' + (hostOf(l.pageUrl || '') || '-');
    src.title = l.pageUrl || '';
    const t = document.createElement('span');
    t.textContent = fmtTime(l.capturedAt);
    meta.append(src, t);

    const acts = document.createElement('div');
    acts.className = 'acts';

    const bCopy = document.createElement('button');
    bCopy.className = 'btn ghost';
    bCopy.textContent = '复制';
    bCopy.addEventListener('click', async () => {
      const ok = await copyText(l.url);
      toast(ok ? '已复制链接' : '复制失败');
    });

    const bOpen = document.createElement('button');
    bOpen.className = 'btn ghost';
    bOpen.textContent = '打开';
    bOpen.addEventListener('click', () => send({ type: 'open-url', url: l.url }));

    const bPlay = document.createElement('button');
    bPlay.className = 'btn ghost';
    bPlay.textContent = '打开资源';
    bPlay.title = '用内置播放器试播这条 m3u8';
    bPlay.addEventListener('click', async () => {
      const r = await send({ type: 'open-resource', url: l.url });
      if (!r || !r.ok) toast((r && r.reason) || '打不开这条资源');
    });

    const bSrc = document.createElement('button');
    bSrc.className = 'btn ghost';
    bSrc.textContent = '来源页';
    bSrc.addEventListener('click', () => {
      if (l.pageUrl) send({ type: 'open-url', url: l.pageUrl });
    });

    acts.append(bCopy, bPlay, bOpen, bSrc);

    li.append(head, url, meta, acts);
    list.appendChild(li);
  });
}

function taskHint() {
  return state.settings && state.settings.closeFailed === false
    ? '嗅探失败时标签页会保留，你可以手动处理。'
    : '嗅探失败的标签页也会自动关闭（可在设置里改）。';
}

function renderTasks() {
  const list = $('tasks-list');
  list.textContent = '';

  if (!state.items.length) {
    $('tasks-hint').textContent = taskHint();
    return;
  }
  $('tasks-hint').textContent = taskHint();

  state.items.forEach((it, i) => {
    const li = document.createElement('li');
    li.className = 'item';

    const head = document.createElement('div');
    head.className = 'item-head';

    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = String(i + 1);

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = it.title || short(it.url, 60);
    title.title = it.url;

    const badge = document.createElement('span');
    badge.className = 'badge ' + (STATUS_CLASS[it.status] || 'idle');
    badge.textContent = STATUS_TEXT[it.status] || it.status;

    head.append(idx, title, badge);

    const url = document.createElement('div');
    url.className = 'url';
    url.textContent = short(it.url, 120);
    url.title = it.url;

    li.append(head, url);

    if (it.m3u8 && it.m3u8.length) {
      const m = document.createElement('div');
      m.className = 'url';
      m.textContent = '↳ ' + short(it.m3u8[0], 110);
      m.title = it.m3u8[0];
      li.appendChild(m);
    }

    if (it.error) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      const e = document.createElement('span');
      e.textContent = it.error;
      meta.appendChild(e);
      li.appendChild(meta);
    } else if (it.finishedAt) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      const e = document.createElement('span');
      e.textContent = fmtTime(it.finishedAt) + ' 完成';
      meta.appendChild(e);
      li.appendChild(meta);
    }

    const acts = document.createElement('div');
    acts.className = 'acts';

    // 只有「失败也关页」被关掉时，失败任务的标签页才还开着，这时「切到页面」才有意义
    if (it.status === 'failed' && it.tabId != null && state.settings && state.settings.closeFailed === false) {
      const bFocus = document.createElement('button');
      bFocus.className = 'btn ghost';
      bFocus.textContent = '切到页面';
      bFocus.addEventListener('click', () => send({ type: 'focus-tab', tabId: it.tabId }));
      acts.appendChild(bFocus);
    }

    const bOpen = document.createElement('button');
    bOpen.className = 'btn ghost';
    bOpen.textContent = '重新嗅探';
    bOpen.addEventListener('click', async () => {
      const r = await send({ type: 'harvest-urls', urls: [it.url], source: 'retry-one' });
      toast(r && r.ok ? '已加入队列' : (r && r.reason) || '加入失败');
      refresh();
    });

    const bPage = document.createElement('button');
    bPage.className = 'btn ghost';
    bPage.textContent = '打开页面';
    bPage.addEventListener('click', () => send({ type: 'open-url', url: it.url }));

    acts.append(bOpen, bPage);
    if (acts.children.length) li.appendChild(acts);

    list.appendChild(li);
  });
}

function readSelectors() {
  const out = [];
  for (const id of ['set-selector-1', 'set-selector-2', 'set-selector-3']) {
    const v = ($(id).value || '').trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out.length ? out : ['.card__cover'];
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  // 用户正在输入时不覆盖，避免轮询刷新把没保存的改动冲掉
  const active = document.activeElement;
  const editing = active && active.closest && active.closest('#pane-settings');
  if (editing) return;
  const list = Array.isArray(s.cardSelectors) && s.cardSelectors.length ? s.cardSelectors : ['.card__cover'];
  ['set-selector-1', 'set-selector-2', 'set-selector-3'].forEach((id, i) => {
    $(id).value = list[i] || '';
  });
  $('set-timeout').value = Math.round((s.pageTimeout || 25000) / 1000);
  $('set-concurrency').value = s.concurrency || 5;
  $('set-grace').value = s.graceMs || 1800;
  $('set-minlinks').value = s.minAutoLinks || 2;
  $('set-autostart').checked = !!s.autoStart;
  $('set-autoclose').checked = !!s.autoClose;
  $('set-closefailed').checked = s.closeFailed !== false;
  $('set-prefermaster').checked = !!s.preferMaster;
  $('set-focus').checked = !!s.focusTabs;
}

function renderPickTip() {
  const el = $('pick-tip');
  if (!el) return;
  const p = state.lastPick;
  if (!p || !p.selector) {
    el.textContent = '';
    return;
  }
  const ago = Math.max(0, Math.round((Date.now() - (p.at || 0)) / 1000));
  const when = ago < 60 ? `${ago} 秒前` : `${Math.round(ago / 60)} 分钟前`;
  el.textContent = `上次标记：${p.selector}（匹配 ${p.count} 个）· ${when}`;
}

function renderAll() {
  renderHeader();
  renderLinks();
  renderTasks();
  renderSettings();
}

// ---------------------------------------------------------------------------
// 刷新
// ---------------------------------------------------------------------------

let refreshing = null;
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const r = await send({ type: 'get-state' });
    if (r && r.ok) {
      state.settings = r.settings;
      state.items = r.items || [];
      state.links = r.links || [];
      state.running = !!r.running;
      state.queued = r.queued || 0;
      state.active = r.active || 0;
      state.lastPick = r.lastPick || null;
      renderAll();
      renderPickTip();
    }
  })();
  try {
    await refreshing;
  } finally {
    refreshing = null;
  }
}

// ---------------------------------------------------------------------------
// 交互
// ---------------------------------------------------------------------------

function bindTabs() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.tab;
      state.tab = name;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.pane').forEach((p) => {
        p.classList.toggle('active', p.id === 'pane-' + name);
      });
    });
  });
}

function buildExportText() {
  const lines = state.links.map((l) => {
    if (!state.withSource) return l.url;
    return `${l.url}\t${l.pageUrl || ''}`;
  });
  return lines.join('\n');
}

function bindActions() {
  $('opt-with-src').addEventListener('change', (e) => {
    state.withSource = e.target.checked;
  });

  $('btn-copy-all').addEventListener('click', async () => {
    if (!state.links.length) return;
    const text = buildExportText();
    const ok = await copyText(text);
    toast(ok ? `已复制 ${state.links.length} 条链接` : '复制失败，请用「导出」');
  });

  $('btn-export').addEventListener('click', async () => {
    if (!state.links.length) return;
    const text = buildExportText();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      await chrome.downloads.download({
        url,
        filename: `m3u8-links-${stamp}.txt`,
        saveAs: false,
      });
      toast('已导出 txt');
    } catch {
      // 兜底：直接用 a 标签
      const a = document.createElement('a');
      a.href = url;
      a.download = `m3u8-links-${stamp}.txt`;
      a.click();
      toast('已导出 txt');
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  });

  $('btn-clear-links').addEventListener('click', async () => {
    if (!state.links.length) return;
    await send({ type: 'clear', what: 'links' });
    toast('链接已清空');
    refresh();
  });

  $('btn-scan').addEventListener('click', async () => {
    const btn = $('btn-scan');
    btn.disabled = true;
    btn.textContent = '扫描中…';
    const r = await send({ type: 'scan-current' });
    btn.disabled = false;
    btn.textContent = '扫描当前页';
    if (r && r.ok) {
      toast(`发现 ${r.count || 0} 个链接，已加入队列`);
    } else {
      toast((r && r.reason) || '没找到卡片链接');
    }
    refresh();
  });

  $('btn-stop').addEventListener('click', async () => {
    await send({ type: 'stop' });
    toast('已停止');
    refresh();
  });

  $('btn-retry').addEventListener('click', async () => {
    const r = await send({ type: 'retry-failed' });
    toast(r && r.ok ? '失败项已重新排队' : (r && r.reason) || '没有失败的任务');
    refresh();
  });

  $('btn-clear-tasks').addEventListener('click', async () => {
    if (!state.items.length) return;
    await send({ type: 'clear', what: 'items' });
    toast('任务已清空');
    refresh();
  });

  // 重置是不可撤销的，用「点两次」代替 confirm 弹窗
  let resetArmed = 0;
  function disarmReset() {
    clearTimeout(resetArmed);
    resetArmed = 0;
    const b = $('btn-reset');
    b.textContent = '重置全部数据';
    b.classList.remove('armed');
  }
  $('btn-reset').addEventListener('click', async () => {
    const btn = $('btn-reset');
    if (!resetArmed) {
      btn.textContent = '再点一次确认重置';
      btn.classList.add('armed');
      resetArmed = setTimeout(disarmReset, 4000);
      return;
    }
    clearTimeout(resetArmed);
    resetArmed = 0;
    btn.disabled = true;
    const r = await send({ type: 'reset' });
    btn.disabled = false;
    disarmReset();
    if (r && r.ok) {
      state.settings = r.settings;
      state.lastPick = null;
      state.withSource = false;
      $('opt-with-src').checked = false;
      $('reset-tip').textContent = '已重置';
      setTimeout(() => ($('reset-tip').textContent = ''), 2000);
      toast('插件数据已重置');
    } else {
      toast((r && r.reason) || '重置失败');
    }
    await refresh();
    renderSettings();
    renderPickTip();
  });

  $('btn-save').addEventListener('click', async () => {
    const patch = {
      cardSelectors: readSelectors(),
      pageTimeout: Math.max(5, Math.min(120, Number($('set-timeout').value) || 25)) * 1000,
      concurrency: Math.max(1, Math.min(10, Number($('set-concurrency').value) || 5)),
      graceMs: Math.max(200, Math.min(10000, Number($('set-grace').value) || 1800)),
      minAutoLinks: Math.max(1, Math.min(50, Number($('set-minlinks').value) || 2)),
      autoStart: $('set-autostart').checked,
      autoClose: $('set-autoclose').checked,
      closeFailed: $('set-closefailed').checked,
      preferMaster: $('set-prefermaster').checked,
      focusTabs: $('set-focus').checked,
    };
    const r = await send({ type: 'save-settings', settings: patch });
    if (r && r.ok) {
      state.settings = r.settings;
      $('save-tip').textContent = '已保存';
      setTimeout(() => ($('save-tip').textContent = ''), 1800);
      // 让已打开的页面立刻用新选择器
      chrome.tabs.query({}).then((tabs) => {
        for (const t of tabs) {
          if (!t.id) continue;
          chrome.tabs.sendMessage(t.id, { type: 'cs-settings' }).catch(() => {});
        }
      });
    } else {
      toast('保存失败');
    }
  });

  // 人工标记：进入拾取模式后关掉弹窗，让用户点页面
  async function startPick() {
    const r = await send({ type: 'pick-start' });
    if (r && r.ok) {
      toast('回到页面上，点一下要抓的那类卡片');
      setTimeout(() => window.close(), 700);
    } else {
      toast((r && r.reason) || '无法进入标记模式');
    }
  }
  $('btn-pick').addEventListener('click', startPick);
  $('btn-pick-2').addEventListener('click', startPick);

  $('btn-next').addEventListener('click', async () => {
    const r = await send({ type: 'go-next' });
    if (r && r.ok) {
      toast(r.navigated ? '正在翻到下一页' : '已点击下一页');
      setTimeout(() => window.close(), 600);
    } else {
      toast((r && r.reason) || '没有找到下一页');
    }
  });

  $('lnk-help').addEventListener('click', (e) => {
    e.preventDefault();
    state.tab = 'settings';
    document.querySelectorAll('.tab').forEach((b) =>
      b.classList.toggle('active', b.dataset.tab === 'settings')
    );
    document.querySelectorAll('.pane').forEach((p) =>
      p.classList.toggle('active', p.id === 'pane-settings')
    );
    toast('设置里可调整选择器与等待时间');
  });

  // 键盘：Ctrl/Cmd+C 直接复制全部
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      const sel = window.getSelection();
      if (sel && String(sel).length) return;
      if (!state.links.length) return;
      e.preventDefault();
      copyText(buildExportText()).then((ok) => toast(ok ? '已复制全部链接' : '复制失败'));
    }
  });
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'item-update' || msg.type === 'harvest-done' || msg.type === 'state-changed') {
    refresh();
  }
  if (msg.type === 'auto-stopped' && msg.message) {
    toast(msg.message);
  }
});

bindTabs();
bindActions();
refresh();
// 嗅探过程中持续刷新（弹窗打开时）
setInterval(() => {
  if (state.running || state.active || state.queued) refresh();
}, 1200);
