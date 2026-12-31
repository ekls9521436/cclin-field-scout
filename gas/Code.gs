// =========================================================================
// C.C.LIN 外勤隨手拍 (cclin-field-scout) v1.0.9 — Google Apps Script 後端 API (Code.gs)
// 定位：水瓢（拍照 → 壓縮 → gemini-3.5-flash-lite 純 AI 辨識＋三燈號防呆 → 舀進 Google 雲端硬碟）
// 歸檔階層：C.C.LIN_外勤隨手拍 / 外勤資料 / {YYYY} / {MM} / {DD} / {YYYYMMDD}{流水編號}：{主題} /
// 總索引檔：C.C.LIN_外勤隨手拍 / _missions_index.json（維持在根目錄，並以 File ID 快取直讀）
//
// 1. 指令碼屬性（專案設定 → 指令碼屬性）：新增 GEMINI_API_KEY（金鑰絕不寫死在程式碼！）
// 2. 初次部署：部署 → 新增部署作業 → 網頁應用程式 → 執行身分：我 ｜ 誰可以存取：所有人
// 3. 日後升級：覆蓋貼上 → Ctrl+S → 部署 → 管理部署作業 → 編輯 → 版本選「建立新版本」→ 部署（網址不變）
// =========================================================================

var SECRET_TOKEN = '__AUTO_INJECTED_TOKEN__';
var ROOT_FOLDER_NAME = 'C.C.LIN_外勤隨手拍';
var ARCHIVE_SUBROOT_NAME = '外勤資料';
var INDEX_FILE_NAME = '_missions_index.json';
var INDEX_FILE_ID_PROP = 'INDEX_FILE_ID';
var ROOT_FOLDER_ID_PROP = 'ROOT_FOLDER_ID';
var GEMINI_MODEL = 'gemini-3.5-flash-lite';
var TIME_ZONE = 'Asia/Taipei';

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  var injectedToken = String(SECRET_TOKEN || '').trim();
  var propToken = String(props.getProperty('SECRET_TOKEN') || '').trim();
  // 若前端已自動注入 SECRET_TOKEN 則優先使用；否則退回讀取指令碼屬性
  var activeToken = (injectedToken && injectedToken !== '__AUTO_INJECTED_TOKEN__')
    ? injectedToken
    : propToken;

  return {
    geminiApiKey: String(props.getProperty('GEMINI_API_KEY') || '').trim(),
    secretToken: activeToken,
    geminiModel: String(props.getProperty('GEMINI_MODEL') || GEMINI_MODEL).trim(),
    rootFolderName: String(props.getProperty('ROOT_FOLDER_NAME') || ROOT_FOLDER_NAME).trim()
  };
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateFolder_(parent, name) {
  var it = parent ? parent.getFoldersByName(name) : DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : (parent ? parent.createFolder(name) : DriveApp.createFolder(name));
}

function findFile_(folder, name) {
  var it = folder.getFilesByName(name);
  return it.hasNext() ? it.next() : null;
}

// GET：健康檢查（瀏覽器直接開 exec 網址也能確認服務存活）
function doGet() {
  var cfg = getConfig_();
  return jsonOut_({
    ok: true,
    service: 'C.C.LIN Field Scout API',
    version: '1.0.9',
    geminiModel: cfg.geminiModel,
    geminiConfigured: Boolean(cfg.geminiApiKey)
  });
}

// POST：所有操作統一走 action 分流，寫入類動作皆加 LockService 防併發互蓋索引檔
function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var body = JSON.parse(raw);
    var cfg = getConfig_();

    if (!cfg.secretToken) {
      return jsonOut_({
        ok: false,
        error: '腳本尚未設定 SECRET_TOKEN，請從前端「一鍵複製 GAS 腳本（自動帶入密鑰）」重新貼上。'
      });
    }

    if (!body.token || body.token !== cfg.secretToken) {
      return jsonOut_({
        ok: false,
        error: '密鑰驗證失敗，請確認網頁端與腳本的密鑰完全一致。'
      });
    }

    var action = String(body.action || 'ping');
    switch (action) {
      case 'ping':
        return jsonOut_(handlePing_(cfg));
      case 'analyzePhoto':
        return jsonOut_(handleAnalyzePhoto_(body, cfg));
      case 'reverseGeocode':
        return jsonOut_(handleReverseGeocode_(body));
      case 'listMissions':
        return jsonOut_(handleListMissions_(cfg));
      case 'listMissionsPage':
      case 'listPreload':
        return jsonOut_(handleListMissionsPage_(body, cfg));
      case 'archiveMission':
        return jsonOut_(handleArchiveMission_(body, cfg));
      case 'updateMission':
        return jsonOut_(handleUpdateMission_(body, cfg));
      case 'addPhotoToMission':
      case 'addPhotosToMission':
        return jsonOut_(handleAddPhotosToMission_(body, cfg));
      case 'deleteMission':
        return jsonOut_(handleDeleteMission_(body, cfg));
      case 'markImported':
        return jsonOut_(handleMarkImported_(body, cfg));
      case 'getMissionPhotos':
        return jsonOut_(handleGetMissionPhotos_(body));
      default:
        return jsonOut_({ ok: false, error: '未知的 action：' + action });
    }
  } catch (err) {
    return jsonOut_({
      ok: false,
      error: String(err && err.message ? err.message : err)
    });
  }
}

/* =========================
 * Drive Helpers
 * ========================= */

