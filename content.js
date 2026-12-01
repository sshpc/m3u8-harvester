// 内容脚本：
//   1) 把主世界探针捕获到的 m3u8 转发给后台；
//   2) 扫描「卡片选择器」（可配置多个）命中的链接，上报给后台；
//   3) 元素拾取（人工标记）：鼠标悬停高亮，点击后从该元素开始向下找内层
//      a[href]，找不到就逐层向上递归，最多 10 层，超限报错放弃；
//   4) 查找「下一页」并跳转，跳转后由自动扫描接着下一批。
(() => {
  if (window.__M3U8H_CS__) return;
  window.__M3U8H_CS__ = true;

  const DEFAULT_SELECTOR = '.card__cover';
  const MAX_UP_LEVELS = 10; // 向上递归找 a[href] 的最大层数

  let selectors = [DEFAULT_SELECTOR];
  let lastSent = '';
  let scanTimer = null;

  const isTop = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();

  // ---- 0) 选择器工具 ----

  function normalizeSelectors(list) {
    const out = [];
    for (const s of list || []) {
      for (const part of String(s == null ? '' : s).split(',')) {
        const v = part.trim();
        if (v && !out.includes(v)) out.push(v);
      }
    }
    return out;
  }

  function readSettings() {
    return chrome.storage.local
      .get('settings')
      .then((r) => {
        const s = (r && r.settings) || {};
        const list = [];
        if (Array.isArray(s.cardSelectors)) list.push(...s.cardSelectors);
        if (s.cardSelector) list.push(s.cardSelector); // 老版本单值
        const norm = normalizeSelectors(list);
        if (norm.length) selectors = norm;
      })
      .catch(() => {});
  }

  // ---- 1) 主世界探针捕获到的 m3u8 -> 后台 ----
  window.addEventListener('m3u8h:hit', (ev) => {
    try {
      const url = ev && ev.detail;
      if (!url) return;
      chrome.runtime.sendMessage({ type: 'm3u8-hit', url: String(url) }).catch(() => {});
    } catch {
      /* ignore */
    }
  });

  // ---- 2) 从一个元素出发找 a[href] ----
  // 顺序：① 元素自身是 <a> ② 元素内部有 a[href] ③ 沿祖先链往上找 <a>（最多 10 层）。
  // 注意：向上找只能认「祖先本身是 <a>」，不能去翻祖先的子孙，
  // 否则点个标题 div 就会把页面里第一个链接抓走。
  function usableAnchor(a) {
    if (!a || a.nodeType !== 1 || a.tagName !== 'A') return null;
    const href = a.getAttribute && a.getAttribute('href');
    if (!href) return null;
    if (/^(javascript|data|about|blob):/i.test(href.trim())) return null;
    return a;
  }

  function findLink(el) {
    if (!el || el.nodeType !== 1) return { a: null, depth: 0, via: 'none' };

    const self = usableAnchor(el);
    if (self) return { a: self, depth: 0, via: 'self' };

    const inner = usableAnchor(el.querySelector && el.querySelector('a[href]'));
    if (inner) return { a: inner, depth: 0, via: 'inner' };

    let cur = el.parentElement;
    let depth = 1;
    while (cur && depth <= MAX_UP_LEVELS) {
      const up = usableAnchor(cur);
      if (up) return { a: up, depth, via: 'up' };
      cur = cur.parentElement;
      depth++;
    }
    return { a: null, depth: MAX_UP_LEVELS, via: 'none' };
  }

  function collect(sel) {
    const out = [];
    const seen = new Set();
    const list = sel ? normalizeSelectors(sel) : selectors;
    for (const s of list.length ? list : [DEFAULT_SELECTOR]) {
      let nodes;
      try {
        nodes = document.querySelectorAll(s);
      } catch {
        continue;
      }
      for (const el of nodes) {
        const hit = findLink(el);
        const href = hit && hit.a && hit.a.href;
        if (!href) continue;
        if (seen.has(href)) continue;
        seen.add(href);
        out.push(href);
      }
    }
    return out;
  }

  function scan(auto = false) {
    const links = collect();
    if (!links.length) return { ok: true, count: 0, links: [] };
    const key = links.join('\n');
    // 自动扫描时，内容没变化就不重复上报，避免 SPA 页面反复触发
    if (auto && key === lastSent) return { ok: true, count: links.length, links, skipped: true };
    lastSent = key;
    chrome.runtime
      .sendMessage({ type: 'page-scan', links, url: location.href, auto })
      .catch(() => {});
    return { ok: true, count: links.length, links };
  }

  // ---- 3) 元素拾取（人工标记） ----
  let picker = null;

  function buildUi() {
    const layer = document.createElement('div');
    layer.setAttribute('data-m3u8h-picker', '1');
    layer.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;pointer-events:none;' +
      'background:transparent;cursor:crosshair;';

    const box = document.createElement('div');
    box.style.cssText =
      'position:fixed;pointer-events:none;border:2px solid #6b46e5;' +
      'background:rgba(107,70,229,0.12);border-radius:3px;display:none;' +
      'box-shadow:0 0 0 1px rgba(255,255,255,0.9) inset;transition:all .05s linear;';

    const tip = document.createElement('div');
    tip.style.cssText =
      'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);' +
      'z-index:2147483647;pointer-events:none;background:#2a2a31;color:#fff;' +
      'font:13px/1.5 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;' +
      'padding:8px 14px;border-radius:9px;max-width:80vw;text-align:center;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.28);';
    tip.textContent = '把鼠标移到卡片上，点击选取 · Esc 取消';

    layer.appendChild(box);
    layer.appendChild(tip);
    document.documentElement.appendChild(layer);
    return { layer, box, tip };
  }

  function highlight(el) {
    if (!picker) return;
    if (!el || !el.getBoundingClientRect) {
      picker.box.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) {
      picker.box.style.display = 'none';
      return;
    }
    const b = picker.box.style;
    b.display = 'block';
    b.left = r.left + 'px';
    b.top = r.top + 'px';
    b.width = r.width + 'px';
    b.height = r.height + 'px';

    const hit = findLink(el);
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (hit && hit.a) {
      picker.tip.textContent = `点击选中 <${tag}> · 找到链接（${hit.via === 'self' ? '自身' : hit.via === 'inner' ? '内部' : '向上 ' + hit.depth + ' 层'}）· Esc 取消`;
    } else if (hit) {
      picker.tip.textContent = `该元素没有 a[href]，向上找了 ${MAX_UP_LEVELS} 层也没有 · 换个位置试试 · Esc 取消`;
    }
  }

  function stopPick(reason) {
    if (!picker) return;
    const { layer } = picker;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    try {
      layer.remove();
    } catch {
      /* ignore */
    }
    picker = null;
    if (reason) toastOnPage(reason);
  }

  function toastOnPage(text, ms = 2600) {
    const el = document.createElement('div');
    el.style.cssText =
      'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);' +
      'z-index:2147483647;background:#2a2a31;color:#fff;' +
      'font:13px/1.5 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;' +
      'padding:9px 16px;border-radius:9px;max-width:80vw;text-align:center;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.28);pointer-events:none;';
    el.textContent = text;
    document.documentElement.appendChild(el);
    setTimeout(() => {
      try {
        el.remove();
      } catch {
        /* ignore */
      }
    }, ms);
  }

  function onMove(e) {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el && picker && picker.layer.contains(el)) return;
    highlight(el);
  }

  function onScroll() {
    if (picker) picker.box.style.display = 'none';
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopPick('已取消标记');
    }
  }

  function onClick(e) {
    if (!picker) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();

    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) return;
    const hit = findLink(el);
    if (!hit || !hit.a) {
      stopPick(`这个元素向上找了 ${MAX_UP_LEVELS} 层都没有 a[href]，已放弃`);
      chrome.runtime
        .sendMessage({ type: 'pick-result', ok: false, reason: `向上 ${MAX_UP_LEVELS} 层未找到 a[href]` })
        .catch(() => {});
      return;
    }

    const href = hit.a.href;
    const sel = cssPath(el);
    let count = 0;
    try {
      count = sel ? document.querySelectorAll(sel).length : 0;
    } catch {
      count = 0;
    }
    // 若算出的选择器命中数太少，退回用「被点元素的可复用类名」再试一次
    let best = sel;
    if (count < 2) {
      const alt = classSelector(el);
      if (alt) {
        try {
          const c = document.querySelectorAll(alt).length;
          if (c > count) {
            best = alt;
            count = c;
          }
        } catch {
          /* ignore */
        }
      }
    }

    stopPick('');
    chrome.runtime
      .sendMessage({
        type: 'pick-result',
        ok: true,
        selector: best,
        count,
        depth: hit.depth,
        via: hit.via,
        href,
        pageUrl: location.href,
      })
      .catch(() => {});
  }

  function startPick() {
    if (!isTop) return { ok: false, reason: '请在主页面（顶层窗口）上标记' };
    if (picker) return { ok: true, already: true };
    picker = buildUi();
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    return { ok: true };
  }

  // ---- 选择器生成 ----

  function safeClassList(el) {
    const out = [];
    const cls = el.classList;
    if (!cls) return out;
    for (const c of cls) {
      if (!/^[A-Za-z_][\w-]*$/.test(c)) continue;
      if (c.length > 40) continue;
      // 过滤掉明显是状态/哈希的类名
      if (/^(active|hover|focus|selected|open|show|hidden|on|off|is-.*)$/i.test(c)) continue;
      if (/^[a-z]*[0-9a-f]{6,}$/i.test(c)) continue;
      out.push(c);
      if (out.length >= 2) break;
    }
    return out;
  }

  function classSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    const cls = safeClassList(el);
    if (!cls.length) return '';
    const tag = el.tagName.toLowerCase();
    return tag + '.' + cls.join('.');
  }

  function cssPath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) {
        parts.unshift('#' + cur.id);
        break;
      }
      const cls = safeClassList(cur);
      if (cls.length) {
        parts.unshift(tag + '.' + cls.join('.'));
      } else {
        const parent = cur.parentElement;
        let idx = 1;
        if (parent) {
          for (const sib of parent.children) {
            if (sib === cur) break;
            if (sib.tagName === cur.tagName) idx++;
          }
        }
        parts.unshift(tag + ':nth-of-type(' + idx + ')');
      }
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  // ---- 4) 找「下一页」 ----

  function textOf(el) {
    return String((el.innerText || el.textContent || '') || '')
      .replace(/\s+/g, '')
      .trim();
  }

  const NEXT_TEXTS = ['下一页', '下页', '后一页', '下一頁', '下一章', 'next', 'nextpage', '›', '»', '>'];

  function findNext() {
    // 1) rel=next 最可靠
    const relEl =
      document.querySelector('a[rel~="next"][href]') ||
      document.querySelector('link[rel~="next"][href]');
    if (relEl) {
      const href = relEl.href || relEl.getAttribute('href');
      if (href) return { el: relEl, href, how: 'rel=next' };
    }

    // 2) 常见类名 / aria-label / title
    const hints = [
      'a[aria-label*="下一页"]',
      'a[aria-label*="Next"]',
      'a[title*="下一页"]',
      'a[title*="Next"]',
      'a.next[href]',
      '.next > a[href]',
      '.pagination li.next a[href]',
      '.pager-next a[href]',
      'a[data-page="next"]',
    ];
    for (const s of hints) {
      let el;
      try {
        el = document.querySelector(s);
      } catch {
        continue;
      }
      if (el && el.href) return { el, href: el.href, how: s };
    }

    // 3) 按文字找可点击元素
    let nodes;
    try {
      nodes = document.querySelectorAll('a,button,[role="button"]');
    } catch {
      return null;
    }
    for (const el of nodes) {
      const t = textOf(el).toLowerCase();
      if (!t || t.length > 8) continue;
      if (!NEXT_TEXTS.includes(t)) continue;
      const disabled =
        el.hasAttribute('disabled') ||
        el.getAttribute('aria-disabled') === 'true' ||
        /(^|\s)(disabled|is-disabled)(\s|$)/i.test(el.className || '');
      if (disabled) continue;
      if (el.tagName === 'A') {
        const href = el.getAttribute('href');
        if (!href || /^javascript:/i.test(href.trim())) continue;
        return { el, href: el.href || href, how: 'text:' + t };
      }
      return { el, href: '', how: 'text:' + t };
    }
    return null;
  }

  function goNext() {
    const found = findNext();
    if (!found) return { ok: false, reason: '没有找到「下一页」按钮或链接' };
    const el = found.el;
    // SPA 站点：直接点一下，让框架自己处理路由
    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    } catch {
      /* ignore */
    }
    if (found.href && el.tagName === 'A') {
      location.assign(found.href);
      return { ok: true, href: found.href, how: found.how, navigated: true };
    }
    el.click();
    return { ok: true, href: location.href, how: found.how, clicked: true };
  }

  // ---- 5) 首次加载自动扫一次（等懒加载渲染完） ----
  if (isTop) {
    readSettings().finally(() => {
      setTimeout(() => scan(true), 600);
      setTimeout(() => scan(true), 2500);
    });

    // 页面滚动/内容变化时补扫（防抖，最多每 3 秒一次）
    let debounce = null;
    const observer = new MutationObserver(() => {
      if (debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        scan(true);
      }, 3000);
    });
    try {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch {
      /* ignore */
    }
  }

  // ---- 6) 后台/弹窗的指令 ----
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'cs-scan') {
      if (msg.selector) selectors = normalizeSelectors([msg.selector]);
      readSettings().finally(() => {
        sendResponse(scan(false));
      });
      return true;
    }
    if (msg.type === 'cs-count') {
      sendResponse({ ok: true, count: collect(msg.selector).length });
      return;
    }
    if (msg.type === 'cs-settings') {
      readSettings();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'cs-pick') {
      sendResponse(startPick());
      return;
    }
    if (msg.type === 'cs-next') {
      sendResponse(goNext());
      return;
    }
    if (msg.type === 'cs-ping') {
      sendResponse({ ok: true, selectors });
      return;
    }
  });
})();
