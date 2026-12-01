// ============================================================================
// M3U8 Harvester — 后台服务（MV3 Service Worker）
//
// 职责：
//   1. 接收「列表页」发来的 .card__cover 链接，排成队列；
//   2. 逐个在新标签页打开，用 webRequest + 页面内探针捕获 M3U8；
//   3. 捕获成功后校验直链，关闭标签页并落库；
//   4. 失败则保留标签页，交给用户手动处理。
// ============================================================================

const SETTINGS_DEFAULTS = {
  // 卡片选择器：可以配多个（最多 3 个），任意一个命中就收
  cardSelectors: ['.card__cover', '', ''],
  pageTimeout: 25000, // 单个页面最长等待时间（毫秒）
  graceMs: 1800, // 首次出现 M3U8 后再等一会儿，收集更多候选
  concurrency: 5, // 同时打开的嗅探标签页数量
  autoStart: true, // 打开列表页时自动开始
  minAutoLinks: 2, // 自动开始的最少链接数
  autoClose: true, // 成功后自动关闭标签页
  closeFailed: true, // 嗅探失败也自动关闭标签页（否则会越堆越多，拖垮浏览器）
  focusTabs: false, // 打开嗅探标签页时是否切过去
  preferMaster: true, // 有 master playlist 时只保留 master
  maxItems: 300,
};

const MAX_CONCURRENCY = 10;
/** 连续这么多个页面都抓不到就自动熔断，避免无限开页 */
const FAIL_BRAKE = 8;

const S = {
  settings: { ...SETTINGS_DEFAULTS },
  items: [],
  links: [],
  // gen：每轮收割的代际号。停止时 +1，所有在途的异步任务发现代际变了就立刻收手。
  runtime: { running: false, queue: [], active: {}, scanned: {}, gen: 0, fails: 0 },
};

// 内存里的定时器（Service Worker 重启后靠 deadline 恢复）
const timers = new Map(); // key: tabId -> { grace, hard }
let initPromise = null;

// ---------------------------------------------------------------------------
// 初始化 / 持久化
// ---------------------------------------------------------------------------

/** 把设置里的选择器整理成「有效选择器数组」：兼容老版本的单值 cardSelector */
function normalizeSelectors(settings) {
  const raw = [];
  if (Array.isArray(settings.cardSelectors)) raw.push(...settings.cardSelectors);
  if (settings.cardSelector) raw.push(settings.cardSelector); // 老配置迁移
  const out = [];
  for (const s of raw) {
    const v = String(s == null ? '' : s).trim();
    if (!v) continue;
    if (out.includes(v)) continue;
    out.push(v);
  }
  return out.length ? out : ['.card__cover'];
}