function getOrCreateRootFolder_(folderName) {
  var props = PropertiesService.getScriptProperties();
  var cachedId = String(props.getProperty(ROOT_FOLDER_ID_PROP) || '').trim();
  if (cachedId) {
    try {
      var f = DriveApp.getFolderById(cachedId);
      if (f && !f.isTrashed()) return f;
    } catch (e) {}
  }
  var folder = getOrCreateFolder_(null, folderName);
  try {
    props.setProperty(ROOT_FOLDER_ID_PROP, folder.getId());
  } catch (e) {}
  return folder;
}

function getOrCreateIndexFile_(rootFolder) {
  var props = PropertiesService.getScriptProperties();
  var cachedId = String(props.getProperty(INDEX_FILE_ID_PROP) || '').trim();
  if (cachedId) {
    try {
      var cachedFile = DriveApp.getFileById(cachedId);
      if (cachedFile && !cachedFile.isTrashed()) return cachedFile;
    } catch (e) {}
  }
  var existing = findFile_(rootFolder, INDEX_FILE_NAME);
  if (existing) {
    try {
      props.setProperty(INDEX_FILE_ID_PROP, existing.getId());
    } catch (e) {}
    return existing;
  }
  var initial = {
    schemaVersion: '1.0.9',
    updatedAt: new Date().toISOString(),
    nextSeq: 1,
    missions: []
  };
  var created = rootFolder.createFile(INDEX_FILE_NAME, JSON.stringify(initial, null, 2), MimeType.PLAIN_TEXT);
  try {
    props.setProperty(INDEX_FILE_ID_PROP, created.getId());
  } catch (e) {}
  return created;
}

function readIndex_(rootFolder) {
  var file = getOrCreateIndexFile_(rootFolder);
  var text = file.getBlob().getDataAsString('UTF-8');
  try {
    var data = JSON.parse(text);
    if (!Array.isArray(data.missions)) data.missions = [];
    if (typeof data.nextSeq !== 'number' || data.nextSeq < 1) data.nextSeq = data.missions.length + 1;
    return { file: file, data: data };
  } catch (e) {
    var fallback = {
      schemaVersion: '1.0.9',
      updatedAt: new Date().toISOString(),
      nextSeq: 1,
      missions: []
    };
    return { file: file, data: fallback };
  }
}

function writeIndex_(file, data) {
  data.schemaVersion = '1.0.9';
  data.updatedAt = new Date().toISOString();
  file.setContent(JSON.stringify(data, null, 2));
}

// 去除意外重複的路名／巷弄片段（例：天祥路86巷86巷 → 天祥路86巷）
function dedupeRepeatedSegment_(str) {
  var s = String(str || '').trim();
  if (!s) return '';
  return s
    .replace(/(\d+巷)\1+/g, '$1')
    .replace(/(\d+弄)\1+/g, '$1')
    .replace(/([一二三四五六七八九十]+段)\1+/g, '$1');
}

