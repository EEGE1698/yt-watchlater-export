// ==UserScript==
// @name         YouTube 播放清單匯出器
// @name:en      YouTube Playlist Exporter
// @namespace    local.ytwl.exporter
// @version      2.1.0
// @description  在播放清單旁加一顆「匯出」按鈕：複製或搬移到新的或現有的清單，可依筆數、發布時間、長度、觀看進度、Shorts 篩選。
// @match        https://www.youtube.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=youtube.com
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  if (window.__ytplExporter) return;
  window.__ytplExporter = true;

  const ORIGIN = 'https://www.youtube.com';
  const MAX_LIST = 5000; // 單一播放清單上限
  const PREFS_KEY = 'ytpl_prefs_v2';
  const JOBS_KEY = 'ytpl_jobs_v2';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const load = (key) => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
  const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存不了就算了 */ } };
  // 預設值來自實測：一次一個請求、不加間隔，每批 200 部很穩。
  const prefs = () => ({ batch: 200, delay: 0, privacy: 'PRIVATE', skipDupes: true, ...load(PREFS_KEY) });

  /* ────────────────────────── YouTube 內部 API ────────────────────────── */

  const cookie = (name) => {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  };

  // 驗證值由登入 cookie 在瀏覽器內現算，不會外傳。
  async function authHeader() {
    const sid = cookie('SAPISID') || cookie('__Secure-3PAPISID') || cookie('__Secure-1PAPISID');
    if (!sid) throw new Error('請先登入 YouTube');
    const ts = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${sid} ${ORIGIN}`));
    return `SAPISIDHASH ${ts}_${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }

  async function api(endpoint, payload) {
    const cfg = (k) => window.ytcfg?.get?.(k);
    if (!cfg('INNERTUBE_CONTEXT')) throw new Error('讀不到 YouTube 用戶端資訊，請重新整理頁面');
    const headers = {
      'Content-Type': 'application/json',
      Authorization: await authHeader(),
      'X-Origin': ORIGIN,
      'X-Goog-AuthUser': String(cfg('SESSION_INDEX') ?? 0),
      'X-Youtube-Client-Name': '1',
      'X-Youtube-Client-Version': cfg('INNERTUBE_CLIENT_VERSION'),
    };
    if (cfg('DELEGATED_SESSION_ID')) headers['X-Goog-PageId'] = cfg('DELEGATED_SESSION_ID');
    const res = await fetch(`${ORIGIN}/youtubei/v1/${endpoint}?prettyPrint=false&key=${cfg('INNERTUBE_API_KEY')}`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({ context: cfg('INNERTUBE_CONTEXT'), ...payload }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error?.message || `${endpoint} 回應 HTTP ${res.status}`);
      throw Object.assign(error, { http: res.status, code: data.error?.status });
    }
    return data;
  }

  /* ────────────────────────── 讀取清單 ────────────────────────── */

  function walk(node, fn) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walk(child, fn); return; }
    fn(node);
    for (const key in node) if (key !== 'counterpart') walk(node[key], fn);
  }

  const textOf = (t) => t?.simpleText || t?.content || (t?.runs || []).map((r) => r.text).join('') || '';
  const clockToSeconds = (s) => (/^\d+(:\d+)+$/.test(s) ? s.split(':').reduce((a, n) => a * 60 + Number(n), 0) : null);

  // 縮圖上紅色進度條的百分比；沒有進度條算 0（沒看過，或觀看紀錄是關的）
  const watchedOf = (v) =>
    v.thumbnailOverlays?.find((o) => o.thumbnailOverlayResumePlaybackRenderer)
      ?.thumbnailOverlayResumePlaybackRenderer.percentDurationWatched || 0;

  // 一般清單是 playlistVideoRenderer；整個清單都是 Shorts 時，YouTube 換成 shortsLockupViewModel。
  function videoOf(node) {
    const v = node.playlistVideoRenderer;
    if (v?.videoId) {
      return {
        id: v.videoId,
        title: textOf(v.title) || v.videoId,
        seconds: Number(v.lengthSeconds) || null,
        age: v.videoInfo?.runs?.slice(-1)[0]?.text || '',
        watched: watchedOf(v),
        playable: v.isPlayable !== false,
        short: false,
      };
    }
    const s = node.shortsLockupViewModel;
    const id = s?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
    return id ? { id, title: textOf(s.overlayMetadata?.primaryText) || id, seconds: null, age: '', watched: 0, playable: true, short: true } : null;
  }

  function nextToken(node) {
    const ep = node?.continuationItemRenderer?.continuationEndpoint;
    return ep?.continuationCommand?.token ||
      ep?.commandExecutorCommand?.commands?.find((c) => c.continuationCommand?.token)?.continuationCommand.token ||
      null;
  }

  // 下一頁代碼拿「最靠近影片的那一個」：頁面其他區塊也有自己的代碼，拿錯會停在第 100 部。
  function parsePage(data) {
    const items = [];
    let best = { depth: -1, next: null };
    const visit = (node, depth) => {
      if (!node || typeof node !== 'object') return false;
      let found = false;
      if (Array.isArray(node)) {
        let next = null;
        for (const child of node) {
          if (visit(child, depth + 1)) found = true;
          next = nextToken(child) || next;
        }
        if (found && next && depth > best.depth) best = { depth, next };
        return found;
      }
      const video = videoOf(node);
      if (video) { items.push(video); found = true; }
      for (const key in node) if (visit(node[key], depth + 1)) found = true;
      return found;
    };
    visit(data, 0);
    return { items, next: best.next };
  }

  // 播放頁右側清單用的端點：不管版面都能讀完整。用在 Shorts 清單和核對目標清單。
  async function readPanel(listId, job) {
    const byIndex = new Map();
    let payload = { playlistId: listId };
    for (let round = 0; round < 100 && !job?.stop; round++) {
      const data = await api('next', payload);
      const list = data.contents?.twoColumnWatchNextResults?.playlist?.playlist;
      if (!list) break;
      const before = byIndex.size;
      walk(list.contents, (node) => {
        const v = node.playlistPanelVideoRenderer;
        if (!v?.videoId) return;
        const endpoint = v.navigationEndpoint?.watchEndpoint || v.navigationEndpoint?.reelWatchEndpoint;
        byIndex.set(endpoint?.index ?? byIndex.size, {
          id: v.videoId,
          title: textOf(v.title) || v.videoId,
          seconds: clockToSeconds(textOf(v.lengthText)),
          age: '',
          watched: watchedOf(v),
          playable: !v.unplayableText,
          short: false,
        });
      });
      job?.read?.(byIndex.size);
      const last = Math.max(-1, ...byIndex.keys());
      if (byIndex.size === before || last < 0 || last >= (list.totalVideos ?? 0) - 1) break;
      payload = { playlistId: listId, videoId: byIndex.get(last).id, playlistIndex: last };
    }
    return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }

  let cache = null; // 「預覽」完馬上執行時不用重讀一次

  async function readList(listId, job) {
    if (cache?.id === listId && Date.now() - cache.at < 120000) return cache.items;
    const first = parsePage(await api('browse', { browseId: 'VL' + listId }));
    let items;
    // Shorts 版面最多只給 100 部、下一頁是空的；讀不到任何影片時也改走另一個端點。
    if (!first.items.length || first.items.every((v) => v.short)) {
      const short = first.items.length > 0;
      items = (await readPanel(listId, job)).map((v) => ({ ...v, short }));
    } else {
      items = [...first.items];
      let next = first.next;
      job?.read?.(items.length);
      for (let page = 0; next && !job?.stop && page < 100; page++) {
        const result = parsePage(await api('browse', { continuation: next }));
        if (!result.items.length) break;
        items.push(...result.items);
        next = result.next;
        job?.read?.(items.length);
      }
    }
    if (!job?.stop) cache = { id: listId, at: Date.now(), items };
    return items;
  }

  // 用 YouTube 自己的「Shorts」分頁籤。清單很大或剛變動時，它可能只回一部分。
  async function shortIds(listId) {
    const data = await api('browse', { browseId: 'VL' + listId });
    const first = parsePage(data);
    if (first.items.length && first.items.every((v) => v.short)) return null; // 整個都是 Shorts
    let endpoint = null;
    walk(data, (n) => {
      if (n.chipViewModel?.text === 'Shorts') endpoint = n.chipViewModel.tapCommand?.innertubeCommand?.browseEndpoint;
    });
    if (!endpoint) return new Set();
    const page = parsePage(await api('browse', { browseId: endpoint.browseId, params: endpoint.params }));
    return new Set(page.items.map((v) => v.id));
  }

  let mine = null;
  async function myPlaylists() {
    if (mine) return mine;
    const data = await api('playlist/get_add_to_playlist', { videoIds: ['jNQXAC9IVRw'] });
    const out = [];
    walk(data, (n) => {
      const o = n.playlistAddToOptionRenderer;
      if (o?.playlistId) out.push({ id: o.playlistId, title: textOf(o.title) });
    });
    mine = out;
    return out;
  }

  // 只有稍後觀看和自己的清單能移除影片
  const canRemove = async (listId) =>
    listId === 'WL' || (listId !== 'LL' && (await myPlaylists()).some((l) => l.id === listId));

  /* ────────────────────────── 篩選 ────────────────────────── */

  const AGE_UNITS = [
    [/(\d+)\s*(秒|分鐘|分钟|小時|小时|seconds?|minutes?|hours?)/, 0],
    [/(\d+)\s*(天|days?)/, 1],
    [/(\d+)\s*(週|周|weeks?)/, 7],
    [/(\d+)\s*(個月|个月|months?)/, 30],
    [/(\d+)\s*(年|years?)/, 365],
  ];

  // YouTube 只給「幾年前、幾個月前」這種發布時間，沒有「加入清單的時間」。
  function ageInDays(text) {
    if (!/前|ago/.test(text)) return null;
    for (const [pattern, days] of AGE_UNITS) {
      const m = text.match(pattern);
      if (m) return Number(m[1]) * days;
    }
    return null;
  }

  function applyFilters(items, f = {}, shorts = null) {
    const seen = new Set();
    let out = items.filter((v) => v.playable && !seen.has(v.id) && seen.add(v.id));
    if (shorts) out = out.filter((v) => shorts.has(v.id));
    if (f.watched) {
      const { percent, atLeast } = f.watched;
      out = out.filter((v) => (atLeast ? v.watched >= percent : v.watched <= percent));
    }
    if (f.maxSeconds) out = out.filter((v) => v.seconds !== null && v.seconds <= f.maxSeconds);
    if (f.withinDays) {
      if (items.length && items.every((v) => !v.age)) throw new Error('這個清單拿不到發布時間（常見於 Shorts 清單），無法用時間篩選');
      out = out.filter((v) => {
        const days = ageInDays(v.age);
        return days !== null && days < f.withinDays;
      });
    }
    if (f.limit) out = out.slice(0, f.limit);
    if (f.reverse) out = out.reverse();
    return out;
  }

  /* ────────────────────────── 寫入 ────────────────────────── */

  const ADD = (id) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: id });
  const REMOVE = (id) => ({ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: id });

  async function edit(playlistId, actions) {
    const data = await api('browse/edit_playlist', { playlistId, actions });
    if (data.status !== 'STATUS_SUCCEEDED') throw new Error(`YouTube 回應 ${data.status || '沒有結果'}`);
  }

  // 一次只送一個請求（實測同時送會大量回 409）。整批失敗就對半拆，找出有問題的那幾部。
  async function writeInBatches(playlistId, ids, toAction, job, onDone) {
    const done = [];
    const failed = [];
    const batch = Math.max(1, Math.min(1000, job.opts.batch || 200));
    let streak = 0;

    const send = async (chunk) => {
      if (job.stop || job.fatal) return;
      for (let attempt = 0; ; attempt++) {
        try {
          await edit(playlistId, chunk.map(toAction));
          done.push(...chunk);
          streak = 0;
          onDone(done.length);
          return;
        } catch (err) {
          if (err.http === 409 && attempt < 4) { await sleep(1000 * 2 ** attempt); continue; }
          // 被限流、沒權限、超過上限：再試也沒用
          if (err.http === 429 || err.http === 403 || err.code === 'FAILED_PRECONDITION') { job.fatal = err.message; return; }
          if (chunk.length === 1) {
            failed.push(chunk[0]);
            job.log(`失敗 ${chunk[0]}：${err.message}`, 'err');
            if (++streak >= 5) job.fatal = '連續 5 部失敗，先停下來';
            return;
          }
          job.log(`一批 ${chunk.length} 部失敗（${err.message}），拆小重試`, 'err');
          const half = Math.ceil(chunk.length / 2);
          await send(chunk.slice(0, half));
          await send(chunk.slice(half));
          return;
        }
      }
    };

    for (let i = 0; i < ids.length && !job.stop && !job.fatal; i += batch) {
      await send(ids.slice(i, i + batch));
      if (job.opts.delay) await sleep(job.opts.delay);
    }
    return { done, failed };
  }

  /* ────────────────────────── 作業 ────────────────────────── */

  async function copy(job) {
    const { source, target, filters, skipDupes, privacy } = job.opts;
    job.status('讀取清單…');
    const items = await readList(source.id, job);
    const shorts = filters.shortsOnly ? await shortIds(source.id) : null;
    if (job.stop) return null;
    const picked = applyFilters(items, filters, shorts).map((v) => v.id);
    job.log(`讀到 ${items.length} 部，符合條件 ${picked.length} 部`);
    if (!picked.length) throw new Error(items.length ? '沒有符合條件的影片' : '讀不到任何影片');

    let targetId = target.id;
    let queue = [...picked];
    let overflow = 0; // 目標清單放不下的部數
    const added = [];
    if (!targetId) {
      job.status('建立新清單…');
      const data = await api('playlist/create', { title: target.title, privacyStatus: privacy, videoIds: [queue[0]] });
      if (!data.playlistId) throw new Error('建立清單失敗');
      targetId = data.playlistId;
      added.push(queue.shift());
    } else {
      job.status('讀取目標清單…');
      const entries = await readPanel(targetId, job);
      if (job.stop) return null;
      if (skipDupes) {
        const existing = new Set(entries.map((v) => v.id));
        queue = queue.filter((id) => !existing.has(id));
        if (picked.length > queue.length) job.log(`目標已有 ${picked.length - queue.length} 部，略過`);
      }
      const room = Math.max(0, MAX_LIST - entries.length);
      if (queue.length > room) {
        overflow = queue.length - room;
        job.log(`目標清單只剩 ${room} 個位置，其餘不加`, 'err');
        queue = queue.slice(0, room);
      }
    }
    job.targetId = targetId;

    const base = added.length;
    const result = await writeInBatches(targetId, queue, ADD, job, (n) => job.progress(base + n, base + queue.length, '加入中'));
    added.push(...result.done);

    const jobs = load(JOBS_KEY);
    delete jobs[source.id];
    save(JOBS_KEY, Object.fromEntries([[source.id, { targetId, ids: picked }], ...Object.entries(jobs)].slice(0, 5)));
    return { targetId, picked, added, failed: result.failed, overflow };
  }

  // 只回傳「目標清單裡查得到」的影片。新清單可能慢幾秒才更新，沒查齊就多查幾次。
  async function confirmInTarget(job, targetId, ids, waitFor) {
    let present = new Set();
    for (let attempt = 0; attempt < 4 && !job.stop; attempt++) {
      if (attempt) await sleep(4000);
      job.status('核對目標清單…');
      present = new Set((await readPanel(targetId, job)).map((v) => v.id));
      if (waitFor.every((id) => present.has(id))) break;
    }
    return ids.filter((id) => present.has(id));
  }

  async function removeFromSource(job, ids) {
    const { source } = job.opts;
    const yes = await job.ask(`已確認 ${ids.length} 部在目標清單。要從「${source.title}」移除嗎？`, `移除 ${ids.length} 部`, '保留');
    if (!yes) { job.log('保留來源清單，沒有刪除任何影片'); return 0; }
    const result = await writeInBatches(source.id, ids, REMOVE, job, (n) => job.progress(n, ids.length, '移除中'));
    return result.done.length;
  }

  const summary = (job, parts) =>
    parts.filter(Boolean).join('，') + (job.stop ? '（已停止）' : '') + (job.fatal ? `（${job.fatal}）` : '');

  const TASKS = {
    async copy(job) {
      const result = await copy(job);
      if (!result) return '已停止，沒有做任何變更';
      const skipped = job.stop || job.fatal ? 0 : result.picked.length - result.added.length - result.failed.length - result.overflow;
      return summary(job, [
        `完成：複製 ${result.added.length} 部`,
        skipped > 0 && `略過已有的 ${skipped} 部`,
        result.overflow > 0 && `清單已滿，${result.overflow} 部沒加`,
        result.failed.length && `失敗 ${result.failed.length} 部`,
      ]);
    },

    async move(job) {
      const result = await copy(job);
      if (!result) return '已停止，沒有做任何變更';
      if (job.stop) return summary(job, [`複製 ${result.added.length} 部`, '沒有移除任何影片']);
      const problem = job.fatal;
      job.fatal = null;
      // 目標原本就有的（被略過的）也算已經搬過去
      const ids = await confirmInTarget(job, result.targetId, result.picked, result.added);
      if (job.stop) return summary(job, [`複製 ${result.added.length} 部`, '沒有移除任何影片']);
      if (ids.length < result.picked.length) job.log(`${result.picked.length - ids.length} 部在目標清單查不到，會留在來源`, 'err');
      const removed = ids.length ? await removeFromSource(job, ids) : 0;
      job.fatal = job.fatal || problem;
      return summary(job, [`完成：複製 ${result.added.length} 部`, `移除 ${removed} 部`]);
    },

    async remove(job) {
      const { source } = job.opts;
      const record = load(JOBS_KEY)[source.id];
      if (!record) throw new Error('這個清單還沒有複製紀錄，請先複製');
      job.targetId = record.targetId;
      job.status('讀取清單…');
      cache = null;
      const inSource = new Set((await readList(source.id, job)).map((v) => v.id));
      const candidates = record.ids.filter((id) => inSource.has(id));
      const ids = await confirmInTarget(job, record.targetId, candidates, []);
      if (job.stop) return '已停止，沒有做任何變更';
      if (!ids.length) throw new Error('沒有可以刪的：這些影片已不在來源，或目標清單裡查不到');
      const removed = await removeFromSource(job, ids);
      return summary(job, [`完成：移除 ${removed} 部`]);
    },
  };

  /* ────────────────────────── 介面 ────────────────────────── */

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Roboto", "Noto Sans TC", system-ui, sans-serif; }
    [hidden] { display: none !important; }
    .pop, .card {
      position: fixed; z-index: 2147483000; border-radius: 12px; font-size: 14px;
      background: var(--yt-spec-menu-background, #282828); color: var(--yt-spec-text-primary, #f1f1f1);
      box-shadow: 0 8px 32px rgba(0,0,0,.45);
    }
    .pop { width: 300px; max-height: calc(100vh - 16px); overflow-y: auto; padding: 8px 0; }
    .head { padding: 6px 16px; font-size: 12px; color: var(--yt-spec-text-secondary, #aaa); }
    .item { display: block; width: 100%; padding: 9px 16px; border: 0; background: none; color: inherit; text-align: left; font-size: 14px; cursor: pointer; }
    .item:hover, .item:focus-visible { background: var(--yt-spec-badge-chip-background, #3d3d3d); outline: none; }
    .item small { display: block; margin-top: 2px; font-size: 12px; color: var(--yt-spec-text-secondary, #aaa); }
    .item:disabled { opacity: .45; cursor: default; }
    hr { border: 0; border-top: 1px solid var(--yt-spec-10-percent-layer, #3f3f3f); margin: 6px 0; }
    .form { display: grid; gap: 10px; padding: 4px 16px 8px; font-size: 13px; }
    .line { display: flex; align-items: center; gap: 6px; }
    input[type=number], input[type=text], select {
      background: var(--yt-spec-base-background, #0f0f0f); color: inherit; font-size: 13px;
      border: 1px solid var(--yt-spec-10-percent-layer, #3f3f3f); border-radius: 8px; padding: 6px 8px;
    }
    input[type=number] { width: 76px; }
    .wide { width: 100%; }
    .row { display: flex; gap: 8px; }
    .btn { flex: 1; border: 0; border-radius: 18px; padding: 9px 12px; cursor: pointer; font-size: 13px; font-weight: 500; text-align: center; text-decoration: none; background: var(--yt-spec-badge-chip-background, #3d3d3d); color: inherit; }
    .btn.primary { background: var(--yt-spec-text-primary, #f1f1f1); color: var(--yt-spec-base-background, #0f0f0f); }
    .btn:disabled { opacity: .45; cursor: default; }
    summary { cursor: pointer; font-size: 12px; color: var(--yt-spec-text-secondary, #aaa); }
    .card { right: 16px; bottom: 16px; width: 340px; padding: 14px 16px; }
    .top { display: flex; justify-content: space-between; gap: 8px; font-weight: 500; }
    .x { border: 0; background: none; color: inherit; font-size: 18px; line-height: 1; cursor: pointer; }
    .bar { height: 4px; margin: 10px 0 8px; border-radius: 2px; overflow: hidden; background: var(--yt-spec-10-percent-layer, #3f3f3f); }
    .bar i { display: block; width: 0; height: 100%; background: #ff0033; }
    .status { margin: 0 0 10px; font-size: 13px; line-height: 1.5; }
    .card details { margin-top: 10px; }
    .log { max-height: 110px; overflow-y: auto; margin-top: 6px; font-size: 12px; color: var(--yt-spec-text-secondary, #aaa); }
    .log .err { color: #ff8478; }
  `;

  // z-index 比 YouTube 頂端列低，捲動時不會蓋到它
  const BUTTON_CSS = `
    :host { position: fixed; z-index: 2000; display: block; }
    :host([hidden]) { display: none; }
    button {
      display: block; height: 36px; padding: 0 16px; border: 1px solid rgba(255,255,255,.25); border-radius: 18px; cursor: pointer;
      font: 500 14px "Roboto", "Noto Sans TC", system-ui, sans-serif; white-space: nowrap;
      background: rgba(15,15,15,.82); color: #fff; box-shadow: 0 4px 16px rgba(0,0,0,.35);
    }
    button:hover { background: #000; }
  `;

  // 全部用 DOM 方法建立，不用 innerHTML（YouTube 啟用了 Trusted Types）。
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'on') for (const [type, fn] of Object.entries(value)) el.addEventListener(type, fn);
      else if (key in el) el[key] = value;
      else el.setAttribute(key, value);
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }

  const overlay = h('div', { id: 'ytpl-exporter' });
  const root = overlay.attachShadow({ mode: 'open' });
  root.append(h('style', { textContent: CSS }));
  document.documentElement.append(overlay);

  const buttonHost = h('div', { id: 'ytpl-exporter-button' });
  const launcher = h('button', { type: 'button', title: '複製或搬移這個播放清單' }, '匯出 ▾');
  buttonHost.attachShadow({ mode: 'open' }).append(h('style', { textContent: BUTTON_CSS }), launcher);

  const button = (label, onClick, kind = '') =>
    h('button', { type: 'button', class: `btn ${kind}`, on: { click: onClick } }, label);
  const item = (label, hint, onClick, disabled = false) =>
    h('button', { type: 'button', class: 'item', disabled, on: { click: onClick } }, label, hint && h('small', {}, hint));
  const option = (value, label) => h('option', { value }, label);

  const listIdFromUrl = () => {
    const id = new URLSearchParams(location.search).get('list');
    // RD 開頭是 YouTube 自動產生、讀不完的合輯
    return id && !id.startsWith('RD') && ['/playlist', '/watch'].includes(location.pathname) ? id : null;
  };

  const visible = (selector) => [...document.querySelectorAll(selector)].find((n) => n.getClientRects().length);

  function sourceTitle(listId) {
    if (listId === 'WL') return '稍後觀看';
    if (location.pathname === '/watch') {
      const heading = visible('ytd-playlist-panel-renderer #header-description h3');
      return heading?.textContent.trim() || '播放清單';
    }
    return document.title.replace(/^\(\d+\+?\)\s*/, '').replace(/\s*-\s*YouTube$/, '') || '播放清單';
  }

  const today = () => new Date().toLocaleDateString('sv'); // 本地日期 YYYY-MM-DD
  const copyName = (source) => `${source.title} 複本 ${today()}`.slice(0, 150);

  const parseListId = (text) => {
    const m = text.match(/[?&]list=([A-Za-z0-9_-]+)/);
    const id = m ? m[1] : text.trim();
    return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
  };

  /* ── 彈出選單 ── */

  let pop = null;
  const closePop = () => { pop?.remove(); pop = null; };

  function openPop(...children) {
    closePop();
    pop = h('div', { class: 'pop' }, ...children);
    root.append(pop);
    placePop();
    return pop;
  }

  function placePop() {
    if (!pop) return;
    const r = buttonHost.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: height } = pop;
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
    pop.style.top = `${Math.max(8, Math.min(r.bottom + 6, innerHeight - height - 8))}px`;
  }

  function openMenu() {
    const id = listIdFromUrl();
    if (!id) return;
    const source = { id, title: sourceTitle(id) };
    const moveSlot = h('div');
    const menu = openPop(
      h('div', { class: 'head' }, `匯出「${source.title}」`),
      item('複製到新清單', '一鍵完成，原本的清單不動', () => start('copy', source, { title: copyName(source) })),
      item('複製到現有清單…', '從你的播放清單挑一個', () => pickTarget(source)),
      moveSlot,
      h('hr'),
      item('篩選與進階…', '筆數、時間、長度、觀看進度', () => openForm(source)),
    );
    canRemove(id).then((ok) => {
      if (!ok || pop !== menu) return;
      const record = load(JOBS_KEY)[id];
      moveSlot.append(
        h('hr'),
        item('一鍵搬移…', '複製 → 核對 → 問過你才刪', () => start('move', source, { title: copyName(source) })),
        item('刪除已複製的…', record ? '刪掉上次複製過去的影片' : '還沒有複製紀錄', () => start('remove', source), !record),
      );
      placePop();
    }).catch(() => {});
  }

  async function pickTarget(source) {
    const waiting = openPop(h('div', { class: 'head' }, '讀取你的播放清單…'));
    let lists;
    try { lists = (await myPlaylists()).filter((l) => l.id !== source.id); } catch (err) {
      openPop(h('div', { class: 'head' }, err.message));
      return;
    }
    if (pop !== waiting) return;
    const url = h('input', {
      type: 'text', class: 'wide', placeholder: '或貼上清單網址，按 Enter',
      on: { keydown: (e) => { const id = e.key === 'Enter' && parseListId(url.value); if (id) start('copy', source, { id }); } },
    });
    openPop(
      h('div', { class: 'head' }, '複製到哪個清單'),
      h('div', { class: 'form' }, url),
      lists.map((l) => item(l.title, null, () => start('copy', source, { id: l.id }))),
    );
  }

  /* ── 篩選與進階 ── */

  function openForm(source) {
    const p = prefs();
    const number = (placeholder, value = '') => h('input', { type: 'number', min: '0', placeholder, value });
    const check = (label, checked = false) => {
      const box = h('input', { type: 'checkbox', checked });
      return [box, h('label', { class: 'line' }, box, label)];
    };
    const limit = number('全部');
    const age = number('不限');
    const unit = h('select', {}, option('30', '個月'), option('365', '年'), option('1', '天'));
    const seconds = number('不限');
    const watched = number('不限');
    watched.max = '100';
    const watchedSide = h('select', {}, option('max', '以下'), option('min', '以上'));
    const [shorts, shortsRow] = check('只要 Shorts（大清單可能漏掉一些）');
    const [reverse, reverseRow] = check('反轉順序');
    const [skip, skipRow] = check('略過目標已有的', p.skipDupes);
    const target = h('select', { class: 'wide' }, option('', '建立新清單'));
    const name = h('input', { type: 'text', class: 'wide', value: copyName(source) });
    const privacy = h('select', {}, option('PRIVATE', '私人'), option('UNLISTED', '不公開'), option('PUBLIC', '公開'));
    privacy.value = p.privacy;
    const batch = number('200', p.batch);
    const delay = number('0', p.delay);
    const note = h('div', {});
    const newOnly = h('div', { class: 'line' }, '隱私', privacy);
    target.addEventListener('change', () => { name.hidden = newOnly.hidden = !!target.value; });

    const filters = () => ({
      limit: Number(limit.value) || 0,
      withinDays: (Number(age.value) || 0) * Number(unit.value),
      maxSeconds: Number(seconds.value) || 0,
      // 填 0 是有意義的（只要完全沒看過的），所以用「空白」代表不限
      watched: watched.value === '' ? null
        : { percent: Math.min(100, Math.max(0, Number(watched.value))), atLeast: watchedSide.value === 'min' },
      shortsOnly: shorts.checked,
      reverse: reverse.checked,
    });
    const run = (kind) => {
      const options = {
        batch: Number(batch.value) || 200, delay: Number(delay.value) || 0,
        privacy: privacy.value, skipDupes: skip.checked,
      };
      save(PREFS_KEY, options);
      start(kind, source, target.value ? { id: target.value } : { title: name.value.trim() || copyName(source) }, { ...options, filters: filters() });
    };
    const preview = button('預覽幾部', async () => {
      preview.disabled = true;
      try {
        const items = await readList(source.id, { read: (n) => { note.textContent = `讀取中… ${n} 部`; } });
        const f = filters();
        const set = f.shortsOnly ? await shortIds(source.id) : null;
        note.textContent = `符合條件 ${applyFilters(items, f, set).length} 部（清單可讀 ${items.length} 部）`;
      } catch (err) {
        note.textContent = err.message;
      }
      preview.disabled = false;
    });
    const moveButton = button('搬移', () => run('move'));
    moveButton.hidden = true;

    const form = openPop(
      h('div', { class: 'head' }, `篩選「${source.title}」（留空＝不限）`),
      h('div', { class: 'form' },
        h('label', { class: 'line' }, '前', limit, '部（照目前排序）'),
        h('label', { class: 'line' }, '最近', age, unit, '內發布的'),
        h('label', { class: 'line' }, '長度', seconds, '秒以內'),
        h('label', { class: 'line' }, '看過', watched, '%', watchedSide),
        shortsRow, reverseRow,
        h('div', {}, '放到'), target, name,
        h('details', { on: { toggle: placePop } },
          h('summary', {}, '進階'),
          h('div', { class: 'form' },
            newOnly, skipRow,
            h('label', { class: 'line' }, '每批', batch, '部（最多 1000）'),
            h('label', { class: 'line' }, '每批間隔', delay, '毫秒'),
          ),
        ),
        note,
        h('div', { class: 'row' }, preview, button('複製', () => run('copy'), 'primary'), moveButton),
      ),
    );
    myPlaylists().then((lists) => {
      target.append(...lists.filter((l) => l.id !== source.id).map((l) => option(l.id, l.title)));
    }).catch(() => {});
    canRemove(source.id).then((ok) => {
      if (ok && pop === form) { moveButton.hidden = false; placePop(); }
    }).catch(() => {});
  }

  /* ── 進度卡 ── */

  let current = null;

  function createJob(label, opts) {
    const bar = h('i');
    const status = h('p', { class: 'status' }, '準備中…');
    const log = h('div', { class: 'log' });
    const actions = h('div', { class: 'row' });
    const close = h('button', { type: 'button', class: 'x', title: '關閉', hidden: true }, '×');
    let answer = null;
    const stop = button('停止', () => {
      job.stop = true;
      status.textContent = '停止中…';
      answer?.(false);
    });
    actions.append(stop);
    const card = h('div', { class: 'card' },
      h('div', { class: 'top' }, h('span', {}, label), close),
      h('div', { class: 'bar' }, bar),
      status, actions,
      h('details', {}, h('summary', {}, '詳細紀錄'), log),
    );
    close.addEventListener('click', () => card.remove());
    root.querySelector('.card')?.remove();
    root.append(card);

    const job = {
      opts, stop: false, fatal: null, targetId: null,
      status: (text) => { status.textContent = text; },
      read: (n) => { status.textContent = `讀取中… ${n} 部`; },
      progress: (n, total, verb) => {
        bar.style.width = `${total ? Math.round((n / total) * 100) : 0}%`;
        status.textContent = `${verb} ${n} / ${total}`;
      },
      log: (text, kind = '') => log.append(h('div', { class: kind }, text)),
      // 刪除前一定停在這裡等使用者按
      ask: (question, yes, no) => new Promise((resolve) => {
        status.textContent = question;
        answer = (value) => { answer = null; actions.replaceChildren(stop); resolve(value); };
        actions.replaceChildren(button(yes, () => answer(true), 'primary'), button(no, () => answer(false)));
      }),
      finish: (text) => {
        status.textContent = text;
        job.log(text);
        close.hidden = false;
        const link = job.targetId && h('a', { class: 'btn', href: `${ORIGIN}/playlist?list=${job.targetId}` }, '開啟目標清單');
        actions.replaceChildren(...(link ? [link] : []));
      },
    };
    return job;
  }

  const LABELS = { copy: '複製', move: '搬移', remove: '刪除已複製的' };

  async function start(kind, source, target = {}, overrides = {}) {
    closePop();
    if (current) { current.log('上一個作業還在跑', 'err'); return; }
    const opts = { ...prefs(), filters: {}, ...overrides, source, target };
    const job = createJob(`${LABELS[kind]}「${source.title}」`, opts);
    current = job;
    try {
      if (target.id === source.id) throw new Error('目標不能和來源是同一個清單');
      job.finish(await TASKS[kind](job));
    } catch (err) {
      job.finish(`中止：${err.message}`);
    } finally {
      current = null;
      cache = null;
      mine = null;
    }
  }

  /* ────────────────────────── 掛上按鈕 ────────────────────────── */

  launcher.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (pop) closePop(); else openMenu();
  });

  // 按鈕浮在清單卡片右上角，不放進 YouTube 的版面：自己清單頁的左欄只要多塞一個元素，
  // 它的自動排版就會停不下來、整頁卡死。幾千部的清單頁本來就很重，所以版面讀取越少越好。
  let card = null;
  const size = { width: 80, height: 36 };

  function findCard(selectors) {
    if (card?.isConnected && card.matches(selectors.join(',')) && card.getClientRects().length) return card;
    card = selectors.map(visible).find(Boolean) || null;
    return card;
  }

  function placeButton() {
    if (!listIdFromUrl()) { buttonHost.hidden = true; closePop(); return; }
    if (!buttonHost.isConnected) document.documentElement.append(buttonHost);
    const watch = location.pathname === '/watch';
    const target = findCard(watch
      ? ['ytd-playlist-panel-renderer #header-description']
      : ['yt-page-header-view-model', 'ytd-playlist-header-renderer']);
    if (watch && !target) { buttonHost.hidden = true; return; } // 播放頁沒有清單面板就不放，免得擋到影片
    const r = target?.getBoundingClientRect();
    const left = r ? r.right - size.width - (watch ? 48 : 12) : innerWidth - size.width - 20; // 認不出版面就放右下角
    const top = r ? r.top + (watch ? 0 : 12) : innerHeight - size.height - 20;
    const style = `left:${Math.round(left)}px;top:${Math.round(top)}px`;
    if (buttonHost.getAttribute('style') !== style) buttonHost.setAttribute('style', style);
    buttonHost.hidden = top < 52 || top > innerHeight - size.height; // 捲出畫面就藏起來
  }

  // 面板裡打字時，不要觸發 YouTube 的鍵盤快速鍵
  for (const type of ['keydown', 'keyup', 'keypress']) {
    overlay.addEventListener(type, (e) => {
      if (type === 'keydown' && e.key === 'Escape') closePop();
      e.stopPropagation();
    });
  }
  document.addEventListener('pointerdown', (e) => {
    const path = e.composedPath();
    if (pop && !path.includes(pop) && !path.includes(buttonHost)) closePop();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
  window.addEventListener('beforeunload', (e) => { if (current) e.preventDefault(); });
  window.addEventListener('yt-navigate-finish', () => { closePop(); cache = null; placeButton(); });
  let queued = false;
  const follow = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; placeButton(); });
  };
  window.addEventListener('scroll', follow, true);
  window.addEventListener('resize', follow);
  setInterval(placeButton, 1000);
  placeButton();
})();