/** 选择器里可能写了逗号分隔的多个，展开后再返回 */
function splitSelectors(selectors) {
  const out = [];
  for (const s of selectors || []) {
    for (const part of String(s).split(',')) {
      const v = part.trim();
      if (v && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

async function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const local = await chrome.storage.local.get(['settings', 'items', 'links']);
    S.settings = { ...SETTINGS_DEFAULTS, ...(local.settings || {}) };
    S.settings.cardSelectors = normalizeSelectors(S.settings);
    delete S.settings.cardSelector;
    S.items = Array.isArray(local.items) ? local.items : [];
    S.links = Array.isArray(local.links) ? local.links : [];
    try {
      const sess = await chrome.storage.session.get(['runtime']);
      if (sess.runtime) {
        S.runtime = { ...S.runtime, ...sess.runtime };
        S.runtime.gen = Number(S.runtime.gen) || 0;
        S.runtime.fails = Number(S.runtime.fails) || 0;
        S.runtime.active = S.runtime.active || {};
        S.runtime.queue = Array.isArray(S.runtime.queue) ? S.runtime.queue : [];
        S.runtime.scanned = S.runtime.scanned || {};
      }
    } catch {
      /* session 存储不可用时忽略 */
    }
    await recover();
  })();
  return initPromise;
}

async function saveSettings() {
  await chrome.storage.local.set({ settings: S.settings });
}

async function saveItems() {
  if (S.items.length > S.settings.maxItems) S.items.length = S.settings.maxItems;
  await chrome.storage.local.set({ items: S.items, links: S.links });
  updateBadge();
}

async function saveRuntime() {
  const plain = {
    running: S.runtime.running,
    gen: S.runtime.gen,
    fails: S.runtime.fails,
    queue: S.runtime.queue,
    scanned: S.runtime.scanned,
    active: {},
  };
  for (const [tabId, a] of Object.entries(S.runtime.active)) {
    plain.active[tabId] = { id: a.id, deadline: a.deadline, candidates: a.candidates };
  }
  try {
    await chrome.storage.session.set({ runtime: plain });
  } catch {
    /* ignore */
  }
}

async function saveAll() {
  await saveItems();
  await saveRuntime();
}

function updateBadge() {
  const n = S.links.length;
  try {
    chrome.action.setBadgeBackgroundColor({ color: '#6b46e5' });
    chrome.action.setBadgeText({ text: n ? String(n) : '' });
  } catch {
    /* ignore */
  }
}

/** Service Worker 被回收后恢复：重新接管仍然开着的标签页，并补上超时定时器 */
async function recover() {
  const active = S.runtime.active || {};
  const ids = Object.keys(active);
  for (const tabIdStr of ids) {
    const tabId = Number(tabIdStr);
    const a = active[tabId];
    const item = S.items.find((i) => i.id === a.id);
    let alive = true;
    try {
      await chrome.tabs.get(tabId);
    } catch {
      alive = false;
    }
    if (!alive || !item) {
      delete S.runtime.active[tabId];
      if (item && item.status === 'sniffing') {
        item.status = 'failed';
        item.error = '标签页已关闭或丢失';
        item.finishedAt = Date.now();
      }
      continue;
    }
    armTimers(tabId);
  }
  // 只有当「本轮确实还在运行」且没有活跃标签页时才续跑队列。
  // 之前这里不看 running，导致用户点过停止后，SW 一重启又把收割拉起来。
  if (S.runtime.running && !Object.keys(S.runtime.active).length && S.runtime.queue.length) {
    pump();
  }
}

// ---------------------------------------------------------------------------
// 启动一批嗅探
// ---------------------------------------------------------------------------

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

async function startHarvest(urls, source = 'card') {
  await init();
  const clean = [];
  const seen = new Set();
  for (const raw of urls || []) {
    if (!raw || typeof raw !== 'string') continue;
    let u = raw.trim();
    if (!u || /^(javascript|data|blob|about|chrome|edge):/i.test(u)) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    clean.push(u);
  }
  if (!clean.length) return { ok: false, reason: '没有可嗅探的链接' };

  const busy = new Set(
    S.items.filter((i) => i.status === 'pending' || i.status === 'sniffing').map((i) => i.url)
  );
  const items = clean
    .filter((u) => !busy.has(u))
    .map((u) => ({
      id: newId(),
      url: u,
      finalUrl: '',
      title: '',
      status: 'pending',
      source,
      m3u8: [],
      verified: [],
      weak: false,
      tabId: null,
      error: '',
      startedAt: 0,
      finishedAt: 0,
    }));

  if (!items.length) return { ok: false, reason: '这些链接已经在队列里了' };

  S.items.unshift(...items);
  S.runtime.queue.push(...items.map((i) => i.id));
  S.runtime.running = true;
  await saveAll();
  pump();
  return { ok: true, added: items.length };
}

/**
 * 停止收割。
 * 关键：先递增代际号，让所有在途的 pump()/openItem()/attemptFinish() 立刻发现
 * 「我已经过期了」而不再开新页；然后把已经开出来的嗅探标签页全部关掉。
 */
async function stopHarvest({ reason = '' } = {}) {
  S.runtime.running = false;
  S.runtime.gen = (Number(S.runtime.gen) || 0) + 1;
  S.runtime.queue = [];
  S.runtime.fails = 0;
  // 注意：不清 S.runtime.scanned。保持「这个列表页已经扫过」的标记，
  // 否则停止之后列表页那点 MutationObserver 抖动会立刻把自动开始又拉起来。

  const tabIds = [];
  for (const [tabId, a] of Object.entries(S.runtime.active)) {
    clearTimers(Number(tabId));
    const item = S.items.find((i) => i.id === a.id);
    if (item && item.status === 'sniffing') {
      item.status = 'failed';
      item.error = reason || '已手动停止';
      item.finishedAt = Date.now();
      item.tabId = null; // 下面就会把页面关掉，别留悬空的 tabId
    }
    tabIds.push(Number(tabId));
    delete S.runtime.active[tabId];
  }
  // 把停止前已经打开、还挂在那里的嗅探标签页真的关掉
  for (const tabId of tabIds) {
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      /* 标签页可能已经被用户关了 */
    }
  }
  // 队列里的 pending 任务也要收尾。只清 queue 不标状态的话，它们会永远停在
  // 「排队中」，弹窗里的忙碌徽标也消不掉，而且重置后再也不会被调度。
  for (const item of S.items) {
    if (item.status === 'pending') {
      item.status = 'failed';
      item.error = reason || '已手动停止';
      item.finishedAt = Date.now();
      item.tabId = null;
    }
  }
  await saveAll();
  updateBadge();
  notify({ type: 'harvest-done', stopped: true });
  return { ok: true, closed: tabIds.length };
}

