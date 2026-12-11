# YouTube 播放清單匯出器

### 在播放清單上按一顆按鈕，把影片複製或搬到另一個清單，不用申請 API 金鑰

[![version](https://img.shields.io/badge/version-2.0.0-2ea44f)](#whats-new) [![userscript](https://img.shields.io/badge/userscript-Tampermonkey-00485b)](#安裝) [![browser](https://img.shields.io/badge/browser-Chrome-4285f4)](#安裝)

**[What's New](#whats-new)** · **[系統需求](#系統需求)** · **[安裝](#安裝)** · **[運作方式](#運作方式)** · **[實測結果](#實測結果)** · **[已知限制](#已知限制)**

---

## 介紹

稍後觀看或其他播放清單很長，想批次搬進另一個清單，又不想為此申請 API 金鑰。這個 Tampermonkey 腳本在播放清單卡片右上角加一顆「匯出 ▾」按鈕。下面依痛點列出做法；腳本是單一檔案 `yt-watch-later-exporter.user.js`，括號裡是對應的函式。

- **只想快點搬出去** — 選單裡「複製到新清單」按一下就完成，原本的清單不動（`TASKS.copy`）。
- **想放進現有清單** — 直接從你的播放清單清單中挑，或貼網址（`myPlaylists`、`pickTarget`）。
- **想搬移但怕刪錯** — 「一鍵搬移」是複製 → 重新讀目標清單核對 → **停下來問你** → 才移除；查不到的影片留在原處（`confirmInTarget`、`removeFromSource`）。也可以先複製，之後再按「刪除已複製的」。
- **只要其中一部分** — 「篩選與進階」可填：前幾部、最近幾天／月／年內發布、長度幾秒以內、只要 Shorts、反轉順序；先按「預覽幾部」確認數量（`applyFilters`）。
- **清單很長** — 逐頁讀完；整個清單都是 Shorts 時 YouTube 換一種版面，改走播放頁清單的端點（`readList`、`readPanel`）。
- **寫入失敗** — 衝突自動重試、整批失敗就對半拆找出問題影片、被限流或清單已滿就停下（`writeInBatches`）。

## What's New

### v2.0.0 · 2026-12-11 — 任何播放清單都能匯出

- **浮動按鈕** — 播放清單頁與播放頁的清單面板上都有「匯出 ▾」，不用再到固定的面板操作。
- **介面重做** — 常用動作一層選單，細項收進「篩選與進階」，進度在右下角小卡。
- **篩選** — 筆數、發布時間、長度、Shorts、順序。
- **搬移前先問** — 核對目標清單後才詢問是否移除。
- **更快** — 預設每批 200 部、不加間隔。
- **修正 v1.0.0 的問題**
  - YouTube 的 Trusted Types 讓面板整個不出現。
  - 下一頁代碼位置改了，只讀得到前 100 部。
  - 面板關不掉。
  - 寫入失敗可能被當成功，接著從來源移除。
  - 建立新清單時，第一部影片不會被移除。
  - 讀取中按停止仍會建立清單。
  - 整個清單都是 Shorts 時讀到 0 部，重複加入。

### v1.0.0 · 2026-08-04 — 第一版

- 稍後觀看頁的匯出面板：新清單或現有清單、略過重複、反轉順序、加入後移除、分批與間隔。

## 系統需求

| 項目 | 需求 | 備註 |
|---|---|---|
| 瀏覽器 | Chrome | `@grant none`，只用瀏覽器內建功能 |
| 腳本管理器 | [Tampermonkey](https://www.tampermonkey.net/) | 要在 Chrome 的擴充功能詳細資料頁打開「允許使用者指令碼」 |
| 帳號 | 已登入 YouTube | 驗證值由登入的 cookie（`SAPISID`）現算 |
| 網址 | `https://www.youtube.com/*` | 按鈕只出現在播放清單頁，以及播放清單的觀看頁 |

## 安裝

1. Chrome 安裝 [Tampermonkey](https://www.tampermonkey.net/)，並打開「允許使用者指令碼」。
2. 點 [安裝腳本](https://github.com/EEGE1698/yt-watchlater-export/raw/main/yt-watch-later-exporter.user.js)，Tampermonkey 會跳出安裝畫面，按「安裝」。
   跳不出來的話：Tampermonkey 儀表板 →「+」新增腳本 → 貼上 [`yt-watch-later-exporter.user.js`](yt-watch-later-exporter.user.js) 的內容 → 存檔。
3. 裝過舊版的話，把舊版停用或刪掉。
4. 開啟任一播放清單（例如[稍後觀看](https://www.youtube.com/playlist?list=WL)），卡片右上角出現「匯出 ▾」。

## 運作方式

不用 YouTube Data API，而是用目前登入的身分呼叫網頁本身使用的內部端點（InnerTube）：`browse`、`next`、`playlist/create`、`browse/edit_playlist`、`playlist/get_add_to_playlist`。驗證用的雜湊（SAPISIDHASH）由 cookie 在瀏覽器內現算，不會外傳。

按鈕浮在頁面上，不插進 YouTube 的版面：自己清單頁的左欄只要多塞一個元素，頁面就會卡死。

## 實測結果

2026-12 在數千部規模的清單上測試：

| 做法 | 結果 |
|---|---|
| 一次一個請求、不加間隔，每批 50～1,000 部 | 全部成功 |
| 同時 3 個以上請求寫同一個清單 | 大量 `409 ABORTED`（失敗的請求不會寫入一半） |
| 超過 5,000 部上限 | 整批被拒（HTTP 400） |

測試期間沒有遇到限流；YouTube 的限制隨時可能改變。

## 已知限制

- 用的是 YouTube 網頁自己的內部端點（非公開介面），YouTube 改版時可能整批失效。
- 單一播放清單上限 5,000 部。已刪除或私人的影片讀不到，不會被複製。
- YouTube 不提供「加入清單的時間」，「最近 N」用的是發布時間，精度只到「幾年前、幾個月前」。
- Shorts 清單拿不到發布時間，不能用時間篩選。
- 「只要 Shorts」用的是 YouTube 的分頁籤，大清單或剛變動時可能漏掉一些。
- 匯出中不要關掉分頁，腳本在頁面裡執行。
- 幾千部的清單頁本身很重，YouTube 有時整頁停頓。
- 觀看頁清單面板上的按鈕還沒有在實際頁面驗證；移除功能只在小型清單驗證過。
- 只想備份的話，Google Takeout 可以匯出稍後觀看的 CSV，不需要腳本。
