// =========================================================================
// C.C.LIN.外勤隨手拍募集系統 (cclin-field-scout) v1.0.10 — Google Apps Script 後端 API (Code.gs)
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
var APP_VERSION = '1.0.10';
var MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 單張照片解碼後上限 2MB
var MAX_PHOTOS_PER_MISSION = 20;       // 單一任務最多照片數
var MAX_ADD_PHOTOS_BATCH = 10;         // 單次補拍最多張數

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
    version: '1.0.10',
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
      case 'analyzeMission':
        return jsonOut_(handleAnalyzeMission_(body, cfg));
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
        return jsonOut_(handleGetMissionPhotos_(body, cfg));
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
    schemaVersion: '1.0.10',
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
      schemaVersion: '1.0.10',
      updatedAt: new Date().toISOString(),
      nextSeq: 1,
      missions: []
    };
    return { file: file, data: fallback };
  }
}

function writeIndex_(file, data) {
  data.schemaVersion = '1.0.10';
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

function extractCityDistrict_(candidates) {
  var list = Array.isArray(candidates) ? candidates : [candidates];
  var city = '';
  var district = '';
  var cityRe = /((?:[臺台][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[市縣])/;
  var distRe = /((?:[臺台][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[市縣])\s*([\u4e00-\u9fff]{1,4}[區鄉鎮市])/;
  var bareDistRe = /(?:^|[\s\d台灣臺灣])([\u4e00-\u9fff]{1,3}[區鄉鎮])/;
  for (var i = 0; i < list.length; i++) {
    var s = String(list[i] || '').trim();
    if (!s) continue;
    if (!city) {
      var cm = s.match(cityRe);
      if (cm) city = cm[1].replace(/^臺/, '台');
    }
    if (!district) {
      var dm = s.match(distRe);
      if (dm) {
        if (!city) city = dm[1].replace(/^臺/, '台');
        district = dm[2];
      } else {
        var bm = s.match(bareDistRe);
        if (bm && bm[1] !== '社區' && !/社區$/.test(bm[1])) district = bm[1];
      }
    }
    if (city && district) break;
  }
  return { city: city, district: district };
}

function ensureMissionGeoFields_(m) {
  if (!m || typeof m !== 'object') return m;
  if (!m.primaryLocation) {
    m.primaryLocation = String(m.addressOrIntersection || m.locationClue || m.road || m.roadName || m.geocodedAddress || '');
  }
  var cd = extractCityDistrict_([m.primaryLocation, m.addressOrIntersection, m.locationClue, m.geocodedAddress, m.road, m.roadName]);
  if (!m.city && cd.city) m.city = cd.city;
  if (!m.district && cd.district) m.district = cd.district;
  return m;
}

// 免費 GPS 座標轉中文地址（GAS 內建，免申請 Maps API Key）
function reverseGeocodeZh_(lat, lng) {
  if (!isFinite(Number(lat)) || !isFinite(Number(lng))) {
    return { address: '', roadName: '', city: '', district: '' };
  }
  try {
    var res = Maps.newGeocoder().setLanguage('zh-TW').reverseGeocode(Number(lat), Number(lng));
    if (res && res.status === 'OK' && res.results && res.results.length > 0) {
      var top = res.results[0];
      var addr = String(top.formatted_address || '').replace(/^台灣/, '').trim();
      var roadName = '';
      var city = '';
      var district = '';
      if (Array.isArray(top.address_components)) {
        for (var i = 0; i < top.address_components.length; i++) {
          var comp = top.address_components[i];
          var types = comp.types || [];
          if (!roadName && types.indexOf('route') !== -1) {
            roadName = comp.long_name || comp.short_name || '';
          }
          if (!city && types.indexOf('administrative_area_level_1') !== -1) {
            city = String(comp.long_name || comp.short_name || '').replace(/^臺/, '台');
          }
          if (!district && (types.indexOf('administrative_area_level_3') !== -1 || types.indexOf('administrative_area_level_2') !== -1 || types.indexOf('sublocality_level_1') !== -1)) {
            var cand = String(comp.long_name || comp.short_name || '');
            if (/[區鄉鎮市]$/.test(cand) && cand !== city) district = cand;
          }
        }
      }
      var fallbackCD = extractCityDistrict_(addr);
      if (!city) city = fallbackCD.city;
      if (!district) district = fallbackCD.district;
      return { address: addr, roadName: roadName, city: city, district: district };
    }
  } catch (e) {}
  return { address: '', roadName: '', city: '', district: '' };
}

function buildSummaryText_(mission) {
  var missionId = mission.missionId || mission.missionCode || mission.id || '';
  var road = mission.road || mission.roadName || '';
  var addrOrCross = mission.addressOrIntersection || mission.locationClue || '';
  var typeLabel = mission.type || mission.sourceType || '未分類';
  var noteText = mission.note || mission.fieldNote || '';

  var lines = [];
  lines.push('========================================');
  lines.push('C.C.LIN.外勤隨手拍募集系統｜任務摘要');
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
  if (mission.primaryLocation) {
    lines.push('主要位置：' + mission.primaryLocation + '（來源：' + (mission.locationSource || 'unknown') + (mission.locationVerified ? '・已人工確認' : '') + '）');
  }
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
  var fa = mission.fieldAnalysis;
  if (fa && typeof fa === 'object') {
    lines.push('----------------------------------------');
    lines.push('【AI 任務組綜合判斷（' + (fa.analysisStatus || 'completed') + '）】');
    if (fa.discovery) lines.push('整組發現：' + fa.discovery);
    if (Array.isArray(fa.facts) && fa.facts.length > 0) {
      lines.push('現場事實：');
      fa.facts.forEach(function (f) {
        var pids = Array.isArray(f.photoIds) && f.photoIds.length ? ' [' + f.photoIds.join(', ') + ']' : '';
        lines.push('  - ' + (f.content || '') + pids);
      });
    }
    if (Array.isArray(fa.leads) && fa.leads.length > 0) {
      lines.push('初步線索（推論・待查證）：');
      fa.leads.forEach(function (l) {
        var pids = Array.isArray(l.photoIds) && l.photoIds.length ? ' [' + l.photoIds.join(', ') + ']' : '';
        lines.push('  - ' + (l.content || '') + pids);
      });
    }
    if (Array.isArray(fa.toVerify) && fa.toVerify.length > 0) {
      lines.push('待查證：' + fa.toVerify.join('；'));
    }
    if (Array.isArray(fa.suggestedActions) && fa.suggestedActions.length > 0) {
      lines.push('建議後續行動：' + fa.suggestedActions.join('；'));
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

function validatePhotoBase64_(b64Raw, maxBytes) {
  var b64 = String(b64Raw || '').trim();
  var comma = b64.indexOf(',');
  if (comma !== -1) b64 = b64.substring(comma + 1);
  if (!b64) return { ok: false, error: '缺少照片資料。' };
  var approxBytes = Math.floor(b64.length * 0.75);
  var limit = maxBytes || MAX_PHOTO_BYTES;
  if (approxBytes > limit) {
    return {
      ok: false,
      error: '單張照片超過大小上限（約 ' + Math.round(approxBytes / 1024) + 'KB，上限 ' + Math.round(limit / 1024) + 'KB）。'
    };
  }
  var decoded = Utilities.base64Decode(b64);
  if (decoded.length > limit) {
    return {
      ok: false,
      error: '單張照片超過大小上限（' + Math.round(decoded.length / 1024) + 'KB）。'
    };
  }
  return { ok: true, b64: b64, decoded: decoded };
}

function callGeminiWithRetry_(payload, cfg) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(cfg.geminiModel) +
    ':generateContent?key=' +
    encodeURIComponent(cfg.geminiApiKey);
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
  return { ok: true, data: JSON.parse(candidateText) };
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
    version: '1.0.10',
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
    return { ok: true, address: geo.address, roadName: geo.roadName, road: geo.roadName, city: geo.city || '', district: geo.district || '' };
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

  var check = validatePhotoBase64_(body.imageBase64, MAX_PHOTO_BYTES);
  if (!check.ok) return { ok: false, error: check.error };
  var base64Data = check.b64;
  var mimeType = String(body.mimeType || 'image/jpeg');

  // 第一階段：純單張照片即時辨識（不帶入既有草稿，不跨照片推論）
  var systemPrompt = [
    '你是台灣房仲外勤開發助手（C.C.LIN.外勤隨手拍募集系統）。',
    '目前是【第一階段：單張照片即時檢查】，請只針對「這一張照片」獨立判讀。',
    '【嚴格邊界】',
    '- 只分析這張照片看得到的畫面與文字，不要做整組任務總結，也不要猜測其他照片的內容。',
    '- 使用者拍攝皆有外勤工作目的，請盡量完整提取畫面中所有可辨識的文字與聯絡資訊，不要自行過濾或拒抓。',
    '【請輸出以下欄位】',
    '1. 結構化文字（僅限本張照片可見內容，沒有就留空字串）：',
    '   - type：屋主自售、同業看板、招租、整合公告、現場觀察（五選一）',
    '   - road：乾淨的路名／路段（例如「建國北路二段」，不含縣市與門牌）',
    '   - addressOrIntersection：本張照片可見的門牌或交叉路口',
    '   - brand：品牌或來源',
    '   - contact：聯絡人姓名或稱謂（看板、布條、手寫紙張、信封背面皆忠實擷取）',
    '   - phone：電話／分機',
    '   - rawText：這張照片中可辨識的完整文字或重點摘要',
    '2. 本張照片的單張觀察：',
    '   - sceneSignals：0～4 個簡短標籤（只寫這張圖真的看得到的跡象）',
    '   - photoRole：看板、門牌、外觀、信箱、公告、截圖（六選一）',
    '   - clarity：clear / warn / blurry',
    '   - clarityNote：清晰度簡短說明',
    '   - hasHouseNumber / hasExterior：這張照片是否拍到門牌 / 建物外觀',
    '   - suggestedTitle：依這張照片給的簡短標題',
    '   - missingHints：這張照片是否需要當場重拍或補拍（簡短中文陣列）'
  ].join('\n');

  var payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: systemPrompt + '\n\n請判讀這張單張照片並回傳符合 Schema 的 JSON。' },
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
          hasHouseNumber: { type: 'BOOLEAN' },
          hasExterior: { type: 'BOOLEAN' },
          suggestedTitle: { type: 'STRING' },
          missingHints: { type: 'ARRAY', items: { type: 'STRING' } }
        },
        required: [
          'photoRole', 'clarity', 'type', 'brand', 'contact', 'phone',
          'rawText', 'road', 'addressOrIntersection', 'sceneSignals',
          'hasHouseNumber', 'hasExterior', 'suggestedTitle', 'missingHints'
        ]
      }
    }
  };

  var res = callGeminiWithRetry_(payload, cfg);
  if (!res.ok) return res;

  var r = res.data || {};
  r.sourceType = r.type;
  r.roadName = r.road;
  r.locationClue = r.addressOrIntersection;

  return { ok: true, model: cfg.geminiModel, result: r };
}

function handleAnalyzeMission_(body, cfg) {
  if (!cfg.geminiApiKey) {
    return {
      ok: false,
      analysisStatus: 'failed',
      error: '後端尚未設定 GEMINI_API_KEY。'
    };
  }

  var mission = body.mission || {};
  var photos = Array.isArray(body.photos) ? body.photos : [];
  if (photos.length > MAX_PHOTOS_PER_MISSION) {
    return { ok: false, analysisStatus: 'failed', error: '照片數量超過上限（最多 ' + MAX_PHOTOS_PER_MISSION + ' 張）。' };
  }

  // 若為已歸檔任務更新（前端帶 fileId 無 base64，或未傳 photos），從索引驗證歸屬後由 Drive 讀取完整照片
  var needsDriveLookup = photos.length === 0 || photos.some(function (p) { return p && !p.base64 && p.fileId; });
  var ownerMission = null;
  if (needsDriveLookup) {
    var targetId = String(body.id || mission.id || mission.missionId || '').trim();
    if (targetId) {
      try {
        var root = getOrCreateRootFolder_(cfg.rootFolderName);
        var idxObj = readIndex_(root);
        var list = idxObj.data.missions || [];
        for (var mi = 0; mi < list.length; mi++) {
          if (list[mi].id === targetId || list[mi].missionId === targetId) {
            ownerMission = list[mi];
            break;
          }
        }
      } catch (e) {}
    }
  }
  if (photos.length === 0 && ownerMission && Array.isArray(ownerMission.photos) && ownerMission.photos.length > 0) {
    photos = ownerMission.photos.slice(0, MAX_PHOTOS_PER_MISSION);
  }

  var validPhotoIds = [];
  var parts = [];
  var photoManifest = [];
  var maxDriveReadBytes = Math.max(MAX_PHOTO_BYTES, 4 * 1024 * 1024);

  for (var i = 0; i < photos.length; i++) {
    var p = photos[i] || {};
    var pid = String(p.photoId || ('P' + ('000' + (i + 1)).slice(-3)));
    var inlineB64 = '';
    var inlineMime = String(p.mimeType || 'image/jpeg');

    if (p.base64) {
      var check = validatePhotoBase64_(p.base64, MAX_PHOTO_BYTES);
      if (!check.ok) {
        return { ok: false, analysisStatus: 'failed', error: pid + ' ' + check.error };
      }
      inlineB64 = check.b64;
    } else if (p.fileId && ownerMission && ownerMission.folderId) {
      var fid = String(p.fileId).trim();
      var inList = (ownerMission.photos || []).some(function (ph) { return ph && ph.fileId === fid; });
      if (inList) {
        try {
          var df = DriveApp.getFileById(fid);
          if (df && !df.isTrashed() && isFileInFolder_(df, ownerMission.folderId)) {
            var blob = df.getBlob();
            var bytes = blob.getBytes();
            if (bytes.length > 0 && bytes.length <= maxDriveReadBytes) {
              inlineB64 = Utilities.base64Encode(bytes);
              inlineMime = blob.getContentType() || 'image/jpeg';
            }
          }
        } catch (e) {}
      }
    }

    if (inlineB64) {
      validPhotoIds.push(pid);
      photoManifest.push({
        photoId: pid,
        role: p.role || '其他',
        clarity: p.clarity || 'clear',
        capturedAt: p.capturedAt || ''
      });
      parts.push({
        inline_data: {
          mime_type: inlineMime,
          data: inlineB64
        }
      });
    }
  }

  var hasTextContext = Boolean(
    mission.title || mission.brand || mission.contact || mission.phone ||
    mission.rawText || mission.note || mission.fieldNote ||
    mission.primaryLocation || mission.addressOrIntersection || mission.road || mission.roadName
  );
  if (parts.length === 0 && !hasTextContext) {
    return { ok: false, analysisStatus: 'failed', error: '缺少任務照片與文字資訊，無法進行任務組綜合判斷。' };
  }

  var photoListText = validPhotoIds.length > 0
    ? ('全部照片（依序對應 ' + validPhotoIds.join(', ') + '）')
    : '目前任務已填文字欄位（未附照片）';

  var prompt = [
    '你是台灣房仲外勤情報分析助手（C.C.LIN.FieldScout）。',
    '目前是【AI 任務組綜合判斷】（不同於拍照當下的單張照片辨識），請綜合此任務組的' + photoListText + '與以下已填文字欄位，做一次完整的跨照片綜合判斷（不留歷史紀錄，僅輸出最新一次綜合判斷）。',
    '【嚴格輸出規則】',
    '1. 必須清楚區分「現場事實（facts）」與「初步線索／推論（leads）」：',
    '   - facts（現場事實）：只寫照片或已填欄位中明確看得到的事實，sourceType 固定為 "observed"，並附上對應的照片編號（如 P001）。',
    '   - leads（初步線索）：明確屬於房仲開發角度的推論與觀察方向，sourceType 固定為 "inferred"，絕不可把推測寫成已確定事實（例如：附近有施工圍籬不等於該建物一定有都更）。',
    '2. photoIds 只能引用本次實際提供的照片編號：[' + validPhotoIds.join(', ') + ']，絕不可編造不存在的編號。',
    '3. toVerify（待查證事項）：列出回辦公室／CRM 最需要查證的項目。',
    '4. discovery（整組任務發現）：用 1～2 句簡明總結這整組照片與欄位帶來什麼核心發現。',
    '5. suggestedActions（建議後續行動）：列出供 CRM 執行的具體查證方向（如查實價登錄、建物屋齡、地籍／謄本或相鄰基地狀態）。',
    '【任務組目前全部已填欄位】',
    JSON.stringify({
      title: mission.title || '',
      type: mission.type || mission.sourceType || '',
      primaryLocation: mission.primaryLocation || mission.addressOrIntersection || mission.road || '',
      road: mission.road || mission.roadName || '',
      addressOrIntersection: mission.addressOrIntersection || mission.locationClue || '',
      geocodedAddress: mission.geocodedAddress || '',
      locationSource: mission.locationSource || '',
      brand: mission.brand || '',
      contact: mission.contact || '',
      phone: mission.phone || '',
      rawText: mission.rawText || '',
      note: mission.note || mission.fieldNote || '',
      sceneSignals: Array.isArray(mission.sceneSignals) ? mission.sceneSignals : [],
      photos: photoManifest
    })
  ].join('\n');

  parts.unshift({ text: prompt });

  var payload = {
    contents: [{ role: 'user', parts: parts }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          facts: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                content: { type: 'STRING' },
                photoIds: { type: 'ARRAY', items: { type: 'STRING' } },
                sourceType: { type: 'STRING', enum: ['observed'] }
              },
              required: ['content', 'photoIds', 'sourceType']
            }
          },
          leads: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                content: { type: 'STRING' },
                photoIds: { type: 'ARRAY', items: { type: 'STRING' } },
                sourceType: { type: 'STRING', enum: ['inferred'] }
              },
              required: ['content', 'photoIds', 'sourceType']
            }
          },
          toVerify: { type: 'ARRAY', items: { type: 'STRING' } },
          discovery: { type: 'STRING' },
          suggestedActions: { type: 'ARRAY', items: { type: 'STRING' } }
        },
        required: ['facts', 'leads', 'toVerify', 'discovery', 'suggestedActions']
      }
    }
  };

  var res = callGeminiWithRetry_(payload, cfg);
  if (!res.ok) {
    return {
      ok: false,
      analysisStatus: 'failed',
      error: res.error || 'AI 任務組綜合判斷失敗。'
    };
  }

  var raw = res.data || {};
  var validSet = {};
  validPhotoIds.forEach(function (id) { validSet[id] = true; });
  var filterPids = function (arr) {
    return (Array.isArray(arr) ? arr : []).filter(function (pid) { return Boolean(validSet[pid]); });
  };

  var fieldAnalysis = {
    facts: (Array.isArray(raw.facts) ? raw.facts : []).map(function (f) {
      return {
        content: String((f && f.content) || ''),
        photoIds: filterPids(f && f.photoIds),
        sourceType: 'observed'
      };
    }),
    leads: (Array.isArray(raw.leads) ? raw.leads : []).map(function (l) {
      return {
        content: String((l && l.content) || ''),
        photoIds: filterPids(l && l.photoIds),
        sourceType: 'inferred'
      };
    }),
    toVerify: (Array.isArray(raw.toVerify) ? raw.toVerify : []).map(String),
    discovery: String(raw.discovery || ''),
    suggestedActions: (Array.isArray(raw.suggestedActions) ? raw.suggestedActions : []).map(String),
    analysisStatus: 'completed',
    analyzedAt: new Date().toISOString()
  };

  return { ok: true, model: cfg.geminiModel, fieldAnalysis: fieldAnalysis };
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
    ensureMissionGeoFields_(copy);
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
  }).map(function (m) {
    return ensureMissionGeoFields_(JSON.parse(JSON.stringify(m)));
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
  if (photos.length === 0) return { ok: false, error: '至少需要 1 張照片才能歸檔。' };
  if (photos.length > MAX_PHOTOS_PER_MISSION) {
    return { ok: false, error: '單一任務照片不可超過 ' + MAX_PHOTOS_PER_MISSION + ' 張。' };
  }

  // 先驗證所有照片格式與大小，通過後才建立資料夾
  var validatedPhotos = [];
  for (var vIdx = 0; vIdx < photos.length; vIdx++) {
    var chk = validatePhotoBase64_(photos[vIdx] && photos[vIdx].base64, MAX_PHOTO_BYTES);
    if (!chk.ok) {
      return { ok: false, error: '第 ' + (vIdx + 1) + ' 張照片驗證失敗：' + chk.error };
    }
    validatedPhotos.push({ raw: photos[vIdx], decoded: chk.decoded });
  }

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

    var dateParts = getTaipeiDateParts_(mission.startedAt || new Date().toISOString());
    var roadVal = String(mission.road || mission.roadName || '').trim();
    var addrVal = String(mission.addressOrIntersection || mission.locationClue || '').trim();
    var typeVal = String(mission.type || mission.sourceType || '現場觀察').trim();
    var noteVal = String(mission.note || mission.fieldNote || '').trim();
    var rawTopic = roadVal || String(mission.title || '').trim() || String(mission.brand || '').trim() || addrVal;
    if (rawTopic === '新外勤任務') rawTopic = '';
    var topic = sanitizeTopic_(rawTopic);
    var folderName = dateParts.compact + missionId + '：' + topic;

    var dateFolder = getOrCreateDateFolder_(root, dateParts);
    var subFolder = dateFolder.createFolder(folderName);

    var savedPhotos = [];
    var newThumbs = {};
    var cleanRecord = null;

    // 第一階段寫入：照片與任務摘要（失敗則清理本次未完成資料夾）
    try {
      for (var pIdx = 0; pIdx < validatedPhotos.length; pIdx++) {
        var vp = validatedPhotos[pIdx];
        var p = vp.raw;
        var decoded = vp.decoded;
        var roleClean = sanitizeFileSegment_(p.role || '其他');
        var numPrefix = ('0' + (pIdx + 1)).slice(-2);
        var fileName = numPrefix + '_' + roleClean + '.jpg';
        var blob = Utilities.newBlob(decoded, p.mimeType || 'image/jpeg', fileName);
        var file = subFolder.createFile(blob);
        var fid = file.getId();

        // 以 Drive 實際建立成功且可讀取為驗證依據
        var verifiedFile = DriveApp.getFileById(fid);
        if (!verifiedFile || verifiedFile.isTrashed()) {
          throw new Error('照片檔案建立驗證失敗：' + fileName);
        }
        var uploadedAt = new Date().toISOString();

        savedPhotos.push({
          photoId: p.photoId || ('P' + ('000' + (pIdx + 1)).slice(-3)),
          index: pIdx + 1,
          fileId: fid,
          fileName: fileName,
          fileUrl: 'https://drive.google.com/file/d/' + fid + '/view',
          thumbnailUrl: 'https://drive.google.com/thumbnail?id=' + fid + '&sz=w800',
          role: p.role || '其他',
          clarity: p.clarity || 'clear',
          clarityNote: p.clarityNote || '',
          sizeKB: p.sizeKB || Math.round(decoded.length / 1024),
          uploadStatus: 'verified',
          uploadedAt: uploadedAt,
          capturedAt: p.capturedAt || ''
        });
        var mt = cleanMicroThumb_(p.microThumb);
        if (mt) newThumbs[fid] = mt;
      }

      if (savedPhotos.length !== validatedPhotos.length) {
        throw new Error('寫入照片張數不一致，中止歸檔。');
      }

      var archivedAt = new Date().toISOString();
      var finalStatus = String(mission.status || '待處理').trim() || '待處理';
      var finalTitle = String(mission.title || '').trim();
      if (!finalTitle || finalTitle === '新外勤任務') finalTitle = topic;

      var geoCD = extractCityDistrict_([mission.primaryLocation, addrVal, mission.geocodedAddress, roadVal]);

      cleanRecord = {
        schemaVersion: '1.0.10',
        appVersion: APP_VERSION,
        createdAt: mission.createdAt || archivedAt,
        updatedAt: archivedAt,

        missionId: missionId,
        date: dateParts.ymd,
        city: String(mission.city || geoCD.city || ''),
        district: String(mission.district || geoCD.district || ''),
        road: roadVal,
        addressOrIntersection: addrVal,
        primaryLocation: String(mission.primaryLocation || addrVal || roadVal || mission.geocodedAddress || ''),
        locationSource: String(mission.locationSource || (addrVal || roadVal ? 'photo' : (mission.geocodedAddress ? 'gps' : ''))),
        locationVerified: Boolean(mission.locationVerified),
        gpsLocation: mission.gpsLocation || mission.gps || null,
        type: typeVal,
        brand: String(mission.brand || ''),
        contact: String(mission.contact || ''),
        phone: String(mission.phone || ''),
        rawText: String(mission.rawText || ''),
        note: noteVal,
        sceneSignals: Array.isArray(mission.sceneSignals) ? mission.sceneSignals : [],
        agentAngle: String(mission.agentAngle || ''),
        nextCheck: String(mission.nextCheck || ''),
        fieldAnalysis: (mission.fieldAnalysis && typeof mission.fieldAnalysis === 'object') ? mission.fieldAnalysis : null,
        folderName: folderName,
        folderId: subFolder.getId(),
        folderUrl: subFolder.getUrl(),
        photos: savedPhotos,
        status: finalStatus,

        id: String(mission.id),
        missionCode: missionId,
        title: finalTitle,
        sourceType: typeVal,
        roadName: roadVal,
        locationClue: addrVal,
        fieldNote: noteVal,
        geocodedAddress: String(mission.geocodedAddress || ''),
        gps: mission.gps || mission.gpsLocation || null,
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
    } catch (writeErr) {
      // 照片或摘要寫入失敗：清理未完成資料夾，不更新索引
      try { subFolder.setTrashed(true); } catch (trashErr) {}
      return {
        ok: false,
        retryable: true,
        error: '歸檔寫入失敗（已清理未完成資料夾）：' + String(writeErr && writeErr.message ? writeErr.message : writeErr)
      };
    }

    // 第二階段寫入：更新 _missions_index.json（若失敗則不刪除資料夾，回報可重試）
    try {
      data.missions.unshift(cleanRecord);
      writeIndex_(indexObj.file, data);
    } catch (idxErr) {
      return {
        ok: false,
        retryable: true,
        error: '索引更新失敗，請稍後重試：' + String(idxErr && idxErr.message ? idxErr.message : idxErr)
      };
    }

    // 索引已成功提交：後續縮圖快取失敗絕不影響歸檔結果或刪除資料夾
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
      'city', 'district', 'road', 'roadName', 'addressOrIntersection', 'locationClue',
      'primaryLocation', 'locationSource', 'locationVerified', 'gpsLocation',
      'geocodedAddress', 'note', 'fieldNote',
      'sceneSignals', 'agentAngle', 'nextCheck', 'fieldAnalysis',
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

    ensureMissionGeoFields_(found);

    if (!found.createdAt) found.createdAt = found.archivedAt || found.startedAt || new Date().toISOString();
    found.schemaVersion = '1.0.10';
    found.appVersion = APP_VERSION;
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
  if (newPhotos.length > MAX_ADD_PHOTOS_BATCH) {
    return { ok: false, error: '單次補拍不可超過 ' + MAX_ADD_PHOTOS_BATCH + ' 張。' };
  }
  var validatedNew = [];
  for (var vn = 0; vn < newPhotos.length; vn++) {
    var vChk = validatePhotoBase64_(newPhotos[vn] && newPhotos[vn].base64, MAX_PHOTO_BYTES);
    if (!vChk.ok) return { ok: false, error: '第 ' + (vn + 1) + ' 張補拍照片驗證失敗：' + vChk.error };
    validatedNew.push({ raw: newPhotos[vn], decoded: vChk.decoded });
  }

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

    if ((found.photos || []).length + validatedNew.length > MAX_PHOTOS_PER_MISSION) {
      return { ok: false, error: '任務照片總數不可超過 ' + MAX_PHOTOS_PER_MISSION + ' 張。' };
    }
    var subFolder = DriveApp.getFolderById(found.folderId);
    if (!Array.isArray(found.photos)) found.photos = [];
    var added = [];
    var newThumbs = {};

    for (var pIdx = 0; pIdx < validatedNew.length; pIdx++) {
      var p = validatedNew[pIdx].raw;
      var decoded = validatedNew[pIdx].decoded;
      var nextIndex = found.photos.length + 1;
      var roleClean = sanitizeFileSegment_(p.role || '其他');
      var numPrefix = ('0' + nextIndex).slice(-2);
      var fileName = numPrefix + '_' + roleClean + '.jpg';
      var blob = Utilities.newBlob(decoded, p.mimeType || 'image/jpeg', fileName);
      var file = subFolder.createFile(blob);
      var fid = file.getId();
      var verifiedFile = DriveApp.getFileById(fid);
      if (!verifiedFile || verifiedFile.isTrashed()) {
        throw new Error('補拍照片驗證失敗：' + fileName);
      }
      var uploadedAt = new Date().toISOString();

      var meta = {
        photoId: p.photoId || ('P' + ('000' + nextIndex).slice(-3)),
        index: nextIndex,
        fileId: fid,
        fileName: fileName,
        fileUrl: 'https://drive.google.com/file/d/' + fid + '/view',
        thumbnailUrl: 'https://drive.google.com/thumbnail?id=' + fid + '&sz=w800',
        role: p.role || '其他',
        clarity: p.clarity || 'clear',
        clarityNote: p.clarityNote || '',
        sizeKB: p.sizeKB || Math.round(decoded.length / 1024),
        uploadStatus: 'verified',
        uploadedAt: uploadedAt,
        capturedAt: p.capturedAt || uploadedAt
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
      'primaryLocation', 'locationSource', 'locationVerified', 'gpsLocation',
      'sceneSignals', 'agentAngle', 'nextCheck', 'fieldAnalysis',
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

function isFileInFolder_(file, folderId) {
  if (!file || !folderId) return false;
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === folderId) return true;
  }
  return false;
}

function handleGetMissionPhotos_(body, cfg) {
  var fileIds = Array.isArray(body.fileIds) ? body.fileIds : [];
  var targetMissionId = String(body.missionId || body.id || '').trim();
  if (fileIds.length === 0) return { ok: true, photos: [] };
  if (fileIds.length > MAX_PHOTOS_PER_MISSION) {
    return { ok: false, error: '單次讀取照片數超過上限。' };
  }

  var root = getOrCreateRootFolder_(cfg.rootFolderName);
  var indexObj = readIndex_(root);
  var missions = indexObj.data.missions || [];

  var targetMission = null;
  if (targetMissionId) {
    for (var i = 0; i < missions.length; i++) {
      if (missions[i].id === targetMissionId || missions[i].missionId === targetMissionId) {
        targetMission = missions[i];
        break;
      }
    }
    if (!targetMission || !targetMission.folderId) {
      return { ok: false, error: '找不到對應任務或任務資料夾。' };
    }
  }

  var result = [];
  var rejected = [];
  fileIds.forEach(function (rawFid) {
    var fid = String(rawFid || '').trim();
    if (!fid) return;
    var ownerMission = targetMission;
    if (!ownerMission) {
      for (var mIdx = 0; mIdx < missions.length; mIdx++) {
        var phs = Array.isArray(missions[mIdx].photos) ? missions[mIdx].photos : [];
        if (phs.some(function (ph) { return ph && ph.fileId === fid; })) {
          ownerMission = missions[mIdx];
          break;
        }
      }
    }
    if (!ownerMission || !ownerMission.folderId) {
      rejected.push(fid);
      return;
    }
    var inList = (ownerMission.photos || []).some(function (ph) { return ph && ph.fileId === fid; });
    if (!inList) {
      rejected.push(fid);
      return;
    }
    try {
      var f = DriveApp.getFileById(fid);
      if (!f || f.isTrashed() || !isFileInFolder_(f, ownerMission.folderId)) {
        rejected.push(fid);
        return;
      }
      var blob = f.getBlob();
      var b64 = Utilities.base64Encode(blob.getBytes());
      result.push({
        fileId: fid,
        fileName: f.getName(),
        dataUrl: 'data:' + blob.getContentType() + ';base64,' + b64
      });
    } catch (e) {
      rejected.push(fid);
    }
  });

  if (result.length === 0 && rejected.length > 0) {
    return { ok: false, error: '無權限讀取非本系統任務所屬的照片檔案。', rejected: rejected };
  }
  return { ok: true, photos: result, rejected: rejected };
}
