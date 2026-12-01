// 资源播放器：读取 ?url= 用 hls.js 播放 M3U8。
// 说明：扩展页面的 CSP 默认禁止 blob: worker，所以关掉 hls.js 的 worker，
// 保证在任何 Chromium 内核浏览器上都能直接播。
(() => {
  const video = document.getElementById('video');
  const placeholder = document.getElementById('placeholder');
  const urlInput = document.getElementById('url');
  const statusEl = document.getElementById('status');
  const btnCopy = document.getElementById('btn-copy');
  const btnRaw = document.getElementById('btn-raw');
  const btnReload = document.getElementById('btn-reload');
  const btnPlay = document.getElementById('btn-play');

  let hls = null;
  let currentUrl = '';

  function setStatus(text, kind) {
    statusEl.textContent = text || '';
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }

  function showPlaceholder(text) {
    placeholder.textContent = text;
    placeholder.classList.remove('hide');
  }

  function hidePlaceholder() {
    placeholder.classList.add('hide');
  }

  function destroy() {
    if (hls) {
      try {
        hls.destroy();
      } catch {
        /* ignore */
      }
      hls = null;
    }
    try {
      video.pause();
    } catch {
      /* ignore */
    }
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      /* ignore */
    }
  }

  function play(url) {
    const u = String(url || '').trim();
    if (!u) {
      setStatus('没有有效的资源地址', 'err');
      showPlaceholder('没有有效的资源地址');
      return;
    }
    currentUrl = u;
    urlInput.value = u;
    destroy();
    setStatus('正在加载清单…');
    showPlaceholder('正在加载清单…');

    const nativeHls = video.canPlayType('application/vnd.apple.mpegurl');
    const Hls = window.Hls;

    if (Hls && Hls.isSupported()) {
      hls = new Hls({
        enableWorker: false, // 扩展页面 CSP 不允许 blob worker
        lowLatencyMode: true,
        backBufferLength: 90,
        xhrSetup: (xhr) => {
          // 带上站点的 Cookie，尽量绕过防盗链
          xhr.withCredentials = true;
        },
      });
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        const n = (data && data.levels && data.levels.length) || 0;
        setStatus(n > 1 ? `清单已解析 · ${n} 档码率` : '清单已解析', 'ok');
        hidePlaceholder();
        video.play().catch(() => {
          setStatus('已就绪，点播放按钮开始', 'ok');
        });
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
        const lv = hls && hls.levels && hls.levels[data.level];
        if (lv && lv.height) setStatus(`播放中 · ${lv.height}p · ${Math.round((lv.bitrate || 0) / 1000)}kbps`, 'ok');
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data || !data.fatal) return;
        const detail = `${data.type || ''}/${data.details || ''}`;
        let msg = '播放失败：' + detail;
        if (data.response && data.response.code) msg += ` · HTTP ${data.response.code}`;
        setStatus(msg, 'err');
        showPlaceholder(
          msg +
            '\n如果是 403/401，多半是站点有防盗链或链接过期，先回原页面播一次再回来重试。'
        );
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          try {
            hls.startLoad();
          } catch {
            /* ignore */
          }
        }
      });
      hls.loadSource(u);
      hls.attachMedia(video);
      return;
    }

    if (nativeHls || /\.m3u8([?#]|$)/i.test(u)) {
      video.src = u;
      video.addEventListener(
        'loadedmetadata',
        () => {
          hidePlaceholder();
          setStatus('已就绪（浏览器原生播放）', 'ok');
          video.play().catch(() => {});
        },
        { once: true }
      );
      video.addEventListener(
        'error',
        () => {
          setStatus('播放失败：浏览器无法播放这个地址', 'err');
          showPlaceholder('播放失败：浏览器无法播放这个地址，可能链接过期或需要防盗链凭证。');
        },
        { once: true }
      );
      return;
    }

    setStatus('这个浏览器不支持 HLS 播放', 'err');
    showPlaceholder('这个浏览器不支持 HLS 播放（缺少 MediaSource 扩展支持）。');
  }

  function readUrlFromQuery() {
    const q = new URLSearchParams(location.search);
    return q.get('url') || '';
  }

  btnPlay.addEventListener('click', () => {
    play(urlInput.value);
  });

  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') play(urlInput.value);
  });

  btnCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(currentUrl || urlInput.value);
      setStatus('已复制链接', 'ok');
    } catch {
      setStatus('复制失败，可以手动选中地址复制', 'err');
    }
  });

  btnRaw.addEventListener('click', () => {
    const u = currentUrl || urlInput.value;
    if (u) window.open(u, '_blank', 'noopener');
  });

  btnReload.addEventListener('click', () => {
    play(currentUrl || urlInput.value);
  });

  const initial = readUrlFromQuery();
  if (initial) {
    play(initial);
  } else {
    showPlaceholder('没有传入资源地址，可以在下面粘贴一条 m3u8 链接后点「播放这个地址」。');
    setStatus('等待输入地址');
  }
})();
