# YouTube 稍後觀看匯出器

### 把「稍後觀看」批次搬進播放清單，不用申請 API 金鑰

[![version](https://img.shields.io/badge/version-1.0.0-2ea44f)](#whats-new) [![userscript](https://img.shields.io/badge/userscript-Tampermonkey-00485b)](#安裝) [![browser](https://img.shields.io/badge/browser-Chrome-4285f4)](#安裝)

**[What's New](#whats-new)** · **[系統需求](#系統需求)** · **[安裝](#安裝)** · **[運作方式](#運作方式)** · **[已知限制](#已知限制)**

---

## 介紹

稍後觀看清單很長，想批次搬進播放清單，又不想為此申請 API 金鑰。這個 Tampermonkey 腳本在「稍後觀看」頁面右下角加一個匯出面板，把影片分批複製到新的或現有的播放清單，需要的話複製完再從稍後觀看移除。下面依痛點列出做法；腳本是單一檔案 `yt-watch-later-exporter.user.js`，括號裡是對應的函式。

- **不想申請金鑰** — 用目前登入的身分，呼叫 YouTube 網頁自己用的內部端點（InnerTube，`innertube`），不需要 OAuth，也不經過 YouTube Data API，所以沒有它的每日配額。驗證用的 `SAPISIDHASH` 由 `SAPISID` cookie 在瀏覽器內用 `crypto.subtle` 現算 SHA-1，不會外傳（`buildAuthHeader`）；`@grant none`，只用標準 userscript 標頭。
- **清單很長，一頁讀不完** — 用 `browse` 端點加 continuation token 逐頁讀完整份稍後觀看（`fetchListItems`）。
- **一次加太多** — 分批呼叫 `browse/edit_playlist`（`ACTION_ADD_VIDEO`），預設每批 20、上限 50，批次間隔預設 600 毫秒；失敗變多就調小批次、調大間隔；已刪除或私人的影片會加入失敗，結束時一併列出（`editPlaylist`）。
- **重複執行、順序顛倒** — 預設略過目標清單已有的影片並告訴你略過幾部；稍後觀看預設新的在前，勾選可反轉成最舊的先加。
- **怕誤清來源、怕誤開隱私** — 「加入後從稍後觀看移除」預設不勾（用 `ACTION_REMOVE_VIDEO_BY_VIDEO_ID`，會真的移除）；新清單預設私人；按「停止」會等目前這批做完才停；面板只在稍後觀看頁面出現（`isWatchLater`）；設定記在 `localStorage`。

## What's New

### v1.0.0 · 2026-08-04 — 第一版

- **匯出面板** — 只在 [稍後觀看](https://www.youtube.com/playlist?list=WL) 頁面出現：右下角一顆「匯出稍後觀看」，點開就是面板。
- **新清單或現有清單** — 建立新清單（預設私人），或貼上現有清單的網址／ID。
- **略過重複** — 目標清單已經有的影片不再加入，並告訴你略過幾部。
- **反轉順序** — 稍後觀看預設新的在前，勾選後最舊的先加入。
- **加入後移除** — 加入成功後從稍後觀看移除。會真的移除，第一次建議不勾。
- **分批與間隔** — 每批 20 支、批次間隔 600 毫秒（預設）；出現失敗就把批次調小、間隔調大。
- **可以中途停止** — 按「停止」會等目前這批做完才停。
- **失敗清單** — 已刪除或設為私人的影片會加入失敗，結束時一併列出。

## 系統需求

| 項目 | 需求 | 備註 |
|---|---|---|
| 瀏覽器 | Chrome | 安裝步驟以 Chrome 寫成；腳本只用標準 userscript 標頭（`@grant none`）和瀏覽器內建功能，沒有用到 Tampermonkey 專屬的指令 |
| 腳本管理器 | [Tampermonkey](https://www.tampermonkey.net/) | 要允許它在 `youtube.com` 執行腳本 |
| 帳號 | 已登入 YouTube | 驗證值由登入的 cookie（`SAPISID`）現算，沒登入就拿不到 |
| 網址 | `https://www.youtube.com/*` | 面板只出現在[稍後觀看](https://www.youtube.com/playlist?list=WL)頁面 |

## 安裝

1. Chrome 安裝 [Tampermonkey](https://www.tampermonkey.net/)。
2. 點 [安裝腳本](https://github.com/EEGE1698/yt-watchlater-export/raw/main/yt-watch-later-exporter.user.js)，Tampermonkey 會跳出安裝畫面，按「安裝」。
   跳不出來的話：Tampermonkey 儀表板 →「+」新增腳本 → 貼上 [`yt-watch-later-exporter.user.js`](yt-watch-later-exporter.user.js) 的內容 → 存檔。
3. 開啟 [稍後觀看](https://www.youtube.com/playlist?list=WL)，右下角出現「匯出稍後觀看」。

## 運作方式

不用 YouTube Data API，而是用目前登入的 cookie 呼叫網頁本身使用的內部端點（InnerTube），所以不需要金鑰。驗證用的雜湊（SAPISIDHASH）由 cookie 在瀏覽器內現算，不會外傳。

## 已知限制

- 用的是 YouTube 網頁自己的內部端點（非公開介面），YouTube 改版時可能整批失效。
- 還沒有在實際的 YouTube 頁面上完整驗證過整個流程。第一次先拿一小批、不要勾「加入後移除」試。
- 每批最多 50 支（面板上限）；失敗變多就把批次調小、間隔調大。
- 匯出過程中不要關掉分頁，腳本在頁面裡執行。
- 只想備份的話，Google Takeout 可以直接匯出稍後觀看的 CSV，不需要腳本。