/** 补跑：把所有失败/中断的任务重新排进队列 */
async function retryAllFailed() {
  await init();
  const targets = S.items.filter((i) => i.status === 'failed').map((i) => i.url);
  if (!targets.length) return { ok: false, reason: '没有失败的任务' };
  // 清掉旧记录，重新来过
  const ids = new Set(S.items.filter((i) => i.status === 'failed').map((i) => i.id));
  S.items = S.items.filter((i) => !ids.has(i.id));
  return startHarvest(targets, 'retry');
}

// ---------------------------------------------------------------------------
// 队列调度
// ---------------------------------------------------------------------------

/** pump 重入锁：finalize / startHarvest / tabs.onRemoved / alarms 都会调 pump，必须串行 */
let pumping = false;
let pumpWanted = false;

async function pump() {
  if (pumping) {
    // 正在跑的那一轮结束后再补一轮，避免这次的调度请求被丢掉
    pumpWanted = true;
    return;
  }
  if (!S.runtime.running) return;
  pumping = true;
  try {
    do {
      pumpWanted = false;
      const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Number(S.settings.concurrency) || 1));
      while (S.runtime.queue.length && Object.keys(S.runtime.active).length < limit) {
        // 每一轮都重新确认「这一轮还是不是当前这一轮」，停止/重置会让条件立刻失败
        if (!S.runtime.running) break;
        const gen = S.runtime.gen;
        const id = S.runtime.queue.shift();
        const item = S.items.find((i) => i.id === id);
        if (!item || item.status !== 'pending') continue;
        try {
          await openItem(item, gen);
        } catch (e) {
          item.status = 'failed';
          item.error = '打开标签页失败：' + (e && e.message ? e.message : e);
          item.finishedAt = Date.now();
          noteFailure();
        }
        if (gen !== S.runtime.gen) break; // 期间被停止了，不再继续开页
      }
    } while (pumpWanted && S.runtime.running);
    await saveAll();
    if (!S.runtime.queue.length && !Object.keys(S.runtime.active).length) {
      if (S.runtime.running) {
        S.runtime.running = false;
        await saveRuntime();
        notify({ type: 'harvest-done' });
      }
    }
  } finally {
    pumping = false;
    pumpWanted = false;
  }
}

async function openItem(item, gen) {
  item.status = 'sniffing';
  item.startedAt = Date.now();
  item.error = '';
  const tab = await chrome.tabs.create({ url: item.url, active: !!S.settings.focusTabs });

  // ★ 关键：tabs.create 是异步的，等它返回时用户可能已经点了「停止」。
  //   这时必须立刻把这个刚出生的标签页关掉，绝不能登记进 active 继续嗅探。
  if (!S.runtime.running || gen !== S.runtime.gen) {
    try {
      await chrome.tabs.remove(tab.id);
    } catch {
      /* ignore */
    }
    item.status = 'failed';
    item.error = '已手动停止';
    item.finishedAt = Date.now();
    item.tabId = null;
    return;
  }

  item.tabId = tab.id;
  S.runtime.active[tab.id] = {
    id: item.id,
    gen,
    deadline: Date.now() + Math.max(5000, Number(S.settings.pageTimeout) || 25000),
    candidates: {},
    graceSet: false,
  };
  armTimers(tab.id);
  notify({ type: 'item-update', id: item.id });
  await saveAll();
}

/** 记一次失败；连续失败太多次就自动熔断，防止一路开页把浏览器拖死 */
function noteFailure() {
  S.runtime.fails = (Number(S.runtime.fails) || 0) + 1;
  if (S.runtime.fails >= FAIL_BRAKE && S.runtime.running) {
    const n = S.runtime.fails;
    stopHarvest({ reason: `连续 ${n} 个页面都没抓到 M3U8，已自动停止` }).catch(() => {});
    notify({
      type: 'auto-stopped',
      message: `连续 ${n} 个页面都没抓到 M3U8，已自动停止。可能是这个站的播放器在 iframe 里，或者需要登录。`,
    });
    return true;
  }
  return false;
}

/** 抓到了就清零失败计数 */
function noteSuccess() {
  S.runtime.fails = 0;
}

function clearTimers(tabId) {
  const t = timers.get(tabId);
  if (!t) return;
  if (t.hard) clearTimeout(t.hard);
  if (t.grace) clearTimeout(t.grace);
  timers.delete(tabId);
}

