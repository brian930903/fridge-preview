# 冰箱食材與食譜

以 aistudio-update 分支的 3245e9f 為基礎。直接用瀏覽器開啟 index.html 即可手動新增食材和查詢內建食譜，每次輸入一項。試著先加番茄，再加雞蛋，展開番茄炒蛋查看用量與步驟。搜尋只比對主料名稱，不檢查數量或調味料。食譜與別名可在 index.html 的 cookbook 和 aliases 擴充。

## 啟用原有相機辨識

1. 使用 Node.js 22 或 24，在專案資料夾執行 npm install。
2. 在 server.js 同一層建立 .env.local，寫入 GEMINI_API_KEY=你的金鑰。使用代管環境時可直接設定同名的伺服器環境變數。不要將金鑰放入 HTML 或提交至 GitHub。
3. 執行 npm run dev，開啟 http://localhost:3000，展開「用相機辨識食材」，按「開啟相機」後按「開始即時辨識」。啟用後畫面會透過後端傳至 Gemini Live。
4. 手機使用需有 HTTPS 和支援 WebSocket 的 Node.js 伺服器。僅部署靜態檔案可使用手動食譜功能。

## 合併回原專案

先確認 Skydive 是否有尚未同步的改動。若仍以 3245e9f 為基礎，可更新 index.html、server.js 和 .gitignore。若已有新改動，先比較差異，保留其他開發中的功能。
