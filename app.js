/* =========================================================
   cclin-field-scout (外勤隨手拍) v1.0.0-beta
   純前端 PWA 核心邏輯
   ========================================================= */

(() => {
  'use strict';

  const SETTINGS_KEY = 'cclin_fs_settings_v1';
  const DB_NAME = 'cclin_field_scout_db';
  const DB_VERSION = 1;
  const MAX_EDGE = 1024;
  const JPEG_QUALITY = 0.74;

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
      token: '',
      demoMode: true
    },
    missions: [],         // Archived missions (from GAS or demo store)
    draft: null,          // Active in-progress mission (stored locally in IndexedDB)
    queue: [],            // Pending upload missions for weak-network retry
    activeMission: null,  // Currently viewed mission in detail page
    isDraftMode: false,   // True when detail page is editing active draft
    filterStatus: 'all',
    searchQuery: '',
    lightboxPhotoIndex: -1,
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
          token: String(parsed.token || '').trim(),
          demoMode: parsed.demoMode !== undefined ? Boolean(parsed.demoMode) : !parsed.gasUrl
        };
      }
    } catch (_) {
      // keep defaults
    }
    if (!state.settings.gasUrl) {
      state.settings.demoMode = true;
    }
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    updateConnectionBadge();
  }

  function isLiveMode() {
    return !state.settings.demoMode && Boolean(state.settings.gasUrl);
  }

  function updateConnectionBadge() {
    const badge = $('btn-conn-badge');
    const label = $('conn-label');
    badge.classList.remove('conn-live', 'conn-demo', 'conn-offline');
    if (isLiveMode()) {
      if (!navigator.onLine) {
        badge.classList.add('conn-offline');
        label.textContent = '離線暫存';
      } else {
        badge.classList.add('conn-live');
        label.textContent = '已連硬碟';
      }
    } else {
      badge.classList.add('conn-demo');
      label.textContent = '展示模式';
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

  /* ==================== Seed Demo Data ==================== */
  function createDemoSeedMissions() {
    const now = Date.now();
    return [
      {
        id: 'demo_m001',
        missionCode: 'M001',
        folderName: '2026-12-30_文心路三段_M001',
        folderUrl: '',
        title: '文心路三段 屋主自售看板',
        sourceType: '屋主自售',
        brand: '屋主自售',
        contact: '陳先生',
        phone: '0912-345-678',
        rawText: '售 1880萬\n權狀 42.5坪 3房2廳2衛\n含坡道平面車位',
        locationClue: '文心路三段 268 號旁',
        roadName: '文心路三段',
        geocodedAddress: '台中市西屯區文心路三段268號',
        fieldNote: '二樓陽台掛紅布條，樓下是超商轉角',
        gps: { lat: 24.1632, lng: 120.6468, accuracy: 12 },
        startedAt: new Date(now - 1000 * 60 * 95).toISOString(),
        endedAt: new Date(now - 1000 * 60 * 91).toISOString(),
        archivedAt: new Date(now - 1000 * 60 * 91).toISOString(),
        status: 'ready_to_pitch',
        checks: { clarityOk: true, locationOk: true, contextOk: true },
        missingItems: [],
        photoCount: 3,
        photos: [
          { fileName: '01_看板.jpg', role: '看板', clarity: 'clear', sizeKB: 92 },
          { fileName: '02_門牌.jpg', role: '門牌', clarity: 'clear', sizeKB: 78 },
          { fileName: '03_外觀.jpg', role: '外觀', clarity: 'clear', sizeKB: 124 }
        ],
        crmImportedAt: '',
        crmRefId: ''
      },
      {
        id: 'demo_m002',
        missionCode: 'M002',
        folderName: '2026-12-29_公益路二段_M002',
        folderUrl: '',
        title: '公益路二段 轉角店面招租',
        sourceType: '店家招租',
        brand: '林太太',
        contact: '林小姐',
        phone: '0933-888-201',
        rawText: '黃金角店出租 面寬8米 適合診所咖啡廳',
        locationClue: '',
        roadName: '公益路二段',
        geocodedAddress: '',
        fieldNote: '鐵捲門拉下來，側面有貼紅紙',
        gps: { lat: 24.1511, lng: 120.6499, accuracy: 18 },
        startedAt: new Date(now - 1000 * 60 * 60 * 18).toISOString(),
        endedAt: new Date(now - 1000 * 60 * 60 * 18 + 180000).toISOString(),
        archivedAt: new Date(now - 1000 * 60 * 60 * 18 + 180000).toISOString(),
        status: 'pending_photo',
        checks: { clarityOk: true, locationOk: false, contextOk: true },
        missingItems: ['補拍門牌或輸入路口'],
        photoCount: 1,
        photos: [
          { fileName: '01_看板.jpg', role: '看板', clarity: 'clear', sizeKB: 108 }
        ],
        crmImportedAt: '',
        crmRefId: ''
      }
    ];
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

          // 產生列表縮圖 (240px)
          const tMax = 240;
          let tw = w, th = h;
          if (Math.max(tw, th) > tMax) {
            const tr = tMax / Math.max(tw, th);
            tw = Math.round(tw * tr);
            th = Math.round(th * tr);
          }
          const tCanvas = document.createElement('canvas');
          tCanvas.width = tw;
          tCanvas.height = th;
          tCanvas.getContext('2d').drawImage(canvas, 0, 0, tw, th);
          const thumbUrl = tCanvas.toDataURL('image/jpeg', 0.65);

          resolve({
            base64: dataUrl,
            thumbUrl,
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

  /* ==================== Mock AI for Demo Mode ==================== */
  function simulateAiAnalysis(mission) {
    const count = (mission.photos || []).length;
    if (count === 1) {
      return {
        photoRole: '看板',
        clarity: 'warn',
        clarityNote: '展示模擬：看板清楚但尚無門牌與外觀照',
        sourceType: '屋主自售',
        brand: '屋主自售',
        contact: '張小姐',
        phone: '0928-123-456',
        rawText: '屋主自售 1580萬\n邊間採光佳 3房2廳 含車位',
        locationClue: mission.locationClue || '',
        roadName: mission.roadName || '中正路二段',
        hasHouseNumber: false,
        hasExterior: false,
        suggestedTitle: '中正路二段 屋主自售',
        missingHints: ['補拍門牌或輸入路口', '補拍物件外觀']
      };
    }
    if (count === 2) {
      return {
        photoRole: '門牌',
        clarity: 'clear',
        clarityNote: '門牌數字清晰可讀',
        sourceType: mission.sourceType || '屋主自售',
        brand: mission.brand || '屋主自售',
        contact: mission.contact || '張小姐',
        phone: mission.phone || '0928-123-456',
        rawText: mission.rawText || '',
        locationClue: mission.locationClue || '中正路二段 128 號',
        roadName: mission.roadName || '中正路二段',
        hasHouseNumber: true,
        hasExterior: false,
        suggestedTitle: '中正路二段128號 自售',
        missingHints: ['補拍物件外觀或填一句現場備註']
      };
    }
    return {
      photoRole: '外觀',
      clarity: 'clear',
      clarityNote: '外觀完整清晰',
      sourceType: mission.sourceType || '屋主自售',
      brand: mission.brand || '屋主自售',
      contact: mission.contact || '張小姐',
      phone: mission.phone || '0928-123-456',
      rawText: mission.rawText || '',
      locationClue: mission.locationClue || '中正路二段 128 號',
      roadName: mission.roadName || '中正路二段',
      hasHouseNumber: true,
      hasExterior: true,
      suggestedTitle: mission.title || '中正路二段128號 自售',
      missingHints: []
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
    fillIfBetter('locationClue', incomingAddr);
    fillIfBetter('roadName', incomingRoad);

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

    // Queue banner
    const qBanner = $('banner-queue');
    if (state.queue.length > 0) {
      qBanner.classList.remove('hidden');
      $('queue-count').textContent = String(state.queue.length);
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

    $('count-all').textContent = String(state.missions.length);
    if (state.missions.length === 0) {
      $('list-summary-text').textContent = '目前尚無任務';
    } else {
      $('list-summary-text').textContent = isLiveMode()
        ? `共 ${filtered.length} 筆（Google 硬碟同步）`
        : `共 ${filtered.length} 筆（展示本機資料）`;
    }

    const listEl = $('mission-list');
    if (filtered.length === 0) {
      const emptyTitle = state.missions.length === 0 ? '目前尚無任務' : '找不到符合條件的任務';
      listEl.innerHTML = `
        <div class="empty-state">
          <strong>${emptyTitle}</strong>
          <div>按上方「＋ 開始新任務」即可現場拍照辨識與歸檔。</div>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((m) => {
      const statusLabel = STATUS_LABELS[m.status] || m.status || '待查證';
      const missingCount = Array.isArray(m.missingItems) ? m.missingItems.length : 0;
      const photoCount = m.photoCount || (m.photos ? m.photos.length : 0);
      const timeStr = formatTimeCompact(m.startedAt || m.archivedAt);
      const missingHtml = missingCount > 0
        ? `<div class="missing-alert-line">⚠️ ${escapeHtml(m.missingItems[0])}</div>`
        : '';

      return `
        <button type="button" class="mission-card" data-open-mission="${escapeHtml(m.id)}">
          <div class="mission-thumb" data-thumb-id="${escapeHtml(m.id)}">
            <span>${escapeHtml(m.missionCode || '任務')}</span>
            <small>${photoCount} 張</small>
          </div>
          <div class="mission-card-body">
            <div class="mission-card-top">
              <h3 class="mission-card-title">${escapeHtml(m.title || m.roadName || '未命名任務')}</h3>
              <span class="status-tag tag-${escapeHtml(m.status || 'verifying')}">${escapeHtml(statusLabel)}</span>
            </div>
            <div class="mission-card-meta">
              ${m.brand ? `<span class="brand-pill">${escapeHtml(m.brand)}</span>` : ''}
              ${m.phone ? `<span class="phone-text">${escapeHtml(m.phone)}</span>` : ''}
            </div>
            ${missingHtml}
            <div class="mission-card-foot">
              <span>${escapeHtml(m.roadName || m.locationClue || '尚未記路名')}</span>
              <span>${escapeHtml(timeStr)}</span>
            </div>
          </div>
        </button>
      `;
    }).join('');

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
      : `已歸檔・${m.folderName || '本機展示'}`;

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
    const hasScene = signals.length > 0 || Boolean((m.agentAngle || '').trim()) || Boolean((m.nextCheck || '').trim());
    $('scene-insight-card').classList.toggle('hidden', !hasScene);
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
      $('archived-folder-name').textContent = `資料夾：${m.folderName || '（展示模式）'}`;
      $('archived-crm-slot').textContent = m.crmImportedAt
        ? `CRM 已匯入：${formatTimeShort(m.crmImportedAt)} (${m.crmRefId || ''})`
        : 'CRM 狀態：預留欄位（尚未匯入）';
    } else {
      archBox.classList.add('hidden');
    }

    // Bottom bars
    $('footer-active').classList.toggle('hidden', !isDraft);
    $('footer-archived').classList.toggle('hidden', isDraft);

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
      const src = p.thumbUrl || p.dataUrl || p.base64 || '';
      const driveUrl = getDrivePhotoUrl(p);
      const clarityClass = p.clarity === 'blurry' ? 'dot-blurry' : (p.clarity === 'warn' ? 'dot-warn' : 'dot-clear');
      const role = p.role || '看板';
      const innerImg = src
        ? `<img src="${src}" alt="${escapeHtml(role)}" loading="lazy" />`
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

  function syncFormToActiveMission() {
    const m = state.activeMission;
    if (!m) return;
    m.title = $('field-title').value.trim();
    m.brand = $('field-brand').value.trim();
    m.contact = $('field-contact').value.trim();
    m.phone = $('field-phone').value.trim();
    m.rawText = $('field-rawtext').value.trim();
    m.locationClue = $('field-location').value.trim();
    m.roadName = $('field-road').value.trim();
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
      mission.geocodedAddress = `模擬中文地址（${mission.gps.lat.toFixed(4)}, ${mission.gps.lng.toFixed(4)} 附近）`;
      if (!mission.roadName) mission.roadName = '中正路二段';
      renderMissionDetail();
      await persistDraft();
      if (!silent) showToast('展示模式：已填入模擬地址', 'ok');
      return;
    }

    if (!silent) setBusy(true, '反查中文地址...', '透過 GAS Maps.newGeocoder 查詢');
    try {
      const res = await callGas('reverseGeocode', {
        lat: mission.gps.lat,
        lng: mission.gps.lng
      }, 20000);
      mission.geocodedAddress = res.address || '';
      if (!mission.roadName && res.roadName) {
        mission.roadName = res.roadName;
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

  async function openArchivedMission(id) {
    const found = state.missions.find((m) => m.id === id);
    if (!found) return;
    state.activeMission = found;
    state.isDraftMode = false;
    showView('mission');
    renderMissionDetail();

    // 若已連線且尚未載入遠端照片內容，非同步向 GAS 拉取顯示
    if (isLiveMode() && Array.isArray(found.photos) && found.photos.length > 0 && !found.photos[0].dataUrl && found.photos[0].fileId) {
      try {
        const res = await callGas('getMissionPhotos', {
          fileIds: found.photos.map((p) => p.fileId)
        }, 25000);
        if (Array.isArray(res.photos)) {
          res.photos.forEach((rp) => {
            const target = found.photos.find((p) => p.fileId === rp.fileId);
            if (target) target.dataUrl = rp.dataUrl;
          });
          if (state.activeMission && state.activeMission.id === found.id) {
            renderPhotoStrip(found, false);
          }
        }
      } catch (_) {
        // silently ignore preview load failure on weak network
      }
    }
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

        const photoObj = {
          id: 'ph_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
          role: '看板',
          clarity: 'clear',
          clarityNote: '',
          sizeKB: compressed.sizeKB,
          mimeType: compressed.mimeType,
          base64: compressed.base64,
          dataUrl: compressed.base64,
          thumbUrl: compressed.thumbUrl,
          capturedAt: new Date().toISOString()
        };

        targetMission.photos.push(photoObj);
        if (state.isDraftMode) await persistDraft();

        // 即時 AI 判讀並合併
        if (isLiveMode()) {
          setBusy(true, 'AI 判讀中...', `已壓縮 ${compressed.sizeKB} KB，送往 Gemini 辨識並合併`);
          try {
            const aiResp = await callGas('analyzePhoto', {
              imageBase64: compressed.base64,
              mimeType: compressed.mimeType,
              existing: {
                type: targetMission.sourceType || targetMission.type || '',
                sourceType: targetMission.sourceType || targetMission.type || '',
                brand: targetMission.brand || '',
                contact: targetMission.contact || '',
                phone: targetMission.phone || '',
                rawText: targetMission.rawText || '',
                addressOrIntersection: targetMission.locationClue || targetMission.addressOrIntersection || '',
                locationClue: targetMission.locationClue || targetMission.addressOrIntersection || '',
                road: targetMission.roadName || targetMission.road || '',
                roadName: targetMission.roadName || targetMission.road || '',
                geocodedAddress: targetMission.geocodedAddress || '',
                note: targetMission.fieldNote || targetMission.note || '',
                fieldNote: targetMission.fieldNote || targetMission.note || '',
                sceneSignals: targetMission.sceneSignals || [],
                agentAngle: targetMission.agentAngle || '',
                nextCheck: targetMission.nextCheck || '',
                photoRoles: targetMission.photos.map((p) => p.role)
              }
            }, 65000);
            mergeAiResult(targetMission, photoObj, aiResp.result);
            showToast(`已辨識【${photoObj.role}】(${compressed.sizeKB}KB)`, 'ok');
          } catch (aiErr) {
            photoObj.clarity = 'warn';
            photoObj.clarityNote = aiErr.message;
            showToast('照片已保留・' + aiErr.message, 'warn');
          }
        } else {
          setBusy(true, '展示模式模擬辨識...', `已壓縮 ${compressed.sizeKB} KB`);
          await new Promise((r) => setTimeout(r, 600));
          const mockAi = simulateAiAnalysis(targetMission);
          mergeAiResult(targetMission, photoObj, mockAi);
          showToast(`展示模擬：已識別【${photoObj.role}】(${compressed.sizeKB}KB)`, 'ok');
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
                role: photoObj.role || '其他',
                clarity: photoObj.clarity || 'clear',
                clarityNote: photoObj.clarityNote || '',
                sizeKB: photoObj.sizeKB || 0,
                mimeType: photoObj.mimeType || 'image/jpeg',
                capturedAt: photoObj.capturedAt,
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
            targetMission.photoCount = targetMission.photos.length;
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
          await dbSet('kv', 'demoMissions', state.missions);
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
    const photosPayload = m.photos.map((p) => ({
      role: p.role || '其他',
      clarity: p.clarity || 'clear',
      clarityNote: p.clarityNote || '',
      sizeKB: p.sizeKB || 0,
      mimeType: p.mimeType || 'image/jpeg',
      capturedAt: p.capturedAt || '',
      base64: p.base64 || ''
    }));

    const cleanMissionMeta = {
      id: m.id,
      title: m.title,
      type: m.sourceType || '現場觀察',
      sourceType: m.sourceType || '現場觀察',
      brand: m.brand || '',
      contact: m.contact || '',
      phone: m.phone || '',
      rawText: m.rawText || '',
      road: m.roadName || '',
      roadName: m.roadName || '',
      addressOrIntersection: m.locationClue || '',
      locationClue: m.locationClue || '',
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
      setBusy(true, '打包歸檔至 Google 硬碟...', `正在上傳 ${photosPayload.length} 張壓縮照片與任務摘要`);
      try {
        const res = await callGas('archiveMission', {
          mission: cleanMissionMeta,
          photos: photosPayload
        }, 60000);

        if (thumb) await dbSet('thumbs', res.mission.id, thumb);
        state.missions.unshift(res.mission);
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
      // Demo Mode 本機歸檔
      setBusy(true, '展示模式歸檔中...', '建立本機模擬任務包與 任務摘要.txt');
      await new Promise((r) => setTimeout(r, 450));
      const seq = String(state.missions.length + 1).padStart(3, '0');
      const dateYmd = (m.startedAt || new Date().toISOString()).slice(0, 10);
      const demoRecord = {
        ...cleanMissionMeta,
        missionCode: 'M' + seq,
        folderName: `${dateYmd}_${(m.roadName || m.title || '外勤物件').replace(/\s+/g, '')}_M${seq}`,
        folderUrl: '',
        archivedAt: new Date().toISOString(),
        photoCount: m.photos.length,
        photos: m.photos.map((p, i) => ({
          fileName: `${String(i + 1).padStart(2, '0')}_${p.role || '其他'}.jpg`,
          role: p.role || '其他',
          clarity: p.clarity || 'clear',
          sizeKB: p.sizeKB || 0,
          dataUrl: p.base64
        }))
      };
      if (thumb) await dbSet('thumbs', demoRecord.id, thumb);
      state.missions.unshift(demoRecord);
      await dbSet('kv', 'demoMissions', state.missions);
      state.draft = null;
      await dbDel('kv', 'draft');
      setBusy(false);
      showToast(`展示歸檔完成：${demoRecord.missionCode}`, 'ok');
      showView('home');
      renderHome();
    }
  }

  async function retryUploadQueue() {
    if (!isLiveMode()) {
      showToast('請先於設定頁填寫 GAS Web App URL 並關閉展示模式', 'warn');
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
        state.missions.unshift(res.mission);
        okCount++;
      } catch (err) {
        item.lastError = err.message;
        remaining.push(item);
      }
    }

    state.queue = remaining;
    await dbSet('kv', 'queue', state.queue);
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

  async function saveArchivedMissionUpdates(silent = true) {
    const m = state.activeMission;
    if (!m || state.isDraftMode) return;
    syncFormToActiveMission();

    const updates = {
      title: m.title,
      type: m.sourceType || m.type || '',
      sourceType: m.sourceType || m.type || '',
      brand: m.brand,
      contact: m.contact,
      phone: m.phone,
      rawText: m.rawText,
      road: m.roadName || m.road || '',
      roadName: m.roadName || m.road || '',
      addressOrIntersection: m.locationClue || m.addressOrIntersection || '',
      locationClue: m.locationClue || m.addressOrIntersection || '',
      geocodedAddress: m.geocodedAddress,
      note: m.fieldNote || m.note || '',
      fieldNote: m.fieldNote || m.note || '',
      sceneSignals: Array.isArray(m.sceneSignals) ? m.sceneSignals : [],
      agentAngle: m.agentAngle || '',
      nextCheck: m.nextCheck || '',
      gps: m.gps,
      status: m.status,
      checks: m.checks,
      missingItems: m.missingItems
    };

    if (isLiveMode()) {
      try {
        await callGas('updateMission', { id: m.id, updates }, 25000);
        if (!silent) showToast('已同步更新至 Google 硬碟', 'ok');
      } catch (err) {
        if (!silent) showToast('同步失敗：' + err.message, 'err');
      }
    } else {
      await dbSet('kv', 'demoMissions', state.missions);
      if (!silent) showToast('已更新本機任務資料', 'ok');
    }
  }

  async function deleteActiveArchivedMission() {
    const m = state.activeMission;
    if (!m || state.isDraftMode) return;
    const msg = isLiveMode()
      ? `確定刪除「${m.title}」？這將連同 Google 硬碟子資料夾一起移至垃圾桶。`
      : `確定從展示清單刪除「${m.title}」？`;
    if (!confirm(msg)) return;

    setBusy(true, '刪除任務中...', isLiveMode() ? '同步清理 Google 硬碟資料夾' : '更新本機資料');
    try {
      if (isLiveMode()) {
        await callGas('deleteMission', { id: m.id, folderId: m.folderId || '' }, 25000);
      }
      state.missions = state.missions.filter((x) => x.id !== m.id);
      await dbDel('thumbs', m.id);
      if (!isLiveMode()) {
        await dbSet('kv', 'demoMissions', state.missions);
      }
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

  /* ==================== Load Missions ==================== */
  async function loadMissions(showFeedback = false) {
    if (isLiveMode()) {
      if (showFeedback) setBusy(true, '同步 Google 硬碟...', '讀取 _missions_index.json');
      try {
        const res = await callGas('listMissions', {}, 25000);
        state.missions = Array.isArray(res.missions) ? res.missions : [];
        await dbSet('kv', 'cachedLiveMissions', state.missions);
        if (showFeedback) showToast(`已同步 ${state.missions.length} 筆任務`, 'ok');
      } catch (err) {
        const cached = await dbGet('kv', 'cachedLiveMissions');
        state.missions = Array.isArray(cached) ? cached : [];
        if (showFeedback) showToast('連線失敗，顯示快取清單：' + err.message, 'warn');
      } finally {
        if (showFeedback) setBusy(false);
      }
    } else {
      let demo = await dbGet('kv', 'demoMissions');
      if (!Array.isArray(demo)) {
        demo = createDemoSeedMissions();
        await dbSet('kv', 'demoMissions', demo);
      }
      state.missions = demo;
    }
    renderHome();
  }

  /* ==================== Modals ==================== */
  let activeModalId = null;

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
    pill.textContent = live ? '已設定雲端' : '展示模式';
    pill.classList.toggle('is-demo', !live);
  }

  function openSettingsModal() {
    $('set-gas-url').value = state.settings.gasUrl;
    $('set-token').value = state.settings.token;
    $('set-demo-mode').checked = state.settings.demoMode;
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
    $('btn-refresh-list').addEventListener('click', () => loadMissions(true));
    $('btn-open-settings').addEventListener('click', openSettingsModal);
    $('btn-conn-badge').addEventListener('click', openSettingsModal);

    // Search
    $('input-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      $('btn-clear-search').classList.toggle('hidden', !state.searchQuery);
      renderHome();
    });
    $('btn-clear-search').addEventListener('click', () => {
      state.searchQuery = '';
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

    // Detail Header
    $('btn-back-home').addEventListener('click', async () => {
      if (state.isDraftMode) {
        syncFormToActiveMission();
        await persistDraft();
      } else {
        await saveArchivedMissionUpdates(true);
      }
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

    // Source type chips
    $('source-type-chips').addEventListener('click', async (e) => {
      const chip = e.target.closest('.choice-chip');
      if (!chip || !state.activeMission) return;
      state.activeMission.sourceType = chip.dataset.value;
      document.querySelectorAll('#source-type-chips .choice-chip').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
      if (state.isDraftMode) await persistDraft();
      else saveArchivedMissionUpdates(true);
    });

    // Editable fields autosave
    const fieldIds = [
      'field-title', 'field-brand', 'field-contact', 'field-phone',
      'field-rawtext', 'field-location', 'field-road', 'field-note',
      'field-agent-angle', 'field-next-check', 'field-status'
    ];
    let saveDebounce = null;
    fieldIds.forEach((fid) => {
      const el = $(fid);
      el.addEventListener('input', () => {
        syncFormToActiveMission();
        clearTimeout(saveDebounce);
        saveDebounce = setTimeout(() => {
          if (state.isDraftMode) persistDraft();
          else saveArchivedMissionUpdates(true);
        }, 450);
      });
      el.addEventListener('change', () => {
        syncFormToActiveMission();
        if (state.isDraftMode) persistDraft();
        else saveArchivedMissionUpdates(true);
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
      syncFormToActiveMission();
      if (state.isDraftMode) await persistDraft();
      else await saveArchivedMissionUpdates(true);
      closeModal('modal-intersection');
      showToast('已套用路口資訊', 'ok');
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
      const demo = $('set-demo-mode').checked;
      const out = $('settings-test-result');
      out.classList.remove('hidden', 'ok', 'err');

      state.settings.gasUrl = url;
      state.settings.token = tok;
      state.settings.demoMode = demo || !url;
      saveSettings();
      updateCloudStatusPill();

      // 若使用展示模式或尚未填網址，直接儲存即可
      if (state.settings.demoMode) {
        out.classList.add('ok');
        out.textContent = url
          ? '已儲存設定（目前維持展示模式，關閉即可連線正式 GAS）。'
          : '已儲存本機設定（未填網址，維持展示模式）。';
        showToast('設定已儲存', 'ok');
        await loadMissions(false);
        return;
      }

      if (!url || !tok) {
        out.classList.add('err');
        out.textContent = '請先填寫 Google Apps Script 網址與專屬密鑰。';
        return;
      }

      out.textContent = '連線測試中...';
      try {
        const res = await callGas('ping', {}, 20000);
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

    $('btn-reset-demo').addEventListener('click', async () => {
      if (!confirm('要重設本機展示任務嗎？（不會影響 Google 硬碟資料）')) return;
      const demo = createDemoSeedMissions();
      await dbSet('kv', 'demoMissions', demo);
      if (!isLiveMode()) {
        state.missions = demo;
        renderHome();
      }
      showToast('已重設展示資料', 'ok');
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

  /* ==================== Init ==================== */
  async function init() {
    loadSettings();
    try {
      state.db = await openDB();
      state.draft = await dbGet('kv', 'draft');
      const q = await dbGet('kv', 'queue');
      state.queue = Array.isArray(q) ? q : [];
    } catch (_) {
      // fallback without IndexedDB
    }

    bindEvents();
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
