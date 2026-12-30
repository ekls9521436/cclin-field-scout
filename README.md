# cclin-field-scout｜外勤隨手拍 v1.0.0-beta

房仲外勤開發專用 PWA：**開任務 → 拍一張就辨識 → 當場提示補什麼 → 結束任務才整包存 Google 硬碟**。

- **系統完全隔離**：不修改 `my-crm` 與 `cclin-market-engine` 任何程式碼。
- **視覺識別**：住商綠 `#006837`、戶外高對比、單手大按鈕操作。
- **安全架構**：Gemini API Key 僅存於 Google Apps Script「指令碼屬性」，前端絕不包含金鑰。

## 目錄結構

```text
cclin-field-scout/
├── index.html          # 極簡 2 頁 PWA（任務清單 ＋ 任務中／詳情頁）
├── styles.css          # 住商綠高對比設計系統（Vanilla CSS）
├── app.js              # Canvas 壓縮、即時 AI 合併、3 燈號防呆、IndexedDB 暫存與弱網佇列
├── manifest.json       # PWA 加到主畫面設定
├── sw.js               # Service Worker 離線快取
├── icons/              # 192/512/maskable/apple-touch-icon
└── gas/
    ├── Code.gs         # 獨立 Google Apps Script Web App 後端
    └── appsscript.json # GAS 權限與執行環境設定
```

## Google 硬碟歸檔結構

```text
Google Drive/
└── C.C.LIN_外勤隨手拍/
    ├── _missions_index.json                 # 結構化總索引（嚴禁存入 Base64 圖片）
    └── YYYY-MM-DD_路名或標題_M001/
        ├── 01_看板.jpg                      # 最長邊 1024px、JPEG 74%（約 60～150 KB）
        ├── 02_門牌.jpg
        ├── 03_外觀.jpg
        └── 任務摘要.txt                     # 人類好讀的完整摘要
```

### 第二階段串接預留欄位（`my-crm` / `cclin-market-engine`）
每筆 `_missions_index.json` 記錄已預留：
- `status`：`pending_photo`（待補拍）／`verifying`（待查證）／`ready_to_pitch`（可開發）／`imported_to_crm`（已轉CRM）／`ignored`（略過）
- `crmImportedAt`：`""`
- `crmRefId`：`""`
- `roadName`：乾淨的路名／路段

## 部署步驟

### 1. 部署獨立 Google Apps Script（GAS）後端
1. 前往 [Google Apps Script](https://script.google.com/) 建立新專案，命名為 `cclin-field-scout-gas`。
2. 將本專案 `gas/Code.gs` 內容貼入編輯器（若有使用 `clasp` 也可直接連同 `gas/appsscript.json` 推上）。
3. 左側選單 → **專案設定** → **指令碼屬性**，新增以下屬性：

| 屬性名稱 | 必填 | 說明 |
| --- | --- | --- |
| `GEMINI_API_KEY` | 是 | Google AI Studio 取得的 Gemini API 金鑰 |
| `SECRET_TOKEN` | 是 | 自訂高強度密鑰（與手機端設定頁填寫的值相同） |
| `GEMINI_MODEL` | 否 | 預設 `gemini-2.5-flash`（可自行切換為 `gemini-2.0-flash` 等） |
| `ROOT_FOLDER_NAME` | 否 | 預設 `C.C.LIN_外勤隨手拍` |

4. 點右上角 **部署 → 新增部署作業 → 類型：網頁應用程式**：
   - 執行身分：**我**
   - 誰可以存取：**所有人**
5. 複製產生的 `/exec` 網址。

### 2. 部署 GitHub Pages（純前端 PWA）
1. 在 GitHub 建立獨立 Repository：`cclin-field-scout`。
2. 將本專案程式碼推送至 `main` 分支：
   ```bash
   git add .
   git commit -m "feat: cclin-field-scout v1.0.0-beta"
   git branch -M main
   git remote add origin https://github.com/<你的帳號>/cclin-field-scout.git
   git push -u origin main
   ```
3. Repository **Settings → Pages → Build and deployment**：選擇 `Deploy from a branch` → `main` / `(root)` → Save。
4. 用手機瀏覽器開啟 GitHub Pages 網址 → 「加到主畫面」即可全螢幕使用。

### 3. 手機端首次連線設定
1. 開啟 App，點右上角 **⚙ 設定**。
2. 貼上 `GAS Web App URL` 與 `SECRET_TOKEN`。
3. 關閉 **展示模式（Demo Mode）**。
4. 點 **測試連線與硬碟資料夾**，確認顯示資料夾名稱與 `Gemini` 金鑰狀態後按 **儲存設定**。

> 💡 尚未設定 GAS 前，App 預設為「展示模式」，可直接體驗拍照壓縮、模擬 AI 辨識與 3 燈號防呆從紅燈補齊到綠燈的完整流程。

## Beta 版驗收清單
- [x] 獨立 GitHub Pages 前端＋獨立 GAS 後端（不觸碰現有專案）
- [x] 開新任務背景自動記錄開始時間並抓取 GPS
- [x] 後鏡頭拍照／相簿選圖 + Canvas 自動壓縮（1024px / JPEG 74%）
- [x] 單張即時 AI 辨識（Gemini Flash 結構化 JSON）與欄位合併更新
- [x] 3 燈號防呆檢查（清晰資訊／明確地點／現場脈絡）與缺漏補拍提醒
- [x] 快捷輸入路口（`XX路 × XX路 路口`）與 `Maps.newGeocoder()` 中文地址反查
- [x] 結束任務才打包寫入 Google 硬碟；放棄任務不產生硬碟垃圾檔
- [x] 弱網失敗自動保存至 IndexedDB 待補上傳佇列並支援一鍵重試
- [x] 歸檔後支援撥號（`tel:`）、地圖導航、標記可開發、刪除（含硬碟資料夾清理）
- [x] 暫不實作與 `my-crm` / `cclin-market-engine` 的自動連動（僅預留 JSON 欄位）