// 任務主題／檔名清理：把 \ / : * ? " < > | 替換為 _，空值預設「未命名」
function sanitizeTopic_(str) {
  var s = dedupeRepeatedSegment_(String(str || '').trim());
  s = s.replace(/[\\/:*?"<>|]+/g, '_');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 24) s = s.substring(0, 24).trim();
  return s || '未命名';
}

// 照片角色短檔名清理
function sanitizeFileSegment_(str) {
  var s = String(str || '').trim();
  s = s.replace(/[\\/:*?"<>|#%\s]+/g, '_');
  if (s.length > 18) s = s.substring(0, 18);
  return s || '其他';
}

// 統一使用台灣時區（Asia/Taipei）計算日期欄位
function getTaipeiDateParts_(isoOrDate) {
  var d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (isNaN(d.getTime())) d = new Date();
  var yyyy = Utilities.formatDate(d, TIME_ZONE, 'yyyy');
  var mm = Utilities.formatDate(d, TIME_ZONE, 'MM');
  var dd = Utilities.formatDate(d, TIME_ZONE, 'dd');
  return {
    yyyy: yyyy,
    mm: mm,
    dd: dd,
    ymd: yyyy + '-' + mm + '-' + dd,
    compact: yyyy + mm + dd
  };
}

function formatDateTimeTW_(isoOrDate) {
  if (!isoOrDate) return '未記錄';
  var d = new Date(isoOrDate);
  if (isNaN(d.getTime())) return String(isoOrDate);
  return Utilities.formatDate(d, TIME_ZONE, 'yyyy-MM-dd HH:mm:ss');
}

// 依日期建立階層資料夾：C.C.LIN_外勤隨手拍 / 外勤資料 / {YYYY} / {MM} / {DD}
function getOrCreateDateFolder_(rootFolder, dateParts) {
  var subRoot = getOrCreateFolder_(rootFolder, ARCHIVE_SUBROOT_NAME);
  var yFolder = getOrCreateFolder_(subRoot, dateParts.yyyy);
  var mFolder = getOrCreateFolder_(yFolder, dateParts.mm);
  return getOrCreateFolder_(mFolder, dateParts.dd);
}

// 免費 GPS 座標轉中文地址（GAS 內建，免申請 Maps API Key）
function reverseGeocodeZh_(lat, lng) {
  if (!isFinite(Number(lat)) || !isFinite(Number(lng))) {
    return { address: '', roadName: '' };
  }
  try {
    var res = Maps.newGeocoder().setLanguage('zh-TW').reverseGeocode(Number(lat), Number(lng));
    if (res && res.status === 'OK' && res.results && res.results.length > 0) {
      var top = res.results[0];
      var addr = String(top.formatted_address || '').replace(/^台灣/, '').trim();
      var roadName = '';
      if (Array.isArray(top.address_components)) {
        for (var i = 0; i < top.address_components.length; i++) {
          var comp = top.address_components[i];
          if (comp.types && comp.types.indexOf('route') !== -1) {
            roadName = comp.long_name || comp.short_name || '';
            break;
          }
        }
      }
      return { address: addr, roadName: roadName };
    }
  } catch (e) {}
  return { address: '', roadName: '' };
}

function buildSummaryText_(mission) {
  var missionId = mission.missionId || mission.missionCode || mission.id || '';
  var road = mission.road || mission.roadName || '';
  var addrOrCross = mission.addressOrIntersection || mission.locationClue || '';
  var typeLabel = mission.type || mission.sourceType || '未分類';
  var noteText = mission.note || mission.fieldNote || '';

  var lines = [];
  lines.push('========================================');
  lines.push('C.C.LIN 外勤隨手拍｜任務摘要');
  lines.push('========================================');
  lines.push('任務編號：' + missionId);
  lines.push('歸檔日期：' + (mission.date || getTaipeiDateParts_(mission.startedAt).ymd));
  lines.push('任務主題：' + (mission.title || '未命名'));
  lines.push('資料夾名稱：' + (mission.folderName || ''));
  lines.push('目前狀態：' + (mission.status || '待處理'));
  lines.push('----------------------------------------');
  lines.push('【時間與定位】');
  lines.push('開始時間：' + formatDateTimeTW_(mission.startedAt));
  lines.push('結束時間：' + formatDateTimeTW_(mission.endedAt));
  if (mission.gps && mission.gps.lat != null && mission.gps.lng != null) {
    lines.push('GPS 座標：' + mission.gps.lat + ', ' + mission.gps.lng + (mission.gps.accuracy ? ' (誤差約 ' + Math.round(mission.gps.accuracy) + 'm)' : ''));
    lines.push('地圖連結：https://www.google.com/maps?q=' + mission.gps.lat + ',' + mission.gps.lng);
  } else {
    lines.push('GPS 座標：未取得');
  }
  lines.push('反查中文地址：' + (mission.geocodedAddress || '未反查'));
  lines.push('路名：' + (road || '未辨識'));
  lines.push('門牌或路口：' + (addrOrCross || '未填寫'));
  lines.push('----------------------------------------');
  lines.push('【情報核心欄位】');
  lines.push('情報類型：' + typeLabel);
  lines.push('品牌／來源：' + (mission.brand || '無'));
  lines.push('聯絡人：' + (mission.contact || '無'));
  lines.push('電話／分機：' + (mission.phone || '無'));
  lines.push('看板原文／重點摘要：');
  lines.push(mission.rawText || '（無）');
  lines.push('');
  lines.push('現場備註／觀察事實：');
  lines.push(noteText || '（無）');
  var sceneSignals = Array.isArray(mission.sceneSignals) ? mission.sceneSignals : [];
  if (sceneSignals.length > 0 || mission.agentAngle || mission.nextCheck) {
    lines.push('----------------------------------------');
    lines.push('【情境觀察與仲介切入點（初步假設・待查證）】');
    if (sceneSignals.length > 0) {
      lines.push('畫面跡象：' + sceneSignals.join('、'));
    }
    if (mission.agentAngle) {
      lines.push('開發切入點：' + mission.agentAngle);
    }
    if (mission.nextCheck) {
      lines.push('建議下一步查證：' + mission.nextCheck);
    }
  }
  lines.push('----------------------------------------');
  lines.push('【拍攝照片清單】');
  var photos = Array.isArray(mission.photos) ? mission.photos : [];
  if (photos.length === 0) {
    lines.push('（無照片）');
  } else {
    photos.forEach(function (p, i) {
      lines.push((i + 1) + '. ' + (p.fileName || ('photo_' + (i + 1) + '.jpg')) + ' [' + (p.role || '其他') + '] - 清晰度：' + (p.clarity || 'unknown'));
    });
  }
  lines.push('----------------------------------------');
  lines.push('【三燈號防呆狀態】');
  var checks = mission.checks || {};
  lines.push('清晰資訊（文字／看板／重點畫面）：' + (checks.clarityOk ? '綠燈' : '待補強'));
  lines.push('明確地點（門牌或交叉路口）：' + (checks.locationOk ? '綠燈' : '待補強'));
  lines.push('現場脈絡（外觀照或現場備註）：' + (checks.contextOk ? '綠燈' : '待補強'));
  var missing = Array.isArray(mission.missingItems) ? mission.missingItems : [];
  lines.push('尚缺提示：' + (missing.length > 0 ? missing.join('、') : '無（已補齊）'));
  lines.push('----------------------------------------');
  lines.push('【C.C.LIN CRM 串接預留】');
  lines.push('folderUrl：' + (mission.folderUrl || ''));
  lines.push('crmImportedAt：' + (mission.crmImportedAt || ''));
  lines.push('crmRefId：' + (mission.crmRefId || ''));
  lines.push('========================================');
  return lines.join('\n');
}

/* =========================
 * Action Handlers
 * ========================= */

function handlePing_(cfg) {
  var root = getOrCreateRootFolder_(cfg.rootFolderName);
  var indexObj = readIndex_(root);
  return {
    ok: true,
    service: 'C.C.LIN Field Scout API',
    version: '1.0.9',
    rootFolderName: root.getName(),
    folderId: root.getId(),
    rootFolderUrl: root.getUrl(),
    missionCount: indexObj.data.missions.length,
    geminiConfigured: Boolean(cfg.geminiApiKey),
    geminiModel: cfg.geminiModel
  };
}

function handleReverseGeocode_(body) {
  var lat = Number(body.lat);
  var lng = Number(body.lng);
  if (!isFinite(lat) || !isFinite(lng)) {
    return { ok: false, error: 'GPS 座標格式無效。' };
  }
  var geo = reverseGeocodeZh_(lat, lng);
  if (geo.address) {
    return { ok: true, address: geo.address, roadName: geo.roadName, road: geo.roadName };
  }
  return { ok: false, error: 'Maps.newGeocoder 無法反查該座標。' };
}

function handleAnalyzePhoto_(body, cfg) {
  if (!cfg.geminiApiKey) {
    return {
      ok: false,
      error: '後端尚未設定 GEMINI_API_KEY，請於 GAS「專案設定 → 指令碼屬性」新增。'
    };
  }

  var base64Data = String(body.imageBase64 || '');
  var commaIdx = base64Data.indexOf(',');
  if (commaIdx !== -1) base64Data = base64Data.substring(commaIdx + 1);
  if (!base64Data) return { ok: false, error: '缺少照片資料。' };

  var mimeType = String(body.mimeType || 'image/jpeg');
  var existing = body.existing || {};

  var systemPrompt = [
    '你是台灣房仲外勤開發助手（C.C.LIN 外勤隨手拍）。定位是「水瓢快抓＋情境雷達＋防呆提示＋結構化輸出」。',
    '請判讀這張新照片（不論有無文字），並將結果與「既有任務草稿」合併累積。',
    '【必須做的 4 件事】',
    '1. 看圖抓出結構化文字欄位，已填好的既有值除非新照片更完整或明確更正，否則不要隨便蓋掉：',
    '   - type 情報類型（只能五選一）：屋主自售、同業看板、招租、整合公告、現場觀察',
    '   - road 乾淨的路名／路段（例如「建國北路二段」，不含縣市與門牌號碼）',
    '   - addressOrIntersection 門牌或交叉路口（例如「建國北路二段 128 號」或「建國北路二段 × 民生東路 路口」）',
    '   - brand 品牌或來源',
    '   - contact 聯絡人（只要畫面中可辨識的姓名、稱謂、窗口或屋主／店家／業務聯絡人，皆請忠實擷取；不論載體是看板、布條、手寫紙張、厚紙板或信封背面）',
    '   - phone 電話／分機（保留台灣常見格式，如 0912-345-678 或 02-1234-5678#123）',
    '   - rawText 看板／公告／手寫文字的完整原文或重點摘要（拍到什麼可讀訊息就盡量完整提取，避免遺漏）',
    '2. 【情境雷達・非文字觀察】即使照片「完全沒有文字」，也要從房仲掃街六大面向判讀畫面跡象：',
    '   - 建物本身：外牆剝落／磁磚掉落／鐵窗鏽蝕、長期無人居住／閒置跡象、一樓店面長期拉鐵門、多戶裝修或搬遷中、頂樓增建／外推、樓梯／公共空間老舊',
    '   - 都更／危老／整合：同街廓多棟屋齡相近老屋、新建案包圍舊公寓、施工圍籬／拆除工程／建照公告、整排外觀相似、整合跡象',
    '   - 周邊商圈：新開幕／歇業店家、店面空置、餐飲／診所／辦公室進駐',
    '   - 社區管理：公告欄（外牆拉皮、電梯更新、管委會改選、修繕或都更說明會）、車位出租、維護狀況',
    '   - 土地建物條件：臨路寬度／巷弄、角地／基地完整性、高低差／畸零地',
    '   - 同業與市場：同業密集曝光／布條、租售轉換',
    '   請輸出：',
    '   - sceneSignals：簡短標籤陣列（0～6 個，只寫畫面真的看得到的跡象，例如 ["外牆剝落","老舊公寓街廓","搬家裝修中","一樓鐵門拉下"]）',
    '   - agentAngle：用 1～2 句白話說明這張畫面「對房仲工作有什麼切入點」（提醒：是值得進一步查證的訊號，例如老屋維護／修繕需求、閒置活化、街廓整合觀察、搬遷換屋可能性，不要直接斷言屋主一定想賣或一定可都更）',
    '   - nextCheck：用 1 句說明回 C.C.LIN CRM 後最建議先查證什麼（例：「查屋齡、實價登錄與使用分區，並比對相鄰門牌是否同批老屋」）',
    '3. 判斷這張照片的角色 photoRole（只能六選一）：看板、門牌、外觀、信箱、公告、截圖。',
    '4. 判斷清晰度 clarity（clear／warn／blurry）並給出簡短中文 missingHints 補拍提示（若是純情境外觀照且畫面清楚，不要硬要求重拍電話，可提示「補拍門牌或路口」、「補拍左右鄰房／臨路環境」）。',
    '【原則與邊界】',
    '- 使用者拍攝皆有外勤工作目的，請盡量完整提取畫面中所有可辨識的文字與資訊，**不要自行過濾或拒抓**。',
    '- 不要憑空猜測畫面沒有的資訊；情境切入點一律以「值得查證的訊號」語氣呈現，不做武斷的產權、都更可行性或成交行情結論。'
  ].join('\n');

  var userContext = '【既有任務草稿（請合併補齊，勿覆蓋有效資訊）】\n' + JSON.stringify({
    type: existing.type || existing.sourceType || '',
    road: existing.road || existing.roadName || '',
    addressOrIntersection: existing.addressOrIntersection || existing.locationClue || '',
    brand: existing.brand || '',
    contact: existing.contact || '',
    phone: existing.phone || '',
    rawText: existing.rawText || '',
    geocodedAddress: existing.geocodedAddress || '',
    note: existing.note || existing.fieldNote || '',
    sceneSignals: existing.sceneSignals || [],
    agentAngle: existing.agentAngle || '',
    nextCheck: existing.nextCheck || '',
    existingPhotoRoles: existing.photoRoles || []
  });

  var payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: systemPrompt + '\n\n' + userContext + '\n\n請判讀這張新照片並回傳符合 Schema 的 JSON。' },
          { inline_data: { mime_type: mimeType, data: base64Data } }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          photoRole: { type: 'STRING', enum: ['看板', '門牌', '外觀', '信箱', '公告', '截圖'] },
          clarity: { type: 'STRING', enum: ['clear', 'warn', 'blurry'] },
          clarityNote: { type: 'STRING' },
          type: { type: 'STRING', enum: ['屋主自售', '同業看板', '招租', '整合公告', '現場觀察'] },
          brand: { type: 'STRING' },
          contact: { type: 'STRING' },
          phone: { type: 'STRING' },
          rawText: { type: 'STRING' },
          road: { type: 'STRING' },
          addressOrIntersection: { type: 'STRING' },
          sceneSignals: { type: 'ARRAY', items: { type: 'STRING' } },
          agentAngle: { type: 'STRING' },
          nextCheck: { type: 'STRING' },
          hasHouseNumber: { type: 'BOOLEAN' },
          hasExterior: { type: 'BOOLEAN' },
          suggestedTitle: { type: 'STRING' },
          missingHints: { type: 'ARRAY', items: { type: 'STRING' } }
        },
        required: [
          'photoRole', 'clarity', 'type', 'brand', 'contact', 'phone',
          'rawText', 'road', 'addressOrIntersection',
          'sceneSignals', 'agentAngle', 'nextCheck',
          'hasHouseNumber', 'hasExterior', 'suggestedTitle', 'missingHints'
        ]
      }
    }
  };

  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(cfg.geminiModel) +
    ':generateContent?key=' +
    encodeURIComponent(cfg.geminiApiKey);

  // 遇到暫時性壅塞（503 / 429 / 500 / 502 / 504）自動重試最多 2 次
  var retryDelays = [1200, 2400];
  var resp = null;
  var code = 0;
  var respText = '';
  var lastErr = '';

  for (var attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      code = resp.getResponseCode();
      respText = resp.getContentText();
      if (code >= 200 && code < 300) {
        lastErr = '';
        break;
      }
      var isTransient = (code === 429 || code === 500 || code === 502 || code === 503 || code === 504);
      if (isTransient && attempt < retryDelays.length) {
        Utilities.sleep(retryDelays[attempt]);
        continue;
      }
      break;
    } catch (fetchErr) {
      lastErr = String(fetchErr && fetchErr.message ? fetchErr.message : fetchErr);
      if (attempt < retryDelays.length) {
        Utilities.sleep(retryDelays[attempt]);
        continue;
      }
    }
  }

  if (lastErr) {
    return {
      ok: false,
      retryable: true,
      error: 'Gemini 連線暫時不穩，已保留照片，可稍後再試或手動填寫。(' + lastErr.substring(0, 120) + ')'
    };
  }
  if (code < 200 || code >= 300) {
    if (code === 503 || code === 429) {
      return {
        ok: false,
        retryable: true,
        statusCode: code,
        error: 'Gemini 服務暫時忙碌 (' + code + ')，已保留照片，可稍後再試或手動填寫。'
      };
    }
    return {
      ok: false,
      statusCode: code,
      error: 'Gemini API 錯誤 (' + code + ')：' + respText.substring(0, 300)
    };
  }

  var parsed = JSON.parse(respText);
  var candidateText = '';
  if (parsed.candidates && parsed.candidates[0] && parsed.candidates[0].content && parsed.candidates[0].content.parts) {
    candidateText = parsed.candidates[0].content.parts[0].text || '';
  }
  if (!candidateText) return { ok: false, error: 'Gemini 未回傳有效辨識結果。' };

  var r = JSON.parse(candidateText);
  // 同時附上舊欄位別名，確保新舊前端皆相容
  r.sourceType = r.type;
  r.roadName = r.road;
  r.locationClue = r.addressOrIntersection;

  return { ok: true, model: cfg.geminiModel, result: r };
}

