/**
 * js/firebase-sync.js - Module Tự Động Đồng Bộ Đám Mây Firebase Cloud Firestore cho Najimez
 * Dữ liệu luôn luôn tự động đồng bộ theo tài khoản Google thời gian thực, không cần thao tác thủ công.
 * Tuân thủ quy chuẩn Code Modularization (< 500 dòng).
 */

const NAJIMEZ_FIREBASE_CONFIG = {
  apiKey: "AIzaSyCj2aaZLEK1DyeuVMWiMU2yGaEJSQ9qZbM",
  authDomain: "najimez.firebaseapp.com",
  projectId: "najimez",
  storageBucket: "najimez.firebasestorage.app",
  messagingSenderId: "950936750630",
  appId: "1:950936750630:web:7b6f184504ee65c756f4e7",
  measurementId: "G-G1LVP5VM1L"
};

const FIREBASE_LAST_SYNC_STORAGE = 'najimez_firebase_last_sync';
const LEDGER_UPDATED_AT_KEY = 'najimez_local_updated_at';
const LEDGER_UNSYNCED_KEY = 'najimez_has_unsynced_changes';

let firebaseApp = null;
let firestoreDb = null;
let cloudSyncUnsubscribe = null;
let isCloudSyncing = false;
let isApplyingRemoteUpdate = false;
let autoSyncTimer = null;
let pendingSyncData = null;
let hasPermissionDeniedAlerted = false;

function handleFirestoreSyncError(err, context) {
  const msg = (err && err.message) || String(err || '');
  const isPermDenied = (err && err.code === 'permission-denied') || /permission|insufficient/i.test(msg);
  if (isPermDenied) {
    try { localStorage.setItem(LEDGER_UNSYNCED_KEY, '1'); } catch (_) { }
    console.warn(`[Firebase] Từ chối quyền truy cập (${context}):`, msg);
    if (!hasPermissionDeniedAlerted) {
      hasPermissionDeniedAlerted = true;
      const alertText = '⚠️ Đồng bộ Cloud Firestore đang bị từ chối quyền (Rules Test Mode 30 ngày có thể đã hết hạn). Dữ liệu mới của bạn vẫn được lưu cục bộ trên máy này.';
      if (typeof showAppToast === 'function') {
        showAppToast(alertText, 'warning', 10000);
      }
    }
    return true;
  }
  console.warn(`[Firebase] Tự động đồng bộ lỗi (${context}):`, msg);
  return false;
}

// Lấy mã đồng bộ tài khoản Google hiện tại
function getFirebaseSyncKey() {
  const uid = window.currentUserUid || (window.currentUser && window.currentUser.uid);
  return uid ? `user_${uid}` : null;
}

// Định danh duy nhất cho từng tab/phiên làm việc
function getClientSourceId() {
  if (!window.__najimezClientSourceId) {
    try {
      let id = sessionStorage.getItem('najimez_client_source_id');
      if (!id) {
        id = 'src-' + Math.random().toString(36).substring(2, 9) + '-' + Date.now();
        sessionStorage.setItem('najimez_client_source_id', id);
      }
      window.__najimezClientSourceId = id;
    } catch (e) {
      window.__najimezClientSourceId = 'src-' + Math.random().toString(36).substring(2, 9) + '-' + Date.now();
    }
  }
  return window.__najimezClientSourceId;
}

// Khởi tạo Firebase SDK & Firestore
function initFirebaseModule() {
  if (typeof firebase === 'undefined') {
    console.warn('[Firebase] Firebase SDK chưa được nạp từ CDN.');
    return false;
  }

  try {
    if (!firebase.apps || !firebase.apps.length) {
      firebaseApp = firebase.initializeApp(NAJIMEZ_FIREBASE_CONFIG);
    } else {
      firebaseApp = firebase.app();
    }

    firestoreDb = firebase.firestore();

    // Kích hoạt bộ nhớ đệm ngoại tuyến (Offline persistence)
    firestoreDb.enablePersistence({ synchronizeTabs: true }).catch(err => {
      if (err.code !== 'failed-precondition' && err.code !== 'unimplemented') {
        console.warn('[Firebase] Offline persistence:', err);
      }
    });

    // Khởi tạo module xác thực Google (js/auth.js)
    if (typeof initAuthModule === 'function') {
      initAuthModule();
    }

    console.log('[Firebase] Tự động đồng bộ sẵn sàng cho dự án:', NAJIMEZ_FIREBASE_CONFIG.projectId);

    // Lắng nghe thay đổi thời gian thực nếu đã đăng nhập
    subscribeToCloudChanges();
    return true;
  } catch (err) {
    console.error('[Firebase] Lỗi khởi tạo Firebase:', err);
    return false;
  }
}

