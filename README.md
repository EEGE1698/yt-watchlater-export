# yt-watchlater-export

把 YouTube「稍後觀看」批次匯出到播放清單的 Tampermonkey 腳本（Chrome）。

## 狀態

- 腳本版本 1.0.0，2026-08-04 在一次對話中寫成（對話只有 2 輪，沒有後續修改）。
- 對話裡沒有實測回報，是否跑過沒有紀錄。
- 用的是 YouTube 網頁自己的內部端點，非公開介面；YouTube 改版時可能整批失敗。

## 安裝與使用

1. Chrome 安裝 Tampermonkey。
2. Tampermonkey 儀表板按「+」新增腳本，貼上 [`yt-watch-later-exporter.user.js`](yt-watch-later-exporter.user.js) 的內容，存檔。
3. 開啟 `youtube.com/playlist?list=WL`，右下角出現「匯出稍後觀看」按鈕。

腳本只在稍後觀看頁面顯示。

## 運作方式

不用 YouTube Data API（要自己申請 OAuth、有每日配額），而是用目前登入的 cookie 呼叫網頁本身使用的內部端點，所以不需要金鑰。身分驗證的雜湊由 cookie 在瀏覽器內現算，不會外傳。

## 面板選項

- 建立新清單（預設私人），或貼上現有清單的網址／ID
- 略過目標清單已有的影片
- 反轉順序（稍後觀看預設新的在前）
- 加入成功後從稍後觀看移除：會真的刪除，第一次建議不勾
- 每批數量預設 20、批次間隔預設 600 毫秒；出現失敗就把批次調小、間隔調大

## 注意

- 匯出過程中不要關掉分頁，腳本在頁面裡執行。
- 已刪除或設為私人的影片會加入失敗，結束時會列出。
- 只要資料備份的話，Google Takeout 可以直接匯出稍後觀看的 CSV，不需要腳本。

## 文件索引

| 日期 | 檔案 | 說明 |
|---|---|---|
| 2026-08-04 | [yt-watch-later-exporter.user.js](yt-watch-later-exporter.user.js) | 腳本本體，取自當天對話中產生的檔案 |
| 2026-12-07 | README.md | 介紹（本檔） |

來源對話：「YouTube稍後觀看匯出到播放清單」（2026-08-04）。