/* =========================
 * 極小縮圖庫（_thumbs.json：fileId → microThumb dataURL；索引檔仍保持純文字）
 * ========================= */
var THUMBS_FILE_NAME = '_thumbs.json';
var THUMBS_FILE_ID_PROP = 'THUMBS_FILE_ID';

function getThumbsFile_(rootFolder, createIfMissing) {
  var props = PropertiesService.getScriptProperties();
  var cachedId = String(props.getProperty(THUMBS_FILE_ID_PROP) || '').trim();
  if (cachedId) {
    try {
      var cf = DriveApp.getFileById(cachedId);
      if (cf && !cf.isTrashed()) return cf;
    } catch (e) {}
  }
  var existing = findFile_(rootFolder, THUMBS_FILE_NAME);
  if (!existing && createIfMissing) {
    existing = rootFolder.createFile(THUMBS_FILE_NAME, '{}', MimeType.PLAIN_TEXT);
  }
  if (existing) {
    try { props.setProperty(THUMBS_FILE_ID_PROP, existing.getId()); } catch (e) {}
  }
  return existing || null;
}

function readThumbs_(rootFolder) {
  try {
    var f = getThumbsFile_(rootFolder, false);
    if (!f) return {};
    var obj = JSON.parse(f.getBlob().getDataAsString('UTF-8'));
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    return {};
  }
}