function armTimers(tabId) {
  clearTimers(tabId);
  const a = S.runtime.active[tabId];
  if (!a) return;
  const remain = Math.max(1000, a.deadline - Date.now());
  const hard = setTimeout(() => {
    attemptFinish(tabId, { force: true, reason: '等待超时，未发现可用的 M3U8' });
  }, remain);
  timers.set(tabId, { hard, grace: null });
}

/** 首次发现候选后延迟一小会儿再收网，给播放器补充请求的机会 */
function scheduleGrace(tabId) {
  const a = S.runtime.active[tabId];
  if (!a || a.graceSet) return;
  a.graceSet = true;
  const t = timers.get(tabId) || {};
  clearTimeout(t.grace);
  t.grace = setTimeout(() => {
    attemptFinish(tabId, { force: false });
  }, Math.max(400, Number(S.settings.graceMs) || 1800));
  timers.set(tabId, t);
}

// ---------------------------------------------------------------------------
// 候选链接收集
// ---------------------------------------------------------------------------

function isM3u8Url(u) {
  if (!u) return false;
  if (/^(blob|data|chrome-extension):/i.test(u)) return false;
  return /\.m3u8([?#]|$)/i.test(u) || /[?&](?:url|src|path|m3u8)=[^&]*\.m3u8/i.test(u);
}

/** 响应头看起来就是 HLS 播放列表？（有些站点地址里根本没有 .m3u8 后缀） */
function isHlsContentType(ct) {
  return /mpegurl|vnd\.apple/i.test(String(ct || ''));
}

/** 地址不带 .m3u8，但路径像 playlist/index —— 只当作弱候选，最终仍要靠页面内校验确认 */
function looksLikePlaylistPath(u) {
  try {
    const p = new URL(u).pathname.toLowerCase();
    return /(?:^|\/)(?:playlist|index|master|main|media)(?:\.[a-z0-9]+)?$/.test(p);
  } catch {
    return false;
  }
}

function addCandidate(tabId, url, patch = {}) {
  const a = S.runtime.active[tabId];
  if (!a) return false;
  if (!isM3u8Url(url)) {
    // 非 .m3u8 后缀：只有在「响应头确认是 HLS」或「真的是播放列表路径」时才收
    const ctypeOK = isHlsContentType(patch.ctype);
    if (!(ctypeOK || (patch.fromProbe && looksLikePlaylistPath(url)))) return false;
  }
  const prev = a.candidates[url] || { url, status: 0, ctype: '', ts: Date.now(), fromProbe: false };
  const next = { ...prev, ...patch };
  if (patch.status === 0 || patch.status == null) next.status = prev.status;
  a.candidates[url] = next;
  scheduleGrace(tabId);
  saveRuntime();
  return true;
}

// webRequest：请求发出时先记一笔（能拿到还没回包的链接）
//
// ★ 这里必须先 await init()。MV3 的 Service Worker 空闲约 30 秒就被回收，
//   被网络事件唤醒时 S.runtime.active 还是空的初始对象，如果不先恢复状态，
//   真实站点（页面加载慢、m3u8 请求晚）的所有命中都会被静默丢掉 ——
//   这正是「打开页面后嗅探不到」的根因。
async function handleBeforeRequest(d) {
  await init();
  if (d.tabId < 0) return;
  if (!S.runtime.active[d.tabId]) return;
  if (!isM3u8Url(d.url)) return;
  addCandidate(d.tabId, d.url, {});
}

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    void handleBeforeRequest(d);
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'object', 'other'] }
);

// webRequest：拿到响应状态与 content-type
async function handleHeadersReceived(d) {
  await init();
  if (d.tabId < 0) return;
  if (!S.runtime.active[d.tabId]) return;
  const h = d.responseHeaders || [];
  const ctype = (h.find((x) => x.name.toLowerCase() === 'content-type') || {}).value || '';
  // 地址里没有 .m3u8 也收：只要响应头是 HLS
  if (!isM3u8Url(d.url) && !isHlsContentType(ctype)) return;
  addCandidate(d.tabId, d.url, { status: d.statusCode || 0, ctype: String(ctype) });
  // content-type 明确是 HLS 且 200 —— 可以直接收网
  if (d.statusCode === 200 && isHlsContentType(ctype)) {
    attemptFinish(d.tabId, { force: false });
  }
}

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    void handleHeadersReceived(d);
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'object', 'other'] },
  ['responseHeaders']
);

// ---------------------------------------------------------------------------
// 收网：校验 + 落库 + 关闭标签页
// ---------------------------------------------------------------------------

let finishing = new Set();

