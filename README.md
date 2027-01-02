# C.C.LIN.外勤隨手拍募集系統 v1.0.10

房仲外勤開發專用 PWA：**30 秒完成外勤採集 → 單張即時檢查 → 結束整包情報彙整 → 安全歸檔至 Google 雲端硬碟**。

- **系統完全隔離**：不修改 `my-crm` 與 `cclin-market-engine` 任何程式碼；外勤僅負責採集與歸檔，後續客戶聯繫與開發轉換追蹤留在 CRM。
- **視覺識別**：住商綠 `#006837`、戶外高對比、單手大按鈕操作。
- **AI 雙階段架構**：
  - **第一階段（單張即時檢查）**：每拍一張只檢查該張清晰度、角色、文字與地點，不跨照片推論。
  - **第二階段（結束任務整包分析）**：歸檔前整包彙整 `fieldAnalysis`（區分「現場事實（附照片 ID）」、「初步線索（推論）」與「待查證」）；AI 逾時或失敗仍照常完成歸檔。
- **安全架構**：
  - Gemini API Key 僅存於 Google Apps Script「指令碼屬性」，前端絕不包含金鑰。
  - 前端簡易操作鎖僅為防誤開操作鎖（以 SHA-256 雜湊比對），真正保護雲端資料仍靠 GAS `SECRET_TOKEN`。

## 目錄結構

```text
cclin-field-scout/
├── index.html          # PWA 主介面（任務清單、詳情頁、備份匯入還原、操作鎖掛載點）
├── styles.css          # 住商綠高對比設計系統（Vanilla CSS）
├── app.js              # 雙軌壓縮、7+3 分頁預載、雙階段 AI、位址優先權、佇列備份還原
├── gas-template.js     # 自動由 gas/Code.gs 產生之 GAS 腳本範本
├── manifest.json       # PWA 加到主畫面設定
├── sw.js               # Service Worker 離線快取（cclin-field-scout-v1.0.10）
├── icons/              # 192 / 512 / maskable / apple-touch-icon
└── gas/
    ├── Code.gs         # 獨立 Google Apps Script Web App 後端（v1.0.10）
    └── appsscript.json # GAS 權限與執行環境設定
```

## Google 硬碟歸檔結構

```text
Google Drive/
└── C.C.LIN_外勤隨手拍/
    ├── _missions_index.json                 # 結構化純文字總索引（嚴禁存入 Base64 圖片）
    ├── _thumbs.json                         # 極小輪廓縮圖快取（與索引分離）
    └── 外勤資料/YYYY/MM/DD/{YYYYMMDD}Mxxx：{主題}/
        ├── 01_看板.jpg                      # 最長邊 1024px、JPEG 74%
        ├── 02_門牌.jpg
        └── 任務摘要.txt                     # 含位址來源與整包情報發現摘要
```

## 部署步驟

### 1. 部署獨立 Google Apps Script（GAS）後端
1. 前往 [Google Apps Script](https://script.google.com/) 建立或開啟獨立專案。
2. 專案設定 → **指令碼屬性** 新增：

| 屬性名稱 | 必填 | 說明 |
| --- | --- | --- |
| `GEMINI_API_KEY` | 是 | Google AI Studio 取得的 Gemini API 金鑰 |
| `SECRET_TOKEN` | 選填 | 建議由前端「☁ 雲端設定 → 一鍵複製 GAS 腳本」自動注入 |
| `GEMINI_MODEL` | 否 | 預設 `gemini-3.5-flash-lite` |
| `ROOT_FOLDER_NAME` | 否 | 預設 `C.C.LIN_外勤隨手拍` |

3. 由前端「☁ 雲端設定 → 一鍵複製 GAS 腳本 v1.0.10」貼入 `Code.gs` 並存檔。
4. 首次部署選 **部署 → 新增部署作業 → 網頁應用程式（執行身分：我／所有人）**；日後升級選 **管理部署作業 → 編輯 → 建立新版本 → 部署**（網址不變）。

### 2. 手機端首次連線
1. 輸入操作鎖密碼解鎖（可選「保存此設備」）。
2. 點右上角 **☁ 未設定雲端**，填入 `GAS Web App URL` 與存取密鑰後按 **儲存執行**。

## 實機測試清單（Android / iPhone）
- [ ] 開啟網頁無閃現主內容，正確進入操作鎖；設定頁「🔒 鎖定目前設備」可立即重鎖。
- [ ] 連續拍攝 2～3 張不同畫面，確認單張辨識互不污染；人工輸入路名／路口後不被 GPS 覆蓋。
- [ ] 結束任務觸發整包分析，詳情頁與 `任務摘要.txt` 正確區分「現場事實（附照片 ID）」與「初步線索（推論）」。
- [ ] 關閉網路或模擬失敗時任務進入待上傳佇列，可成功「匯出備份（JSON）」與「匯入還原（含完整照片與重複 ID 略過）」。
- [ ] 詳情頁舊紀錄（如 M006）可正常顯示 Drive 縮圖，不再出現全黑無圖。