function writeThumbs_(rootFolder, map) {
  var f = getThumbsFile_(rootFolder, true);
  if (f) f.setContent(JSON.stringify(map));
}

// 只接受 data:image 且小於約 12KB 的縮圖，避免意外塞入大圖
function mergeThumbs_(root, addMap, removeIds) {
  try {
    var hasAdd = addMap && Object.keys(addMap).length > 0;
    var hasRem = removeIds && removeIds.length > 0;
    if (!hasAdd && !hasRem) return;
    var map = readThumbs_(root);
    if (hasAdd) Object.keys(addMap).forEach(function (k) { map[k] = addMap[k]; });
    if (hasRem) removeIds.forEach(function (k) { delete map[k]; });
    writeThumbs_(root, map);
  } catch (e) {}
}

function cleanMicroThumb_(v) {
  var s = String(v || '');
  if (s.indexOf('data:image/') !== 0) return '';
  if (s.length > 16000) return '';
  return s;
}

function handleListMissionsPage_(body, cfg) {
  var root = getOrCreateRootFolder_(cfg.rootFolderName);
  var indexObj = readIndex_(root);
  var all = indexObj.data.missions.slice().sort(function (a, b) {
    return String(b.startedAt || b.archivedAt || b.date || '').localeCompare(String(a.startedAt || a.archivedAt || a.date || ''));
  });
  var offset = Math.max(0, parseInt(body.offset, 10) || 0);
  var limit = Math.min(30, Math.max(1, parseInt(body.limit, 10) || 10));
  var slice = all.slice(offset, offset + limit);
  var thumbs = readThumbs_(root);
  var out = slice.map(function (m) {
    var copy = JSON.parse(JSON.stringify(m));
    var photos = Array.isArray(copy.photos) ? copy.photos : [];
    photos.forEach(function (p) {
      if (p && p.fileId && thumbs[p.fileId]) p.microThumb = thumbs[p.fileId];
    });
    if (photos.length && photos[0].microThumb) copy.microThumb = photos[0].microThumb;
    return copy;
  });
  return {
    ok: true,
    schemaVersion: indexObj.data.schemaVersion || '1.0.0',
    updatedAt: indexObj.data.updatedAt,
    rootFolderUrl: root.getUrl(),
    offset: offset,
    limit: limit,
    total: all.length,
    hasMore: offset + slice.length < all.length,
    missions: out
  };
}