// Lắng nghe thay đổi dữ liệu thời gian thực từ Firestore
function subscribeToCloudChanges() {
  if (!firestoreDb) return;

  if (typeof cloudSyncUnsubscribe === 'function') {
    cloudSyncUnsubscribe();
    cloudSyncUnsubscribe = null;
  }

  const syncKey = getFirebaseSyncKey();
  if (!syncKey) {
    return;
  }

  const docRef = firestoreDb.collection('najimez_vault').doc(syncKey);

  cloudSyncUnsubscribe = docRef.onSnapshot((docSnap) => {
    if (!docSnap.exists) {
      // Nếu Cloud chưa có dữ liệu cho tài khoản này, tự động đẩy dữ liệu máy lên
      const localData = typeof getLedgerData === 'function' ? getLedgerData() : null;
      if (localData) {
        syncLedgerToFirebase(localData, false);
      }
      return;
    }

    // Bỏ qua nếu là bản ghi cục bộ đang chờ commit từ chính máy này
    if (docSnap.metadata && docSnap.metadata.hasPendingWrites) {
      return;
    }

    const cloudData = docSnap.data();
    if (!cloudData) return;

    // Bỏ qua nếu snapshot là kết quả từ chính tab này vừa đẩy lên
    if (cloudData.clientSourceId === getClientSourceId()) {
      return;
    }

    // Tự động áp dụng dữ liệu mới nhất từ đám mây
    applyRemoteCloudData(cloudData);
  }, (err) => {
    handleFirestoreSyncError(err, 'onSnapshot');
  });
}

