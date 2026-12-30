// =========================================================================
// C.C.LIN 外勤隨手拍 (cclin-field-scout) v1.0.0-beta — Google Apps Script 後端 API (Code.gs)
// 1. 指令碼屬性（專案設定 → 指令碼屬性）：新增 GEMINI_API_KEY（金鑰絕不寫死在程式碼！）
// 2. 初次部署：部署 → 新增部署作業 → 網頁應用程式 → 執行身分：我 ｜ 誰可以存取：所有人
// 3. 日後升級：覆蓋貼上 → Ctrl+S → 部署 → 管理部署作業 → 編輯 → 版本選「建立新版本」→ 部署（網址不變）
// =========================================================================

var SECRET_TOKEN = '__AUTO_INJECTED_TOKEN__';
var ROOT_FOLDER_NAME = 'C.C.LIN_外勤隨手拍';
var INDEX_FILE_NAME = '_missions_index.json';
var GEMINI_MODEL = 'gemini-2.5-flash';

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
    version: '1.0.0-beta',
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
      case 'archiveMission':
        return jsonOut_(handleArchiveMission_(body, cfg));
      case 'updateMission':
        return jsonOut_(handleUpdateMission_(body, cfg));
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
  return getOrCreateFolder_(null, folderName);
}

function getOrCreateIndexFile_(rootFolder) {
  var existing = findFile_(rootFolder, INDEX_FILE_NAME);
  if (existing) return existing;
  var initial = {
    schemaVersion: '1.0.0-beta',
    updatedAt: new Date().toISOString(),
    nextSeq: 1,
    missions: []
  };
  return rootFolder.createFile(INDEX_FILE_NAME, JSON.stringify(initial, null, 2), MimeType.PLAIN_TEXT);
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
      schemaVersion: '1.0.0-beta',
      updatedAt: new Date().toISOString(),
      nextSeq: 1,
      missions: []
    };
    return { file: file, data: fallback };
  }
}

function writeIndex_(file, data) {
  data.updatedAt = new Date().toISOString();
  file.setContent(JSON.stringify(data, null, 2));
}