function handleListMissions_(cfg) {
  var root = getOrCreateRootFolder_(cfg.rootFolderName);
  var indexObj = readIndex_(root);
  var missions = indexObj.data.missions.slice().sort(function (a, b) {
    return String(b.startedAt || b.archivedAt || b.date || '').localeCompare(String(a.startedAt || a.archivedAt || a.date || ''));
  });
  return {
    ok: true,
    schemaVersion: indexObj.data.schemaVersion || '1.0.0',
    updatedAt: indexObj.data.updatedAt,
    rootFolderUrl: root.getUrl(),
    missions: missions
  };
}

function handleArchiveMission_(body, cfg) {
  var mission = body.mission || {};
  var photos = Array.isArray(body.photos) ? body.photos : [];
  if (!mission.id) return { ok: false, error: '缺少任務 ID。' };

  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    var root = getOrCreateRootFolder_(cfg.rootFolderName);
    var indexObj = readIndex_(root);
    var data = indexObj.data;

    // 防重複歸檔（弱網重試 idempotent）
    for (var i = 0; i < data.missions.length; i++) {
      if (data.missions[i].id === mission.id) {
        return { ok: true, deduplicated: true, mission: data.missions[i] };
      }
    }

    var seq = data.nextSeq || (data.missions.length + 1);
    data.nextSeq = seq + 1;
    var seqStr = seq < 1000 ? ('000' + seq).slice(-3) : String(seq);
    var missionId = 'M' + seqStr;

    // 依台灣時區建立階層：C.C.LIN_外勤隨手拍 / 外勤資料 / {YYYY} / {MM} / {DD} / {YYYYMMDD}{流水編號}：{主題}
    var dateParts = getTaipeiDateParts_(mission.startedAt || new Date().toISOString());
    var roadVal = String(mission.road || mission.roadName || '').trim();
    var addrVal = String(mission.addressOrIntersection || mission.locationClue || '').trim();
    var typeVal = String(mission.type || mission.sourceType || '現場觀察').trim();
    var noteVal = String(mission.note || mission.fieldNote || '').trim();
    var rawTopic = roadVal || String(mission.title || '').trim() || String(mission.brand || '').trim() || addrVal;
    if (rawTopic === '新外勤任務') rawTopic = '';
    var topic = sanitizeTopic_(rawTopic);
    // 使用全形冒號 ：
    var folderName = dateParts.compact + missionId + '：' + topic;

    var dateFolder = getOrCreateDateFolder_(root, dateParts);
    var subFolder = dateFolder.createFolder(folderName);

    // 儲存每張壓縮照片，嚴禁將 Base64 寫入 _missions_index.json
    var savedPhotos = [];
    var newThumbs = {};
    for (var pIdx = 0; pIdx < photos.length; pIdx++) {
      var p = photos[pIdx];
      var b64 = String(p.base64 || '');
      var comma = b64.indexOf(',');
      if (comma !== -1) b64 = b64.substring(comma + 1);
      if (!b64) continue;

      var roleClean = sanitizeFileSegment_(p.role || '其他');
      var numPrefix = ('0' + (pIdx + 1)).slice(-2);
      var fileName = numPrefix + '_' + roleClean + '.jpg';
      var decoded = Utilities.base64Decode(b64);
      var blob = Utilities.newBlob(decoded, p.mimeType || 'image/jpeg', fileName);
      var file = subFolder.createFile(blob);
      var fid = file.getId();

      savedPhotos.push({
        index: pIdx + 1,
        fileId: fid,
        fileName: fileName,
        fileUrl: 'https://drive.google.com/file/d/' + fid + '/view',
        thumbnailUrl: 'https://drive.google.com/thumbnail?id=' + fid + '&sz=w800',
        role: p.role || '其他',
        clarity: p.clarity || 'clear',
        clarityNote: p.clarityNote || '',
        sizeKB: p.sizeKB || Math.round(decoded.length / 1024),
        capturedAt: p.capturedAt || ''
      });
      var mt = cleanMicroThumb_(p.microThumb);
      if (mt) newThumbs[fid] = mt;
    }

    var archivedAt = new Date().toISOString();
    var finalStatus = String(mission.status || '待處理').trim() || '待處理';
    var finalTitle = String(mission.title || '').trim();
    if (!finalTitle || finalTitle === '新外勤任務') finalTitle = topic;

    var cleanRecord = {
      // ── v1.0.0 CRM 必備核心欄位 ──
      missionId: missionId,
      date: dateParts.ymd,
      road: roadVal,
      addressOrIntersection: addrVal,
      type: typeVal,
      brand: String(mission.brand || ''),
      contact: String(mission.contact || ''),
      phone: String(mission.phone || ''),
      rawText: String(mission.rawText || ''),
      note: noteVal,
      // ── 情境觀察與切入點（供 CRM 篩選查證） ──
      sceneSignals: Array.isArray(mission.sceneSignals) ? mission.sceneSignals : [],
      agentAngle: String(mission.agentAngle || ''),
      nextCheck: String(mission.nextCheck || ''),
      folderName: folderName,
      folderId: subFolder.getId(),
      folderUrl: subFolder.getUrl(),
      photos: savedPhotos,
      status: finalStatus,

      // ── 相容與系統追蹤欄位 ──
      id: String(mission.id),
      missionCode: missionId,
      title: finalTitle,
      sourceType: typeVal,
      roadName: roadVal,
      locationClue: addrVal,
      fieldNote: noteVal,
      geocodedAddress: String(mission.geocodedAddress || ''),
      gps: mission.gps || null,
      startedAt: mission.startedAt || archivedAt,
      endedAt: mission.endedAt || archivedAt,
      archivedAt: archivedAt,
      checks: mission.checks || { clarityOk: false, locationOk: false, contextOk: false },
      missingItems: Array.isArray(mission.missingItems) ? mission.missingItems : [],
      photoCount: savedPhotos.length,
      crmImportedAt: String(mission.crmImportedAt || ''),
      crmRefId: String(mission.crmRefId || '')
    };

    var summaryFile = subFolder.createFile('任務摘要.txt', buildSummaryText_(cleanRecord), MimeType.PLAIN_TEXT);
    cleanRecord.summaryFileId = summaryFile.getId();
    cleanRecord.summaryFileUrl = summaryFile.getUrl();

    data.missions.unshift(cleanRecord);
    writeIndex_(indexObj.file, data);
    mergeThumbs_(root, newThumbs, null);

    return { ok: true, mission: cleanRecord };
  } finally {
    lock.releaseLock();
  }
}