// Cập nhật dữ liệu từ Đám mây vào LocalStorage và làm mới toàn bộ giao diện
function applyRemoteCloudData(cloudData) {
  if (isApplyingRemoteUpdate) return;
  if (!cloudData || typeof cloudData !== 'object') return;

  const hasAnyData = Array.isArray(cloudData.transactions) ||
                     Array.isArray(cloudData.debts) ||
                     Array.isArray(cloudData.tasks) ||
                     Array.isArray(cloudData.calendarEvents) ||
                     cloudData.bank || cloudData.contacts;
  if (!hasAnyData) return;

  try {
    isApplyingRemoteUpdate = true;
    window.__isApplyingRemoteCloudUpdate = true;
    const targetKey = typeof getCurrentLedgerKey === 'function' ? getCurrentLedgerKey() : APP_CONFIG.ledgerKey;
    const prevRaw = localStorage.getItem(targetKey);
    if (prevRaw) {
      try { localStorage.setItem('najimez_ledger_backup_prev', prevRaw); } catch (_) { }
    }

    const currentLocal = typeof getLedgerData === 'function' ? getLedgerData() : {};
    const cloudTime = Number(cloudData.clientUpdatedAt) || 0;
    const localTime = Number(currentLocal.updatedAt) || Number(localStorage.getItem(LEDGER_UPDATED_AT_KEY)) || 0;
    const hasUnsynced = localStorage.getItem(LEDGER_UNSYNCED_KEY) === '1';
    const shouldProtectLocal = hasUnsynced || (cloudTime > 0 && localTime > cloudTime);

    const resolveList = (cloudArr, localArr) => {
      if (shouldProtectLocal && typeof window.mergeLedgerItemsById === 'function') {
        const cArr = Array.isArray(cloudArr) ? cloudArr : [];
        const lArr = Array.isArray(localArr) ? localArr : [];
        return window.mergeLedgerItemsById(cArr, lArr);
      }
      if (Array.isArray(cloudArr)) return cloudArr;
      if (Array.isArray(localArr)) return localArr;
      return [];
    };

    const safeTx = resolveList(cloudData.transactions, currentLocal.transactions);
    const safeDebts = resolveList(cloudData.debts, currentLocal.debts);
    const safeTasks = resolveList(cloudData.tasks, currentLocal.tasks);
    const safeEvents = resolveList(cloudData.calendarEvents, currentLocal.calendarEvents);

    const mergedData = {
      transactions: safeTx,
      debts: safeDebts,
      tasks: safeTasks,
      calendarEvents: safeEvents,
      bank: shouldProtectLocal ? { ...(cloudData.bank || {}), ...(currentLocal.bank || {}) } : { ...(currentLocal.bank || {}), ...(cloudData.bank || {}) },
      contacts: shouldProtectLocal ? { ...(cloudData.contacts || {}), ...(currentLocal.contacts || {}) } : { ...(currentLocal.contacts || {}), ...(cloudData.contacts || {}) },
      updatedAt: shouldProtectLocal ? Math.max(localTime, cloudTime, Date.now()) : (cloudTime || Date.now())
    };

    // Đồng bộ cài đặt vòng quay may mắn nếu có
    if (Array.isArray(cloudData.wheelItems) && cloudData.wheelItems.length >= 2) {
      try {
        localStorage.setItem('najimez_wheel_custom_items', JSON.stringify(cloudData.wheelItems));
      } catch (e) {}
    }

    // Đồng bộ cài đặt giọng nói nếu có
    if (cloudData.voiceSettings && typeof cloudData.voiceSettings === 'object') {
      try {
        localStorage.setItem('najimez_voice_settings', JSON.stringify(cloudData.voiceSettings));
        if (typeof loadVoiceSettings === 'function') loadVoiceSettings();
      } catch (e) {}
    }

    // Đồng bộ Google Gemini API Key nếu máy hiện tại chưa có
    if (cloudData.geminiApiKey && typeof cloudData.geminiApiKey === 'string') {
      const curKey = localStorage.getItem(APP_CONFIG.storageKey) || '';
      if (!curKey && cloudData.geminiApiKey.trim()) {
        localStorage.setItem(APP_CONFIG.storageKey, cloudData.geminiApiKey.trim());
        if (typeof updateApiKeyUI === 'function') updateApiKeyUI();
      }
    }

    // Tự động chuẩn hóa & chữa lành dữ liệu
    const healed = typeof healLedgerData === 'function' ? healLedgerData(mergedData) : mergedData;

    // Lưu vào LocalStorage riêng biệt theo tài khoản
    localStorage.setItem(targetKey, JSON.stringify(healed));
    localStorage.setItem(LEDGER_UPDATED_AT_KEY, String(healed.updatedAt || cloudTime || Date.now()));
    const guestKey = window.APP_CONFIG && APP_CONFIG.ledgerKey;
    if (guestKey && targetKey !== guestKey) {
      localStorage.setItem(guestKey, JSON.stringify(healed));
    }
    localStorage.setItem('najimez_ledger_backup_safety', JSON.stringify(healed));

    if (shouldProtectLocal) {
      setTimeout(() => {
        if (window.currentUserUid && typeof syncLedgerToFirebase === 'function') {
          syncLedgerToFirebase(healed, true);
        }
      }, 400);
    } else {
      localStorage.removeItem(LEDGER_UNSYNCED_KEY);
      localStorage.setItem(FIREBASE_LAST_SYNC_STORAGE, Date.now().toString());
    }

    // Đồng bộ Sổ từ vựng ngoại ngữ cá nhân
    try {
      const curNbRaw = localStorage.getItem('NAJIMEZ_VOCAB_NOTEBOOK_V1');
      const curNb = curNbRaw ? JSON.parse(curNbRaw) : [];
      if (Array.isArray(cloudData.vocabNotebook) && cloudData.vocabNotebook.length > 0) {
        let mergedVocab = cloudData.vocabNotebook;
        if (curNb.length > 0) {
          const cloudKeys = new Set(cloudData.vocabNotebook.map(x => ((x.word || '') + '_' + (x.lang || 'en')).toLowerCase().trim()));
          const missing = curNb.filter(x => !cloudKeys.has(((x.word || '') + '_' + (x.lang || 'en')).toLowerCase().trim()));
          if (missing.length > 0) {
            mergedVocab = [...cloudData.vocabNotebook, ...missing];
            setTimeout(() => { if (typeof triggerAutoSyncToCloud === 'function') triggerAutoSyncToCloud(); }, 600);
          }
        }
        localStorage.setItem('NAJIMEZ_VOCAB_NOTEBOOK_V1', JSON.stringify(mergedVocab));
      } else if (curNb.length > 0 && window.currentUserUid) {
        setTimeout(() => { if (typeof triggerAutoSyncToCloud === 'function') triggerAutoSyncToCloud(); }, 600);
      }
    } catch (e) {}

    if (Array.isArray(cloudData.vocabMasteredIds)) {
      try {
        localStorage.setItem('NAJIMEZ_VOCAB_MASTERED_V1', JSON.stringify(cloudData.vocabMasteredIds));
      } catch (e) {}
    }

    if (cloudData.homeLocation) {
      try {
        localStorage.setItem('najimez_home_location', JSON.stringify(cloudData.homeLocation));
        if (typeof updateHomeLocationUI === 'function') updateHomeLocationUI();
        if (typeof updateMainMapWorkspaceUI === 'function') updateMainMapWorkspaceUI();
        if (typeof setMainMapPickedLocation === 'function' && cloudData.homeLocation.lat && cloudData.homeLocation.lng) {
          setMainMapPickedLocation(cloudData.homeLocation.lat, cloudData.homeLocation.lng, cloudData.homeLocation.address, true, false);
        }
      } catch (e) {}
    }

    // Làm mới giao diện từ vựng & flashcard
    if (typeof sanitizeVocabNotebook === 'function') sanitizeVocabNotebook();
    if (typeof updateNotebookBadge === 'function') updateNotebookBadge();
    if (typeof renderNotebookUI === 'function') renderNotebookUI();
    if (typeof renderFlashcardUI === 'function') renderFlashcardUI();

    // Cập nhật tất cả các giao diện đang mở
    if (typeof updateHeaderStats === 'function') updateHeaderStats();
    if (typeof renderFinanceTab === 'function') renderFinanceTab();
    if (typeof renderTodosTab === 'function') renderTodosTab();
    if (typeof renderCalendarTab === 'function') renderCalendarTab();
    if (typeof renderTimetableTab === 'function') renderTimetableTab();

    console.log('[Firebase] Đã tự động cập nhật dữ liệu mới nhất từ đám mây');
  } catch (e) {
    console.error('[Firebase] Lỗi áp dụng dữ liệu đám mây:', e);
  } finally {
    isApplyingRemoteUpdate = false;
    window.__isApplyingRemoteCloudUpdate = false;
  }
}

