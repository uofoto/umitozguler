// drive-backup.js — Bursa Manevi Atlası Google Drive (appDataFolder) Otomatik Yedekleme Modülü
(function () {
  'use strict';

  const GOOGLE_CLIENT_ID = '737017356172-tvm4nfv9b78540jhcqpo4tfuh3c2t7ca.apps.googleusercontent.com';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/userinfo.email';
  const SESSION_KEY = 'manevi-atlas-drive-session';
  const BACKUP_FILE_NAME = 'bursa-manevi-atlas-backup.json';
  const AUTO_SYNC_DELAY_MS = 6000;

  let session = loadSession();
  let tokenClient = null;
  let syncing = false;
  let autoTimer = 0;

  function loadSession() {
    try {
      const raw = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (raw && raw.accessToken && Number(raw.exp) > Date.now()) return raw;
    } catch (e) {}
    return null;
  }

  function saveSession(value) {
    session = value;
    try {
      if (value) localStorage.setItem(SESSION_KEY, JSON.stringify(value));
      else localStorage.removeItem(SESSION_KEY);
    } catch (e) {}
  }

  function notify(msg, type) {
    if (typeof showToast === 'function') showToast(msg, type || 'success');
    else console.log('[Drive Backup]', msg);
  }

  function loadGsiScript() {
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-bma-gsi]');
      if (existing) {
        if (window.google && window.google.accounts && window.google.accounts.oauth2) {
          resolve();
          return;
        }
        existing.addEventListener('load', () => resolve());
        existing.addEventListener('error', () => reject(new Error('Google giriş servisi yüklenemedi.')));
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.dataset.bmaGsi = '1';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Google giriş servisi yüklenemedi.'));
      document.head.appendChild(script);
    });
  }

  async function ensureToken(interactive) {
    if (session && session.accessToken && Number(session.exp) > Date.now() + 30000) {
      return session.accessToken;
    }
    await loadGsiScript();
    return new Promise((resolve, reject) => {
      if (!tokenClient) {
        tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: GOOGLE_CLIENT_ID,
          scope: DRIVE_SCOPE,
          callback: function () {},
        });
      }
      tokenClient.callback = async function (resp) {
        if (!resp || resp.error) {
          saveSession(null);
          renderCloudBackupUI();
          reject(new Error('Google hesabına erişim izni verilmedi.'));
          return;
        }
        let email = (session && session.email) || '';
        if (!email) {
          try {
            const uRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: 'Bearer ' + resp.access_token },
            });
            if (uRes.ok) {
              const uData = await uRes.json();
              email = uData.email || 'Google Hesabı';
            }
          } catch (e) {
            email = 'Google Hesabı';
          }
        }
        saveSession({
          accessToken: resp.access_token,
          email: email || 'Google Hesabı',
          exp: Date.now() + (Number(resp.expires_in) || 3500) * 1000,
        });
        renderCloudBackupUI();
        resolve(resp.access_token);
      };
      tokenClient.requestAccessToken({ prompt: interactive ? 'consent' : 'none' });
    });
  }

  async function driveFetch(url, options, interactive) {
    const token = await ensureToken(!!interactive);
    const headers = new Headers((options && options.headers) || {});
    headers.set('Authorization', 'Bearer ' + token);
    const res = await fetch(url, Object.assign({}, options || {}, { headers: headers }));
    if (res.status === 401) {
      saveSession(null);
      renderCloudBackupUI();
      throw new Error('Google oturum süresi doldu, lütfen tekrar bağlanın.');
    }
    if (!res.ok) {
      throw new Error('Google Drive isteği başarısız oldu (' + res.status + ').');
    }
    return res;
  }

  async function findBackupFile(interactive) {
    const q = encodeURIComponent("name = '" + BACKUP_FILE_NAME + "' and 'appDataFolder' in parents and trashed = false");
    const res = await driveFetch(
      'https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=' + q + '&fields=files(id,name,modifiedTime)',
      {},
      !!interactive
    );
    const data = await res.json();
    return (data.files && data.files[0]) || null;
  }

  function buildBackupPayload() {
    const safeJson = function (key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) {
        return fallback;
      }
    };

    return {
      app: 'Bursa Manevi Atlası',
      version: '6.1',
      exportedAt: new Date().toISOString(),
      profileName: localStorage.getItem('manevi-atlas-username') || 'Seyyah',
      customMosques: safeJson('manevi-atlas-custom-mosques', []),
      favoriteMosqueIds: safeJson('manevi-atlas-favorites', []),
      mosqueRatings: safeJson('manevi-atlas-ratings', {}),
      deletedPresets: safeJson('manevi-atlas-deleted-presets', []),
      mosqueOverrides: safeJson('manevi-atlas-mosque-overrides', {}),
      mosqueInfoOverrides: safeJson('manevi-atlas-mosque-info-overrides', {}),
      visits: Array.isArray(window.visitsData) ? window.visitsData : [],
    };
  }

  window.cloudPushBackup = async function (opts) {
    const options = opts || {};
    const quiet = !!options.quiet;
    const interactive = options.interactive !== undefined ? !!options.interactive : !quiet;

    if (!session && !interactive) return;
    if (syncing) return;

    syncing = true;
    renderCloudBackupUI();

    try {
      const payload = buildBackupPayload();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const existing = await findBackupFile(interactive);

      const metadata = existing ? { name: BACKUP_FILE_NAME } : { name: BACKUP_FILE_NAME, parents: ['appDataFolder'] };
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('file', blob);

      const url = existing
        ? 'https://www.googleapis.com/upload/drive/v3/files/' + existing.id + '?uploadType=multipart'
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

      await driveFetch(url, { method: existing ? 'PATCH' : 'POST', body: form }, interactive);

      const now = Date.now();
      try {
        localStorage.setItem('manevi-atlas-last-backup-at', String(now));
        localStorage.setItem('manevi-atlas-unbacked-changes', '0');
      } catch (e) {}

      if (typeof window.updateBackupStatusUI === 'function') window.updateBackupStatusUI();
      if (typeof window.hideBackupReminder === 'function') window.hideBackupReminder();
      renderCloudBackupUI();

      if (!quiet) {
        notify('Yedeğiniz Google Drive hesabınıza gönderildi.', 'success');
      }
    } catch (err) {
      if (!quiet) {
        notify(err && err.message ? err.message : 'Yedek buluta gönderilemedi.', 'error');
      }
    } finally {
      syncing = false;
      renderCloudBackupUI();
    }
  };

  window.cloudPullBackup = async function (opts) {
    const options = opts || {};
    const interactive = options.interactive !== undefined ? !!options.interactive : true;

    if (syncing) return;
    syncing = true;
    renderCloudBackupUI();

    try {
      const file = await findBackupFile(interactive);
      if (!file) {
        notify('Google Drive hesabınızda kayıtlı bir Bursa Manevi Atlası yedeği bulunamadı.', 'error');
        return;
      }

      const mediaRes = await driveFetch(
        'https://www.googleapis.com/drive/v3/files/' + file.id + '?alt=media',
        {},
        interactive
      );
      const data = await mediaRes.json();
      if (!data || typeof data !== 'object') {
        throw new Error('Buluttaki yedek verisi okunamadı.');
      }

      if (data.app && data.app !== 'Bursa Manevi Atlası') {
        throw new Error('Bu yedek dosyası Bursa Manevi Atlası uygulamasına ait değil.');
      }

      if (typeof data.profileName === 'string' && data.profileName.trim()) {
        localStorage.setItem('manevi-atlas-username', data.profileName.trim());
      }

      if (Array.isArray(data.customMosques) && typeof PRESET_MOSQUES !== 'undefined') {
        const existingMosqueIds = new Set(PRESET_MOSQUES.map(function (m) { return m.id; }));
        data.customMosques.forEach(function (cm) {
          if (!cm || !cm.id || existingMosqueIds.has(cm.id)) return;
          cm.isCustom = true;
          PRESET_MOSQUES.push(cm);
          existingMosqueIds.add(cm.id);
        });
        if (typeof persistCustomMosqueList === 'function') {
          persistCustomMosqueList();
        } else {
          localStorage.setItem(
            'manevi-atlas-custom-mosques',
            JSON.stringify(PRESET_MOSQUES.filter(function (m) { return m.isCustom; }))
          );
        }
        if (typeof populateMosquesDropdown === 'function') populateMosquesDropdown();
      }

      if (Array.isArray(data.favoriteMosqueIds) && typeof favoriteMosqueIds !== 'undefined') {
        data.favoriteMosqueIds.forEach(function (id) {
          if (id) favoriteMosqueIds.add(id);
        });
        if (typeof saveFavorites === 'function') saveFavorites();
      }

      if (data.mosqueRatings && typeof mosqueRatings !== 'undefined') {
        Object.keys(data.mosqueRatings).forEach(function (id) {
          if (mosqueRatings[id] === undefined) mosqueRatings[id] = data.mosqueRatings[id];
        });
        if (typeof saveRatings === 'function') saveRatings();
      }

      if (Array.isArray(data.deletedPresets)) {
        localStorage.setItem('manevi-atlas-deleted-presets', JSON.stringify(data.deletedPresets));
      }
      if (data.mosqueOverrides && typeof data.mosqueOverrides === 'object') {
        localStorage.setItem('manevi-atlas-mosque-overrides', JSON.stringify(data.mosqueOverrides));
      }
      if (data.mosqueInfoOverrides && typeof data.mosqueInfoOverrides === 'object') {
        localStorage.setItem('manevi-atlas-mosque-info-overrides', JSON.stringify(data.mosqueInfoOverrides));
      }

      const incomingVisits = Array.isArray(data.visits) ? data.visits : [];
      const currentVisits = Array.isArray(window.visitsData) ? window.visitsData : [];
      const existingVisitIds = new Set(currentVisits.map(function (v) { return v.id; }));
      let addedCount = 0;

      for (let i = 0; i < incomingVisits.length; i++) {
        const rec = incomingVisits[i];
        if (!rec || !rec.id || existingVisitIds.has(rec.id)) continue;
        currentVisits.push(rec);
        existingVisitIds.add(rec.id);
        if (typeof dbPut === 'function') {
          try { await dbPut(rec); } catch (e) {}
        }
        addedCount++;
      }

      if (typeof sortVisitsInMemory === 'function') sortVisitsInMemory();
      if (typeof updateFavoriteMosquesUI === 'function') updateFavoriteMosquesUI();
      if (typeof updateMosquesListUI === 'function') updateMosquesListUI();
      if (typeof triggerAllUIUpdates === 'function') triggerAllUIUpdates();

      try {
        localStorage.setItem('manevi-atlas-last-backup-at', String(Date.now()));
        localStorage.setItem('manevi-atlas-unbacked-changes', '0');
      } catch (e) {}

      if (typeof window.updateBackupStatusUI === 'function') window.updateBackupStatusUI();
      if (typeof window.hideBackupReminder === 'function') window.hideBackupReminder();

      notify(
        addedCount > 0
          ? 'Buluttan ' + addedCount + ' yeni kayıt geri yüklendi.'
          : 'Buluttaki yedek ve profil verileri geri yüklendi.',
        'success'
      );
    } catch (err) {
      notify(err && err.message ? err.message : 'Buluttan indirme başarısız oldu.', 'error');
    } finally {
      syncing = false;
      renderCloudBackupUI();
    }
  };

  window.connectGoogleDriveBackup = async function () {
    try {
      await ensureToken(true);
      const hasLocalVisits = Array.isArray(window.visitsData) && window.visitsData.length > 0;
      if (!hasLocalVisits) {
        await window.cloudPullBackup({ interactive: false });
      } else {
        await window.cloudPushBackup({ quiet: false, interactive: false });
      }
    } catch (err) {
      notify(err && err.message ? err.message : 'Google bağlantısı kurulamadı.', 'error');
    }
  };

  window.disconnectGoogleDriveBackup = function () {
    if (session && session.accessToken && window.google && window.google.accounts && window.google.accounts.oauth2) {
      try { window.google.accounts.oauth2.revoke(session.accessToken); } catch (e) {}
    }
    saveSession(null);
    renderCloudBackupUI();
    notify('Google bağlantısı ayrıldı. Drive yedeğiniz güvende.', 'success');
  };

  window.scheduleCloudBackup = function () {
    if (!session) return;
    window.clearTimeout(autoTimer);
    autoTimer = window.setTimeout(function () {
      autoTimer = 0;
      void window.cloudPushBackup({ quiet: true, interactive: false });
    }, AUTO_SYNC_DELAY_MS);
  };

  // Eski çağrılarla uyumluluk için
  window.exportBackup = function () {
    if (session) return window.cloudPushBackup({ quiet: false, interactive: false });
    return window.connectGoogleDriveBackup();
  };

  function renderCloudBackupUI() {
    const container = document.getElementById('googleDriveBackupSection');
    if (!container) return;

    const lastAt = Number(localStorage.getItem('manevi-atlas-last-backup-at') || '0');
    const lastText =
      typeof formatRelativeBackupTime === 'function'
        ? formatRelativeBackupTime(lastAt)
        : lastAt
          ? 'Yedeklendi'
          : 'Henüz hiç yedeklenmedi';

    if (!session) {
      container.innerHTML =
        '<div class="settings-row" style="border-top:1px solid var(--line);">' +
          '<div class="flex items-center space-x-2.5">' +
            '<div class="settings-icon" style="background:rgba(21,90,76,0.12); color:var(--teal-900);"><i class="fa-brands fa-google-drive"></i></div>' +
            '<div>' +
              '<p class="text-[11px] font-bold" style="color:var(--ink);">Google ile Bağlan</p>' +
              '<p class="text-[9.5px]" style="color:var(--ink-faint);">Kayıtlarınız kendi Google Drive alanınıza otomatik yedeklensin</p>' +
              '<p id="lastBackupInfo" class="text-[9px] font-bold mt-0.5" style="color:var(--gold-deep);">' + lastText + '</p>' +
            '</div>' +
          '</div>' +
          '<button type="button" onclick="connectGoogleDriveBackup()" class="text-[10px] font-bold px-3 py-1.5 rounded-lg text-white flex-shrink-0" style="background:var(--teal-900);">Bağlan</button>' +
        '</div>';
      return;
    }

    const disabledAttr = syncing ? ' disabled' : '';
    const busyLabel = syncing ? 'İşleniyor...' : '';

    container.innerHTML =
      '<div class="settings-row" style="border-top:1px solid var(--line); flex-direction:column; align-items:stretch; gap:8px;">' +
        '<div class="flex items-center justify-between gap-2">' +
          '<div class="flex items-center space-x-2.5 min-w-0">' +
            '<div class="settings-icon" style="background:rgba(21,90,76,0.12); color:var(--teal-900);"><i class="fa-brands fa-google-drive"></i></div>' +
            '<div class="min-w-0">' +
              '<p class="text-[11px] font-bold truncate" style="color:var(--ink);">' + session.email + '</p>' +
              '<p id="lastBackupInfo" class="text-[9px] font-bold mt-0.5" style="color:var(--gold-deep);">' + lastText + ' · Otomatik yedek açık</p>' +
            '</div>' +
          '</div>' +
          '<button type="button" onclick="disconnectGoogleDriveBackup()" class="text-[9.5px] font-bold px-2.5 py-1 rounded-lg flex-shrink-0" style="background:var(--paper-deep); color:var(--ink-soft);">Çıkış</button>' +
        '</div>' +
        '<div class="grid grid-cols-2 gap-2">' +
          '<button type="button" onclick="cloudPushBackup({ quiet: false, interactive: true })"' + disabledAttr + ' class="text-[10px] font-bold py-2 px-3 rounded-xl text-white flex items-center justify-center gap-1.5" style="background:var(--teal-900);">' +
            '<i class="fa-solid fa-cloud-arrow-up"></i><span>' + (busyLabel || 'Yedeği buluta gönder') + '</span>' +
          '</button>' +
          '<button type="button" onclick="cloudPullBackup({ interactive: true })"' + disabledAttr + ' class="text-[10px] font-bold py-2 px-3 rounded-xl flex items-center justify-center gap-1.5" style="background:var(--paper-deep); color:var(--ink); border:1px solid var(--line);">' +
            '<i class="fa-solid fa-cloud-arrow-down"></i><span>' + (busyLabel || 'Buluttan indir') + '</span>' +
          '</button>' +
        '</div>' +
      '</div>';
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderCloudBackupUI);
  } else {
    renderCloudBackupUI();
  }
})();