function handleUpdateMission_(body, cfg) {
  var id = String(body.id || '');
  var updates = body.updates || {};
  if (!id) return { ok: false, error: '缺少任務 ID。' };

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var root = getOrCreateRootFolder_(cfg.rootFolderName);
    var indexObj = readIndex_(root);
    var data = indexObj.data;
    var found = null;

    for (var i = 0; i < data.missions.length; i++) {
      if (data.missions[i].id === id || data.missions[i].missionId === id) {
        found = data.missions[i];
        break;
      }
    }
    if (!found) return { ok: false, error: '找不到任務：' + id };

    var allowed = [
      'title', 'type', 'sourceType', 'brand', 'contact', 'phone', 'rawText',
      'road', 'roadName', 'addressOrIntersection', 'locationClue',
      'geocodedAddress', 'note', 'fieldNote',
      'sceneSignals', 'agentAngle', 'nextCheck',
      'gps', 'status', 'checks', 'missingItems', 'crmImportedAt', 'crmRefId'
    ];
    allowed.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        found[key] = updates[key];
      }
    });

    // 同步新舊別名欄位
    if (updates.type !== undefined) found.sourceType = updates.type;
    else if (updates.sourceType !== undefined) found.type = updates.sourceType;

    if (updates.road !== undefined) found.roadName = updates.road;
    else if (updates.roadName !== undefined) found.road = updates.roadName;

    if (updates.addressOrIntersection !== undefined) found.locationClue = updates.addressOrIntersection;
    else if (updates.locationClue !== undefined) found.addressOrIntersection = updates.locationClue;

    if (updates.note !== undefined) found.fieldNote = updates.note;
    else if (updates.fieldNote !== undefined) found.note = updates.fieldNote;

    found.updatedAt = new Date().toISOString();

    if (found.summaryFileId) {
      try {
        DriveApp.getFileById(found.summaryFileId).setContent(buildSummaryText_(found));
      } catch (e) {}
    }

    writeIndex_(indexObj.file, data);
    return { ok: true, mission: found };
  } finally {
    lock.releaseLock();
  }
}

function handleMarkImported_(body, cfg) {
  return handleUpdateMission_({
    id: body.id,
    updates: {
      status: 'imported_to_crm',
      crmImportedAt: body.crmImportedAt || new Date().toISOString(),
      crmRefId: String(body.crmRefId || '')
    }
  }, cfg);
}