// Tự động đẩy dữ liệu lên Firebase Cloud Firestore (Debounce 500ms & Queue thông minh)
function syncLedgerToFirebase(data, isImmediate = false) {
  if (isApplyingRemoteUpdate) return;
  if (!firestoreDb) return;

  const syncKey = getFirebaseSyncKey();
  if (!syncKey) {
    // Chưa đăng nhập Google, dữ liệu chỉ lưu an toàn trong localStorage
    return;
  }

  // Nếu đang có tiến trình đẩy lên mạng, xếp hàng để gửi tiếp ngay sau đó
  if (isCloudSyncing) {
    pendingSyncData = { data, isImmediate: isImmediate || (pendingSyncData && pendingSyncData.isImmediate) };
    return;
  }

  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }

  const doPush = async () => {
    if (isCloudSyncing) {
      pendingSyncData = { data, isImmediate };
      return;
    }
    try {
      isCloudSyncing = true;
      const currentSyncKey = getFirebaseSyncKey();
      if (!currentSyncKey) return;
      const docRef = firestoreDb.collection('najimez_vault').doc(currentSyncKey);

      const getJson = (key, fallback) => {
        try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fallback; } catch (_) { return fallback; }
      };
      const customWheel = getJson('najimez_wheel_custom_items', null);
      const customVoice = getJson('najimez_voice_settings', null);
      const vocabNotebook = getJson('NAJIMEZ_VOCAB_NOTEBOOK_V1', []);
      const vocabMasteredIds = getJson('NAJIMEZ_VOCAB_MASTERED_V1', []);
      const homeLoc = getJson('najimez_home_location', null);

      const apiKey = localStorage.getItem(APP_CONFIG.storageKey) || '';

      let src = (data && typeof data === 'object') ? data : null;
      if (!src || (!Array.isArray(src.transactions) && !Array.isArray(src.calendarEvents) && !Array.isArray(src.debts))) {
        src = typeof getLedgerData === 'function' ? getLedgerData() : null;
      }
      if (!src) return;

      const resolveArr = (arr) => Array.isArray(arr) ? arr : [];

      const payload = {
        transactions: resolveArr(src.transactions),
        debts: resolveArr(src.debts),
        tasks: resolveArr(src.tasks),
        calendarEvents: resolveArr(src.calendarEvents),
        bank: src.bank || {},
        contacts: src.contacts || {},
        wheelItems: customWheel,
        voiceSettings: customVoice,
        geminiApiKey: apiKey ? apiKey.trim() : '',
        vocabNotebook: vocabNotebook,
        vocabMasteredIds: vocabMasteredIds,
        homeLocation: homeLoc,
        clientSourceId: getClientSourceId(),
        clientUpdatedAt: Date.now(),
        serverUpdatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };

      await docRef.set(payload, { merge: true });
      localStorage.removeItem(LEDGER_UNSYNCED_KEY);
      localStorage.setItem(LEDGER_UPDATED_AT_KEY, String(payload.clientUpdatedAt));
      localStorage.setItem(FIREBASE_LAST_SYNC_STORAGE, Date.now().toString());
    } catch (err) {
      handleFirestoreSyncError(err, 'push');
    } finally {
      isCloudSyncing = false;
      if (pendingSyncData) {
        const next = pendingSyncData;
        pendingSyncData = null;
        syncLedgerToFirebase(next.data, next.isImmediate);
      }
    }
  };

  if (isImmediate) {
    doPush();
  } else {
    // Tự động đẩy sau 500ms
    autoSyncTimer = setTimeout(doPush, 500);
  }
}