async function attemptFinish(tabId, { force = false, reason = '' } = {}) {
  const a = S.runtime.active[tabId];
  if (!a) return;
  if (finishing.has(tabId)) return;
  finishing.add(tabId);
  try {
    const item = S.items.find((i) => i.id === a.id);
    if (!item) return;
    const candidates = Object.values(a.candidates || {}).filter((c) => c && c.url);
    if (!candidates.length) {
      if (force) {
        await finalize(tabId, 'failed', { error: reason || '未发现 M3U8' });
      }
      return;
    }

    clearTimers(tabId);

    // 先看响应头，能确定的直接过
    const headerOK = candidates.filter(
      (c) => c.status === 200 && (isHlsContentType(c.ctype) || /octet-stream/i.test(c.ctype || ''))
    );

    // 页面内校验（带 cookie，用页面自身的 Referer，绕开防盗链）
    let verified = [];
    try {
      verified = await verifyInPage(tabId, candidates.map((c) => c.url));
    } catch {
      verified = [];
    }
    const vMap = new Map(verified.map((v) => [v.url, v]));

    const good = [];
    for (const c of candidates) {
      const v = vMap.get(c.url);
      const okByHeader = headerOK.includes(c) || (c.status === 200 && isHlsContentType(c.ctype));
      if ((v && v.ok) || okByHeader) {
        good.push({ ...c, verified: true, master: !!(v && v.master) });
      }
    }

    if (good.length) {
      await finalize(tabId, 'success', { urls: good });
      return;
    }

    // 没有强证据：如果拿到过 200 响应，按「未校验」收录；否则继续等（除非强制）
    const soft = candidates.filter((c) => c.status >= 200 && c.status < 400);
    if (soft.length && force) {
      await finalize(tabId, 'success', {
        urls: soft.map((c) => ({ ...c, verified: false, master: false })),
        weak: true,
      });
      return;
    }

    if (force) {
      await finalize(tabId, 'failed', {
        error: reason || `发现 ${candidates.length} 个疑似链接，但都未通过校验`,
        candidates,
      });
    } else {
      // 还没到时间，重新挂上定时器等下一波
      armTimers(tabId);
      finishing.delete(tabId);
      return;
    }
  } finally {
    finishing.delete(tabId);
  }
}

/** 在页面里 fetch 一遍，判断是不是真 HLS（自动带上页面 cookie / Referer） */
async function verifyInPage(tabId, urls) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [urls.slice(0, 8)],
    func: async (list) => {
      const out = [];
      for (const u of list) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 6000);
          const r = await fetch(u, { credentials: 'include', cache: 'no-store', signal: ctrl.signal });
          const t = await r.text();
          clearTimeout(timer);
          out.push({
            url: u,
            status: r.status,
            ok: r.ok && /#EXTM3U/.test(t.slice(0, 8192)),
            master: /#EXT-X-STREAM-INF/.test(t),
            segs: (t.match(/^[^#\s]/gm) || []).length,
          });
        } catch (e) {
          out.push({ url: u, status: 0, ok: false, error: String((e && e.message) || e) });
        }
      }
      return out;
    },
  }).catch(() => []);
  return (res && res.result) || [];
}

async function finalize(tabId, status, { urls = [], error = '', weak = false, candidates = [] } = {}) {
  const a = S.runtime.active[tabId];
  if (!a) return;
  const item = S.items.find((i) => i.id === a.id);
  delete S.runtime.active[tabId];
  clearTimers(tabId);
  if (!item) {
    await saveAll();
    return;
  }

  item.status = status;
  item.finishedAt = Date.now();
  item.error = error || '';

  if (status === 'success') {
    let list = urls.slice();
    if (S.settings.preferMaster && list.some((u) => u.master)) {
      list = list.filter((u) => u.master);
    }
    // master 优先，其次验证过的
    list.sort((x, y) => (Number(y.master) - Number(x.master)) || (Number(y.verified) - Number(x.verified)));
    item.m3u8 = [...new Set(list.map((u) => u.url))];
    item.verified = list.filter((u) => u.verified).map((u) => u.url);
    item.weak = !!weak || !item.verified.length;

    for (const u of list) {
      const exist = S.links.find((l) => l.url === u.url);
      if (exist) {
        exist.lastSeen = Date.now();
        continue;
      }
      S.links.unshift({
        id: newId(),
        url: u.url,
        pageUrl: item.url,
        title: item.title || '',
        referer: item.finalUrl || item.url,
        verified: !!u.verified,
        weak: !!weak,
        capturedAt: Date.now(),
      });
    }
    S.links = S.links.slice(0, 1000);

    if (S.settings.autoClose && item.tabId != null) {
      if (S.settings.focusTabs) {
        try {
          const [cur] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (cur && cur.id === item.tabId) {
            await chrome.tabs.remove(item.tabId);
            item.tabId = null;
          }
        } catch {
          /* ignore */
        }
      } else {
        try {
          await chrome.tabs.remove(item.tabId);
          item.tabId = null;
        } catch {
          /* ignore */
        }
      }
    }
    noteSuccess();
  } else if (S.settings.closeFailed && item.tabId != null) {
    // ★ 失败也要关页。以前这里把失败的标签页全留着，队列一长就堆出几十个
    //   正在跑播放器的标签页，浏览器直接卡死。
    try {
      await chrome.tabs.remove(item.tabId);
    } catch {
      /* ignore */
    }
    item.tabId = null; // 页已经关了，留着旧 tabId 会让弹窗误显示「切到页面」
    noteFailure();
  } else {
    noteFailure();
  }
  await saveAll();
  notify({ type: 'item-update', id: item.id });
  pump();
}

