// ==UserScript==
// @name         YouTube 稍後觀看 → 播放清單匯出器
// @name:en      YouTube Watch Later to Playlist Exporter
// @namespace    local.ytwl.exporter
// @version      1.0.0
// @description  在「稍後觀看」頁面加一個匯出面板，把影片批次複製到新的或現有的播放清單，可選擇複製後從稍後觀看移除。
// @author       -
// @match        https://www.youtube.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=youtube.com
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  if (window.__ytwlExporterLoaded) return;
  window.__ytwlExporterLoaded = true;

  const SETTINGS_KEY = 'ytwl_exporter_settings_v1';
  const ORIGIN = 'https://www.youtube.com';

  let running = false;
  let stopRequested = false;

  /* ────────────────────────── 基礎工具 ────────────────────────── */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function sha1Hex(str) {
    const buf = new TextEncoder().encode(str);
    const digest = await crypto.subtle.digest('SHA-1', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // YouTube 內部 API 用 SAPISIDHASH 做身分驗證，值由 cookie 現算，不會外傳。
  async function buildAuthHeader() {
    const sapisid =
      getCookie('SAPISID') ||
      getCookie('__Secure-3PAPISID') ||
      getCookie('__Secure-1PAPISID');
    if (!sapisid) return null;
    const ts = Math.floor(Date.now() / 1000);
    return `SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${sapisid} ${ORIGIN}`)}`;
  }

  function readConfig() {
    let apiKey, clientVersion, context, authUser = 0, pageId = null;
    try {
      if (window.ytcfg && typeof window.ytcfg.get === 'function') {
        apiKey = ytcfg.get('INNERTUBE_API_KEY');
        clientVersion = ytcfg.get('INNERTUBE_CLIENT_VERSION');
        context = ytcfg.get('INNERTUBE_CONTEXT');
        authUser = ytcfg.get('SESSION_INDEX') ?? 0;
        pageId = ytcfg.get('DELEGATED_SESSION_ID') || null;
      }
    } catch (_) { /* 讀不到就走底下的 HTML 備援 */ }

    if (!apiKey || !clientVersion || !context) {
      const html = document.documentElement.innerHTML;
      apiKey = apiKey || (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
      clientVersion = clientVersion || (html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/) || [])[1];
      context = context || {
        client: { clientName: 'WEB', clientVersion, hl: 'zh-TW', gl: 'TW' },
      };
    }
    return { apiKey, clientVersion, context, authUser, pageId };
  }

  async function innertube(endpoint, payload) {
    const cfg = readConfig();
    if (!cfg.clientVersion) throw new Error('讀不到 YouTube 用戶端資訊，請重新整理頁面再試');

    const headers = {
      'Content-Type': 'application/json',
      'X-Origin': ORIGIN,
      'X-Goog-AuthUser': String(cfg.authUser),
      'X-Youtube-Client-Name': '1',
      'X-Youtube-Client-Version': cfg.clientVersion,
    };
    const auth = await buildAuthHeader();
    if (auth) headers['Authorization'] = auth;
    if (cfg.pageId) headers['X-Goog-PageId'] = cfg.pageId;

    const url =
      `${ORIGIN}/youtubei/v1/${endpoint}?prettyPrint=false` +
      (cfg.apiKey ? `&key=${cfg.apiKey}` : '');

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({ context: cfg.context, ...payload }),
    });
    if (!res.ok) throw new Error(`${endpoint} 回應 HTTP ${res.status}`);
    return res.json();
  }

  // 遞迴走訪回應 JSON，避免綁死在會改動的巢狀路徑上。
  function walk(node, fn) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, fn);
      return;
    }
    fn(node);
    for (const key in node) walk(node[key], fn);
  }

  function parsePlaylistPage(data) {
    const items = [];
    let continuation = null;
    walk(data, (node) => {
      const v = node.playlistVideoRenderer;
      if (v && v.videoId) {
        items.push({
          videoId: v.videoId,
          title: v.title?.runs?.[0]?.text || v.title?.simpleText || v.videoId,
        });
      }
      const token = node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (token) continuation = token;
    });
    return { items, continuation };
  }

  async function fetchListItems(browseId, onProgress) {
    const seen = new Set();
    const all = [];
    const absorb = ({ items }) => {
      for (const it of items) {
        if (seen.has(it.videoId)) continue;
        seen.add(it.videoId);
        all.push(it);
      }
    };

    let page = parsePlaylistPage(await innertube('browse', { browseId }));
    absorb(page);
    let token = page.continuation;

    while (token && !stopRequested) {
      onProgress?.(all.length);
      page = parsePlaylistPage(await innertube('browse', { continuation: token }));
      if (!page.items.length && !page.continuation) break;
      absorb(page);
      token = page.continuation;
      await sleep(250);
    }
    onProgress?.(all.length);
    return all;
  }

  async function createPlaylist(title, privacyStatus, seedVideoIds) {
    const data = await innertube('playlist/create', {
      title,
      privacyStatus,
      videoIds: seedVideoIds,
    });
    const id = data.playlistId || data.playlistOid;
    if (!id) throw new Error('建立播放清單沒有拿到 ID');
    return id;
  }

  function editPlaylist(playlistId, actions) {
    return innertube('browse/edit_playlist', { playlistId, actions });
  }

  const addActions = (ids) => ids.map((id) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: id }));
  const removeActions = (ids) => ids.map((id) => ({ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: id }));

  function normalizePlaylistId(raw) {
    const text = (raw || '').trim();
    if (!text) return '';
    const m = text.match(/[?&]list=([A-Za-z0-9_-]+)/);
    return m ? m[1] : text;
  }

  /* ────────────────────────── 介面 ────────────────────────── */

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Roboto", "Noto Sans TC", system-ui, sans-serif; }

    .launcher {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
      display: inline-flex; align-items: center; gap: 8px;
      padding: 10px 16px; border: 0; border-radius: 999px; cursor: pointer;
      background: #14161a; color: #f2f4f7;
      font-size: 14px; font-weight: 500; letter-spacing: .01em;
      box-shadow: 0 6px 24px rgba(0,0,0,.35);
      transition: transform .12s ease, background .12s ease;
    }
    .launcher:hover { transform: translateY(-1px); background: #1e2127; }
    .launcher:focus-visible { outline: 2px solid #ff5a4d; outline-offset: 3px; }
    .launcher .dot { width: 7px; height: 7px; border-radius: 50%; background: #ff5a4d; }

    .panel {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
      width: 380px; max-width: calc(100vw - 32px); max-height: calc(100vh - 40px);
      display: flex; flex-direction: column; overflow: hidden;
      background: #14161a; color: #e8eaed; border-radius: 14px;
      border: 1px solid #2a2e36;
      box-shadow: 0 18px 48px rgba(0,0,0,.5);
    }
    .head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 16px; border-bottom: 1px solid #2a2e36;
    }
    .head h2 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: .02em; }
    .head button {
      background: none; border: 0; color: #9aa0a6; cursor: pointer;
      font-size: 18px; line-height: 1; padding: 4px 6px; border-radius: 6px;
    }
    .head button:hover { color: #e8eaed; background: #22262e; }

    .body { padding: 14px 16px; overflow-y: auto; }
    fieldset { border: 0; margin: 0 0 14px; padding: 0; }
    legend { font-size: 11px; text-transform: uppercase; letter-spacing: .09em; color: #8b929c; padding: 0 0 8px; }

    label.row { display: flex; align-items: center; gap: 8px; font-size: 13px; margin: 0 0 8px; cursor: pointer; }
    label.row input { accent-color: #ff5a4d; margin: 0; }

    input[type="text"], select, input[type="number"] {
      width: 100%; padding: 8px 10px; margin: 0 0 8px;
      background: #0d0f12; color: #e8eaed;
      border: 1px solid #2a2e36; border-radius: 8px; font-size: 13px;
    }
    input:focus, select:focus { outline: 2px solid #ff5a4d; outline-offset: -1px; border-color: transparent; }
    input:disabled, select:disabled { opacity: .4; }

    .inline { display: flex; gap: 8px; }
    .inline > div { flex: 1; }
    .inline span { display: block; font-size: 11px; color: #8b929c; margin-bottom: 4px; }

    .actions { display: flex; gap: 8px; margin-top: 4px; }
    .btn {
      flex: 1; padding: 10px; border: 0; border-radius: 8px; cursor: pointer;
      font-size: 13px; font-weight: 600;
    }
    .btn.primary { background: #ff5a4d; color: #10120f; }
    .btn.primary:hover { background: #ff7063; }
    .btn.ghost { background: #22262e; color: #e8eaed; }
    .btn.ghost:hover { background: #2c313a; }
    .btn:disabled { opacity: .4; cursor: not-allowed; }

    .status { margin: 12px 0 6px; font-size: 12px; color: #b9bfc7; }
    .bar { height: 3px; border-radius: 2px; background: #22262e; overflow: hidden; }
    .bar > i { display: block; height: 100%; width: 0; background: #ff5a4d; transition: width .2s ease; }

    /* 簽名元素：等寬字的傳輸紀錄 */
    .console {
      margin-top: 10px; height: 150px; overflow-y: auto;
      background: #0d0f12; border: 1px solid #22262e; border-radius: 8px;
      padding: 8px 10px; font-family: "Roboto Mono", ui-monospace, Menlo, Consolas, monospace;
      font-size: 11px; line-height: 1.6; color: #98a0aa; white-space: pre-wrap; word-break: break-all;
    }
    .console .ok { color: #7fd18e; }
    .console .err { color: #ff8478; }
    .console .note { color: #e8eaed; }

    @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
  `;

  const HTML = `
    <button class="launcher" id="launcher" title="匯出稍後觀看">
      <span class="dot"></span>匯出稍後觀看
    </button>

    <div class="panel" id="panel" hidden>
      <div class="head">
        <h2>稍後觀看 → 播放清單</h2>
        <button id="close" aria-label="關閉">×</button>
      </div>
      <div class="body">
        <fieldset>
          <legend>目的地</legend>
          <label class="row"><input type="radio" name="dest" value="new" checked>建立新的播放清單</label>
          <input type="text" id="newTitle" placeholder="新清單名稱">
          <select id="privacy">
            <option value="PRIVATE">私人</option>
            <option value="UNLISTED">不公開</option>
            <option value="PUBLIC">公開</option>
          </select>
          <label class="row"><input type="radio" name="dest" value="existing">加入現有的播放清單</label>
          <input type="text" id="existingId" placeholder="貼上清單網址或 PLxxxx 開頭的 ID" disabled>
        </fieldset>

        <fieldset>
          <legend>選項</legend>
          <label class="row"><input type="checkbox" id="skipDupes" checked>略過目標清單已有的影片</label>
          <label class="row"><input type="checkbox" id="reverse">反轉順序（最舊的先加入）</label>
          <label class="row"><input type="checkbox" id="removeAfter">加入成功後從稍後觀看移除</label>
          <div class="inline">
            <div><span>每批影片數</span><input type="number" id="batchSize" min="1" max="50" value="20"></div>
            <div><span>批次間隔（毫秒）</span><input type="number" id="delay" min="0" max="10000" step="100" value="600"></div>
          </div>
        </fieldset>

        <div class="actions">
          <button class="btn primary" id="start">開始匯出</button>
          <button class="btn ghost" id="stop" disabled>停止</button>
        </div>

        <p class="status" id="status">準備就緒。</p>
        <div class="bar"><i id="progress"></i></div>
        <div class="console" id="console"></div>
      </div>
    </div>
  `;

  const host = document.createElement('div');
  host.id = 'ytwl-exporter-host';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = CSS;
  shadow.append(style);
  const wrap = document.createElement('div');
  wrap.innerHTML = HTML;
  shadow.append(wrap);
  document.documentElement.append(host);

  const $ = (id) => shadow.getElementById(id);
  const el = {
    launcher: $('launcher'), panel: $('panel'), close: $('close'),
    newTitle: $('newTitle'), privacy: $('privacy'), existingId: $('existingId'),
    skipDupes: $('skipDupes'), reverse: $('reverse'), removeAfter: $('removeAfter'),
    batchSize: $('batchSize'), delay: $('delay'),
    start: $('start'), stop: $('stop'),
    status: $('status'), progress: $('progress'), console: $('console'),
  };
  const destInputs = [...shadow.querySelectorAll('input[name="dest"]')];

  function say(text, kind = '') {
    const line = document.createElement('div');
    if (kind) line.className = kind;
    line.textContent = text;
    el.console.append(line);
    el.console.scrollTop = el.console.scrollHeight;
  }
  const setStatus = (t) => { el.status.textContent = t; };
  const setProgress = (done, total) => {
    el.progress.style.width = total ? `${Math.round((done / total) * 100)}%` : '0';
  };

  function syncDest() {
    const mode = destInputs.find((i) => i.checked).value;
    el.newTitle.disabled = el.privacy.disabled = mode !== 'new';
    el.existingId.disabled = mode !== 'existing';
  }
  destInputs.forEach((i) => i.addEventListener('change', () => { syncDest(); saveSettings(); }));

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        dest: destInputs.find((i) => i.checked).value,
        privacy: el.privacy.value,
        existingId: el.existingId.value,
        skipDupes: el.skipDupes.checked,
        reverse: el.reverse.checked,
        removeAfter: el.removeAfter.checked,
        batchSize: el.batchSize.value,
        delay: el.delay.value,
      }));
    } catch (_) {}
  }

  function loadSettings() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch (_) {}
    if (s.dest) destInputs.forEach((i) => { i.checked = i.value === s.dest; });
    if (s.privacy) el.privacy.value = s.privacy;
    if (s.existingId) el.existingId.value = s.existingId;
    if (typeof s.skipDupes === 'boolean') el.skipDupes.checked = s.skipDupes;
    if (typeof s.reverse === 'boolean') el.reverse.checked = s.reverse;
    if (typeof s.removeAfter === 'boolean') el.removeAfter.checked = s.removeAfter;
    if (s.batchSize) el.batchSize.value = s.batchSize;
    if (s.delay) el.delay.value = s.delay;

    const stamp = new Date().toISOString().slice(0, 10);
    el.newTitle.value = `稍後觀看 ${stamp}`;
    syncDest();
  }

  [el.newTitle, el.privacy, el.existingId, el.skipDupes, el.reverse, el.removeAfter, el.batchSize, el.delay]
    .forEach((node) => node.addEventListener('change', saveSettings));

  el.launcher.addEventListener('click', () => {
    el.panel.hidden = false;
    el.launcher.hidden = true;
  });
  el.close.addEventListener('click', () => {
    if (running && !confirm('匯出還在進行中，關閉面板會停止作業。要繼續嗎？')) return;
    stopRequested = true;
    el.panel.hidden = true;
    el.launcher.hidden = false;
  });
  el.stop.addEventListener('click', () => {
    stopRequested = true;
    setStatus('停止中，等目前這批做完…');
  });

  /* ────────────────────────── 主流程 ────────────────────────── */

  el.start.addEventListener('click', async () => {
    if (running) return;
    running = true;
    stopRequested = false;
    el.start.disabled = true;
    el.stop.disabled = false;
    el.console.textContent = '';
    setProgress(0, 0);

    try {
      await runExport();
    } catch (err) {
      say(`中止：${err.message}`, 'err');
      setStatus('匯出失敗。');
    } finally {
      running = false;
      el.start.disabled = false;
      el.stop.disabled = true;
    }
  });

  async function runExport() {
    const mode = destInputs.find((i) => i.checked).value;
    const batchSize = Math.max(1, Math.min(50, parseInt(el.batchSize.value, 10) || 20));
    const delay = Math.max(0, parseInt(el.delay.value, 10) || 600);

    setStatus('正在讀取稍後觀看…');
    say('讀取稍後觀看清單', 'note');
    let source = await fetchListItems('VLWL', (n) => setStatus(`正在讀取稍後觀看…已取得 ${n} 部`));
    if (!source.length) throw new Error('稍後觀看是空的，或是頁面尚未載入完成');
    say(`稍後觀看共 ${source.length} 部影片`, 'ok');
    if (el.reverse.checked) source = source.slice().reverse();

    // 決定目標清單
    let targetId;
    if (mode === 'existing') {
      targetId = normalizePlaylistId(el.existingId.value);
      if (!targetId) throw new Error('請填入目標播放清單的網址或 ID');
      say(`目標清單：${targetId}`, 'note');
    } else {
      const title = el.newTitle.value.trim() || `稍後觀看 ${new Date().toISOString().slice(0, 10)}`;
      setStatus('建立新的播放清單…');
      targetId = await createPlaylist(title, el.privacy.value, [source[0].videoId]);
      say(`已建立「${title}」→ ${targetId}`, 'ok');
      say(`已加入 1/${source.length}：${source[0].title}`, 'ok');
      source = source.slice(1);
    }

    // 過濾已存在的影片
    let queue = source;
    if (el.skipDupes.checked && queue.length) {
      setStatus('檢查目標清單既有內容…');
      try {
        const existing = new Set((await fetchListItems('VL' + targetId)).map((v) => v.videoId));
        const before = queue.length;
        queue = queue.filter((v) => !existing.has(v.videoId));
        if (before !== queue.length) say(`略過 ${before - queue.length} 部已在清單中的影片`, 'note');
      } catch (err) {
        say(`讀取目標清單失敗，改為全部加入：${err.message}`, 'err');
      }
    }

    if (!queue.length) {
      setStatus('沒有需要新增的影片，已完成。');
      say('完成，無新增項目', 'ok');
      return;
    }

    // 分批加入
    const added = [];
    const failed = [];
    let done = 0;

    for (let i = 0; i < queue.length; i += batchSize) {
      if (stopRequested) break;
      const batch = queue.slice(i, i + batchSize);
      try {
        await editPlaylist(targetId, addActions(batch.map((v) => v.videoId)));
        added.push(...batch);
        done += batch.length;
        say(`已加入 ${done}/${queue.length}（本批 ${batch.length} 部）`, 'ok');
      } catch (err) {
        say(`整批失敗（${err.message}），改為逐部重試`, 'err');
        for (const video of batch) {
          if (stopRequested) break;
          try {
            await editPlaylist(targetId, addActions([video.videoId]));
            added.push(video);
            done += 1;
            say(`已加入 ${done}/${queue.length}：${video.title}`, 'ok');
          } catch (single) {
            failed.push(video);
            say(`失敗 ${video.videoId}：${video.title}`, 'err');
          }
          await sleep(delay);
        }
      }
      setStatus(`加入中… ${done}/${queue.length}`);
      setProgress(done, queue.length);
      await sleep(delay);
    }

    // 從稍後觀看移除
    if (el.removeAfter.checked && added.length && !stopRequested) {
      setStatus('從稍後觀看移除已複製的影片…');
      say('開始清理稍後觀看', 'note');
      let removed = 0;
      for (let i = 0; i < added.length; i += batchSize) {
        if (stopRequested) break;
        const batch = added.slice(i, i + batchSize);
        try {
          await editPlaylist('WL', removeActions(batch.map((v) => v.videoId)));
          removed += batch.length;
          say(`已移除 ${removed}/${added.length}`, 'ok');
        } catch (err) {
          say(`移除失敗一批：${err.message}`, 'err');
        }
        await sleep(delay);
      }
    }

    const summary =
      `完成：加入 ${added.length} 部` +
      (failed.length ? `，失敗 ${failed.length} 部` : '') +
      (stopRequested ? '（已手動停止）' : '');
    setStatus(summary);
    say(summary, failed.length ? 'err' : 'ok');
    say(`目標清單：${ORIGIN}/playlist?list=${targetId}`, 'note');
    if (failed.length) {
      say('失敗多半是影片已刪除或設為私人：', 'note');
      failed.slice(0, 20).forEach((v) => say(`  ${v.videoId}  ${v.title}`));
      if (failed.length > 20) say(`  …另有 ${failed.length - 20} 部`);
    }
  }

  /* ────────────────────────── 顯示時機 ────────────────────────── */

  const isWatchLater = () =>
    location.pathname === '/playlist' &&
    new URLSearchParams(location.search).get('list') === 'WL';

  function refreshVisibility() {
    const on = isWatchLater();
    host.style.display = on ? '' : 'none';
    if (!on && !running) {
      el.panel.hidden = true;
      el.launcher.hidden = false;
    }
  }

  loadSettings();
  refreshVisibility();
  window.addEventListener('yt-navigate-finish', refreshVisibility);
  window.addEventListener('popstate', refreshVisibility);
  setInterval(refreshVisibility, 1500);
})();