// Xả ngay hàng đợi đồng bộ khi chuyển trang hoặc đóng tab
function flushPendingCloudSync() {
  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
    const curData = typeof getLedgerData === 'function' ? getLedgerData() : null;
    if (curData) {
      syncLedgerToFirebase(curData, true);
    }
  }
}

// Tự động đồng bộ hoặc di chuyển dữ liệu khi đăng nhập Google
async function syncOrMigrateUserData() {
  if (!firestoreDb || !window.currentUserUid) return;
  const syncKey = getFirebaseSyncKey();
  if (!syncKey) return;

  try {
    const docRef = firestoreDb.collection('najimez_vault').doc(syncKey);
    const docSnap = await docRef.get();

    if (docSnap.exists) {
      // Bảo vệ các khoản mới ghi ở chế độ Khách (trước khi onAuthStateChanged xong)
      const guestKey = APP_CONFIG.ledgerKey;
      const userKey = getCurrentLedgerKey();
      const lastSync = Number(localStorage.getItem(FIREBASE_LAST_SYNC_STORAGE)) || 0;
      try {
        const rawGuest = guestKey !== userKey ? localStorage.getItem(guestKey) : null;
        if (rawGuest) {
          const gData = JSON.parse(rawGuest);
          const gUpdated = Number(gData && gData.updatedAt) || 0;
          if (gUpdated > lastSync && typeof window.mergeLedgerItemsById === 'function') {
            const uData = JSON.parse(localStorage.getItem(userKey) || '{}');
            const mergedLocal = {
              ...uData,
              transactions: window.mergeLedgerItemsById(uData.transactions, gData.transactions),
              debts: window.mergeLedgerItemsById(uData.debts, gData.debts),
              tasks: window.mergeLedgerItemsById(uData.tasks, gData.tasks),
              calendarEvents: window.mergeLedgerItemsById(uData.calendarEvents, gData.calendarEvents),
              updatedAt: Math.max(Number(uData.updatedAt || 0), gUpdated)
            };
            localStorage.setItem(userKey, JSON.stringify(mergedLocal));
            localStorage.setItem(LEDGER_UPDATED_AT_KEY, String(mergedLocal.updatedAt));
            localStorage.setItem(LEDGER_UNSYNCED_KEY, '1');
          }
        }
      } catch (_) { }

      // Nạp từ Cloud an toàn (tự động gộp nếu máy đang có thay đổi chưa đồng bộ)
      applyRemoteCloudData(docSnap.data());
    } else {
      // Tài khoản Google mới -> Kiểm tra và di chuyển dữ liệu từ Khách sang
      const guestKey = APP_CONFIG.ledgerKey;
      const userKey = getCurrentLedgerKey();
      let localData = null;

      try {
        const rawUser = localStorage.getItem(userKey);
        if (rawUser) localData = JSON.parse(rawUser);
      } catch (e) {}

      const isUserEmpty = !localData || (
        (!localData.transactions || localData.transactions.length === 0) &&
        (!localData.debts || localData.debts.length === 0) &&
        (!localData.tasks || localData.tasks.length === 0) &&
        (!localData.calendarEvents || localData.calendarEvents.length === 0)
      );

      if (isUserEmpty) {
        try {
          const rawGuest = localStorage.getItem(guestKey);
          if (rawGuest) {
            const guestData = JSON.parse(rawGuest);
            if (guestData && (
              (guestData.transactions && guestData.transactions.length > 0) ||
              (guestData.debts && guestData.debts.length > 0) ||
              (guestData.tasks && guestData.tasks.length > 0) ||
              (guestData.calendarEvents && guestData.calendarEvents.length > 0)
            )) {
              localStorage.setItem(userKey, JSON.stringify(guestData));
              localData = guestData;
            }
          }
        } catch (e) {}
      }

      if (localData) {
        await syncLedgerToFirebase(localData, true);
      }
    }
  } catch (err) {
    handleFirestoreSyncError(err, 'syncOrMigrateUserData');
  }
}

