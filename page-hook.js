// 页面「主世界」探针：document_start 注入。
// 只做「记录」m3u8 地址，不改播放器行为；所有异常吞掉，绝不影响原页面。
(() => {
  if (window.__M3U8H__) return;

  const MAX = 300;
  const LIST = [];
  const seen = new Set();

  // 裸 playlist 路径（没有 .m3u8 后缀）的宽松匹配，例如 /hls/abc/playlist、/vod/index
  const LOOKS_HLS = /(?:^|\/)(?:playlist|index|master)(?:\.[a-z0-9]+)?(?:[?#]|$)/i;

  const push = (url) => {
    try {
      if (!url) return;
      const u = String(url).trim();
      if (!u || u.length > 8000) return;
      if (/^(blob|data):/i.test(u)) return;
      let abs = u;
      try { abs = new URL(u, location.href).href; } catch {}
      // 地址里带 m3u8 是最常见的；也有些站点用 /playlist、/index 之类的裸路径，
      // 那类就靠后台的响应头判断，这里只做宽松记录。
      if (!/m3u8/i.test(abs) && !LOOKS_HLS.test(abs)) return;
      if (seen.has(abs)) return;
      if (LIST.length >= MAX) return;
      seen.add(abs);
      LIST.push(abs);
      try { window.dispatchEvent(new CustomEvent('m3u8h:hit', { detail: abs })); } catch {}
    } catch {}
  };

  // 后台通过 executeScript(world:MAIN) 读取 window.__M3U8H__.urls
  window.__M3U8H__ = { urls: LIST, push };

  // ---- 1) XMLHttpRequest ----
  try {
    const rawOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { push(url); } catch {}
      return rawOpen.apply(this, arguments);
    };
  } catch {}

  // ---- 2) fetch ----
  try {
    const rawFetch = window.fetch;
    if (typeof rawFetch === 'function') {
      window.fetch = function (input) {
        try {
          const u = typeof input === 'string' ? input : (input && input.url) || '';
          push(u);
        } catch {}
        return rawFetch.apply(this, arguments);
      };
    }
  } catch {}

  // ---- 3) 播放器钩子 window.requestVideoTag(player) ----
  // 不少站点用 setTimeout(w.requestVideoTag = (t)=>t.config.videoUrl, 10) 这种写法，
  // 拦截 setter 就能在播放器真正发请求前拿到 videoUrl。
  try {
    let real = null;
    if (!Object.getOwnPropertyDescriptor(window, 'requestVideoTag')) {
      Object.defineProperty(window, 'requestVideoTag', {
        configurable: true,
        enumerable: false,
        get() { return real; },
        set(fn) {
          if (typeof fn !== 'function') { real = fn; return; }
          real = function (player) {
            try {
              const cfg = player && player.config;
              if (cfg && cfg.videoUrl) push(cfg.videoUrl);
            } catch {}
            return fn.apply(this, arguments);
          };
        },
      });
    }
  } catch {}

  // ---- 4) <video src> 赋值 ----
  try {
    const proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'src');
    if (desc && desc.set) {
      Object.defineProperty(proto, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(value) {
          try { push(value); } catch {}
          return desc.set.call(this, value);
        },
      });
    }
  } catch {}
})();