function sanitizeFileSegment_(str) {
  var s = String(str || '').trim();
  s = s.replace(/[\\/:*?"<>|#%\s]+/g, '');
  if (s.length > 18) s = s.substring(0, 18);
  return s || '外勤物件';
}

function formatDateYMD_(isoOrDate) {
  var d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (isNaN(d.getTime())) d = new Date();
  return Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd');
}

function formatDateTimeTW_(isoOrDate) {
  if (!isoOrDate) return '未記錄';
  var d = new Date(isoOrDate);
  if (isNaN(d.getTime())) return String(isoOrDate);
  return Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss');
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
  var lines = [];
  lines.push('========================================');
  lines.push('C.C.LIN 外勤隨手拍｜任務摘要');
  lines.push('========================================');
  lines.push('任務編號：' + (mission.missionCode || mission.id || ''));
  lines.push('自動標題：' + (mission.title || '未命名任務'));
  lines.push('目前狀態：' + (mission.status || 'verifying'));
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
  lines.push('手填門牌／路口：' + (mission.locationClue || '未填寫'));
  lines.push('乾淨路名（查行情用）：' + (mission.roadName || '未辨識'));
  lines.push('----------------------------------------');
  lines.push('【辨識與合併欄位】');
  lines.push('來源類型：' + (mission.sourceType || '未分類'));
  lines.push('品牌／公司：' + (mission.brand || '無'));
  lines.push('聯絡人：' + (mission.contact || '無'));
  lines.push('電話：' + (mission.phone || '無'));
  lines.push('看板原文：');
  lines.push(mission.rawText || '（無）');
  lines.push('');
  lines.push('現場備註：');
  lines.push(mission.fieldNote || '（無）');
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
  lines.push('【3 燈號防呆與未補項目】');
  var checks = mission.checks || {};
  lines.push('清晰資訊（電話／品牌／原文）：' + (checks.clarityOk ? '已確認' : '待補強'));
  lines.push('明確地點（門牌或路口）：' + (checks.locationOk ? '已確認' : '待補強'));
  lines.push('現場脈絡（外觀或備註）：' + (checks.contextOk ? '已確認' : '待補強'));
  var missing = Array.isArray(mission.missingItems) ? mission.missingItems : [];
  lines.push('尚缺項目：' + (missing.length > 0 ? missing.join('、') : '無（已補齊）'));
  lines.push('----------------------------------------');
  lines.push('【CRM 串接預留欄位】');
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
    version: '1.0.0-beta',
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
    return { ok: true, address: geo.address, roadName: geo.roadName };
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
    '你是台灣房仲外勤開發助手（C.C.LIN 外勤隨手拍）。請判讀使用者拍下的照片，並將結果與「既有任務欄位」合併更新。',
    '規則：',
    '1. 若既有欄位已有明確資訊，除非新照片提供更完整、更清晰或更正的內容，否則保留既有值，不要清空。',
    '2. 電話請保留台灣常見格式（如 0912-345-678 或 02-1234-5678）。',
    '3. roadName 請盡量只拆出乾淨的路名／路段（例如「中正路二段」、「文心路三段」），不要包含縣市、門牌號碼或巷弄號，方便後續查行情。',
    '4. photoRole 只能從以下六選一：看板、門牌、外觀、信箱、公告、截圖。',
    '5. sourceType 只能從以下五選一：屋主自售、同業看板、店家招租、公告、其他。',
    '6. clarity 判斷照片是否足夠清晰讀出關鍵資訊：clear（清晰可讀）、warn（部分反光／太遠／略模糊但勉強可讀）、blurry（嚴重手震／反光／模糊無法辨識關鍵電話或文字）。',
    '7. missingHints 請用簡短中文提醒外勤人員現場還要補拍或補充什麼（例如：「拉近重拍電話特寫」、「補拍門牌或輸入路口」、「補拍物件外觀」）。'
  ].join('\n');

  var userContext = '【既有任務欄位（請合併更新，不要遺失有效資訊）】\n' + JSON.stringify({
    sourceType: existing.sourceType || '',
    brand: existing.brand || '',
    contact: existing.contact || '',
    phone: existing.phone || '',
    rawText: existing.rawText || '',
    locationClue: existing.locationClue || '',
    roadName: existing.roadName || '',
    geocodedAddress: existing.geocodedAddress || '',
    fieldNote: existing.fieldNote || '',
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
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          photoRole: { type: 'STRING', enum: ['看板', '門牌', '外觀', '信箱', '公告', '截圖'] },
          clarity: { type: 'STRING', enum: ['clear', 'warn', 'blurry'] },
          clarityNote: { type: 'STRING' },
          sourceType: { type: 'STRING', enum: ['屋主自售', '同業看板', '店家招租', '公告', '其他'] },
          brand: { type: 'STRING' },
          contact: { type: 'STRING' },
          phone: { type: 'STRING' },
          rawText: { type: 'STRING' },
          locationClue: { type: 'STRING' },
          roadName: { type: 'STRING' },
          hasHouseNumber: { type: 'BOOLEAN' },
          hasExterior: { type: 'BOOLEAN' },
          suggestedTitle: { type: 'STRING' },
          missingHints: { type: 'ARRAY', items: { type: 'STRING' } }
        },
        required: [
          'photoRole', 'clarity', 'sourceType', 'brand', 'contact', 'phone',
          'rawText', 'locationClue', 'roadName', 'hasHouseNumber', 'hasExterior',
          'suggestedTitle', 'missingHints'
        ]
      }
    }
  };

  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(cfg.geminiModel) +
    ':generateContent?key=' +
    encodeURIComponent(cfg.geminiApiKey);

  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = resp.getResponseCode();
  var respText = resp.getContentText();
  if (code < 200 || code >= 300) {
    return {
      ok: false,
      error: 'Gemini API 錯誤 (' + code + ')：' + respText.substring(0, 300)
    };
  }

  var parsed = JSON.parse(respText);
  var candidateText = '';
  if (parsed.candidates && parsed.candidates[0] && parsed.candidates[0].content && parsed.candidates[0].content.parts) {
    candidateText = parsed.candidates[0].content.parts[0].text || '';
  }
  if (!candidateText) return { ok: false, error: 'Gemini 未回傳有效辨識結果。' };

  return { ok: true, model: cfg.geminiModel, result: JSON.parse(candidateText) };
}