// ---------------------------------------------------------------------------
// 标签页生命周期
// ---------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await init();
  const a = S.runtime.active[tabId];
  if (!a) return;
  delete S.runtime.active[tabId];
  clearTimers(tabId);
  const item = S.items.find((i) => i.id === a.id);
  if (item && item.status === 'sniffing') {
    item.status = 'failed';
    item.error = '标签页被手动关闭';
    item.finishedAt = Date.now();
  }
  if (item) item.tabId = null;
  await saveAll();
  pump();
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.title && !info.url) return;
  await init();
  const a = S.runtime.active[tabId];
  if (!a) return;
  const item = S.items.find((i) => i.id === a.id);
  if (!item) return;
  if (tab.title) item.title = tab.title;
  if (info.url) item.finalUrl = info.url;
  saveItems();
});

// ---------------------------------------------------------------------------
// 消息
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await init();
    switch (msg && msg.type) {
      case 'page-scan': {
        // 列表页扫描完成
        const tabId = sender.tab ? sender.tab.id : -1;
        const isHarvestTab = !!(sender.tab && S.runtime.active[sender.tab.id]);
        if (isHarvestTab) {
          sendResponse({ ok: true, ignored: 'harvest-tab' });
          return;
        }
        const links = Array.isArray(msg.links) ? msg.links : [];
        const url = msg.url || '';
        if (!links.length) {
          sendResponse({ ok: true, count: 0 });
          return;
        }
        // 这个页面之前是否已经扫过（同一次会话里不重复自动开跑）
        const seenBefore = !!S.runtime.scanned[url];
        if (tabId > 0) {
          S.runtime.scanned[url] = Date.now();
          const keys = Object.keys(S.runtime.scanned);
          if (keys.length > 300) {
            for (const k of keys.slice(0, 100)) delete S.runtime.scanned[k];
          }
        }
        // 自动开始：受设置开关、最少链接数、队列空闲、未扫过 四个条件约束
        // 注意：msg.auto 只表示「这次是内容脚本的定时扫描，不是用户手动点的」，
        // 不能拿来绕过 autoStart 开关，否则设置里的开关形同虚设。
        const auto =
          !!S.settings.autoStart &&
          !seenBefore &&
          !S.runtime.running &&
          !S.runtime.queue.length &&
          links.length >= Math.max(1, Number(S.settings.minAutoLinks) || 1);
        if (auto) {
          const r = await startHarvest(links, 'card');
          sendResponse({ ok: true, ...r, auto: true, count: links.length });
        } else {
          sendResponse({ ok: true, count: links.length, auto: false, running: S.runtime.running });
        }
        return;
      }

      case 'm3u8-hit': {
        if (!sender.tab) return;
        const ok = addCandidate(sender.tab.id, msg.url, { fromProbe: true, status: Number(msg.status) || 0 });
        sendResponse({ ok });
        return;
      }

      case 'get-state': {
        sendResponse({
          ok: true,
          settings: S.settings,
          items: S.items.map((i) => ({
            id: i.id,
            url: i.url,
            title: i.title,
            status: i.status,
            source: i.source,
            tabId: i.tabId,
            m3u8: i.m3u8,
            error: i.error,
            weak: i.weak,
            startedAt: i.startedAt,
            finishedAt: i.finishedAt,
          })),
          links: S.links,
          running: S.runtime.running,
          queued: S.runtime.queue.length,
          active: Object.keys(S.runtime.active).length,
          lastPick: S.lastPick || null,
        });
        return;
      }

      case 'scan-current': {
        // 嗅探当前活动标签页
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          sendResponse({ ok: false, reason: '没有活动标签页' });
          return;
        }
        const sels = splitSelectors(normalizeSelectors(S.settings));
        let links = [];
        try {
          const [r] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            args: [sels],
            func: (list) => {
              const out = [];
              const seen = new Set();
              const usable = (a) => {
                if (!a || a.tagName !== 'A' || !a.href) return null;
                return a;
              };
              // 自身是 <a> → 内部有 a[href] → 沿祖先链往上找 <a>（只认祖先本身，不翻祖先的子孙）
              const pick = (el) => {
                const self = usable(el);
                if (self) return self;
                const inner = usable(el.querySelector('a[href]'));
                if (inner) return inner;
                let cur = el.parentElement;
                let d = 0;
                while (cur && d < 10) {
                  const up = usable(cur);
                  if (up) return up;
                  cur = cur.parentElement;
                  d++;
                }
                return null;
              };
              for (const sel of list) {
                let nodes = [];
                try {
                  nodes = Array.from(document.querySelectorAll(sel));
                } catch {
                  continue; // 选择器写错就跳过这一个
                }
                for (const el of nodes) {
                  const a = pick(el);
                  const href = a && a.href;
                  if (!href) continue;
                  if (/^(javascript|data|about|blob):/i.test(href)) continue;
                  if (seen.has(href)) continue;
                  seen.add(href);
                  out.push(href);
                }
              }
              return { links: out };
            },
          });
          links = (r && r.result && r.result.links) || [];
        } catch (e) {
          sendResponse({ ok: false, reason: '无法注入脚本：' + (e.message || e) });
          return;
        }
        if (!links.length) {
          sendResponse({ ok: false, reason: `当前页面没有匹配「${sels.join(' / ')}」的链接` });
          return;
        }
        const res = await startHarvest(links, 'current');
        sendResponse({ ok: res.ok, ...res, count: links.length });
        return;
      }

      case 'pick-start': {
        // 人工标记：给活动标签页发指令，进入拾取模式
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          sendResponse({ ok: false, reason: '没有活动标签页' });
          return;
        }
        if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || '')) {
          sendResponse({ ok: false, reason: '这个页面不允许注入脚本，请切到目标网页再试' });
          return;
        }
        try {
          const r = await chrome.tabs.sendMessage(tab.id, { type: 'cs-pick' });
          sendResponse(r && typeof r === 'object' ? r : { ok: true });
        } catch (e) {
          sendResponse({
            ok: false,
            reason: '页面上没有内容脚本，刷新一下这个页面再试',
            detail: String((e && e.message) || e),
          });
        }
        return;
      }

      case 'pick-result': {
        // 拾取结果：把选择器加进设置（去重、最多 3 个）
        if (!msg.ok) {
          sendResponse({ ok: false, reason: msg.reason || '标记失败' });
          return;
        }
        const sel = String(msg.selector || '').trim();
        if (!sel) {
          sendResponse({ ok: false, reason: '没有生成有效选择器' });
          return;
        }
        const list = normalizeSelectors(S.settings).filter((x) => x !== sel);
        list.unshift(sel);
        S.settings.cardSelectors = list.slice(0, 3);
        await saveSettings();
        S.lastPick = { selector: sel, count: msg.count || 0, depth: msg.depth || 0, href: msg.href || '', at: Date.now() };
        sendResponse({ ok: true, selectors: S.settings.cardSelectors, count: msg.count || 0 });
        return;
      }

      case 'go-next': {
        // 翻页：让活动标签页跳到下一页，跳过去后自动扫描会接着跑
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          sendResponse({ ok: false, reason: '没有活动标签页' });
          return;
        }
        if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || '')) {
          sendResponse({ ok: false, reason: '当前页面不支持翻页' });
          return;
        }
        try {
          const r = await chrome.tabs.sendMessage(tab.id, { type: 'cs-next' });
          sendResponse(r && typeof r === 'object' ? r : { ok: true });
        } catch (e) {
          sendResponse({
            ok: false,
            reason: '页面上没有内容脚本，刷新一下再试',
            detail: String((e && e.message) || e),
          });
        }
        return;
      }

      case 'open-resource': {
        // 打开资源：用内置播放器页打开这条 m3u8
        const u = String(msg.url || '');
        if (!u) {
          sendResponse({ ok: false, reason: '没有链接' });
          return;
        }
        const page = chrome.runtime.getURL('player.html') + '?url=' + encodeURIComponent(u);
        await chrome.tabs.create({ url: page, active: true });
        sendResponse({ ok: true });
        return;
      }

      case 'harvest-urls': {
        const res = await startHarvest(msg.urls || [], msg.source || 'manual');
        sendResponse({ ok: res.ok, ...res });
        return;
      }

      case 'stop': {
        sendResponse(await stopHarvest());
        return;
      }

      case 'retry-failed': {
        sendResponse(await retryAllFailed());
        return;
      }

      case 'focus-tab': {
        try {
          await chrome.tabs.update(msg.tabId, { active: true });
          const t = await chrome.tabs.get(msg.tabId);
          await chrome.windows.update(t.windowId, { focused: true });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, reason: String(e.message || e) });
        }
        return;
      }

      case 'clear': {
        const what = msg.what || 'all';
        if (what === 'links' || what === 'all') S.links = [];
        if (what === 'items' || what === 'all') {
          // 清理时把还开着的嗅探标签页也收掉
          S.runtime.gen = (Number(S.runtime.gen) || 0) + 1;
          for (const tabId of Object.keys(S.runtime.active)) {
            try {
              await chrome.tabs.remove(Number(tabId));
            } catch {
              /* ignore */
            }
          }
          for (const t of timers.values()) clearTimeout(t);
          timers.clear();
          S.runtime.active = {};
          S.runtime.queue = [];
          S.runtime.running = false;
          S.runtime.fails = 0;
          // 一并忘掉「哪些页面扫过了」，否则清空后再打开同一个列表页不会自动开跑
          S.runtime.scanned = {};
          S.items = [];
        }
        await saveAll();
        sendResponse({ ok: true });
        return;
      }

      case 'reset': {
        // 重置插件数据：停掉一切、关掉嗅探标签页、任务和链接清空、设置恢复默认
        S.runtime.gen = (Number(S.runtime.gen) || 0) + 1;
        for (const tabId of Object.keys(S.runtime.active)) {
          try {
            await chrome.tabs.remove(Number(tabId));
          } catch {
            /* ignore */
          }
        }
        for (const t of timers.values()) clearTimeout(t);
        timers.clear();
        finishing.clear();
        S.settings = { ...SETTINGS_DEFAULTS, cardSelectors: normalizeSelectors(SETTINGS_DEFAULTS) };
        S.items = [];
        S.links = [];
        S.runtime = { running: false, queue: [], active: {}, scanned: {}, gen: S.runtime.gen, fails: 0 };
        S.lastPick = null;
        await chrome.storage.local.clear();
        try {
          await chrome.storage.session.clear();
        } catch {
          /* ignore */
        }
        // 只写回默认设置：任务和链接保持「空」（不落盘），避免残留空数组
        await saveSettings();
        updateBadge();
        notify({ type: 'state-changed' });
        sendResponse({ ok: true, settings: S.settings });
        return;
      }

      case 'save-settings': {
        S.settings = { ...S.settings, ...(msg.settings || {}) };
        await saveSettings();
        sendResponse({ ok: true, settings: S.settings });
        return;
      }

      case 'open-url': {
        await chrome.tabs.create({ url: msg.url, active: true });
        sendResponse({ ok: true });
        return;
      }

      default:
        sendResponse({ ok: false, reason: 'unknown message' });
    }
  })().catch((e) => {
    try {
      sendResponse({ ok: false, reason: String((e && e.message) || e) });
    } catch {
      /* ignore */
    }
  });
  return true; // 异步响应
});