// Kích hoạt đồng bộ khi có thay đổi từ các module khác (API key, Giọng nói, Vòng quay, Từ vựng)
function triggerAutoSyncToCloud() {
  const data = typeof getLedgerData === 'function' ? getLedgerData() : {};
  if (window.currentUserUid) {
    syncLedgerToFirebase(data || {}, false);
  }
}

// Khởi tạo các bộ lắng nghe toàn cục cho module đồng bộ đám mây
function initFirebaseSyncModule() {
  initFirebaseModule();

  // Đảm bảo dữ liệu luôn được đẩy lên trước khi người dùng tắt hoặc ẩn tab
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushPendingCloudSync();
    }
  });

  window.addEventListener('beforeunload', () => {
    flushPendingCloudSync();
  });

  // Tự động đồng bộ ngay khi kết nối Internet phục hồi
  window.addEventListener('online', () => {
    const curData = typeof getLedgerData === 'function' ? getLedgerData() : null;
    if (curData && window.currentUserUid) {
      syncLedgerToFirebase(curData, true);
    }
  });
}

// Hàm tương thích ngược (không làm gì nếu gọi từ code cũ)
function updateSyncStatusUI() {}
function pullLedgerFromFirebase() {
  return syncOrMigrateUserData();
}

// Xuất các hàm ra phạm vi toàn cục
window.initFirebaseModule = initFirebaseModule;
window.initFirebaseSyncModule = initFirebaseSyncModule;
window.syncLedgerToFirebase = syncLedgerToFirebase;
window.pullLedgerFromFirebase = pullLedgerFromFirebase;
window.getFirebaseSyncKey = getFirebaseSyncKey;
window.syncOrMigrateUserData = syncOrMigrateUserData;
window.triggerAutoSyncToCloud = triggerAutoSyncToCloud;
window.updateSyncStatusUI = updateSyncStatusUI;