function handleListMissions_(cfg) {
  var root = getOrCreateRootFolder_(cfg.rootFolderName);
  var indexObj = readIndex_(root);
  var missions = indexObj.data.missions.slice().sort(function (a, b) {
    return String(b.startedAt || b.archivedAt || '').localeCompare(String(a.startedAt || a.archivedAt || ''));
  });
  return {
    ok: true,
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
    var seqStr = ('000' + seq).slice(-3);
    var missionCode = 'M' + seqStr;
    var datePart = formatDateYMD_(mission.startedAt || new Date().toISOString());
    var titlePart = sanitizeFileSegment_(mission.roadName || mission.title || mission.brand || '外勤物件');
    var folderName = datePart + '_' + titlePart + '_' + missionCode;

    var subFolder = root.createFolder(folderName);

    // 儲存每張壓縮照片，嚴禁將 Base64 寫入 _missions_index.json
    var savedPhotos = [];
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
    }

    var archivedAt = new Date().toISOString();
    var cleanRecord = {
      id: String(mission.id),
      missionCode: missionCode,
      folderName: folderName,
      folderId: subFolder.getId(),
      folderUrl: subFolder.getUrl(),
      title: String(mission.title || mission.roadName || mission.locationClue || '未命名任務'),
      sourceType: String(mission.sourceType || '其他'),
      brand: String(mission.brand || ''),
      contact: String(mission.contact || ''),
      phone: String(mission.phone || ''),
      rawText: String(mission.rawText || ''),
      locationClue: String(mission.locationClue || ''),
      roadName: String(mission.roadName || ''),
      geocodedAddress: String(mission.geocodedAddress || ''),
      fieldNote: String(mission.fieldNote || ''),
      gps: mission.gps || null,
      startedAt: mission.startedAt || archivedAt,
      endedAt: mission.endedAt || archivedAt,
      archivedAt: archivedAt,
      status: String(mission.status || 'verifying'),
      checks: mission.checks || { clarityOk: false, locationOk: false, contextOk: false },
      missingItems: Array.isArray(mission.missingItems) ? mission.missingItems : [],
      photoCount: savedPhotos.length,
      photos: savedPhotos,
      // 預留未來 my-crm / cclin-market-engine 第二階段串接欄位
      crmImportedAt: String(mission.crmImportedAt || ''),
      crmRefId: String(mission.crmRefId || '')
    };

    var summaryFile = subFolder.createFile('任務摘要.txt', buildSummaryText_(cleanRecord), MimeType.PLAIN_TEXT);
    cleanRecord.summaryFileId = summaryFile.getId();
    cleanRecord.summaryFileUrl = summaryFile.getUrl();

    data.missions.unshift(cleanRecord);
    writeIndex_(indexObj.file, data);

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
      if (data.missions[i].id === id) { found = data.missions[i]; break; }
    }
    if (!found) return { ok: false, error: '找不到任務：' + id };

    var allowed = [
      'title', 'sourceType', 'brand', 'contact', 'phone', 'rawText',
      'locationClue', 'roadName', 'geocodedAddress', 'fieldNote',
      'gps', 'status', 'checks', 'missingItems', 'crmImportedAt', 'crmRefId'
    ];
    allowed.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        found[key] = updates[key];
      }
    });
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

    data.missions = data.missions.filter(function (m) {
      if (m.id === id) {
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