function notify(payload) {
  try {
    chrome.runtime.sendMessage(payload).catch(() => {});
  } catch {
    /* 没有接收方时忽略 */
  }
}

// 保活闹钟：Service Worker 被回收后，按时检查有没有卡住的任务
chrome.alarms.create('m3u8h-tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'm3u8h-tick') return;
  await init();

  // 兜底清扫：如果这一轮其实已经不在运行（用户停过、或者浏览器重启过），
  // 却还残留着「嗅探中」的标签页，就把它们关掉，别让它们在后台一直跑播放器。
  if (!S.runtime.running && Object.keys(S.runtime.active).length) {
    for (const tabIdStr of Object.keys(S.runtime.active)) {
      const tabId = Number(tabIdStr);
      const a = S.runtime.active[tabId];
      clearTimers(tabId);
      const item = S.items.find((i) => i.id === a.id);
      if (item && item.status === 'sniffing') {
        item.status = 'failed';
        item.error = '任务已停止';
        item.finishedAt = Date.now();
      }
      delete S.runtime.active[tabId];
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* ignore */
      }
    }
    await saveAll();
    updateBadge();
    return;
  }

  let changed = false;
  for (const [tabIdStr, a] of Object.entries(S.runtime.active)) {
    const tabId = Number(tabIdStr);
    if (!timers.has(tabId)) armTimers(tabId);
    if (Date.now() > a.deadline + 3000) {
      attemptFinish(tabId, { force: true, reason: '等待超时，未发现可用的 M3U8' });
      changed = true;
    }
  }
  if (!changed && S.runtime.running && S.runtime.queue.length && !Object.keys(S.runtime.active).length) {
    pump();
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await init();
  await saveSettings();
  updateBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await init();
  updateBadge();
});