function handleAddPhotosToMission_(body, cfg) {
  var id = String(body.id || '');
  var newPhotos = Array.isArray(body.photos) ? body.photos : [];
  var updates = body.updates || {};
  if (!id) return { ok: false, error: '缺少任務 ID。' };
  if (newPhotos.length === 0) return { ok: false, error: '缺少補拍照片資料。' };

  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    var root = getOrCreateRootFolder_(cfg.rootFolderName);
    var indexObj = readIndex_(root);
    var data = indexObj.data;
    var found = null;

    for (var i = 0; i < data.missions.length; i++) {
      if (data.missions[i].id === id || data.missions[i].missionId === id) {
        found = data.missions[i];
        break;
      }
    }
    if (!found) return { ok: false, error: '找不到任務：' + id };
    if (!found.folderId) return { ok: false, error: '此任務缺少 Google 硬碟資料夾 ID，無法補傳照片。' };

    var subFolder = DriveApp.getFolderById(found.folderId);
    if (!Array.isArray(found.photos)) found.photos = [];
    var added = [];
    var newThumbs = {};

    for (var pIdx = 0; pIdx < newPhotos.length; pIdx++) {
      var p = newPhotos[pIdx];
      var b64 = String(p.base64 || '');
      var comma = b64.indexOf(',');
      if (comma !== -1) b64 = b64.substring(comma + 1);
      if (!b64) continue;

      var nextIndex = found.photos.length + 1;
      var roleClean = sanitizeFileSegment_(p.role || '其他');
      var numPrefix = ('0' + nextIndex).slice(-2);
      var fileName = numPrefix + '_' + roleClean + '.jpg';
      var decoded = Utilities.base64Decode(b64);
      var blob = Utilities.newBlob(decoded, p.mimeType || 'image/jpeg', fileName);
      var file = subFolder.createFile(blob);
      var fid = file.getId();

      var meta = {
        index: nextIndex,
        fileId: fid,
        fileName: fileName,
        fileUrl: 'https://drive.google.com/file/d/' + fid + '/view',
        thumbnailUrl: 'https://drive.google.com/thumbnail?id=' + fid + '&sz=w800',
        role: p.role || '其他',
        clarity: p.clarity || 'clear',
        clarityNote: p.clarityNote || '',
        sizeKB: p.sizeKB || Math.round(decoded.length / 1024),
        capturedAt: p.capturedAt || new Date().toISOString()
      };
      found.photos.push(meta);
      added.push(meta);
      var mt2 = cleanMicroThumb_(p.microThumb);
      if (mt2) newThumbs[fid] = mt2;
    }

    found.photoCount = found.photos.length;

    // 同步合併更新的欄位與三燈號／狀態
    var allowed = [
      'title', 'type', 'sourceType', 'brand', 'contact', 'phone', 'rawText',
      'road', 'roadName', 'addressOrIntersection', 'locationClue',
      'geocodedAddress', 'note', 'fieldNote',
      'sceneSignals', 'agentAngle', 'nextCheck',
      'gps', 'status', 'checks', 'missingItems'
    ];
    allowed.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        found[key] = updates[key];
      }
    });

    if (updates.type !== undefined) found.sourceType = updates.type;
    else if (updates.sourceType !== undefined) found.type = updates.sourceType;
    if (updates.road !== undefined) found.roadName = updates.road;
    else if (updates.roadName !== undefined) found.road = updates.roadName;
    if (updates.addressOrIntersection !== undefined) found.locationClue = updates.addressOrIntersection;
    else if (updates.locationClue !== undefined) found.addressOrIntersection = updates.locationClue;
    if (updates.note !== undefined) found.fieldNote = updates.note;
    else if (updates.fieldNote !== undefined) found.note = updates.fieldNote;

    found.updatedAt = new Date().toISOString();

    if (found.summaryFileId) {
      try {
        DriveApp.getFileById(found.summaryFileId).setContent(buildSummaryText_(found));
      } catch (e) {}
    }

    writeIndex_(indexObj.file, data);
    mergeThumbs_(root, newThumbs, null);
    return { ok: true, added: added, mission: found };
  } finally {
    lock.releaseLock();
  }
}

function handleDeleteMission_(body, cfg) {
  var id = String(body.id || '');
  var folderId = String(body.folderId || '');
  if (!id) return { ok: false, error: '缺少任務 ID。' };

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var root = getOrCreateRootFolder_(cfg.rootFolderName);
    var indexObj = readIndex_(root);
    var data = indexObj.data;
    var targetFolderId = folderId;
    var removeIds = [];

    data.missions = data.missions.filter(function (m) {
      if (m.id === id || m.missionId === id) {
        (m.photos || []).forEach(function (ph) { if (ph && ph.fileId) removeIds.push(ph.fileId); });
        if (!targetFolderId && m.folderId) targetFolderId = m.folderId;
        return false;
      }
      return true;
    });

    if (targetFolderId) {
      try {
        DriveApp.getFolderById(targetFolderId).setTrashed(true);
      } catch (e) {}
    }

    writeIndex_(indexObj.file, data);
    mergeThumbs_(root, null, removeIds);
    return { ok: true, deletedId: id };
  } finally {
    lock.releaseLock();
  }
}

function handleGetMissionPhotos_(body) {
  var fileIds = Array.isArray(body.fileIds) ? body.fileIds : [];
  var result = [];
  fileIds.forEach(function (fid) {
    try {
      var f = DriveApp.getFileById(String(fid));
      var blob = f.getBlob();
      var b64 = Utilities.base64Encode(blob.getBytes());
      result.push({
        fileId: fid,
        fileName: f.getName(),
        dataUrl: 'data:' + blob.getContentType() + ';base64,' + b64
      });
    } catch (e) {}
  });
  return { ok: true, photos: result };
}
