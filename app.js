/* =========================================================
   cclin-field-scout (C.C.LIN.外勤隨手拍募集系統) v1.0.10
   純前端 PWA 核心邏輯（秒開秒退・雙軌縮圖・預載分頁 7+3・簡易密碼鎖）
   ========================================================= */

(() => {
  'use strict';

  const SETTINGS_KEY = 'cclin_fs_settings_v1';
  const RECENT10_KEY = 'cclin_fs_recent10_v1';
  const RECENT_LIMIT = 10;
  const PAGE_SIZE = 7;               // 每頁顯示 7 筆
  const LOOKAHEAD = 3;               // 預載下一頁前 3 筆
  const FETCH_CHUNK = 7;             // 往後翻頁時每次向雲端補 7 筆
  // 簡易操作鎖（僅防誤開；真正保護雲端資料仍靠 GAS SECRET_TOKEN）。空字串＝停用
  const SCOUT_GATE_SHA256 = 'a10e2e90726d2a32bec26c70e04dabc5c91c3d6cbe34430aea1580c2b0100906';
  const GATE_TRUSTED_KEY = 'cclin_scout_device_trusted';
  const GATE_SESSION_KEY = 'cclin_scout_session_unlocked';
  const DB_NAME = 'cclin_field_scout_db';
  const DB_VERSION = 1;
  const MAX_EDGE = 1024;
  const JPEG_QUALITY = 0.74;
  const MICRO_THUMB_EDGE = 120;      // 極小輪廓縮圖：100～140px
  const MICRO_THUMB_QUALITY = 0.42;  // 目標單張約 2～5 KB

  const STATUS_LABELS = {
    '待處理': '待處理',
    pending_photo: '待補拍',
    verifying: '待查證',
    ready_to_pitch: '可開發',
    imported_to_crm: '已轉CRM',
    ignored: '略過'
  };

  /* ==================== State ==================== */
  const state = {
    settings: {
      gasUrl: '',
      token: ''
    },
    missions: [],         // Full loaded missions (Cloud Drive index or cache)
    loadError: '',        // Last sync error or timeout message
    isLoadingList: false, // True while actively loading missions
    isSyncingBg: false,   // True while background-syncing with existing cache
    visibleLimit: RECENT_LIMIT,
    page: 0,              // 目前頁碼（0 起算，每頁 7 筆）
    total: 0,             // 雲端總筆數（來自 listMissionsPage）
    isFetchingMore: false,
    fullRequested: false, // 搜尋時是否已拉過完整索引
    detailDirty: false,   // True only when user modified active detail view
    draft: null,          // Active in-progress mission (stored locally in IndexedDB)
    queue: [],            // Pending upload missions for weak-network retry
    activeMission: null,  // Currently viewed mission in detail page
    isDraftMode: false,   // True when detail page is editing active draft
    filterStatus: 'all',
    searchQuery: '',
    db: null
  };

  /* ==================== DOM Helper ==================== */
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTimeShort(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatTimeCompact(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function genId() {
    return 'ms_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  /* ==================== IndexedDB ==================== */
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv');
        }
        if (!db.objectStoreNames.contains('thumbs')) {
          db.createObjectStore('thumbs');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function dbGet(store, key) {
    return new Promise((resolve) => {
      if (!state.db) return resolve(null);
      const tx = state.db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });
  }

  function dbSet(store, key, val) {
    return new Promise((resolve) => {
      if (!state.db) return resolve(false);
      const tx = state.db.transaction(store, 'readwrite');
      tx.objectStore(store).put(val, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  function dbDel(store, key) {
    return new Promise((resolve) => {
      if (!state.db) return resolve(false);
      const tx = state.db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  /* ==================== Settings ==================== */
  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state.settings = {
          gasUrl: String(parsed.gasUrl || '').trim(),
          token: String(parsed.token || '').trim()
        };
        // 自動清除舊版殘留的 demoMode 旗標，避免升級後卡死
        if (Object.prototype.hasOwnProperty.call(parsed, 'demoMode')) {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
        }
      }
    } catch (_) {
      // keep defaults
    }
    try {
      localStorage.removeItem('demoMode');
      localStorage.removeItem('cclin_fs_demo');
    } catch (_) {}
  }

  function saveSettings() {
    const clean = {
      gasUrl: String(state.settings.gasUrl || '').trim(),
      token: String(state.settings.token || '').trim()
    };
    state.settings = clean;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(clean));
    updateConnectionBadge();
  }

  /* ==================== Rolling Latest-10 localStorage Cache ==================== */
  function sortMissionsDesc(list) {
    return (Array.isArray(list) ? list.slice() : []).sort((a, b) => {
      const ta = String(a.startedAt || a.archivedAt || a.date || '');
      const tb = String(b.startedAt || b.archivedAt || b.date || '');
      if (tb !== ta) return tb.localeCompare(ta);
      return String(b.missionId || b.missionCode || b.id || '').localeCompare(String(a.missionId || a.missionCode || a.id || ''));
    });
  }

  function extractCityDistrict(candidates) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    let city = '';
    let district = '';
    const cityRe = /((?:[臺台][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[市縣])/;
    const distRe = /((?:[臺台][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[市縣])\s*([\u4e00-\u9fff]{1,4}[區鄉鎮市])/;
    const bareDistRe = /(?:^|[\s\d台灣臺灣])([\u4e00-\u9fff]{1,3}[區鄉鎮])/;
    for (const raw of list) {
      const s = String(raw || '').trim();
      if (!s) continue;
      if (!city) {
        const cm = s.match(cityRe);
        if (cm) city = cm[1].replace(/^臺/, '台');
      }
      if (!district) {
        const dm = s.match(distRe);
        if (dm) {
          if (!city) city = dm[1].replace(/^臺/, '台');
          district = dm[2];
        } else {
          const bm = s.match(bareDistRe);
          if (bm && bm[1] !== '社區' && !bm[1].endsWith('社區')) district = bm[1];
        }
      }
      if (city && district) break;
    }
    return { city, district };
  }

  function compactMissionForRecentCache(m) {
    const photos = Array.isArray(m.photos)
      ? m.photos.map((p, idx) => {
          const tiny = (p.microThumb && p.microThumb.length < 14000)
            ? p.microThumb
            : (p.thumbUrl && p.thumbUrl.length < 14000 ? p.thumbUrl : '');
          return {
            photoId: p.photoId || ('P' + String(idx + 1).padStart(3, '0')),
            index: p.index || (idx + 1),
            fileId: p.fileId || '',
            fileName: p.fileName || '',
            fileUrl: p.fileUrl || '',
            thumbnailUrl: p.thumbnailUrl || '',
            role: p.role || '看板',
            clarity: p.clarity || 'clear',
            clarityNote: p.clarityNote || '',
            sizeKB: p.sizeKB || 0,
            uploadStatus: p.uploadStatus || '',
            uploadedAt: p.uploadedAt || '',
            capturedAt: p.capturedAt || '',
            microThumb: tiny
          };
        })
      : [];
    const firstTiny = (m.microThumb && m.microThumb.length < 14000)
      ? m.microThumb
      : ((photos[0] && photos[0].microThumb) || '');
    const geoCD = extractCityDistrict([m.primaryLocation, m.addressOrIntersection, m.locationClue, m.geocodedAddress, m.road, m.roadName]);
    return {
      id: m.id,
      missionId: m.missionId || m.missionCode || '',
      missionCode: m.missionCode || m.missionId || '',
      date: m.date || '',
      title: m.title || '',
      type: m.type || m.sourceType || '',
      sourceType: m.sourceType || m.type || '',
      brand: m.brand || '',
      contact: m.contact || '',
      phone: m.phone || '',
      rawText: m.rawText || '',
      city: m.city || geoCD.city || '',
      district: m.district || geoCD.district || '',
      road: m.road || m.roadName || '',
      roadName: m.roadName || m.road || '',
      addressOrIntersection: m.addressOrIntersection || m.locationClue || '',
      locationClue: m.locationClue || m.addressOrIntersection || '',
      primaryLocation: m.primaryLocation || m.addressOrIntersection || m.locationClue || m.road || m.roadName || m.geocodedAddress || '',
      locationSource: m.locationSource || '',
      locationVerified: Boolean(m.locationVerified),
      gpsLocation: m.gpsLocation || m.gps || null,
      geocodedAddress: m.geocodedAddress || '',
      note: m.note || m.fieldNote || '',
      fieldNote: m.fieldNote || m.note || '',
      sceneSignals: Array.isArray(m.sceneSignals) ? m.sceneSignals : [],
      agentAngle: m.agentAngle || '',
      nextCheck: m.nextCheck || '',
      fieldAnalysis: (m.fieldAnalysis && typeof m.fieldAnalysis === 'object') ? m.fieldAnalysis : null,
      gps: m.gps || m.gpsLocation || null,
      startedAt: m.startedAt || '',
      endedAt: m.endedAt || '',
      archivedAt: m.archivedAt || '',
      status: m.status || '待處理',
      checks: m.checks || { clarityOk: false, locationOk: false, contextOk: false },
      missingItems: Array.isArray(m.missingItems) ? m.missingItems : [],
      folderName: m.folderName || '',
      folderId: m.folderId || '',
      folderUrl: m.folderUrl || '',
      summaryFileId: m.summaryFileId || '',
      summaryFileUrl: m.summaryFileUrl || '',
      photoCount: m.photoCount || photos.length,
      photos,
      microThumb: firstTiny,
      crmImportedAt: m.crmImportedAt || '',
      crmRefId: m.crmRefId || ''
    };
  }

  function loadRecent10Cache() {
    try {
      const raw = localStorage.getItem(RECENT10_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecent10Cache(missions) {
    try {
      const sorted = sortMissionsDesc(missions).slice(0, RECENT_LIMIT);
      const compact = sorted.map(compactMissionForRecentCache);
      localStorage.setItem(RECENT10_KEY, JSON.stringify(compact));
    } catch (_) {
      // 若極端狀況觸及 localStorage 配額，改存純文字版本
      try {
        const sorted = sortMissionsDesc(missions).slice(0, RECENT_LIMIT);
        const textOnly = sorted.map((m) => {
          const c = compactMissionForRecentCache(m);
          c.microThumb = '';
          c.photos = c.photos.map((p) => ({ ...p, microThumb: '' }));
          return c;
        });
        localStorage.setItem(RECENT10_KEY, JSON.stringify(textOnly));
      } catch (__) {}
    }
  }

  function isLiveMode() {
    return Boolean(state.settings.gasUrl);
  }

  function updateConnectionBadge() {
    const badge = $('btn-conn-badge');
    const label = $('conn-label');
    badge.classList.remove('conn-live', 'conn-demo', 'conn-offline', 'conn-unconfigured');
    if (isLiveMode()) {
      if (!navigator.onLine) {
        badge.classList.add('conn-offline');
        label.textContent = '離線暫存';
      } else {
        badge.classList.add('conn-live');
        label.textContent = '已連硬碟';
      }
    } else {
      badge.classList.add('conn-unconfigured');
      label.textContent = '未設定雲端';
    }
  }

  /* ==================== UI Feedback ==================== */
  let toastTimer = null;
  function showToast(msg, type = 'ok') {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast toast-' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 2800);
  }

  function setBusy(visible, title = '處理中...', desc = '請稍候') {
    const el = $('busy-overlay');
    if (visible) {
      $('busy-title').textContent = title;
      $('busy-desc').textContent = desc;
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  }

  /* ==================== GAS API Client ==================== */
  async function callGas(action, payload = {}, timeoutMs = 45000) {
    if (!state.settings.gasUrl) {
      throw new Error('尚未設定 GAS Web App URL');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(state.settings.gasUrl, {
        method: 'POST',
        // 使用 text/plain 避免 GAS CORS preflight OPTIONS 失敗
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action,
          token: state.settings.token,
          ...payload
        }),
        signal: controller.signal
      });
      const text = await resp.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch (_) {
        throw new Error('後端回應格式非 JSON，請確認 GAS 部署存取權限設為「所有人」。');
      }
      if (!json.ok) {
        throw new Error(json.error || '後端回傳錯誤');
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ==================== Image Compression (Canvas) ==================== */
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('無法讀取照片檔案'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('照片格式無法解析'));
        img.onload = () => {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (Math.max(w, h) > MAX_EDGE) {
            const ratio = MAX_EDGE / Math.max(w, h);
            w = Math.round(w * ratio);
            h = Math.round(h * ratio);
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);

          const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
          const base64Bytes = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
          const sizeKB = Math.max(1, Math.round(base64Bytes / 1024));

          // 軌道 (b)：極小輪廓縮圖（最長邊 120px、JPEG 42%，目標約 2～5 KB）
          let tw = w, th = h;
          if (Math.max(tw, th) > MICRO_THUMB_EDGE) {
            const tr = MICRO_THUMB_EDGE / Math.max(tw, th);
            tw = Math.max(1, Math.round(tw * tr));
            th = Math.max(1, Math.round(th * tr));
          }
          const tCanvas = document.createElement('canvas');
          tCanvas.width = tw;
          tCanvas.height = th;
          tCanvas.getContext('2d').drawImage(canvas, 0, 0, tw, th);
          const microThumb = tCanvas.toDataURL('image/jpeg', MICRO_THUMB_QUALITY);
          const thumbBytes = Math.round((microThumb.length - microThumb.indexOf(',') - 1) * 0.75);
          const thumbSizeKB = Math.max(1, Math.round(thumbBytes / 1024));

          resolve({
            base64: dataUrl,
            thumbUrl: microThumb,
            microThumb,
            thumbSizeKB,
            mimeType: 'image/jpeg',
            width: w,
            height: h,
            sizeKB
          });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* ==================== 3-Light Readiness Evaluator ==================== */
  function evaluateMissionReadiness(mission) {
    const photos = Array.isArray(mission.photos) ? mission.photos : [];
    const roles = photos.map((p) => p.role);
    const hasBlurryMain = photos.length > 0 && photos.every((p) => p.clarity === 'blurry');
    const latestClarity = photos.length > 0 ? photos[photos.length - 1].clarity : 'none';

    const hasPhone = Boolean((mission.phone || '').trim());
    const hasBrandOrText = Boolean((mission.brand || '').trim() || (mission.rawText || '').trim());
    const hasSceneInsight = Boolean(
      (Array.isArray(mission.sceneSignals) && mission.sceneSignals.length > 0) ||
      (mission.agentAngle || '').trim()
    );

    // 1. 清晰資訊（電話／品牌／原文 或 清晰情境畫面）
    let clarityState = 'red';
    let clarityOk = false;
    let claritySub = '尚無電話／品牌';
    if (photos.length === 0 && !hasPhone && !hasBrandOrText && !hasSceneInsight) {
      clarityState = 'red';
      claritySub = '請先拍照記錄';
    } else if (hasBlurryMain || (latestClarity === 'blurry' && !hasPhone && !hasSceneInsight)) {
      clarityState = 'red';
      claritySub = '畫面模糊・請重拍';
    } else if (hasPhone && hasBrandOrText) {
      clarityState = 'green';
      clarityOk = true;
      claritySub = '電話與資訊齊全';
    } else if (hasSceneInsight && !hasPhone) {
      clarityState = 'green';
      clarityOk = true;
      claritySub = '情境畫面清楚';
    } else if (hasPhone || hasBrandOrText) {
      clarityState = 'warn';
      clarityOk = hasPhone;
      claritySub = hasPhone ? '可補品牌或原文' : '缺聯絡電話';
    }

    // 2. 明確地點（門牌或路口）
    const hasHousePhoto = roles.includes('門牌');
    const hasLocationText = Boolean((mission.locationClue || '').trim());
    const hasGeoAddr = Boolean((mission.geocodedAddress || '').trim());
    let locationState = 'red';
    let locationOk = false;
    let locationSub = '缺門牌或路口';
    if (hasHousePhoto || hasLocationText) {
      locationState = 'green';
      locationOk = true;
      locationSub = hasHousePhoto ? '已有門牌照' : '已記門牌／路口';
    } else if (hasGeoAddr) {
      locationState = 'warn';
      locationOk = true;
      locationSub = '僅有GPS反查地址';
    }

    // 3. 現場脈絡（外觀或備註）
    const hasExteriorPhoto = roles.includes('外觀');
    const hasNote = Boolean((mission.fieldNote || '').trim());
    let contextState = 'red';
    let contextOk = false;
    let contextSub = '缺外觀照或備註';
    if (hasExteriorPhoto || hasNote) {
      contextState = 'green';
      contextOk = true;
      contextSub = hasExteriorPhoto && hasNote ? '外觀與備註齊全' : (hasExteriorPhoto ? '已補拍外觀' : '已填現場備註');
    }

    const missingItems = [];
    const quickActions = [];

    if (!clarityOk) {
      if (hasBlurryMain || latestClarity === 'blurry') {
        missingItems.push('畫面模糊，需重拍');
      } else {
        missingItems.push('缺少清晰聯絡電話或品牌原文');
      }
      quickActions.push({ label: '📷 補拍特寫', action: 'capture' });
    }
    if (!locationState || locationState === 'red') {
      missingItems.push('缺少明確門牌或路口');
      quickActions.push({ label: '＋ 填路口', action: 'intersection' });
      quickActions.push({ label: '📍 抓定位', action: 'gps' });
    } else if (locationState === 'warn') {
      missingItems.push('僅有 GPS 反查地址，缺門牌確認');
      quickActions.push({ label: '📷 補拍門牌', action: 'capture' });
    }
    if (!contextOk) {
      missingItems.push('缺少現場外觀照或備註');
      quickActions.push({ label: '📷 補拍外觀', action: 'capture' });
      quickActions.push({ label: '✎ 寫備註', action: 'focus-note' });
    }

    return {
      clarityState, claritySub, clarityOk,
      locationState, locationSub, locationOk,
      contextState, contextSub, contextOk,
      missingItems,
      quickActions,
      allOk: clarityOk && locationOk && contextOk && missingItems.length === 0
    };
  }

  /* ==================== Merge AI Output into Mission ==================== */
  function mergeAiResult(mission, photoObj, ai) {
    photoObj.role = ai.photoRole || photoObj.role || '看板';
    photoObj.clarity = ai.clarity || 'clear';
    photoObj.clarityNote = ai.clarityNote || '';

    const fillIfBetter = (key, newVal, overwrite = false) => {
      const clean = String(newVal || '').trim();
      if (!clean) return;
      if (overwrite || !String(mission[key] || '').trim()) {
        mission[key] = clean;
      }
    };

    const incomingType = ai.type || ai.sourceType;
    const incomingAddr = ai.addressOrIntersection || ai.locationClue;
    const incomingRoad = ai.road || ai.roadName;

    fillIfBetter('sourceType', incomingType, !mission.sourceType || mission.sourceType === '其他');
    fillIfBetter('brand', ai.brand);
    fillIfBetter('contact', ai.contact);
    fillIfBetter('phone', ai.phone);
    if (mission.locationSource !== 'manual') {
      const beforeLoc = String(mission.locationClue || '').trim();
      const beforeRoad = String(mission.roadName || '').trim();
      fillIfBetter('locationClue', incomingAddr);
      fillIfBetter('roadName', incomingRoad);
      if ((incomingAddr && !beforeLoc) || (incomingRoad && !beforeRoad)) {
        mission.locationSource = 'photo';
        mission.primaryLocation = mission.locationClue || mission.roadName || mission.primaryLocation || '';
      }
    }

    if (ai.rawText && String(ai.rawText).trim()) {
      const existingRaw = String(mission.rawText || '').trim();
      const incomingRaw = String(ai.rawText).trim();
      if (!existingRaw) {
        mission.rawText = incomingRaw;
      } else if (!existingRaw.includes(incomingRaw) && incomingRaw.length > existingRaw.length) {
        mission.rawText = incomingRaw;
      }
    }

    if (ai.suggestedTitle && (!mission.title || mission.title === '新外勤任務')) {
      mission.title = ai.suggestedTitle;
    }

    // 合併情境觀察訊號與仲介切入點
    if (Array.isArray(ai.sceneSignals) && ai.sceneSignals.length > 0) {
      const existingSignals = Array.isArray(mission.sceneSignals) ? mission.sceneSignals : [];
      const merged = [];
      existingSignals.concat(ai.sceneSignals).forEach((s) => {
        const clean = String(s || '').trim();
        if (clean && !merged.includes(clean)) merged.push(clean);
      });
      mission.sceneSignals = merged.slice(0, 8);
    }
    fillIfBetter('agentAngle', ai.agentAngle);
    fillIfBetter('nextCheck', ai.nextCheck);

    const evalRes = evaluateMissionReadiness(mission);
    mission.checks = {
      clarityOk: evalRes.clarityOk,
      locationOk: evalRes.locationOk,
      contextOk: evalRes.contextOk
    };
    mission.missingItems = evalRes.missingItems;
  }

  /* ==================== Navigation ==================== */
  function showView(name) {
    $('view-home').classList.toggle('view-active', name === 'home');
    $('view-mission').classList.toggle('view-active', name === 'mission');
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  /* ==================== Home View Rendering ==================== */
  function renderHome() {
    updateConnectionBadge();

    // Draft recovery banner
    const draftBanner = $('banner-draft');
    if (state.draft) {
      draftBanner.classList.remove('hidden');
      const cnt = (state.draft.photos || []).length;
      $('draft-banner-meta').textContent = `${state.draft.title || '新外勤任務'}・已拍 ${cnt} 張・${formatTimeCompact(state.draft.startedAt)}`;
    } else {
      draftBanner.classList.add('hidden');
    }

    // Queue banner + 容量監控
    const qBanner = $('banner-queue');
    if (state.queue.length > 0) {
      qBanner.classList.remove('hidden');
      $('queue-count').textContent = String(state.queue.length);
      const qBytes = estimateQueueBytes(state.queue);
      const sizeStr = qBytes >= 1024 * 1024
        ? `${(qBytes / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(qBytes / 1024))} KB`;
      if ($('queue-size-text')) $('queue-size-text').textContent = `約 ${sizeStr}`;
      if ($('queue-warn-text')) {
        $('queue-warn-text').classList.toggle('hidden', !(state.queue.length > 5 || qBytes > 8 * 1024 * 1024));
      }
    } else {
      qBanner.classList.add('hidden');
    }

    // Filter missions
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.missions.filter((m) => {
      if (state.filterStatus !== 'all' && m.status !== state.filterStatus) {
        return false;
      }
      if (!q) return true;
      const hay = [
        m.title, m.roadName, m.locationClue, m.geocodedAddress,
        m.brand, m.contact, m.phone, m.rawText, m.missionCode
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });

    // 頂部狀態列小型旋轉圖示（有快取、背景同步中）
    const syncPill = $('sync-pill');
    if (syncPill) {
      syncPill.classList.toggle('hidden', !state.isSyncingBg);
    }

    $('count-all').textContent = String(state.missions.length);
    if (!isLiveMode()) {
      $('list-summary-text').textContent = '未設定雲端';
    } else if (state.isLoadingList && state.missions.length === 0) {
      $('list-summary-text').textContent = '載入最新任務中…';
    } else if (state.loadError) {
      $('list-summary-text').textContent = state.missions.length > 0
        ? `同步失敗（顯示快取 ${filtered.length} 筆）`
        : '載入失敗';
    } else if (state.missions.length === 0) {
      $('list-summary-text').textContent = '目前尚無任務';
    } else {
      $('list-summary-text').textContent = (q || state.filterStatus !== 'all')
        ? `符合 ${filtered.length} 筆`
        : `共 ${Math.max(state.total || 0, filtered.length)} 筆（Google 硬碟同步）`;
    }

    const listEl = $('mission-list');
    if (filtered.length === 0) {
      if (!isLiveMode()) {
        listEl.innerHTML = `
          <div class="empty-state">
            <strong>尚未設定雲端連線</strong>
            <div>請點右上角「未設定雲端」填入 GAS 網址與存取密鑰。</div>
          </div>
        `;
      } else if (state.loadError) {
        listEl.innerHTML = `
          <div class="empty-state">
            <strong>讀取雲端清單失敗</strong>
            <div>${escapeHtml(state.loadError)}</div>
            <button type="button" class="btn btn-outline btn-sm" id="btn-empty-retry" style="margin-top:12px;">↻ 重試</button>
          </div>
        `;
        const retryBtn = $('btn-empty-retry');
        if (retryBtn) retryBtn.addEventListener('click', () => loadMissions(true));
      } else if (state.isLoadingList) {
        listEl.innerHTML = `
          <div class="empty-state">
            <div class="center-spinner" aria-hidden="true"></div>
            <strong>載入最新任務中…</strong>
          </div>
        `;
      } else {
        const emptyTitle = state.missions.length === 0 ? '目前尚無任務' : '找不到符合條件的任務';
        listEl.innerHTML = `
          <div class="empty-state">
            <strong>${emptyTitle}</strong>
            <div>按上方「＋ 開始新任務」即可現場拍照辨識與歸檔。</div>
          </div>
        `;
      }
      return;
    }

    // 日常瀏覽先顯示最新 10 筆，搜尋／篩選時查全部已載入紀錄
    const useLimit = !q && state.filterStatus === 'all';
    const totalCount = Math.max(state.total || 0, filtered.length);
    const pageCount = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
    if (state.page > pageCount - 1) state.page = pageCount - 1;
    if (state.page < 0) state.page = 0;
    const visibleMissions = useLimit
      ? filtered.slice(state.page * PAGE_SIZE, state.page * PAGE_SIZE + PAGE_SIZE)
      : filtered;

    const cardsHtml = visibleMissions.map((m) => {
      const statusLabel = STATUS_LABELS[m.status] || m.status || '待處理';
      const missingCount = Array.isArray(m.missingItems) ? m.missingItems.length : 0;
      const photoCount = m.photoCount || (m.photos ? m.photos.length : 0);
      const timeStr = formatTimeCompact(m.startedAt || m.archivedAt);
      const missingHtml = missingCount > 0
        ? `<div class="missing-alert-line">⚠️ ${escapeHtml(m.missingItems[0])}</div>`
        : '';
      const inlineThumb = m.microThumb || (m.photos && m.photos[0] && (m.photos[0].microThumb || m.photos[0].thumbUrl || driveThumbUrl(m.photos[0]))) || '';
      const thumbInner = inlineThumb
        ? `<img src="${inlineThumb}" alt="${escapeHtml(m.title)}" onerror="this.remove()" /><span class="thumb-count">${photoCount} 張</span>`
        : `<span>${escapeHtml(m.missionId || m.missionCode || '任務')}</span><small>${photoCount} 張</small>`;

      return `
        <button type="button" class="mission-card" data-open-mission="${escapeHtml(m.id)}">
          <div class="mission-thumb" data-thumb-id="${escapeHtml(m.id)}">
            ${thumbInner}
          </div>
          <div class="mission-card-body">
            <div class="mission-card-top">
              <h3 class="mission-card-title">${escapeHtml(m.title || m.roadName || m.road || '未命名任務')}</h3>
              <span class="status-tag tag-${escapeHtml(m.status || '待處理')}">${escapeHtml(statusLabel)}</span>
            </div>
            <div class="mission-card-meta">
              ${m.brand ? `<span class="brand-pill">${escapeHtml(m.brand)}</span>` : ''}
              ${m.phone ? `<span class="phone-text">${escapeHtml(m.phone)}</span>` : ''}
            </div>
            ${missingHtml}
            <div class="mission-card-foot">
              <span>${escapeHtml(m.roadName || m.road || m.locationClue || m.addressOrIntersection || '尚未記路名')}</span>
              <span>${escapeHtml(timeStr)}</span>
            </div>
          </div>
        </button>
      `;
    }).join('');

    const missingOnPage = useLimit
      ? Math.max(0, Math.min(PAGE_SIZE, totalCount - state.page * PAGE_SIZE) - visibleMissions.length)
      : 0;
    const pendingHtml = missingOnPage > 0
      ? `<div class="empty-state" style="padding:14px 0;"><div class="center-spinner" aria-hidden="true"></div><strong>載入下一批…</strong></div>`
      : '';
    const pagerHtml = (useLimit && pageCount > 1)
      ? `<div class="pager-wrap">
          <button type="button" class="btn btn-outline btn-sm" id="btn-page-prev"${state.page <= 0 ? ' disabled' : ''}>‹ 上一頁</button>
          <span class="pager-text">第 ${state.page + 1} / ${pageCount} 頁</span>
          <button type="button" class="btn btn-outline btn-sm" id="btn-page-next"${state.page >= pageCount - 1 ? ' disabled' : ''}>下一頁 ›</button>
        </div>`
      : '';

    listEl.innerHTML = cardsHtml + pendingHtml + pagerHtml;
    const prevBtn = $('btn-page-prev');
    const nextBtn = $('btn-page-next');
    if (prevBtn) prevBtn.addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderHome(); window.scrollTo({ top: 0, behavior: 'instant' }); });
    if (nextBtn) nextBtn.addEventListener('click', () => { state.page += 1; renderHome(); window.scrollTo({ top: 0, behavior: 'instant' }); });
    if (useLimit) ensureBuffer();

    // Hydrate cached thumbnails asynchronously
    filtered.forEach(async (m) => {
      const thumbUrl = await dbGet('thumbs', m.id);
      if (thumbUrl) {
        const el = listEl.querySelector(`[data-thumb-id="${CSS.escape(m.id)}"]`);
        if (el) {
          const pCnt = m.photoCount || (m.photos ? m.photos.length : 0);
          el.innerHTML = `<img src="${thumbUrl}" alt="${escapeHtml(m.title)}" /><span class="thumb-count">${pCnt} 張</span>`;
        }
      }
    });
  }

  /* ==================== Mission Detail Rendering ==================== */
  function renderMissionDetail() {
    const m = state.activeMission;
    if (!m) return;

    const isDraft = state.isDraftMode;

    // Header
    $('mission-code-badge').textContent = isDraft ? '拍攝中' : (m.missionCode || '已歸檔');
    $('mission-head-title').textContent = m.title || m.roadName || '新外勤任務';
    $('mission-head-sub').textContent = isDraft
      ? '暫存於手機・結束任務才整包寫入 Google 硬碟'
      : `已歸檔・${m.folderName || 'Google 硬碟'}`;

    const driveBtn = $('btn-open-drive');
    const inlineDriveBtn = $('btn-drive-folder-inline');
    if (!isDraft && m.folderUrl) {
      driveBtn.href = m.folderUrl;
      driveBtn.classList.remove('hidden');
      if (inlineDriveBtn) {
        inlineDriveBtn.href = m.folderUrl;
        inlineDriveBtn.classList.remove('hidden');
      }
    } else {
      driveBtn.classList.add('hidden');
      if (inlineDriveBtn) inlineDriveBtn.classList.add('hidden');
    }

    // Populate Form Fields (相容新舊欄位名)
    $('field-title').value = m.title || '';
    $('field-brand').value = m.brand || '';
    $('field-contact').value = m.contact || '';
    $('field-phone').value = m.phone || '';
    $('field-rawtext').value = m.rawText || '';
    $('field-location').value = m.locationClue || m.addressOrIntersection || '';
    $('field-road').value = m.roadName || m.road || '';
    $('field-note').value = m.fieldNote || m.note || '';

    // 情境觀察與切入點卡片
    const signals = Array.isArray(m.sceneSignals) ? m.sceneSignals : [];
    const fa = (m.fieldAnalysis && typeof m.fieldAnalysis === 'object') ? m.fieldAnalysis : null;
    const hasFa = Boolean(fa && (fa.analysisStatus || fa.discovery || (fa.facts && fa.facts.length) || (fa.leads && fa.leads.length)));
    const hasScene = signals.length > 0 || hasFa || Boolean((m.agentAngle || '').trim()) || Boolean((m.nextCheck || '').trim());
    $('scene-insight-card').classList.toggle('hidden', !hasScene);
    const faBox = $('field-analysis-box');
    if (faBox) {
      if (hasFa) {
        let html = '';
        if (fa.analysisStatus === 'failed') {
          html += `<div class="fa-sec"><span class="fa-badge fa-badge-warn">AI 任務組綜合判斷失敗（不影響歸檔）</span></div>`;
        } else {
          if (fa.discovery) {
            html += `<div class="fa-sec"><strong>整組發現：</strong>${escapeHtml(fa.discovery)}</div>`;
          }
          if (Array.isArray(fa.facts) && fa.facts.length > 0) {
            html += `<div class="fa-sec"><span class="fa-badge fa-badge-fact">現場事實</span>${fa.facts.map((f) => {
              const pids = Array.isArray(f.photoIds) && f.photoIds.length ? ` [${f.photoIds.join(', ')}]` : '';
              return escapeHtml((f.content || '') + pids);
            }).join('；')}</div>`;
          }
          if (Array.isArray(fa.leads) && fa.leads.length > 0) {
            html += `<div class="fa-sec"><span class="fa-badge fa-badge-lead">初步線索（推論）</span>${fa.leads.map((l) => {
              const pids = Array.isArray(l.photoIds) && l.photoIds.length ? ` [${l.photoIds.join(', ')}]` : '';
              return escapeHtml((l.content || '') + pids);
            }).join('；')}</div>`;
          }
          if (Array.isArray(fa.toVerify) && fa.toVerify.length > 0) {
            html += `<div class="fa-sec"><strong>待查證：</strong>${escapeHtml(fa.toVerify.join('；'))}</div>`;
          }
          if (Array.isArray(fa.suggestedActions) && fa.suggestedActions.length > 0) {
            html += `<div class="fa-sec"><strong>建議行動：</strong>${escapeHtml(fa.suggestedActions.join('；'))}</div>`;
          }
        }
        faBox.innerHTML = html;
        faBox.classList.toggle('hidden', !html);
      } else {
        faBox.innerHTML = '';
        faBox.classList.add('hidden');
      }
    }
    $('scene-signals-list').innerHTML = signals
      .map((s) => `<span class="signal-chip">${escapeHtml(s)}</span>`)
      .join('');
    $('field-agent-angle').value = m.agentAngle || '';
    $('field-next-check').value = m.nextCheck || '';

    const activeType = m.sourceType || m.type || '';
    document.querySelectorAll('#source-type-chips .choice-chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.value === activeType);
    });

    const statusGroup = $('status-edit-group');
    if (!isDraft) {
      statusGroup.classList.remove('hidden');
      $('field-status').value = m.status || 'verifying';
    } else {
      statusGroup.classList.add('hidden');
    }

    // Photos
    renderPhotoStrip(m, isDraft);

    // GPS & Time
    $('meta-started-at').textContent = formatTimeShort(m.startedAt);
    $('meta-ended-at').textContent = m.endedAt ? formatTimeShort(m.endedAt) : '進行中';
    if (m.gps && m.gps.lat != null && m.gps.lng != null) {
      const acc = m.gps.accuracy ? ` (±${Math.round(m.gps.accuracy)}m)` : '';
      $('meta-gps-coords').textContent = `${Number(m.gps.lat).toFixed(5)}, ${Number(m.gps.lng).toFixed(5)}${acc}`;
      $('gps-status-chip').textContent = '已定位';
      $('gps-status-chip').className = 'status-tag tag-ok';
    } else {
      $('meta-gps-coords').textContent = '尚未取得';
      $('gps-status-chip').textContent = '未定位';
      $('gps-status-chip').className = 'status-tag tag-neutral';
    }
    $('meta-geocoded-address').textContent = m.geocodedAddress || '尚未反查';

    // 3-Light Readiness
    renderLights(m);

    // Capture Controls (進行中與已歸檔任務皆可直接補拍／新增照片)
    $('capture-controls').classList.remove('hidden');
    $('capture-tip').classList.remove('hidden');
    const pLen = (m.photos || []).length;
    $('btn-take-photo-label').textContent = !isDraft
      ? '＋ 補拍／新增照片'
      : (pLen === 0 ? '拍第一張' : '＋ 補拍下一張');

    // Archived info box
    const archBox = $('archived-meta-box');
    if (!isDraft) {
      archBox.classList.remove('hidden');
      $('archived-folder-name').textContent = `資料夾：${m.folderName || '（未記錄）'}`;
      $('archived-crm-slot').textContent = m.crmImportedAt
        ? `CRM 已匯入：${formatTimeShort(m.crmImportedAt)} (${m.crmRefId || ''})`
        : 'CRM 狀態：預留欄位（尚未匯入）';
    } else {
      archBox.classList.add('hidden');
    }

    // Bottom bars
    $('footer-active').classList.toggle('hidden', !isDraft);
    $('footer-archived').classList.toggle('hidden', isDraft);
    updateFieldSaveButton();

    if (!isDraft) {
      const cleanPhone = String(m.phone || '').replace(/[^\d+]/g, '');
      const callBtn = $('btn-call-phone');
      if (cleanPhone) {
        callBtn.href = `tel:${cleanPhone}`;
        callBtn.classList.remove('is-disabled');
      } else {
        callBtn.href = '#';
        callBtn.classList.add('is-disabled');
      }

      const mapBtn = $('btn-open-map');
      if (m.gps && m.gps.lat != null && m.gps.lng != null) {
        mapBtn.href = `https://www.google.com/maps?q=${m.gps.lat},${m.gps.lng}`;
        mapBtn.classList.remove('is-disabled');
      } else if (m.geocodedAddress || m.locationClue || m.roadName) {
        const q = encodeURIComponent(m.geocodedAddress || m.locationClue || m.roadName);
        mapBtn.href = `https://www.google.com/maps/search/?api=1&query=${q}`;
        mapBtn.classList.remove('is-disabled');
      } else {
        mapBtn.href = '#';
        mapBtn.classList.add('is-disabled');
      }

      const markBtn = $('btn-mark-ready');
      markBtn.textContent = m.status === 'ready_to_pitch' ? '✓ 已可開發' : '標記可開發';
    }
  }

  function getDrivePhotoUrl(p) {
    if (!p) return '';
    if (p.fileUrl) return p.fileUrl;
    if (p.fileId) return `https://drive.google.com/file/d/${p.fileId}/view`;
    return '';
  }

  function driveThumbUrl(p) {
    if (p && p.fileId) return `https://drive.google.com/thumbnail?id=${encodeURIComponent(p.fileId)}&sz=w320`;
    return '';
  }

  function renderPhotoStrip(m, isDraft) {
    const photos = Array.isArray(m.photos) ? m.photos : [];
    $('photo-count-badge').textContent = `${photos.length} 張`;
    const totalKB = photos.reduce((sum, p) => sum + (Number(p.sizeKB) || 0), 0);
    $('photo-total-size').textContent = totalKB > 0 ? `共約 ${totalKB} KB` : '';

    const strip = $('photo-strip');
    if (photos.length === 0) {
      strip.innerHTML = '';
      return;
    }

    const roleOptions = ['看板', '門牌', '外觀', '信箱', '公告', '截圖'];

    strip.innerHTML = photos.map((p, idx) => {
      // 縮圖備援鏈：單張縮圖 → 任務首張縮圖 → 本機暫存 → Drive 縮圖 → 檔名文字
      const src = p.microThumb || p.thumbUrl || p.dataUrl || p.base64
        || (idx === 0 && m.microThumb) || driveThumbUrl(p) || '';
      const driveUrl = getDrivePhotoUrl(p);
      const clarityClass = p.clarity === 'blurry' ? 'dot-blurry' : (p.clarity === 'warn' ? 'dot-warn' : 'dot-clear');
      const role = p.role || '看板';
      const innerImg = src
        ? `<img src="${src}" alt="${escapeHtml(role)}" data-fn="${escapeHtml(p.fileName || role)}" loading="lazy" onerror="var d=document.createElement('div');d.className='photo-thumb-placeholder';d.textContent=this.dataset.fn||'照片';this.replaceWith(d)" />`
        : `<div class="photo-thumb-placeholder">${escapeHtml(p.fileName || role || '已歸檔照片')}</div>`;

      const thumbHtml = driveUrl
        ? `<a class="photo-thumb-box" href="${escapeHtml(driveUrl)}" target="_blank" rel="noopener noreferrer" aria-label="在 Google 硬碟開啟第 ${idx + 1} 張照片">
            ${innerImg}
            <span class="photo-role-tag">${escapeHtml(role)}</span>
            <span class="photo-clarity-dot ${clarityClass}" title="清晰度：${escapeHtml(p.clarity || 'clear')}"></span>
            ${p.sizeKB ? `<span class="photo-size-tag">${p.sizeKB}KB</span>` : ''}
          </a>`
        : `<div class="photo-thumb-box">
            ${innerImg}
            <span class="photo-role-tag">${escapeHtml(role)}</span>
            <span class="photo-clarity-dot ${clarityClass}" title="清晰度：${escapeHtml(p.clarity || 'clear')}"></span>
            ${p.sizeKB ? `<span class="photo-size-tag">${p.sizeKB}KB</span>` : ''}
          </div>`;

      const selectHtml = roleOptions
        .map((opt) => `<option value="${opt}"${opt === role ? ' selected' : ''}>${opt}</option>`)
        .join('');

      const barHtml = isDraft
        ? `<div class="photo-card-bar">
            <select class="photo-role-select" data-photo-role-idx="${idx}" aria-label="第 ${idx + 1} 張角色標籤">${selectHtml}</select>
            <button type="button" class="photo-del-btn" data-photo-del-idx="${idx}">刪除</button>
          </div>`
        : `<div class="photo-card-bar">
            <span class="photo-local-hint">${escapeHtml(p.fileName || role)}</span>
            ${driveUrl
              ? `<a class="photo-drive-link" href="${escapeHtml(driveUrl)}" target="_blank" rel="noopener noreferrer">硬碟大圖 ↗</a>`
              : `<span class="photo-local-hint">僅本機預覽</span>`}
          </div>`;

      return `<div class="photo-card">${thumbHtml}${barHtml}</div>`;
    }).join('');
  }

  function renderLights(m) {
    const res = evaluateMissionReadiness(m);
    const setLight = (id, stateClass, subText) => {
      const el = $(id);
      el.className = `light-item light-${stateClass}`;
      $(`${id}-sub`).textContent = subText;
    };

    setLight('light-clarity', res.clarityState, res.claritySub);
    setLight('light-location', res.locationState, res.locationSub);
    setLight('light-context', res.contextState, res.contextSub);

    const hintsBox = $('hints-box');
    const allClearBox = $('all-clear-box');

    if (res.missingItems.length > 0) {
      hintsBox.classList.remove('hidden');
      allClearBox.classList.add('hidden');
      $('hints-list').innerHTML = res.missingItems.map((h) => `<li>${escapeHtml(h)}</li>`).join('');
      $('hints-quick-actions').innerHTML = res.quickActions
        .map((a) => `<button type="button" class="hint-quick-btn" data-hint-action="${a.action}">${escapeHtml(a.label)}</button>`)
        .join('');
    } else {
      hintsBox.classList.add('hidden');
      allClearBox.classList.remove('hidden');
      const allGreen = res.clarityState === 'green' && res.locationState === 'green' && res.contextState === 'green';
      allClearBox.textContent = allGreen
        ? (state.isDraftMode ? '✓ 3 項檢查已就緒，可結束並歸檔' : '✓ 3 項檢查已就緒（目前無缺漏項目）')
        : '✓ 關鍵資訊已就緒（可順手補齊橘燈細節）';

      // 修正：三燈號已補齊時，不再卡在「待補拍 (pending_photo)」，自動轉為「待處理」
      if (m.status === 'pending_photo' && res.clarityOk && res.locationOk && res.contextOk) {
        m.status = '待處理';
        if (!state.isDraftMode && $('field-status')) {
          $('field-status').value = '待處理';
        }
      }
    }

    // Keep mission summary checks in sync
    m.checks = {
      clarityOk: res.clarityOk,
      locationOk: res.locationOk,
      contextOk: res.contextOk
    };
    m.missingItems = res.missingItems;
  }

  /* ==================== Persist Draft ==================== */
  async function persistDraft() {
    if (state.isDraftMode && state.draft) {
      await dbSet('kv', 'draft', state.draft);
    }
  }

  function updateFieldSaveButton(isSaving = false) {
    const btn = $('btn-update-fields');
    if (!btn) return;
    if (isSaving) {
      btn.disabled = true;
      btn.textContent = '更新中…';
      return;
    }
    btn.disabled = false;
    const hasUnsaved = Boolean(state.detailDirty && !state.isDraftMode);
    btn.textContent = hasUnsaved ? '更新 ●' : '更新';
    btn.classList.toggle('is-dirty', hasUnsaved);
  }

  function syncFormToActiveMission() {
    const m = state.activeMission;
    if (!m) return;
    state.detailDirty = true;
    m.title = $('field-title').value.trim();
    m.brand = $('field-brand').value.trim();
    m.contact = $('field-contact').value.trim();
    m.phone = $('field-phone').value.trim();
    m.rawText = $('field-rawtext').value.trim();
    m.locationClue = $('field-location').value.trim();
    m.roadName = $('field-road').value.trim();
    if (m.locationSource === 'manual') {
      m.primaryLocation = m.locationClue || m.roadName || m.geocodedAddress || '';
    } else if (!m.primaryLocation) {
      m.primaryLocation = m.locationClue || m.roadName || m.geocodedAddress || '';
    }
    const rawNote = $('field-note').value.trim();
    const notePlaceholder = $('field-note').getAttribute('placeholder') || '';
    m.fieldNote = (rawNote && rawNote === notePlaceholder) ? '' : rawNote;
    m.agentAngle = $('field-agent-angle').value.trim();
    m.nextCheck = $('field-next-check').value.trim();
    if (!state.isDraftMode) {
      m.status = $('field-status').value;
    }
    $('mission-head-title').textContent = m.title || m.roadName || '新外勤任務';
    renderLights(m);
    updateFieldSaveButton();
  }

  /* ==================== Actions: GPS & Reverse Geocode ==================== */
  function captureGps(targetMission, silent = false) {
    if (!navigator.geolocation) {
      if (!silent) showToast('裝置不支援 GPS 定位', 'warn');
      return;
    }
    if (!silent) showToast('正在取得 GPS 定位...', 'ok');

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        targetMission.gps = {
          lat: Number(pos.coords.latitude.toFixed(6)),
          lng: Number(pos.coords.longitude.toFixed(6)),
          accuracy: Math.round(pos.coords.accuracy || 0)
        };
        targetMission.gpsLocation = targetMission.gps;
        if (state.activeMission && state.activeMission.id === targetMission.id) {
          renderMissionDetail();
        }
        await persistDraft();
        if (!silent) {
          showToast('已取得 GPS 座標', 'ok');
        }
        // 自動嘗試反查中文地址（僅限 live 模式或手動觸發）
        if (isLiveMode() && !targetMission.geocodedAddress) {
          reverseGeocodeMission(targetMission, true);
        }
      },
      (err) => {
        if (!silent) {
          showToast('無法取得定位：' + (err.message || '請確認定位權限'), 'warn');
        }
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
    );
  }

  async function reverseGeocodeMission(mission, silent = false) {
    if (!mission.gps || mission.gps.lat == null) {
      if (!silent) showToast('請先抓取 GPS 定位', 'warn');
      return;
    }
    if (!isLiveMode()) {
      if (!silent) showToast('請先於「☁ 雲端設定」填寫 GAS 網址與存取密鑰', 'warn');
      return;
    }

    if (!silent) setBusy(true, '反查中文地址...', '透過 GAS Maps.newGeocoder 查詢');
    try {
      const res = await callGas('reverseGeocode', {
        lat: mission.gps.lat,
        lng: mission.gps.lng
      }, 20000);
      mission.geocodedAddress = res.address || '';
      const geoCD = extractCityDistrict([mission.primaryLocation, mission.locationClue, res.address]);
      if (!mission.city && (res.city || geoCD.city)) mission.city = res.city || geoCD.city;
      if (!mission.district && (res.district || geoCD.district)) mission.district = res.district || geoCD.district;
      // 位址優先權：人工 / 照片辨識優先，無明確地點時才以 GPS 反查作為主要位置
      if (mission.locationSource !== 'manual' && mission.locationSource !== 'photo') {
        if (!mission.roadName && res.roadName) {
          mission.roadName = res.roadName;
        }
        if (!mission.locationClue && !mission.roadName && res.address) {
          mission.primaryLocation = res.address;
          mission.locationSource = 'gps';
        }
      }
      renderMissionDetail();
      await persistDraft();
      if (!silent) showToast('已取得中文地址', 'ok');
    } catch (err) {
      if (!silent) showToast('反查失敗：' + err.message, 'err');
    } finally {
      if (!silent) setBusy(false);
    }
  }

  /* ==================== Actions: Start / Photo / Archive ==================== */
  async function startNewMission() {
    if (state.draft) {
      const ok = confirm('目前有一筆未結束的拍攝任務，要繼續它嗎？（按「取消」會放棄舊暫存並開新任務）');
      if (ok) {
        openDraftMission();
        return;
      }
      state.draft = null;
      await dbDel('kv', 'draft');
    }

    const mission = {
      id: genId(),
      missionCode: 'NEW',
      title: '新外勤任務',
      sourceType: '',
      brand: '',
      contact: '',
      phone: '',
      rawText: '',
      locationClue: '',
      roadName: '',
      primaryLocation: '',
      locationSource: '',
      locationVerified: false,
      gpsLocation: null,
      geocodedAddress: '',
      fieldNote: '',
      gps: null,
      startedAt: new Date().toISOString(),
      endedAt: '',
      status: 'pending_photo',
      checks: { clarityOk: false, locationOk: false, contextOk: false },
      missingItems: [],
      photos: [],
      crmImportedAt: '',
      crmRefId: ''
    };

    state.draft = mission;
    state.activeMission = mission;
    state.isDraftMode = true;
    await persistDraft();

    showView('mission');
    renderMissionDetail();
    // 背景自動嘗試抓取目前 GPS
    captureGps(mission, true);
  }

  function openDraftMission() {
    if (!state.draft) return;
    state.activeMission = state.draft;
    state.isDraftMode = true;
    showView('mission');
    renderMissionDetail();
  }

  function commitActiveToMissions(m) {
    if (!m || !m.id) return;
    const idx = state.missions.findIndex((x) => x.id === m.id);
    const snapshot = JSON.parse(JSON.stringify(m));
    if (idx !== -1) state.missions[idx] = snapshot;
    else state.missions.unshift(snapshot);
  }

  async function openArchivedMission(id) {
    const found = state.missions.find((m) => m.id === id);
    if (!found) return;
    state.activeMission = JSON.parse(JSON.stringify(found));
    state.isDraftMode = false;
    state.detailDirty = false;
    showView('mission');
    renderMissionDetail();
  }

  async function handleFilesSelected(fileList) {
    if (!fileList || fileList.length === 0) return;
    const targetMission = state.isDraftMode ? state.draft : state.activeMission;
    if (!targetMission) return;
    if (!Array.isArray(targetMission.photos)) targetMission.photos = [];

    const files = Array.from(fileList);
    for (const file of files) {
      try {
        setBusy(true, '壓縮照片中...', '1024px / JPEG 74%');
        const compressed = await compressImage(file);

        const nextPid = 'P' + String(targetMission.photos.length + 1).padStart(3, '0');
        const photoObj = {
          id: 'ph_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
          photoId: nextPid,
          role: '看板',
          clarity: 'clear',
          clarityNote: '',
          sizeKB: compressed.sizeKB,
          uploadStatus: 'local',
          uploadedAt: '',
          mimeType: compressed.mimeType,
          base64: compressed.base64,
          dataUrl: compressed.base64,
          thumbUrl: compressed.thumbUrl,
          capturedAt: new Date().toISOString()
        };

        targetMission.photos.push(photoObj);
        if (state.isDraftMode) await persistDraft();

        // 第一階段：純單張照片即時辨識（不帶入草稿合併）
        if (isLiveMode()) {
          setBusy(true, '單張 AI 檢查中...', `已壓縮 ${compressed.sizeKB} KB，檢查清晰度與當張內容`);
          try {
            const aiResp = await callGas('analyzePhoto', {
              imageBase64: compressed.base64,
              mimeType: compressed.mimeType
            }, 65000);
            mergeAiResult(targetMission, photoObj, aiResp.result);
            showToast(`已辨識【${photoObj.role}】(${compressed.sizeKB}KB)`, 'ok');
          } catch (aiErr) {
            photoObj.clarity = 'warn';
            photoObj.clarityNote = aiErr.message;
            showToast('照片已保留・' + aiErr.message, 'warn');
          }
        } else {
          photoObj.clarity = 'warn';
          photoObj.clarityNote = '尚未設定雲端 GAS，已先保留壓縮照片';
          showToast('照片已保留，請先設定雲端 GAS 以啟用 AI 辨識', 'warn');
        }

        // 若三燈號已補齊且原本為 pending_photo，自動升級為 待處理
        const evalAfter = evaluateMissionReadiness(targetMission);
        targetMission.checks = {
          clarityOk: evalAfter.clarityOk,
          locationOk: evalAfter.locationOk,
          contextOk: evalAfter.contextOk
        };
        targetMission.missingItems = evalAfter.missingItems;
        if (targetMission.status === 'pending_photo' && evalAfter.clarityOk && evalAfter.locationOk && evalAfter.contextOk) {
          targetMission.status = '待處理';
        }

        if (state.isDraftMode) {
          await persistDraft();
        } else if (isLiveMode()) {
          // 已歸檔任務補拍：直接上傳新照片至原 Google 硬碟資料夾並更新索引與摘要
          setBusy(true, '補傳至 Google 硬碟...', `正在寫入【${photoObj.role}】與更新任務摘要`);
          try {
            const addResp = await callGas('addPhotosToMission', {
              id: targetMission.id,
              photos: [{
                photoId: photoObj.photoId || '',
                role: photoObj.role || '其他',
                clarity: photoObj.clarity || 'clear',
                clarityNote: photoObj.clarityNote || '',
                sizeKB: photoObj.sizeKB || 0,
                uploadStatus: 'uploading',
                mimeType: photoObj.mimeType || 'image/jpeg',
                capturedAt: photoObj.capturedAt,
                microThumb: photoObj.microThumb || photoObj.thumbUrl || '',
                base64: photoObj.base64
              }],
              updates: {
                title: targetMission.title,
                type: targetMission.sourceType || targetMission.type || '',
                sourceType: targetMission.sourceType || targetMission.type || '',
                brand: targetMission.brand || '',
                contact: targetMission.contact || '',
                phone: targetMission.phone || '',
                rawText: targetMission.rawText || '',
                road: targetMission.roadName || targetMission.road || '',
                roadName: targetMission.roadName || targetMission.road || '',
                addressOrIntersection: targetMission.locationClue || targetMission.addressOrIntersection || '',
                locationClue: targetMission.locationClue || targetMission.addressOrIntersection || '',
                geocodedAddress: targetMission.geocodedAddress || '',
                note: targetMission.fieldNote || targetMission.note || '',
                fieldNote: targetMission.fieldNote || targetMission.note || '',
                sceneSignals: targetMission.sceneSignals || [],
                agentAngle: targetMission.agentAngle || '',
                nextCheck: targetMission.nextCheck || '',
                gps: targetMission.gps || null,
                status: targetMission.status,
                checks: targetMission.checks,
                missingItems: targetMission.missingItems
              }
            }, 60000);

            if (addResp.added && addResp.added[0]) {
              photoObj.fileId = addResp.added[0].fileId;
              photoObj.fileName = addResp.added[0].fileName;
              photoObj.fileUrl = addResp.added[0].fileUrl;
              photoObj.thumbnailUrl = addResp.added[0].thumbnailUrl;
            }
            photoObj.microThumb = compressed.microThumb;
            if (!targetMission.microThumb) targetMission.microThumb = compressed.microThumb;
            targetMission.photoCount = targetMission.photos.length;
            commitActiveToMissions(targetMission);
            saveRecent10Cache(state.missions);
            await dbSet('kv', 'cachedLiveMissions', state.missions);
            state.detailDirty = false;
            updateFieldSaveButton();
            showToast(`已補拍並歸檔至原資料夾（${targetMission.photoCount} 張）`, 'ok');
          } catch (upErr) {
            const msg = String(upErr && upErr.message ? upErr.message : upErr);
            if (msg.includes('未知的 action')) {
              showToast('GAS 後端尚未升級：請複製新版 Code.gs 並「建立新版本」部署', 'err');
            } else {
              showToast('補傳硬碟失敗：' + msg, 'err');
            }
          }
        } else {
          targetMission.photoCount = targetMission.photos.length;
          await dbSet('kv', 'cachedLiveMissions', state.missions);
        }

        renderMissionDetail();
      } catch (err) {
        showToast('處理照片失敗：' + err.message, 'err');
      } finally {
        setBusy(false);
      }
    }

    // 清空 input 以便同檔名再次選取
    $('input-camera').value = '';
    $('input-gallery').value = '';
  }

  async function abandonDraft() {
    if (!state.draft) return;
    const ok = confirm('確定要放棄這筆拍攝中任務嗎？暫存照片將清除，不會寫入 Google 硬碟。');
    if (!ok) return;
    state.draft = null;
    state.activeMission = null;
    state.isDraftMode = false;
    await dbDel('kv', 'draft');
    showToast('已放棄任務（無硬碟垃圾檔）', 'ok');
    showView('home');
    renderHome();
  }

  async function finishAndArchive(markPending = false) {
    if (!state.draft) return;
    syncFormToActiveMission();

    const m = state.draft;
    if ((m.photos || []).length === 0) {
      const proceed = confirm('目前還沒拍任何照片，確定要直接歸檔嗎？');
      if (!proceed) return;
    }

    m.endedAt = new Date().toISOString();
    const evalRes = evaluateMissionReadiness(m);
    m.checks = {
      clarityOk: evalRes.clarityOk,
      locationOk: evalRes.locationOk,
      contextOk: evalRes.contextOk
    };
    m.missingItems = evalRes.missingItems;
    m.status = markPending ? 'pending_photo' : '待處理';

    // 自動補標題
    if (!m.title || m.title === '新外勤任務') {
      m.title = m.roadName || m.locationClue || (m.brand ? `${m.brand} 物件` : '未命名');
    }

    const thumb = (m.photos[0] && m.photos[0].thumbUrl) || '';

    // 準備打包資料（分開傳 photos，不將 Base64 寫入 _missions_index.json）
    const photosPayload = m.photos.map((p, idx) => ({
      photoId: p.photoId || ('P' + String(idx + 1).padStart(3, '0')),
      fileId: p.fileId || '',
      role: p.role || '其他',
      clarity: p.clarity || 'clear',
      clarityNote: p.clarityNote || '',
      sizeKB: p.sizeKB || 0,
      uploadStatus: 'uploading',
      mimeType: p.mimeType || 'image/jpeg',
      capturedAt: p.capturedAt || '',
      microThumb: p.microThumb || p.thumbUrl || '',
      base64: p.base64 || ''
    }));

    const geoCD = extractCityDistrict([m.primaryLocation, m.locationClue, m.geocodedAddress, m.roadName]);
    const cleanMissionMeta = {
      id: m.id,
      title: m.title,
      type: m.sourceType || '現場觀察',
      sourceType: m.sourceType || '現場觀察',
      brand: m.brand || '',
      contact: m.contact || '',
      phone: m.phone || '',
      rawText: m.rawText || '',
      city: m.city || geoCD.city || '',
      district: m.district || geoCD.district || '',
      road: m.roadName || '',
      roadName: m.roadName || '',
      addressOrIntersection: m.locationClue || '',
      locationClue: m.locationClue || '',
      primaryLocation: m.primaryLocation || m.locationClue || m.roadName || m.geocodedAddress || '',
      locationSource: m.locationSource || (m.locationClue || m.roadName ? 'photo' : (m.geocodedAddress ? 'gps' : '')),
      locationVerified: Boolean(m.locationVerified),
      gpsLocation: m.gpsLocation || m.gps || null,
      geocodedAddress: m.geocodedAddress || '',
      note: m.fieldNote || '',
      fieldNote: m.fieldNote || '',
      sceneSignals: Array.isArray(m.sceneSignals) ? m.sceneSignals : [],
      agentAngle: m.agentAngle || '',
      nextCheck: m.nextCheck || '',
      gps: m.gps || null,
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      status: m.status,
      checks: m.checks,
      missingItems: m.missingItems,
      crmImportedAt: '',
      crmRefId: ''
    };

    if (isLiveMode()) {
      // 上傳前先詢問是否進行「AI 任務組綜合判斷」（依目前任務組全部照片與已填欄位進行綜合判斷，不留歷史紀錄）
      const aiFlow = await promptAndMaybeRunMissionAi(cleanMissionMeta, photosPayload);
      if (!aiFlow.proceed) return;
      if (aiFlow.applyAi && aiFlow.fieldAnalysis) {
        applyFieldAnalysisToMission(cleanMissionMeta, aiFlow.fieldAnalysis);
      }
      setBusy(true, '打包歸檔至 Google 硬碟...', `正在上傳 ${photosPayload.length} 張壓縮照片與任務摘要`);
      try {
        const res = await callGas('archiveMission', {
          mission: cleanMissionMeta,
          photos: photosPayload
        }, 60000);

        if (thumb) {
          res.mission.microThumb = thumb;
          await dbSet('thumbs', res.mission.id, thumb);
        }
        if (Array.isArray(res.mission.photos)) {
          res.mission.photos.forEach((rp, idx) => {
            if (m.photos[idx] && m.photos[idx].thumbUrl) {
              rp.microThumb = m.photos[idx].thumbUrl;
            }
          });
        }
        state.missions.unshift(res.mission); state.total = (state.total || 0) + 1;
        saveRecent10Cache(state.missions);
        await dbSet('kv', 'cachedLiveMissions', state.missions);
        state.draft = null;
        await dbDel('kv', 'draft');
        showToast(`已歸檔：${res.mission.folderName}`, 'ok');
        state.activeMission = res.mission;
        state.isDraftMode = false;
        showView('home');
        renderHome();
      } catch (err) {
        // 弱網保護：自動放入待上傳佇列
        state.queue.push({
          mission: cleanMissionMeta,
          photos: photosPayload,
          thumbUrl: thumb,
          failedAt: new Date().toISOString(),
          lastError: err.message
        });
        await dbSet('kv', 'queue', state.queue);
        state.draft = null;
        await dbDel('kv', 'draft');
        showToast('收訊不佳，已保存至待補上傳佇列，照片不會遺失！', 'warn');
        showView('home');
        renderHome();
      } finally {
        setBusy(false);
      }
    } else {
      // 尚未設定雲端時放入待補上傳佇列，避免遺失照片
      state.queue.push({
        mission: cleanMissionMeta,
        photos: photosPayload,
        thumbUrl: thumb,
        failedAt: new Date().toISOString(),
        lastError: '尚未設定 GAS 網址與存取密鑰'
      });
      await dbSet('kv', 'queue', state.queue);
      state.draft = null;
      await dbDel('kv', 'draft');
      showToast('尚未設定雲端，已先保存至待補上傳佇列', 'warn');
      showView('home');
      renderHome();
    }
  }

  async function retryUploadQueue() {
    if (!isLiveMode()) {
      showToast('請先於「☁ 雲端設定」填寫 GAS 網址與存取密鑰', 'warn');
      return;
    }
    if (state.queue.length === 0) return;

    setBusy(true, '補上傳佇列中...', `共 ${state.queue.length} 筆任務`);
    const remaining = [];
    let okCount = 0;

    for (const item of state.queue) {
      try {
        const res = await callGas('archiveMission', {
          mission: item.mission,
          photos: item.photos
        }, 60000);
        if (item.thumbUrl) await dbSet('thumbs', res.mission.id, item.thumbUrl);
        const alreadyExists = state.missions.some((x) => x.id === res.mission.id);
        if (!res.deduplicated && !alreadyExists) {
          state.missions.unshift(res.mission);
          state.total = (state.total || 0) + 1;
        }
        okCount++;
      } catch (err) {
        item.lastError = err.message;
        remaining.push(item);
      }
    }

    state.queue = remaining;
    await dbSet('kv', 'queue', state.queue);
    if (okCount > 0) {
      state.missions = sortMissionsDesc(state.missions);
      saveRecent10Cache(state.missions);
      await dbSet('kv', 'cachedLiveMissions', state.missions);
    }
    setBusy(false);
    renderHome();

    if (okCount > 0 && remaining.length === 0) {
      showToast(`已成功補上傳 ${okCount} 筆任務！`, 'ok');
    } else if (okCount > 0) {
      showToast(`成功 ${okCount} 筆，仍有 ${remaining.length} 筆待重試`, 'warn');
    } else {
      showToast('補上傳失敗，請確認網路或 GAS 設定', 'err');
    }
  }

  function estimateQueueBytes(queue) {
    try {
      return new Blob([JSON.stringify(queue || [])]).size;
    } catch (_) {
      return JSON.stringify(queue || []).length;
    }
  }

  function exportQueueBackup() {
    if (!state.queue || state.queue.length === 0) {
      showToast('目前沒有待上傳任務可匯出', 'warn');
      return;
    }
    const payload = {
      app: 'C.C.LIN.外勤隨手拍募集系統',
      schemaVersion: '1.0.10',
      exportedAt: new Date().toISOString(),
      items: state.queue
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cclin-scout-queue-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已匯出待上傳備份（含照片／GPS／電話，請妥善保存勿外流）', 'ok');
  }

  async function importQueueBackup(file) {
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      showToast('備份檔超過 25 MB 上限，請分批匯入以免瀏覽器當機', 'err');
      return;
    }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const items = Array.isArray(parsed && parsed.items) ? parsed.items : [];
      if (items.length === 0) {
        showToast('備份檔格式不符或沒有任務資料', 'err');
        return;
      }

      const existingIds = new Set([
        ...state.queue.map((q) => q.mission && q.mission.id).filter(Boolean),
        ...state.missions.map((m) => m.id).filter(Boolean)
      ]);

      const toAdd = [];
      let skippedDup = 0;
      let invalidCount = 0;

      for (const item of items) {
        const m = item && item.mission;
        const photos = item && Array.isArray(item.photos) ? item.photos : null;
        if (!m || !m.id || !photos) { invalidCount++; continue; }
        const photosOk = photos.every((ph) => ph && typeof ph.base64 === 'string' && ph.base64.length > 20);
        if (!photosOk) { invalidCount++; continue; }
        if (existingIds.has(m.id)) { skippedDup++; continue; }
        existingIds.add(m.id);
        toAdd.push(item);
      }

      if (toAdd.length === 0) {
        showToast(`檢查完成：略過重複 ${skippedDup} 筆、無效 ${invalidCount} 筆，無新任務可匯入`, 'warn');
        return;
      }

      const ok = confirm(
        `備份檢查完成（含完整照片資料）：\n` +
        `• 可匯入新任務：${toAdd.length} 筆\n` +
        `• 略過重複 ID：${skippedDup} 筆\n` +
        (invalidCount > 0 ? `• 略過不完整項目：${invalidCount} 筆\n` : '') +
        `\n確定寫入本機待上傳佇列嗎？`
      );
      if (!ok) return;

      state.queue = state.queue.concat(toAdd);
      await dbSet('kv', 'queue', state.queue);
      renderHome();
      showToast(`已還原 ${toAdd.length} 筆待上傳任務（略過重複 ${skippedDup} 筆）`, 'ok');
    } catch (err) {
      showToast('匯入失敗：JSON 解析錯誤或檔案損毀', 'err');
    }
  }

  async function saveArchivedMissionUpdates(silent = true, explicitMission = null) {
    const m = explicitMission || state.activeMission;
    if (!m || (!explicitMission && state.isDraftMode)) return;
    if (!explicitMission) syncFormToActiveMission();

    const geoCD = extractCityDistrict([m.primaryLocation, m.locationClue, m.addressOrIntersection, m.geocodedAddress, m.roadName, m.road]);
    if (!m.city && geoCD.city) m.city = geoCD.city;
    if (!m.district && geoCD.district) m.district = geoCD.district;

    const updates = {
      title: m.title,
      type: m.sourceType || m.type || '',
      sourceType: m.sourceType || m.type || '',
      brand: m.brand,
      contact: m.contact,
      phone: m.phone,
      rawText: m.rawText,
      city: m.city || geoCD.city || '',
      district: m.district || geoCD.district || '',
      road: m.roadName || m.road || '',
      roadName: m.roadName || m.road || '',
      addressOrIntersection: m.locationClue || m.addressOrIntersection || '',
      locationClue: m.locationClue || m.addressOrIntersection || '',
      primaryLocation: m.primaryLocation || m.locationClue || m.roadName || m.geocodedAddress || '',
      locationSource: m.locationSource || '',
      locationVerified: Boolean(m.locationVerified),
      gpsLocation: m.gpsLocation || m.gps || null,
      geocodedAddress: m.geocodedAddress,
      note: m.fieldNote || m.note || '',
      fieldNote: m.fieldNote || m.note || '',
      sceneSignals: Array.isArray(m.sceneSignals) ? m.sceneSignals : [],
      agentAngle: m.agentAngle || '',
      nextCheck: m.nextCheck || '',
      fieldAnalysis: (m.fieldAnalysis && typeof m.fieldAnalysis === 'object') ? m.fieldAnalysis : null,
      gps: m.gps,
      status: m.status,
      checks: m.checks,
      missingItems: m.missingItems
    };

    if (isLiveMode()) {
      try {
        await callGas('updateMission', { id: m.id, updates }, 25000);
        commitActiveToMissions(m);
        saveRecent10Cache(state.missions);
        await dbSet('kv', 'cachedLiveMissions', state.missions);
        state.detailDirty = false;
        updateFieldSaveButton();
        if (!silent) showToast('已更新並寫回雲端', 'ok');
        return true;
      } catch (err) {
        if (!silent) showToast('更新失敗：' + err.message, 'err');
        return false;
      }
    } else {
      commitActiveToMissions(m);
      saveRecent10Cache(state.missions);
      await dbSet('kv', 'cachedLiveMissions', state.missions);
      if (!silent) showToast('尚未設定雲端，僅更新本機快取', 'warn');
      return false;
    }
  }

  async function deleteActiveArchivedMission() {
    const m = state.activeMission;
    if (!m || state.isDraftMode) return;
    const msg = isLiveMode()
      ? `確定刪除「${m.title}」？這將連同 Google 硬碟子資料夾一起移至垃圾桶。`
      : `確定從清單刪除「${m.title}」？`;
    if (!confirm(msg)) return;

    setBusy(true, '刪除任務中...', isLiveMode() ? '同步清理 Google 硬碟資料夾' : '更新本機快取');
    try {
      if (isLiveMode()) {
        await callGas('deleteMission', { id: m.id, folderId: m.folderId || '' }, 25000);
      }
      state.missions = state.missions.filter((x) => x.id !== m.id); state.total = Math.max(0, (state.total || 1) - 1);
      saveRecent10Cache(state.missions);
      await dbDel('thumbs', m.id);
      await dbSet('kv', 'cachedLiveMissions', state.missions);
      state.activeMission = null;
      showToast('已刪除任務', 'ok');
      showView('home');
      renderHome();
    } catch (err) {
      showToast('刪除失敗：' + err.message, 'err');
    } finally {
      setBusy(false);
    }
  }

  /* ==================== Load Missions (滾動 10 筆快取＋分層轉圈＋9 秒超時) ==================== */
  function mergePreservedMicroThumbs(freshMissions, existingMissions) {
    const map = new Map();
    (existingMissions || []).forEach((em) => {
      if (em && em.id) map.set(em.id, em);
    });
    return freshMissions.map((fm) => {
      const old = map.get(fm.id);
      if (!old) return fm;
      if (!fm.microThumb && old.microThumb) fm.microThumb = old.microThumb;
      if (Array.isArray(fm.photos) && Array.isArray(old.photos)) {
        fm.photos = fm.photos.map((fp, i) => {
          const op = old.photos.find((x) => (fp.fileId && x.fileId === fp.fileId) || x.fileName === fp.fileName) || old.photos[i];
          if (op && !fp.microThumb && op.microThumb) {
            return { ...fp, microThumb: op.microThumb };
          }
          return fp;
        });
      }
      return fm;
    });
  }

  // 向雲端取一段清單（含縮圖）；舊版 GAS 不認得 listMissionsPage 時退回 listMissions
  async function fetchChunk(offset, limit, timeoutMs) {
    try {
      const res = await callGas('listMissionsPage', { offset, limit }, timeoutMs);
      const missions = Array.isArray(res.missions) ? res.missions : [];
      return { missions, total: Number(res.total) || (offset + missions.length) };
    } catch (err) {
      if (!String((err && err.message) || '').includes('未知的 action')) throw err;
      const res = await callGas('listMissions', {}, timeoutMs);
      const all = sortMissionsDesc(Array.isArray(res.missions) ? res.missions : []);
      return { missions: all.slice(offset, offset + limit), total: all.length, legacyAll: all };
    }
  }

  // 預載緩衝：目前頁 7 筆＋下一頁前 3 筆；不足時背景補 7 筆，翻頁立即有資料
  async function ensureBuffer() {
    if (!isLiveMode() || state.isFetchingMore || state.isLoadingList) return;
    const need = Math.min(state.total || 0, (state.page + 1) * PAGE_SIZE + LOOKAHEAD);
    if (state.missions.length >= need) return;
    state.isFetchingMore = true;
    try {
      const res = await fetchChunk(state.missions.length, Math.max(FETCH_CHUNK, need - state.missions.length), 12000);
      state.total = res.total;
      const have = new Set(state.missions.map((x) => x.id));
      const add = res.missions.filter((x) => !have.has(x.id));
      if (add.length === 0) { state.total = Math.min(state.total, state.missions.length); }
      state.missions = sortMissionsDesc(state.missions.concat(add));
      await dbSet('kv', 'cachedLiveMissions', state.missions);
    } catch (_) {
      // 補載失敗：不卡畫面，下次翻頁再試
    } finally {
      state.isFetchingMore = false;
      renderHome();
    }
  }

  // 搜尋時才拉完整索引（純文字，快）
  async function fetchFullIndexForSearch() {
    if (!isLiveMode() || state.fullRequested || state.missions.length >= (state.total || 0)) return;
    state.fullRequested = true;
    try {
      const res = await callGas('listMissions', {}, 15000);
      const all = sortMissionsDesc(Array.isArray(res.missions) ? res.missions : []);
      state.total = all.length;
      state.missions = mergePreservedMicroThumbs(all, state.missions);
      await dbSet('kv', 'cachedLiveMissions', state.missions);
      renderHome();
    } catch (_) {
      state.fullRequested = false;
    }
  }

  async function loadMissions(showFeedback = false) {
    state.loadError = '';

    // 1. 優先同步讀取 localStorage 最新 10 筆快取（零等待）
    const recent10 = loadRecent10Cache();
    if (state.missions.length === 0 && recent10.length > 0) {
      state.missions = recent10;
    }
    if (!state.total) state.total = state.missions.length;
    const idbCached = await dbGet('kv', 'cachedLiveMissions');
    if (Array.isArray(idbCached) && idbCached.length > state.missions.length) {
      state.missions = mergePreservedMicroThumbs(idbCached, state.missions);
    }

    if (!isLiveMode()) {
      state.isLoadingList = false;
      state.isSyncingBg = false;
      renderHome();
      return;
    }

    // 2. 分層 Loading：有快取顯示右上角小型轉圈；無快取顯示中央住商綠轉圈
    const hasCache = state.missions.length > 0;
    if (hasCache) {
      state.isSyncingBg = true;
      state.isLoadingList = false;
    } else {
      state.isLoadingList = true;
      state.isSyncingBg = false;
    }
    renderHome();
    if (showFeedback && !hasCache) setBusy(true, '同步 Google 硬碟...', '讀取 _missions_index.json');

    try {
      const res = await fetchChunk(0, RECENT_LIMIT, 9000);
      const sortedFresh = sortMissionsDesc(res.missions);
      state.total = res.total;
      // 以最新 10 筆為準，保留先前已載入、且仍在雲端的較舊資料（避免翻頁被洗掉）
      const freshIds = new Set(sortedFresh.map((x) => x.id));
      const keepOlder = state.missions.filter((x) => !freshIds.has(x.id) && sortedFresh.length > 0
        && String(x.startedAt || x.archivedAt || '') < String(sortedFresh[sortedFresh.length - 1].startedAt || sortedFresh[sortedFresh.length - 1].archivedAt || ''));
      state.missions = mergePreservedMicroThumbs(sortedFresh.concat(keepOlder), state.missions);
      state.loadError = '';
      saveRecent10Cache(state.missions);
      await dbSet('kv', 'cachedLiveMissions', state.missions);
      if (showFeedback) showToast(`已同步 ${state.missions.length} 筆任務`, 'ok');
    } catch (err) {
      const isTimeout = err && (err.name === 'AbortError' || String(err.message || '').includes('aborted'));
      state.loadError = isTimeout
        ? '連線逾時（超過 9 秒無回應），請確認網路後點重試。'
        : String(err && err.message ? err.message : err);
      if (showFeedback) showToast('連線失敗：' + state.loadError, 'warn');
    } finally {
      state.isLoadingList = false;
      state.isSyncingBg = false;
      if (showFeedback && !hasCache) setBusy(false);
      renderHome();
    }
  }

  /* ==================== Modals ==================== */
  let activeModalId = null;
  let aiConfirmResolver = null;
  let aiReviewResolver = null;

  function openModal(id) {
    $(id).classList.remove('hidden');
    if (activeModalId !== id) {
      activeModalId = id;
      try {
        history.pushState({ modalId: id }, '');
      } catch (_) {}
    }
  }

  function closeModal(id, fromPopState = false) {
    const el = $(id);
    if (el) el.classList.add('hidden');
    if (activeModalId === id) {
      activeModalId = null;
      if (!fromPopState && history.state && history.state.modalId === id) {
        try {
          history.back();
        } catch (_) {}
      }
    }
    if (id === 'modal-ai-mission-confirm' && aiConfirmResolver) {
      const fn = aiConfirmResolver;
      aiConfirmResolver = null;
      fn('cancel');
    }
    if (id === 'modal-ai-mission-review' && aiReviewResolver) {
      const fn = aiReviewResolver;
      aiReviewResolver = null;
      fn({ action: 'cancel' });
    }
  }

  function formatAiItemLines(items) {
    return (Array.isArray(items) ? items : [])
      .map((it) => {
        const txt = String((it && it.content) || '').trim();
        if (!txt) return '';
        const pids = Array.isArray(it.photoIds) && it.photoIds.length > 0 ? ` [${it.photoIds.join(', ')}]` : '';
        return txt + pids;
      })
      .filter(Boolean)
      .join('\n');
  }

  function parseAiItemLines(text, sourceType) {
    return String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
        if (match) {
          const content = match[1].trim();
          const photoIds = match[2].split(/[,\s、]+/).map((x) => x.trim()).filter(Boolean);
          return { content: content || line, photoIds, sourceType };
        }
        return { content: line, photoIds: [], sourceType };
      });
  }

  function parsePlainLines(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function askAiMissionConfirm() {
    return new Promise((resolve) => {
      aiConfirmResolver = resolve;
      openModal('modal-ai-mission-confirm');
    });
  }

  function openAiMissionReviewModal(aiOutcome) {
    const fa = (aiOutcome && aiOutcome.fieldAnalysis) || {};
    const warnEl = $('ai-review-error-banner');
    if (warnEl) {
      if (!aiOutcome || !aiOutcome.ok) {
        warnEl.textContent = `AI 綜合判斷未成功（${(aiOutcome && aiOutcome.error) || '連線逾時或失敗'}），仍可直接確認或略過 AI 結果上傳，不影響任務保存。`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.textContent = '';
        warnEl.classList.add('hidden');
      }
    }
    $('ai-rev-discovery').value = String(fa.discovery || '');
    $('ai-rev-facts').value = formatAiItemLines(fa.facts);
    $('ai-rev-leads').value = formatAiItemLines(fa.leads);
    $('ai-rev-verify').value = (Array.isArray(fa.toVerify) ? fa.toVerify : []).join('\n');
    $('ai-rev-actions').value = (Array.isArray(fa.suggestedActions) ? fa.suggestedActions : []).join('\n');

    return new Promise((resolve) => {
      aiReviewResolver = resolve;
      openModal('modal-ai-mission-review');
    });
  }

  async function runMissionAiAnalysis(missionMeta, photosForAi) {
    try {
      const resp = await callGas('analyzeMission', {
        id: missionMeta.id || '',
        mission: missionMeta,
        photos: Array.isArray(photosForAi) ? photosForAi : []
      }, 30000);
      if (resp && resp.ok && resp.fieldAnalysis) {
        return { ok: true, fieldAnalysis: resp.fieldAnalysis };
      }
      return {
        ok: false,
        error: (resp && resp.error) || 'AI 未回傳有效判斷結果',
        fieldAnalysis: {
          facts: [], leads: [], toVerify: [], discovery: '', suggestedActions: [],
          analysisStatus: 'failed',
          analyzedAt: new Date().toISOString()
        }
      };
    } catch (err) {
      return {
        ok: false,
        error: String((err && err.message) || err),
        fieldAnalysis: {
          facts: [], leads: [], toVerify: [], discovery: '', suggestedActions: [],
          analysisStatus: 'failed',
          analyzedAt: new Date().toISOString()
        }
      };
    }
  }

  function applyFieldAnalysisToMission(target, fieldAnalysis) {
    if (!target || !fieldAnalysis) return;
    // 僅保留最新一次判斷結果，不保存任何歷史紀錄
    target.fieldAnalysis = fieldAnalysis;
    if (fieldAnalysis.discovery) {
      target.agentAngle = fieldAnalysis.discovery;
      if (state.activeMission === target && $('field-agent-angle')) {
        $('field-agent-angle').value = target.agentAngle;
      }
    }
    if (Array.isArray(fieldAnalysis.toVerify) && fieldAnalysis.toVerify.length > 0) {
      target.nextCheck = fieldAnalysis.toVerify.slice(0, 2).join('；');
      if (state.activeMission === target && $('field-next-check')) {
        $('field-next-check').value = target.nextCheck;
      }
    }
  }

  async function promptAndMaybeRunMissionAi(missionMeta, photosForAi) {
    const choice = await askAiMissionConfirm();
    if (choice === 'cancel') return { proceed: false, applyAi: false };
    if (choice === 'no') return { proceed: true, applyAi: false };

    setBusy(true, 'AI 任務組綜合判斷中...', '依目前任務組全部照片與已填欄位進行綜合判斷（不留歷史紀錄）');
    let aiOutcome;
    try {
      aiOutcome = await runMissionAiAnalysis(missionMeta, photosForAi);
    } finally {
      setBusy(false);
    }

    const rev = await openAiMissionReviewModal(aiOutcome);
    if (rev.action === 'cancel') return { proceed: false, applyAi: false };
    if (rev.action === 'skip') return { proceed: true, applyAi: false };
    return { proceed: true, applyAi: true, fieldAnalysis: rev.fieldAnalysis };
  }

  function openIntersectionModal() {
    $('input-road-a').value = '';
    $('input-road-b').value = '';
    $('intersection-preview-text').textContent = '請輸入兩條路名';
    openModal('modal-intersection');
    setTimeout(() => $('input-road-a').focus(), 100);
  }

  function updateIntersectionPreview() {
    const a = $('input-road-a').value.trim();
    const b = $('input-road-b').value.trim();
    if (a && b) {
      $('intersection-preview-text').textContent = `${a} × ${b} 路口`;
    } else if (a || b) {
      $('intersection-preview-text').textContent = `${a || b} 路口`;
    } else {
      $('intersection-preview-text').textContent = '請輸入兩條路名';
    }
  }

  function generateRandomToken(length = 24) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < length; i++) {
      out += chars[bytes[i] % chars.length];
    }
    return out;
  }

  function updateGasCodePreview() {
    const pre = $('gas-code-preview');
    if (!pre) return;
    const tok = $('set-token').value.trim() || '__AUTO_INJECTED_TOKEN__';
    if (typeof window.buildGasScript === 'function') {
      pre.textContent = window.buildGasScript(tok);
    } else {
      pre.textContent = '// 無法載入 GAS 腳本範本（gas-template.js）';
    }
  }

  function updateCloudStatusPill() {
    const pill = $('crm-cloud-status-pill');
    if (!pill) return;
    const live = isLiveMode();
    pill.textContent = live ? '已設定雲端' : '未設定雲端';
    pill.classList.toggle('is-unconfigured', !live);
  }

  function openSettingsModal() {
    $('set-gas-url').value = state.settings.gasUrl;
    $('set-token').value = state.settings.token;
    $('settings-test-result').classList.add('hidden');
    updateCloudStatusPill();
    updateGasCodePreview();
    openModal('modal-settings');
  }

  /* ==================== Event Binding ==================== */
  function bindEvents() {
    // Home controls
    $('btn-start-mission').addEventListener('click', startNewMission);
    $('banner-draft').addEventListener('click', openDraftMission);
    $('btn-retry-queue').addEventListener('click', retryUploadQueue);
    if ($('btn-export-queue')) $('btn-export-queue').addEventListener('click', exportQueueBackup);
    if ($('btn-import-queue')) $('btn-import-queue').addEventListener('click', () => $('input-import-queue').click());
    if ($('btn-import-queue-settings')) $('btn-import-queue-settings').addEventListener('click', () => { closeModal('modal-settings'); $('input-import-queue').click(); });
    if ($('input-import-queue')) {
      $('input-import-queue').addEventListener('change', async (e) => {
        const f = e.target.files && e.target.files[0];
        if (f) await importQueueBackup(f);
        e.target.value = '';
      });
    }
    $('btn-refresh-list').addEventListener('click', () => loadMissions(true));
    $('btn-open-settings').addEventListener('click', openSettingsModal);
    $('btn-conn-badge').addEventListener('click', openSettingsModal);

    // Search
    $('input-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      $('btn-clear-search').classList.toggle('hidden', !state.searchQuery);
      renderHome();
      if (state.searchQuery.trim()) fetchFullIndexForSearch();
    });
    $('btn-clear-search').addEventListener('click', () => {
      state.searchQuery = '';
      state.page = 0;
      $('input-search').value = '';
      $('btn-clear-search').classList.add('hidden');
      renderHome();
    });

    // Status filter pills
    $('filter-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-pill');
      if (!btn) return;
      state.filterStatus = btn.dataset.status || 'all';
      document.querySelectorAll('#filter-pills .filter-pill').forEach((p) => {
        p.classList.toggle('active', p === btn);
      });
      renderHome();
    });

    // Open archived mission card
    $('mission-list').addEventListener('click', (e) => {
      const card = e.target.closest('[data-open-mission]');
      if (!card) return;
      openArchivedMission(card.dataset.openMission);
    });

    // Detail Header（立即切頁、零等待；已歸檔任務修改需點「更新」按鈕才上傳雲端）
    $('btn-back-home').addEventListener('click', () => {
      const wasDraft = state.isDraftMode;
      const wasDirty = state.detailDirty;

      if (wasDraft && wasDirty) {
        syncFormToActiveMission();
        persistDraft();
      }

      // 立即切換回首頁並渲染本機快取（絕不自動上傳或 await GAS API）
      state.detailDirty = false;
      showView('home');
      renderHome();
    });

    // Photo capture & gallery
    $('btn-take-photo').addEventListener('click', () => $('input-camera').click());
    $('btn-pick-gallery').addEventListener('click', () => $('input-gallery').click());
    $('input-camera').addEventListener('change', (e) => handleFilesSelected(e.target.files));
    $('input-gallery').addEventListener('change', (e) => handleFilesSelected(e.target.files));

    // Photo strip inline role edit & delete (進行中草稿模式)
    $('photo-strip').addEventListener('change', async (e) => {
      const sel = e.target.closest('[data-photo-role-idx]');
      if (!sel || !state.isDraftMode || !state.draft) return;
      const idx = Number(sel.dataset.photoRoleIdx);
      const p = state.draft.photos[idx];
      if (!p) return;
      p.role = sel.value;
      await persistDraft();
      renderMissionDetail();
      showToast(`已改為【${p.role}】`, 'ok');
    });
    $('photo-strip').addEventListener('click', async (e) => {
      const delBtn = e.target.closest('[data-photo-del-idx]');
      if (!delBtn || !state.isDraftMode || !state.draft) return;
      const idx = Number(delBtn.dataset.photoDelIdx);
      if (!confirm('要刪除這張照片嗎？')) return;
      state.draft.photos.splice(idx, 1);
      await persistDraft();
      renderMissionDetail();
      showToast('已刪除照片', 'ok');
    });

    // Quick hint buttons
    $('hints-quick-actions').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-hint-action]');
      if (!btn) return;
      const act = btn.dataset.hintAction;
      if (act === 'capture') $('input-camera').click();
      if (act === 'intersection') openIntersectionModal();
      if (act === 'gps' && state.activeMission) captureGps(state.activeMission);
      if (act === 'focus-note') $('field-note').focus();
    });

    // Explicit "更新" button for manual field edits（先詢問是否進行 AI 任務組綜合判斷，再寫回雲端 _missions_index.json）
    $('btn-update-fields').addEventListener('click', async () => {
      if (!state.activeMission) return;
      if (state.isDraftMode) {
        syncFormToActiveMission();
        await persistDraft();
        state.detailDirty = false;
        updateFieldSaveButton();
        showToast('已暫存修改（結束任務歸檔時會整包寫入雲端）', 'ok');
        return;
      }

      syncFormToActiveMission();
      const m = state.activeMission;

      if (isLiveMode()) {
        const photosForAi = (Array.isArray(m.photos) ? m.photos : []).map((p, idx) => ({
          photoId: p.photoId || ('P' + String(idx + 1).padStart(3, '0')),
          fileId: p.fileId || '',
          base64: p.base64 || '',
          mimeType: p.mimeType || 'image/jpeg',
          role: p.role || '其他',
          clarity: p.clarity || 'clear',
          capturedAt: p.capturedAt || ''
        }));
        const aiFlow = await promptAndMaybeRunMissionAi(m, photosForAi);
        if (!aiFlow.proceed) return;
        if (aiFlow.applyAi && aiFlow.fieldAnalysis) {
          applyFieldAnalysisToMission(m, aiFlow.fieldAnalysis);
        }
      }

      updateFieldSaveButton(true);
      try {
        const ok = await saveArchivedMissionUpdates(false, m);
        if (ok && state.activeMission && state.activeMission.id === m.id) {
          renderMissionDetail();
        }
      } finally {
        updateFieldSaveButton(false);
      }
    });

    // AI Mission Confirm & Review modal actions
    $('btn-ai-confirm-yes').addEventListener('click', () => {
      const fn = aiConfirmResolver;
      aiConfirmResolver = null;
      closeModal('modal-ai-mission-confirm');
      if (fn) fn('yes');
    });
    $('btn-ai-confirm-no').addEventListener('click', () => {
      const fn = aiConfirmResolver;
      aiConfirmResolver = null;
      closeModal('modal-ai-mission-confirm');
      if (fn) fn('no');
    });
    $('btn-ai-review-apply').addEventListener('click', () => {
      const discovery = $('ai-rev-discovery').value.trim();
      const facts = parseAiItemLines($('ai-rev-facts').value, 'observed');
      const leads = parseAiItemLines($('ai-rev-leads').value, 'inferred');
      const toVerify = parsePlainLines($('ai-rev-verify').value);
      const suggestedActions = parsePlainLines($('ai-rev-actions').value);
      const hasAny = Boolean(discovery || facts.length || leads.length || toVerify.length || suggestedActions.length);
      const fieldAnalysis = {
        facts,
        leads,
        toVerify,
        discovery,
        suggestedActions,
        analysisStatus: hasAny ? 'completed' : 'failed',
        analyzedAt: new Date().toISOString()
      };
      const fn = aiReviewResolver;
      aiReviewResolver = null;
      closeModal('modal-ai-mission-review');
      if (fn) fn({ action: 'apply', fieldAnalysis });
    });
    $('btn-ai-review-skip').addEventListener('click', () => {
      const fn = aiReviewResolver;
      aiReviewResolver = null;
      closeModal('modal-ai-mission-review');
      if (fn) fn({ action: 'skip' });
    });

    // Source type chips（已歸檔任務僅先改本機表單狀態，點「更新」才上傳雲端）
    $('source-type-chips').addEventListener('click', async (e) => {
      const chip = e.target.closest('.choice-chip');
      if (!chip || !state.activeMission) return;
      state.activeMission.sourceType = chip.dataset.value;
      state.detailDirty = true;
      document.querySelectorAll('#source-type-chips .choice-chip').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
      if (state.isDraftMode) await persistDraft();
      else updateFieldSaveButton();
    });

    // Editable fields（草稿模式自動本機暫存；已歸檔模式不自動上傳，需點「更新」按鈕）
    const fieldIds = [
      'field-title', 'field-brand', 'field-contact', 'field-phone',
      'field-rawtext', 'field-location', 'field-road', 'field-note',
      'field-agent-angle', 'field-next-check', 'field-status'
    ];
    let saveDebounce = null;
    fieldIds.forEach((fid) => {
      const el = $(fid);
      el.addEventListener('input', () => {
        if ((fid === 'field-location' || fid === 'field-road') && state.activeMission) {
          state.activeMission.locationSource = 'manual';
          state.activeMission.locationVerified = true;
        }
        syncFormToActiveMission();
        if (state.isDraftMode) {
          clearTimeout(saveDebounce);
          saveDebounce = setTimeout(() => persistDraft(), 450);
        }
      });
      el.addEventListener('change', () => {
        syncFormToActiveMission();
        if (state.isDraftMode) persistDraft();
      });
    });

    // GPS actions
    $('btn-get-gps').addEventListener('click', () => {
      if (state.activeMission) captureGps(state.activeMission, false);
    });
    $('btn-geocode').addEventListener('click', () => {
      if (state.activeMission) reverseGeocodeMission(state.activeMission, false);
    });

    // Intersection helper
    $('btn-open-intersection').addEventListener('click', openIntersectionModal);
    $('input-road-a').addEventListener('input', updateIntersectionPreview);
    $('input-road-b').addEventListener('input', updateIntersectionPreview);
    $('btn-apply-intersection').addEventListener('click', async () => {
      const a = $('input-road-a').value.trim();
      const b = $('input-road-b').value.trim();
      if (!a && !b) {
        showToast('請至少輸入一條路名', 'warn');
        return;
      }
      const desc = a && b ? `${a} × ${b} 路口` : `${a || b} 路口`;
      $('field-location').value = desc;
      if (!$('field-road').value.trim()) {
        $('field-road').value = a || b;
      }
      if (state.activeMission) {
        state.activeMission.locationSource = 'manual';
        state.activeMission.locationVerified = true;
      }
      syncFormToActiveMission();
      if (state.isDraftMode) {
        await persistDraft();
        showToast('已套用路口資訊', 'ok');
      } else {
        showToast('已套用路口資訊（請點「更新」同步至雲端）', 'ok');
      }
      closeModal('modal-intersection');
    });

    // Bottom bar: active
    $('btn-abandon-mission').addEventListener('click', abandonDraft);
    $('btn-finish-pending').addEventListener('click', () => finishAndArchive(true));
    $('btn-finish-archive').addEventListener('click', () => finishAndArchive(false));

    // Bottom bar: archived
    $('btn-mark-ready').addEventListener('click', async () => {
      if (!state.activeMission) return;
      state.activeMission.status = 'ready_to_pitch';
      $('field-status').value = 'ready_to_pitch';
      $('btn-mark-ready').textContent = '✓ 已可開發';
      await saveArchivedMissionUpdates(false);
    });
    $('btn-delete-mission').addEventListener('click', deleteActiveArchivedMission);

    // Settings Modal (☁ 雲端設定 - CRM 簡潔風格)
    document.querySelectorAll('[data-toggle-both-secrets]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const urlEl = $('set-gas-url');
        const tokEl = $('set-token');
        const show = urlEl.type === 'password' || tokEl.type === 'password';
        urlEl.type = show ? 'text' : 'password';
        tokEl.type = show ? 'text' : 'password';
        btn.textContent = show ? '隱藏密鑰' : '顯示密鑰';
      });
    });

    $('btn-gen-token').addEventListener('click', () => {
      const tok = generateRandomToken(24);
      const input = $('set-token');
      input.value = tok;
      input.type = 'text';
      updateGasCodePreview();
      showToast('已產生 24 碼隨機密鑰（已自動代入腳本預覽）', 'ok');
    });

    $('set-token').addEventListener('input', updateGasCodePreview);

    $('gas-guide-details').addEventListener('toggle', (e) => {
      const chev = e.target.querySelector('.guide-chevron');
      if (chev) chev.textContent = e.target.open ? '收合 ▴' : '展開 ▾';
      if (e.target.open) updateGasCodePreview();
    });

    $('btn-copy-gas').addEventListener('click', async () => {
      let tok = $('set-token').value.trim();
      if (!tok) {
        tok = generateRandomToken(24);
        $('set-token').value = tok;
        $('set-token').type = 'text';
        updateGasCodePreview();
      }
      const script = typeof window.buildGasScript === 'function'
        ? window.buildGasScript(tok)
        : '';
      if (!script) {
        showToast('無法載入 GAS 腳本範本', 'err');
        return;
      }
      try {
        await navigator.clipboard.writeText(script);
        showToast('✓ 已複製 Code.gs（已自動帶入密鑰）', 'ok');
      } catch (_) {
        const ta = document.createElement('textarea');
        ta.value = script;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('✓ 已複製 Code.gs（已自動帶入密鑰）', 'ok');
      }
    });

    $('btn-save-test-settings').addEventListener('click', async () => {
      const url = $('set-gas-url').value.trim();
      const tok = $('set-token').value.trim();
      const out = $('settings-test-result');
      out.classList.remove('hidden', 'ok', 'err');

      state.settings.gasUrl = url;
      state.settings.token = tok;
      saveSettings();
      updateCloudStatusPill();

      if (!url || !tok) {
        out.classList.add('err');
        out.textContent = '請先填寫 Google Apps Script 網址與專屬密鑰。';
        await loadMissions(false);
        return;
      }

      out.textContent = '連線測試中...';
      try {
        const res = await callGas('ping', {}, 15000);
        out.classList.add('ok');
        const geminiText = res.geminiConfigured ? 'Gemini 金鑰已設定' : '⚠️ Gemini 金鑰尚未設定';
        out.textContent = `✓ 連線正常｜${geminiText}｜Drive 資料夾就緒（${res.missionCount} 筆）`;
        showToast('連線測試成功！', 'ok');
        await loadMissions(false);
      } catch (err) {
        out.classList.add('err');
        out.textContent = '連線失敗：' + err.message;
        showToast('連線失敗：' + err.message, 'err');
      }
    });

    // Generic modal close
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) closeModal(bd.id);
      });
    });

    // 支援手機系統返回手勢關閉彈窗
    window.addEventListener('popstate', () => {
      if (activeModalId) {
        closeModal(activeModalId, true);
      }
    });

    // Online / offline listeners
    window.addEventListener('online', updateConnectionBadge);
    window.addEventListener('offline', updateConnectionBadge);
  }

  /* ==================== Password Gate (兩層式簡易密碼鎖) ==================== */
  function sha256Fallback(str) {
    const bytes = new TextEncoder().encode(str);
    const K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
    ];
    const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const l = bytes.length;
    const total = (((l + 9 + 63) >> 6) << 6);
    const buf = new Uint8Array(total);
    buf.set(bytes);
    buf[l] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(total - 8, Math.floor((l * 8) / 4294967296));
    dv.setUint32(total - 4, (l * 8) >>> 0);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    const w = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const mj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + mj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map((x) => x.toString(16).padStart(8, '0')).join('');
  }

  async function sha256Hex(str) {
    try {
      if (window.crypto && window.crypto.subtle) {
        const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
        return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (_) {}
    return sha256Fallback(str);
  }

  function isGateUnlocked() {
    if (!SCOUT_GATE_SHA256) return true;
    try {
      return localStorage.getItem(GATE_TRUSTED_KEY) === '1' || sessionStorage.getItem(GATE_SESSION_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function revealApp() {
    document.documentElement.classList.remove('scout-locked');
    const root = $('scout-gate-root');
    if (root) { root.classList.add('hidden'); root.innerHTML = ''; }
  }

  // 第 1 層：輸入密碼；第 2 層：是否保存此設備。通過後 resolve。
  function showGate() {
    return new Promise((resolve) => {
      const root = $('scout-gate-root');
      root.classList.remove('hidden');
      root.innerHTML = `
        <form class="gate-card" id="gate-form" autocomplete="off">
          <h2>外勤隨手拍</h2>
          <p id="gate-sub">請輸入密碼</p>
          <div id="gate-step1">
            <input id="gate-pass" class="gate-input" type="password" placeholder="密碼" autocomplete="new-password" data-lpignore="true" autocapitalize="off" autocorrect="off" spellcheck="false" />
            <p id="gate-error" class="gate-error"></p>
            <button type="submit" id="gate-submit" class="gate-btn">解鎖</button>
          </div>
          <div id="gate-step2" class="hidden">
            <label class="gate-check"><input type="checkbox" id="gate-remember" /> 保存此設備（下次免輸入密碼）</label>
            <button type="submit" id="gate-enter" class="gate-btn">進入</button>
          </div>
        </form>`;
      let step = 1;
      const pass = $('gate-pass');
      setTimeout(() => pass.focus(), 50);
      $('gate-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (step === 1) {
          const btn = $('gate-submit');
          btn.disabled = true;
          const hex = await sha256Hex(pass.value.trim());
          btn.disabled = false;
          if (hex !== SCOUT_GATE_SHA256) {
            $('gate-error').textContent = '密碼不正確';
            pass.select();
            return;
          }
          step = 2;
          $('gate-step1').classList.add('hidden');
          $('gate-step2').classList.remove('hidden');
          $('gate-sub').textContent = '驗證成功';
        } else {
          try {
            sessionStorage.setItem(GATE_SESSION_KEY, '1');
            if ($('gate-remember').checked) localStorage.setItem(GATE_TRUSTED_KEY, '1');
            else localStorage.removeItem(GATE_TRUSTED_KEY);
          } catch (_) {}
          revealApp();
          resolve();
        }
      });
    });
  }

  function lockCurrentDevice() {
    try {
      localStorage.removeItem(GATE_TRUSTED_KEY);
      sessionStorage.removeItem(GATE_SESSION_KEY);
    } catch (_) {}
    window.location.reload();
  }

  /* ==================== Init ==================== */
  async function init() {
    loadSettings();
    bindEvents();
    const lockBtn = $('btn-lock-device');
    if (lockBtn) lockBtn.addEventListener('click', lockCurrentDevice);

    if (!isGateUnlocked()) {
      await showGate();
    } else {
      revealApp();
    }
    await bootApp();
  }

  async function bootApp() {

    // 秒開：同步載入 localStorage 最新 10 筆快取並立刻渲染
    const instantRecent = loadRecent10Cache();
    if (instantRecent.length > 0) {
      state.missions = instantRecent;
    }
    renderHome();

    try {
      state.db = await openDB();
      // 自動清理舊版殘留的 demoMissions 快取
      await dbDel('kv', 'demoMissions');
      state.draft = await dbGet('kv', 'draft');
      const q = await dbGet('kv', 'queue');
      state.queue = Array.isArray(q) ? q : [];
    } catch (_) {
      // fallback without IndexedDB
    }

    try {
      await loadMissions(false);
    } catch (_) {
      renderHome();
    }

    // Register Service Worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
