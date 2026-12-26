import { LocalDB } from './db.js';
import {
  generateUUID,
  validateRecord,
  validateApiSettings,
  buildSignedRequest,
  decryptPairingPayloadV2
} from './security.js';

const APP_VERSION_SHORT = 'v1.5.0';
const APP_VERSION = 'v1.5.0（雙平台內建掃碼＋臨時密碼加密＋多標案版）';

const state = {
  projects: [],        // [{ id, name, customName, apiUrl, apiSecret, master: { sites, items, syncedAt }, createdAt }]
  activeProjectId: '',
  outbox: [],          // 每筆皆含 projectId
  history: [],         // 每筆皆含 projectId
  pendingEncryptedPair: null, // 等待輸入 6 位數臨時密碼解鎖的 PAIR-V2 物件
  scanner: {
    active: false,
    stream: null,
    timer: null,
    detector: null,
    frameTick: 0
  },
  ui: {
    renamingProjectId: '',
    removingProjectId: '',
    deletingOutboxUuid: ''
  }
};

const $ = (id) => document.getElementById(id);

// ============================================================================
// 標案輔助存取
// ============================================================================

function getActiveProject() {
  if (!state.projects.length) return null;
  return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0] || null;
}

function getActiveMaster() {
  const proj = getActiveProject();
  return (proj && proj.master) ? proj.master : { sites: [], items: [], syncedAt: null };
}

function getActiveOutbox() {
  const proj = getActiveProject();
  if (!proj) return [];
  return state.outbox.filter((r) => r.projectId === proj.id);
}

function getActiveHistory() {
  const proj = getActiveProject();
  if (!proj) return [];
  return state.history.filter((r) => r.projectId === proj.id);
}

function normalizeUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

function deriveProjectId(apiUrl) {
  const m = String(apiUrl || '').match(/\/macros\/s\/([a-zA-Z0-9_\-]+)\/exec/);
  if (m) return 'proj_' + m[1].slice(0, 24);
  return 'proj_' + generateUUID().slice(0, 12);
}

async function persistProjects() {
  await LocalDB.setKV('projects', state.projects);
  await LocalDB.setKV('activeProjectId', state.activeProjectId);
}

// ============================================================================
// 初始化與舊版單標案資料無痛自動遷移
// ============================================================================

async function init() {
  registerServiceWorker();
  bindEvents();
  updateOnlineStatus();

  await loadAndMigrateState();

  $('headerVerBadge').textContent = APP_VERSION_SHORT;
  $('fDate').value = getTodayLocalISO();

  const pairOutcome = await tryAutoPairFromHash();

  renderAll();

  if (pairOutcome === 'synced_ready') {
    switchTab('settings');
    await handleSyncMaster(true);
  } else if (pairOutcome === 'need_pin') {
    switchTab('settings');
  }
}

async function loadAndMigrateState() {
  const savedProjects = await LocalDB.getKV('projects', null);
  const savedActiveId = await LocalDB.getKV('activeProjectId', '');
  state.outbox = await LocalDB.getAllOutbox();
  state.history = await LocalDB.getAllHistory();

  if (Array.isArray(savedProjects)) {
    state.projects = savedProjects;
    state.activeProjectId = savedActiveId || (savedProjects[0] ? savedProjects[0].id : '');
  } else {
    // 自動無痛遷移舊版 v1.3.x 單標案設定與主檔快取
    const legacySettings = await LocalDB.getKV('settings', { apiUrl: '', apiSecret: '' });
    const legacyMaster = await LocalDB.getKV('master', { sites: [], items: [], syncedAt: null });
    const hasLegacy = Boolean(
      (legacySettings && (legacySettings.apiUrl || legacySettings.apiSecret)) ||
      (legacyMaster && ((legacyMaster.sites && legacyMaster.sites.length) || (legacyMaster.items && legacyMaster.items.length)))
    );

    if (hasLegacy) {
      const migratedId = deriveProjectId(legacySettings.apiUrl || '');
      const migrated = {
        id: migratedId,
        name: '預設標案 #1',
        customName: false,
        apiUrl: String(legacySettings.apiUrl || '').trim(),
        apiSecret: String(legacySettings.apiSecret || '').trim(),
        master: {
          sites: Array.isArray(legacyMaster.sites) ? legacyMaster.sites : [],
          items: Array.isArray(legacyMaster.items) ? legacyMaster.items : [],
          syncedAt: legacyMaster.syncedAt || null
        },
        createdAt: Date.now()
      };
      state.projects = [migrated];
      state.activeProjectId = migratedId;
      await persistProjects();

      // 幫舊版未標記 projectId 的待傳紀錄補上標案歸屬
      let outboxTouched = false;
      for (const rec of state.outbox) {
        if (!rec.projectId) {
          rec.projectId = migratedId;
          await LocalDB.putOutbox(rec);
          outboxTouched = true;
        }
      }
      if (outboxTouched) state.outbox = await LocalDB.getAllOutbox();
    } else {
      state.projects = [];
      state.activeProjectId = '';
      await persistProjects();
    }
  }

  // 確保 activeProjectId 有效
  if (state.projects.length && !state.projects.some((p) => p.id === state.activeProjectId)) {
    state.activeProjectId = state.projects[0].id;
    await persistProjects();
  }
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function getTodayLocalISO() {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

// ============================================================================
// 事件綁定
// ============================================================================

function bindEvents() {
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 頂部標案切換抬頭
  $('projectSwitcher').addEventListener('change', async () => {
    const pickedId = $('projectSwitcher').value;
    if (pickedId && pickedId !== state.activeProjectId) {
      await switchActiveProject(pickedId);
    }
  });
  $('btnQuickScanProject').addEventListener('click', async () => {
    switchTab('settings');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    await startQrScanner();
  });

  // 內建雙平台相機掃碼與拍照備援
  $('btnStartScan').addEventListener('click', startQrScanner);
  $('btnStopScan').addEventListener('click', stopQrScanner);
  $('btnPhotoScan').addEventListener('click', () => {
    $('qrFileInput').value = '';
    $('qrFileInput').click();
  });
  $('qrFileInput').addEventListener('change', handlePhotoQrScan);

  // 臨時密碼解鎖面板
  $('btnConfirmPinUnlock').addEventListener('click', handleConfirmPinUnlock);
  $('btnCancelPinUnlock').addEventListener('click', closePinUnlockPanel);
  $('pinUnlockInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirmPinUnlock();
    }
  });

  // 一鍵強制更新
  $('btnCheckUpdate').addEventListener('click', handleCheckAppUpdate);

  $('fItemSelect').addEventListener('change', () => {
    const picked = $('fItemSelect').value;
    if (picked) selectItemName(picked);
  });
  $('fItem').addEventListener('input', () => {
    const val = $('fItem').value.trim();
    const sel = $('fItemSelect');
    sel.value = [...sel.options].some((o) => o.value === val) ? val : '';
    renderItemSuggestions(val);
    renderUnitChips();
    renderVendorChips();
    autoFillReferencePrice(true);
  });
  $('fItem').addEventListener('focus', () => {
    const val = $('fItem').value.trim();
    if (val) renderItemSuggestions(val);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.combo-wrap')) {
      $('itemSuggestList').classList.add('hidden');
    }
  });
  $('fUnit').addEventListener('input', () => {
    renderVendorChips();
    autoFillReferencePrice(true);
  });
  $('fVendor').addEventListener('input', () => {
    autoFillReferencePrice(true);
  });
  $('fQty').addEventListener('input', recalcPreview);
  $('fPrice').addEventListener('input', recalcPreview);
  $('fTax').addEventListener('change', recalcPreview);

  $('entryForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await handleSaveRecord(false);
  });
  $('btnSaveAndSync').addEventListener('click', async () => {
    await handleSaveRecord(true);
  });
  $('btnResetForm').addEventListener('click', () => resetForm(false));

  $('btnSyncAll').addEventListener('click', handleSyncOutbox);
  $('btnClearHistory').addEventListener('click', () => {
    if (!getActiveHistory().length) {
      showToast('目前標案尚無留底紀錄');
      return;
    }
    $('clearHistoryConfirm').classList.remove('hidden');
  });
  $('btnCancelClearHistory').addEventListener('click', () => {
    $('clearHistoryConfirm').classList.add('hidden');
  });
  $('btnConfirmClearHistory').addEventListener('click', async () => {
    const proj = getActiveProject();
    if (proj) {
      await LocalDB.deleteHistoryByProject(proj.id);
      state.history = await LocalDB.getAllHistory();
    }
    $('clearHistoryConfirm').classList.add('hidden');
    renderQueueAndHistory();
    showToast('已清除目前標案的本機留底紀錄');
  });

  $('btnNewManualProject').addEventListener('click', startNewManualProjectMode);
  $('btnApplyPair').addEventListener('click', handleManualPastePair);
  $('btnSaveCfg').addEventListener('click', handleSaveSettings);
  $('btnSyncMaster').addEventListener('click', () => handleSyncMaster(false));
  $('btnExportPair').addEventListener('click', handleExportPairCode);
}

function renderAll() {
  renderProjectSwitcher();
  syncSettingsFormFromActive();
  renderProjectList();
  renderMasterSelectors();
  renderQueueAndHistory();
  renderDiagnostics();
  recalcPreview();
}

function switchTab(tabName) {
  if (tabName !== 'settings') stopQrScanner();
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
  $(`view-${tabName}`).classList.add('active');
  document.querySelector(`.tab-btn[data-tab="${tabName}"]`).classList.add('active');
  if (tabName === 'queue') renderQueueAndHistory();
  if (tabName === 'settings') {
    renderProjectList();
    renderDiagnostics();
  }
}

function updateOnlineStatus() {
  const pill = $('netStatus');
  if (navigator.onLine) {
    pill.textContent = '🟢 線上模式';
    pill.className = 'net-pill online';
  } else {
    pill.textContent = '🟠 離線模式（存本機）';
    pill.className = 'net-pill offline';
  }
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

// ============================================================================
// 多標案切換、新增、改名與安全結案移除
// ============================================================================

async function switchActiveProject(projectId) {
  const found = state.projects.find((p) => p.id === projectId);
  if (!found) return;
  state.activeProjectId = found.id;
  state.ui.renamingProjectId = '';
  state.ui.removingProjectId = '';
  state.ui.deletingOutboxUuid = '';
  $('cfgEditingMode').value = 'active';
  await persistProjects();
  resetForm(false);
  renderAll();
  showToast(`📁 已切換至標案：${found.name}`);
}

function renderProjectSwitcher() {
  const sel = $('projectSwitcher');
  sel.innerHTML = '';
  if (!state.projects.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '— 尚未綁定任何標案（請點右側新增）—';
    sel.appendChild(opt);
    return;
  }
  for (const p of state.projects) {
    const pendingCnt = state.outbox.filter((r) => r.projectId === p.id).length;
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = pendingCnt > 0 ? `${p.name}（待傳 ${pendingCnt} 筆）` : p.name;
    sel.appendChild(opt);
  }
  sel.value = state.activeProjectId;
}

function syncSettingsFormFromActive() {
  const mode = $('cfgEditingMode').value;
  if (mode === 'new') return;
  const proj = getActiveProject();
  $('cfgFormTitle').textContent = proj
    ? `🔐 目前標案設定：${proj.name}`
    : '🔐 新增第 1 個標案連線設定';
  $('cfgProjectName').value = proj ? (proj.name || '') : '';
  $('cfgUrl').value = proj ? (proj.apiUrl || '') : '';
  $('cfgSecret').value = proj ? (proj.apiSecret || '') : '';
}

function startNewManualProjectMode() {
  $('cfgEditingMode').value = 'new';
  $('cfgFormTitle').textContent = '➕ 手動新增標案連線設定';
  $('cfgProjectName').value = '';
  $('cfgUrl').value = '';
  $('cfgSecret').value = '';
  $('cfgProjectName').focus();
  showCfgAlert('ok', '已切換為「新增標案模式」，填完新標案名稱、網址與密鑰後按「💾 儲存此標案連線設定」即會新增為一筆獨立標案。');
}

async function upsertProject({ apiUrl, apiSecret, name, isCustomName = false }) {
  const normUrl = normalizeUrl(apiUrl);
  let existing = state.projects.find((p) => normalizeUrl(p.apiUrl) === normUrl);

  if (existing) {
    existing.apiUrl = String(apiUrl).trim();
    existing.apiSecret = String(apiSecret).trim();
    if (name && (isCustomName || !existing.customName)) {
      existing.name = String(name).trim().slice(0, 40);
      if (isCustomName) existing.customName = true;
    }
    state.activeProjectId = existing.id;
    $('cfgEditingMode').value = 'active';
    await persistProjects();
    return { project: existing, isNew: false };
  }

  const nextIndex = state.projects.length + 1;
  const proj = {
    id: deriveProjectId(apiUrl),
    name: String(name || '').trim().slice(0, 40) || `工程標案 #${nextIndex}`,
    customName: Boolean(isCustomName && String(name || '').trim()),
    apiUrl: String(apiUrl).trim(),
    apiSecret: String(apiSecret).trim(),
    master: { sites: [], items: [], syncedAt: null },
    createdAt: Date.now()
  };
  // 確保 id 不碰撞
  while (state.projects.some((p) => p.id === proj.id)) {
    proj.id = 'proj_' + generateUUID().slice(0, 12);
  }
  state.projects.push(proj);
  state.activeProjectId = proj.id;
  $('cfgEditingMode').value = 'active';
  await persistProjects();
  return { project: proj, isNew: true };
}

function renderProjectList() {
  const countEl = $('projectCountLabel');
  const listEl = $('projectList');
  countEl.textContent = String(state.projects.length);

  if (!state.projects.length) {
    listEl.innerHTML = '<div class="helper-text" style="text-align:center;padding:12px 0;">尚未綁定任何標案，請掃描電腦試算表 QR Code 或貼上配對連結。</div>';
    return;
  }

  listEl.innerHTML = state.projects.map((p) => {
    const isActive = p.id === state.activeProjectId;
    const pendingCnt = state.outbox.filter((r) => r.projectId === p.id).length;
    const siteCnt = (p.master && p.master.sites) ? p.master.sites.length : 0;
    const itemCnt = (p.master && p.master.items) ? p.master.items.length : 0;
    const syncedText = (p.master && p.master.syncedAt)
      ? new Date(p.master.syncedAt).toLocaleString('zh-TW')
      : '尚未同步';
    const isRenaming = state.ui.renamingProjectId === p.id;
    const isRemoving = state.ui.removingProjectId === p.id;

    let subPanel = '';
    if (isRenaming) {
      subPanel = `
        <div class="inline-panel">
          <label for="renameInput_${escapeHtml(p.id)}" style="margin-bottom:4px;">輸入新的標案簡稱（例：花蓮A案、坪林護岸）</label>
          <input type="text" id="renameInput_${escapeHtml(p.id)}" value="${escapeHtml(p.name)}" maxlength="40" />
          <div class="inline-panel-actions">
            <button type="button" class="btn btn-primary btn-sm" data-save-rename="${escapeHtml(p.id)}">💾 儲存名稱</button>
            <button type="button" class="btn btn-outline btn-sm" data-cancel-panel="1">取消</button>
          </div>
        </div>
      `;
    } else if (isRemoving) {
      if (pendingCnt > 0) {
        subPanel = `
          <div class="inline-panel danger">
            <div style="font-size:13px;font-weight:700;color:#991b1b;line-height:1.5;">
              🚨 警告：「${escapeHtml(p.name)}」尚有 <strong>${pendingCnt} 筆</strong>離線紀錄尚未上傳至雲端！<br/>
              建議先切換回此標案完成上傳後再結案移除（移除本機設定不會影響雲端已存資料）。
            </div>
            <div class="inline-panel-actions">
              <button type="button" class="btn btn-success btn-sm" data-goto-queue="${escapeHtml(p.id)}">📤 先去上傳待傳紀錄</button>
              <button type="button" class="btn btn-danger" data-confirm-remove="${escapeHtml(p.id)}">⚠️ 仍要強制移除（捨棄這 ${pendingCnt} 筆）</button>
              <button type="button" class="btn btn-outline btn-sm" data-cancel-panel="1">取消</button>
            </div>
          </div>
        `;
      } else {
        subPanel = `
          <div class="inline-panel danger">
            <div style="font-size:13px;font-weight:700;color:#991b1b;line-height:1.5;">
              確定將已結案的「${escapeHtml(p.name)}」從本手機移除嗎？<br/>
              （僅清除此手機的連線密鑰與離線快取，<strong>雲端 Google 試算表的歷史帳目完整保留不受影響</strong>）
            </div>
            <div class="inline-panel-actions">
              <button type="button" class="btn btn-danger" data-confirm-remove="${escapeHtml(p.id)}">🗑️ 確定結案移除</button>
              <button type="button" class="btn btn-outline btn-sm" data-cancel-panel="1">取消</button>
            </div>
          </div>
        `;
      }
    }

    return `
      <div class="project-card ${isActive ? 'active' : ''}">
        <div class="project-card-head">
          <div class="project-card-name">${escapeHtml(p.name)}</div>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            ${isActive ? '<span class="badge badge-ok">✅ 使用中</span>' : ''}
            ${pendingCnt > 0 ? `<span class="badge badge-err">待傳 ${pendingCnt} 筆</span>` : ''}
          </div>
        </div>
        <div class="project-card-meta">
          工區：${siteCnt} 個 ｜ 成本庫：${itemCnt} 筆 ｜ 最後同步：${escapeHtml(syncedText)}
        </div>
        <div class="project-card-actions">
          ${!isActive ? `<button type="button" class="btn btn-primary btn-sm" data-switch-proj="${escapeHtml(p.id)}">切換使用</button>` : ''}
          <button type="button" class="btn btn-outline btn-sm" data-rename-proj="${escapeHtml(p.id)}">✏️ 改名</button>
          <button type="button" class="btn btn-danger" data-remove-proj="${escapeHtml(p.id)}">🗑️ 結案移除</button>
        </div>
        ${subPanel}
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-switch-proj]').forEach((b) => {
    b.addEventListener('click', () => switchActiveProject(b.dataset.switchProj));
  });
  listEl.querySelectorAll('[data-rename-proj]').forEach((b) => {
    b.addEventListener('click', () => {
      state.ui.renamingProjectId = b.dataset.renameProj;
      state.ui.removingProjectId = '';
      renderProjectList();
    });
  });
  listEl.querySelectorAll('[data-remove-proj]').forEach((b) => {
    b.addEventListener('click', () => {
      state.ui.removingProjectId = b.dataset.removeProj;
      state.ui.renamingProjectId = '';
      renderProjectList();
    });
  });
  listEl.querySelectorAll('[data-cancel-panel]').forEach((b) => {
    b.addEventListener('click', () => {
      state.ui.renamingProjectId = '';
      state.ui.removingProjectId = '';
      renderProjectList();
    });
  });
  listEl.querySelectorAll('[data-save-rename]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.saveRename;
      const input = $(`renameInput_${id}`);
      const newName = String(input ? input.value : '').trim().slice(0, 40);
      if (!newName) {
        showCfgAlert('warn', '標案名稱不可為空白。');
        return;
      }
      const proj = state.projects.find((p) => p.id === id);
      if (proj) {
        proj.name = newName;
        proj.customName = true;
        await persistProjects();
      }
      state.ui.renamingProjectId = '';
      renderAll();
      showToast(`✅ 已更名為：${newName}`);
    });
  });
  listEl.querySelectorAll('[data-goto-queue]').forEach((b) => {
    b.addEventListener('click', async () => {
      await switchActiveProject(b.dataset.gotoQueue);
      switchTab('queue');
    });
  });
  listEl.querySelectorAll('[data-confirm-remove]').forEach((b) => {
    b.addEventListener('click', () => handleConfirmRemoveProject(b.dataset.confirmRemove));
  });
}

async function handleConfirmRemoveProject(projectId) {
  const proj = state.projects.find((p) => p.id === projectId);
  if (!proj) return;
  const removedName = proj.name;

  await LocalDB.deleteOutboxByProject(projectId);
  await LocalDB.deleteHistoryByProject(projectId);
  state.projects = state.projects.filter((p) => p.id !== projectId);
  state.outbox = await LocalDB.getAllOutbox();
  state.history = await LocalDB.getAllHistory();

  if (state.activeProjectId === projectId) {
    state.activeProjectId = state.projects[0] ? state.projects[0].id : '';
  }
  state.ui.removingProjectId = '';
  state.ui.renamingProjectId = '';
  $('cfgEditingMode').value = 'active';
  await persistProjects();
  resetForm(false);
  renderAll();
  showCfgAlert('ok', `🗑️ 已從本手機結案移除「${removedName}」（雲端 Google 試算表資料完全保留未動）。`);
  showToast(`已移除標案：${removedName}`);
}

// ============================================================================
// 主檔三層連動下拉（工項 → 單位 → 廠商比價 → 參考單價）
// ============================================================================

function renderMasterSelectors() {
  const proj = getActiveProject();
  const master = getActiveMaster();
  const sites = master.sites || [];
  const items = master.items || [];

  const warnEl = $('masterWarning');
  if (!proj) {
    warnEl.textContent = '尚未綁定任何標案，請先至「⚙️ 設定同步」掃描標案 QR Code 或貼上配對連結。';
    warnEl.classList.remove('hidden');
  } else if (!sites.length || !items.length) {
    warnEl.textContent = `目前標案「${proj.name}」尚未同步成本資料庫與工區清單，請先至「⚙️ 設定同步」執行同步（同步後即可離線使用）。`;
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  const siteSel = $('fSite');
  const prevSite = siteSel.value;
  siteSel.innerHTML = '<option value="">請選擇工區</option>';
  for (const s of sites) {
    const opt = document.createElement('option');
    opt.value = s.siteName;
    opt.textContent = `${s.siteName}（寫入：${s.sheetName}）`;
    siteSel.appendChild(opt);
  }
  if (prevSite && sites.some((s) => s.siteName === prevSite)) {
    siteSel.value = prevSite;
  } else if (sites.length === 1) {
    siteSel.value = sites[0].siteName;
  }

  const uniqueItems = [...new Set(items.map((x) => x.item).filter(Boolean))];
  const itemSel = $('fItemSelect');
  const prevItem = $('fItem').value.trim();
  itemSel.innerHTML = `<option value="">— 點此下拉選擇主檔工項（共 ${uniqueItems.length} 種）—</option>`;
  for (const name of uniqueItems) {
    const matched = items.filter((x) => x.item === name);
    const units = [...new Set(matched.map((x) => x.unit).filter(Boolean))];
    const vendors = [...new Set(matched.map((x) => x.vendor).filter(Boolean))];
    const meta = [units.join('/'), vendors.length > 1 ? `${vendors.length}家比價` : ''].filter(Boolean).join('｜');
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = meta ? `${name}（${meta}）` : name;
    itemSel.appendChild(opt);
  }
  if (prevItem && uniqueItems.includes(prevItem)) {
    itemSel.value = prevItem;
  }
  $('itemQuickHint').textContent = uniqueItems.length
    ? `本機已快取「${proj ? proj.name : ''}」共 ${uniqueItems.length} 種主檔工項（離線可用）`
    : '尚未同步主檔，請先至「⚙️ 設定同步」同步成本資料庫';

  renderUnitChips();
  renderVendorChips();
}

function selectItemName(name) {
  $('fItem').value = name;
  $('fItemSelect').value = name;
  $('itemSuggestList').classList.add('hidden');
  $('fUnit').value = '';
  $('fVendor').value = '';
  renderUnitChips();
  renderVendorChips();
  autoFillReferencePrice(true);
}

function renderItemSuggestions(keyword) {
  const box = $('itemSuggestList');
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) {
    box.classList.add('hidden');
    return;
  }
  const items = getActiveMaster().items || [];
  const uniqueItems = [...new Set(items.map((x) => x.item).filter(Boolean))];
  const hits = uniqueItems.filter((name) => name.toLowerCase().includes(kw)).slice(0, 12);
  if (!hits.length || (hits.length === 1 && hits[0].toLowerCase() === kw)) {
    box.classList.add('hidden');
    return;
  }
  box.innerHTML = '';
  for (const name of hits) {
    const matched = items.filter((x) => x.item === name);
    const units = [...new Set(matched.map((x) => x.unit).filter(Boolean))].join('/');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'suggest-item';
    btn.innerHTML = `<span>${escapeHtml(name)}</span><span class="suggest-sub">${escapeHtml(units)}</span>`;
    btn.addEventListener('click', () => selectItemName(name));
    box.appendChild(btn);
  }
  box.classList.remove('hidden');
}

function renderUnitChips() {
  const itemVal = $('fItem').value.trim();
  const box = $('unitChips');
  box.innerHTML = '';
  if (!itemVal) return;

  const matched = (getActiveMaster().items || []).filter((x) => x.item === itemVal);
  const units = [...new Set(matched.map((x) => x.unit).filter(Boolean))];
  if (!units.length) return;

  if (units.length === 1 && !$('fUnit').value.trim()) {
    $('fUnit').value = units[0];
  }

  for (const u of units) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip' + ($('fUnit').value.trim() === u ? ' active' : '');
    btn.textContent = u;
    btn.addEventListener('click', () => {
      $('fUnit').value = u;
      renderUnitChips();
      renderVendorChips();
      autoFillReferencePrice(true);
    });
    box.appendChild(btn);
  }
}

function renderVendorChips() {
  const itemVal = $('fItem').value.trim();
  const unitVal = $('fUnit').value.trim();
  const box = $('vendorChips');
  box.innerHTML = '';
  if (!itemVal) return;

  let matched = (getActiveMaster().items || []).filter((x) => x.item === itemVal);
  if (unitVal) {
    const byUnit = matched.filter((x) => x.unit === unitVal);
    if (byUnit.length) matched = byUnit;
  }
  if (!matched.length) return;

  for (const m of matched) {
    if (!m.vendor) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip' + ($('fVendor').value.trim() === m.vendor ? ' active' : '');
    const priceLabel = m.price !== null && m.price !== undefined ? ` $${Number(m.price).toLocaleString()}` : '';
    btn.innerHTML = `${escapeHtml(m.vendor)}<span class="price-tag">${escapeHtml(priceLabel)}</span>`;
    btn.addEventListener('click', () => {
      $('fVendor').value = m.vendor;
      if (m.unit && !$('fUnit').value.trim()) $('fUnit').value = m.unit;
      renderVendorChips();
      autoFillReferencePrice(true);
    });
    box.appendChild(btn);
  }
}

function autoFillReferencePrice(overwriteActualPrice) {
  const itemVal = $('fItem').value.trim();
  const unitVal = $('fUnit').value.trim();
  const vendorVal = $('fVendor').value.trim();
  const items = getActiveMaster().items || [];

  let found = null;
  if (itemVal && unitVal && vendorVal) {
    found = items.find((x) => x.item === itemVal && x.unit === unitVal && x.vendor === vendorVal);
  }
  if (!found && itemVal && unitVal) {
    found = items.find((x) => x.item === itemVal && x.unit === unitVal);
  }
  if (!found && itemVal) {
    found = items.find((x) => x.item === itemVal);
  }

  if (found && found.price !== null && found.price !== undefined) {
    $('refPriceDisplay').textContent = `$${Number(found.price).toLocaleString()}`;
    if (overwriteActualPrice) $('fPrice').value = found.price;
  } else {
    $('refPriceDisplay').textContent = '無基準價（請手填）';
  }
  recalcPreview();
}

function recalcPreview() {
  const qty = Number($('fQty').value || 0);
  const price = Number($('fPrice').value || 0);
  const taxIncluded = $('fTax').checked;
  const sub = Number.isFinite(qty) && Number.isFinite(price) && qty > 0 && price >= 0
    ? Math.round(qty * price)
    : 0;
  $('subtotalDisplay').textContent = `$${sub.toLocaleString()}`;
  $('taxHint').textContent = taxIncluded
    ? '已含稅（總表不重複加稅）'
    : `未含稅（總表另加 5% 稅：約 $${Math.round(sub * 0.05).toLocaleString()}）`;
}

// ============================================================================
// 儲存本機與安全上傳（嚴格綁定目前標案 projectId）
// ============================================================================

function collectFormRecord() {
  const proj = getActiveProject();
  const existingUuid = $('editUuid').value.trim();
  return {
    uuid: existingUuid || generateUUID(),
    projectId: proj ? proj.id : '',
    projectName: proj ? proj.name : '',
    siteName: $('fSite').value.trim(),
    date: $('fDate').value.trim(),
    vendor: $('fVendor').value.trim(),
    item: $('fItem').value.trim(),
    qty: $('fQty').value === '' ? '' : Number($('fQty').value),
    unit: $('fUnit').value.trim(),
    actualPrice: $('fPrice').value === '' ? '' : Number($('fPrice').value),
    taxIncluded: $('fTax').checked,
    note: $('fNote').value.trim(),
    createdAt: Date.now()
  };
}

async function handleSaveRecord(andSyncNow) {
  const proj = getActiveProject();
  const errBox = $('formErrorBox');
  if (!proj) {
    errBox.innerHTML = '⚠️ 尚未綁定任何標案，請先至「⚙️ 設定同步」完成標案配對！';
    errBox.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }

  const rec = collectFormRecord();
  const allowedSites = (getActiveMaster().sites || []).map((s) => s.siteName);
  const check = validateRecord(rec, allowedSites);

  if (!check.ok) {
    errBox.innerHTML = '⚠️ 檢查未通過，已阻止存入／傳送：<ul>' +
      check.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('') + '</ul>';
    errBox.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  errBox.classList.add('hidden');

  await LocalDB.putOutbox(rec);
  state.outbox = await LocalDB.getAllOutbox();
  renderProjectSwitcher();
  renderProjectList();
  renderQueueAndHistory();
  resetForm(true);

  if (andSyncNow) {
    if (!navigator.onLine) {
      showToast(`🟠 目前無網路，已安全存入【${proj.name}】待傳佇列`);
      switchTab('queue');
      return;
    }
    switchTab('queue');
    await handleSyncOutbox();
  } else {
    showToast(`✅ 已存入【${proj.name}】待傳佇列`);
  }
}

function resetForm(keepSiteAndDate = false) {
  const prevSite = $('fSite').value;
  const prevDate = $('fDate').value;
  $('entryForm').reset();
  $('editUuid').value = '';
  $('formHeading').textContent = '📝 新增 02 APP 紀錄';
  $('fDate').value = keepSiteAndDate && prevDate ? prevDate : getTodayLocalISO();
  if (keepSiteAndDate && prevSite) $('fSite').value = prevSite;
  $('unitChips').innerHTML = '';
  $('vendorChips').innerHTML = '';
  $('itemSuggestList').classList.add('hidden');
  $('fItemSelect').value = '';
  $('refPriceDisplay').textContent = '—';
  $('formErrorBox').classList.add('hidden');
  recalcPreview();
}

function loadRecordForEdit(uuid) {
  const rec = getActiveOutbox().find((r) => r.uuid === uuid);
  if (!rec) return;
  $('editUuid').value = rec.uuid;
  $('formHeading').textContent = '✏️ 編輯本機待傳紀錄';
  $('fSite').value = rec.siteName;
  $('fDate').value = rec.date;
  $('fItem').value = rec.item;
  const sel = $('fItemSelect');
  sel.value = [...sel.options].some((o) => o.value === rec.item) ? rec.item : '';
  $('fQty').value = rec.qty;
  $('fUnit').value = rec.unit;
  $('fVendor').value = rec.vendor;
  $('fPrice').value = rec.actualPrice;
  $('fTax').checked = Boolean(rec.taxIncluded);
  $('fNote').value = rec.note || '';
  renderUnitChips();
  renderVendorChips();
  autoFillReferencePrice(false);
  switchTab('entry');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ============================================================================
// 待傳佇列渲染（依目前標案隔離顯示 ＋ 其他標案提醒 ＋ 頁內刪除確認）
// ============================================================================

function renderQueueAndHistory() {
  const proj = getActiveProject();
  const activeOutbox = getActiveOutbox();
  const activeHistory = getActiveHistory();
  const totalOutboxCount = state.outbox.length;

  $('queueProjectName').textContent = proj ? `【${proj.name}】` : '本標案';
  $('outboxCountLabel').textContent = String(activeOutbox.length);

  // 底部導覽徽章顯示「所有標案」待傳總數，避免忘記其他標案有未傳紀錄
  const badge = $('tabOutboxBadge');
  badge.textContent = String(totalOutboxCount);
  badge.classList.toggle('hidden', totalOutboxCount === 0);
  $('btnSyncAll').disabled = activeOutbox.length === 0;

  // 若其他標案尚有未上傳紀錄，顯示提醒條
  const otherBox = $('otherProjectsQueueNotice');
  const otherSummary = state.projects
    .filter((p) => !proj || p.id !== proj.id)
    .map((p) => ({ proj: p, cnt: state.outbox.filter((r) => r.projectId === p.id).length }))
    .filter((x) => x.cnt > 0);
  if (otherSummary.length) {
    const desc = otherSummary.map((x) => `${escapeHtml(x.proj.name)}（${x.cnt} 筆）`).join('、');
    otherBox.innerHTML = `📌 提醒：其他標案尚有未上傳紀錄：<strong>${desc}</strong>，請點最上方「📁 標案」切換過去上傳。`;
    otherBox.classList.remove('hidden');
  } else {
    otherBox.classList.add('hidden');
  }

  const allowedSites = (getActiveMaster().sites || []).map((s) => s.siteName);
  const outEl = $('outboxList');
  if (!activeOutbox.length) {
    outEl.innerHTML = '<div class="helper-text" style="text-align:center;padding:16px 0;">目前標案沒有待傳紀錄，所有資料均已同步！</div>';
  } else {
    outEl.innerHTML = activeOutbox.map((rec) => {
      const check = validateRecord(rec, allowedSites);
      const sub = Math.round(Number(rec.qty || 0) * Number(rec.actualPrice || 0));
      const isConfirmDel = state.ui.deletingOutboxUuid === rec.uuid;
      return `
        <div class="rec-item ${check.ok ? '' : 'invalid'}">
          <div class="rec-head">
            <span><span class="badge badge-site">${escapeHtml(rec.siteName)}</span> ${escapeHtml(rec.date)}</span>
            <span class="badge ${check.ok ? 'badge-ok' : 'badge-err'}">${check.ok ? '✅ 檢查通過' : '❌ 異常阻擋'}</span>
          </div>
          <div class="rec-main">${escapeHtml(rec.item)} — ${Number(rec.qty)} ${escapeHtml(rec.unit)}</div>
          <div class="rec-meta">
            <span>廠商：${escapeHtml(rec.vendor || '未指定')}</span>
            <span>單價：$${Number(rec.actualPrice).toLocaleString()}</span>
            <span>小計：<strong>$${sub.toLocaleString()}</strong></span>
            <span>${rec.taxIncluded ? '已含稅' : '未含稅'}</span>
          </div>
          ${rec.note ? `<div class="helper-text">備註：${escapeHtml(rec.note)}</div>` : ''}
          ${!check.ok ? `<div class="alert alert-err" style="margin:8px 0 0;padding:8px;">${escapeHtml(check.errors.join('；'))}</div>` : ''}
          ${isConfirmDel ? `
            <div class="inline-panel danger">
              <div style="font-size:13px;font-weight:700;color:#991b1b;">確定刪除這筆待傳紀錄？（尚未上傳至試算表）</div>
              <div class="inline-panel-actions">
                <button type="button" class="btn btn-danger" data-confirm-del="${escapeHtml(rec.uuid)}">確定刪除</button>
                <button type="button" class="btn btn-outline btn-sm" data-cancel-del="1">取消</button>
              </div>
            </div>
          ` : `
            <div class="rec-actions">
              <button type="button" class="btn btn-outline btn-sm" data-edit="${escapeHtml(rec.uuid)}">編輯</button>
              <button type="button" class="btn btn-danger" data-del="${escapeHtml(rec.uuid)}">刪除</button>
            </div>
          `}
        </div>
      `;
    }).join('');

    outEl.querySelectorAll('[data-edit]').forEach((b) => {
      b.addEventListener('click', () => loadRecordForEdit(b.dataset.edit));
    });
    outEl.querySelectorAll('[data-del]').forEach((b) => {
      b.addEventListener('click', () => {
        state.ui.deletingOutboxUuid = b.dataset.del;
        renderQueueAndHistory();
      });
    });
    outEl.querySelectorAll('[data-cancel-del]').forEach((b) => {
      b.addEventListener('click', () => {
        state.ui.deletingOutboxUuid = '';
        renderQueueAndHistory();
      });
    });
    outEl.querySelectorAll('[data-confirm-del]').forEach((b) => {
      b.addEventListener('click', async () => {
        await LocalDB.deleteOutbox(b.dataset.confirmDel);
        state.ui.deletingOutboxUuid = '';
        state.outbox = await LocalDB.getAllOutbox();
        renderProjectSwitcher();
        renderProjectList();
        renderQueueAndHistory();
      });
    });
  }

  const histEl = $('historyList');
  if (!activeHistory.length) {
    histEl.innerHTML = '<div class="helper-text" style="text-align:center;padding:12px 0;">目前標案尚無已同步紀錄</div>';
  } else {
    histEl.innerHTML = activeHistory.slice(0, 30).map((rec) => {
      const sub = Math.round(Number(rec.qty || 0) * Number(rec.actualPrice || 0));
      const target = rec.syncMeta && rec.syncMeta.sheetName ? `${rec.syncMeta.sheetName} 第${rec.syncMeta.row || '?'}列` : '已寫入';
      return `
        <div class="rec-item">
          <div class="rec-head">
            <span><span class="badge badge-site">${escapeHtml(rec.siteName)}</span> ${escapeHtml(rec.date)}</span>
            <span class="badge badge-ok">${escapeHtml(target)}</span>
          </div>
          <div class="rec-main">${escapeHtml(rec.item)} — ${Number(rec.qty)} ${escapeHtml(rec.unit)}</div>
          <div class="rec-meta">
            <span>廠商：${escapeHtml(rec.vendor || '未指定')}</span>
            <span>小計：$${sub.toLocaleString()}</span>
            <span>${rec.taxIncluded ? '已含稅' : '未含稅'}</span>
          </div>
        </div>
      `;
    }).join('');
  }
}

async function handleSyncOutbox() {
  const alertBox = $('syncAlertBox');
  alertBox.classList.add('hidden');

  const proj = getActiveProject();
  const activeOutbox = getActiveOutbox();
  if (!proj || !activeOutbox.length) return;
  if (!navigator.onLine) {
    showSyncAlert('warn', '🟠 目前處於離線狀態，待恢復網路後再點擊上傳。');
    return;
  }

  const cfgCheck = validateApiSettings(proj.apiUrl, proj.apiSecret);
  if (!cfgCheck.ok) {
    showSyncAlert('err', '❌ 連線設定未完成：' + cfgCheck.errors.join('；'));
    return;
  }

  const allowedSites = (getActiveMaster().sites || []).map((s) => s.siteName);
  const invalidList = [];
  for (let i = 0; i < activeOutbox.length; i++) {
    const check = validateRecord(activeOutbox[i], allowedSites);
    if (!check.ok) {
      invalidList.push(`第 ${i + 1} 筆（${activeOutbox[i].item || '未填工項'}）：${check.errors.join('、')}`);
    }
  }
  if (invalidList.length) {
    showSyncAlert('err', '🛡️ 傳送前檢查發現異常，已攔截禁止上傳，請先編輯修正：<br>' + invalidList.map(escapeHtml).join('<br>'));
    return;
  }

  const btn = $('btnSyncAll');
  btn.disabled = true;
  btn.textContent = '🔒 正在驗證簽章並安全上傳…';

  try {
    const res = await postSignedForProject(proj, 'submit_records', { records: activeOutbox });
    if (!res.ok) {
      showSyncAlert('err', '❌ 雲端安全驗證拒收：' + escapeHtml(res.error || '未知錯誤'));
      return;
    }
    const resultMap = new Map((res.results || []).map((r) => [r.uuid, r]));
    let writtenCount = 0;
    for (const rec of [...activeOutbox]) {
      const meta = resultMap.get(rec.uuid);
      if (meta && (meta.status === 'written' || meta.status === 'duplicate_ignored')) {
        await LocalDB.moveOutboxToHistory(rec, meta);
        writtenCount++;
      }
    }
    state.outbox = await LocalDB.getAllOutbox();
    state.history = await LocalDB.getAllHistory();
    renderProjectSwitcher();
    renderProjectList();
    renderQueueAndHistory();
    showSyncAlert('ok', `✅ 已安全寫入 ${writtenCount} 筆至【${escapeHtml(proj.name)}】對應分頁（02 APP 鎖定保護）！`);
    showToast(`✅ 成功同步 ${writtenCount} 筆至【${proj.name}】`);
  } catch (err) {
    showSyncAlert('err', '❌ 上傳失敗（資料仍安全保留於手機本機）：' + escapeHtml(err.message || String(err)));
  } finally {
    btn.disabled = getActiveOutbox().length === 0;
    btn.textContent = '🛡️ 全部檢查無誤並安全上傳至目前標案試算表';
  }
}

function showSyncAlert(type, htmlMsg) {
  const el = $('syncAlertBox');
  el.className = `alert alert-${type}`;
  el.innerHTML = htmlMsg;
  el.classList.remove('hidden');
}

// ============================================================================
// 雙平台內建 QR Code 掃描器（Android BarcodeDetector + iOS 本地 jsQR 雙引擎＋拍照備援）
// ============================================================================

async function startQrScanner() {
  if (state.scanner.active) return;
  closePinUnlockPanel();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showCfgAlert('warn', '此環境不支援即時鏡頭預覽，請改點下方「📸 拍照／從相簿選取 QR Code 圖片」一樣可以掃描！');
    return;
  }

  $('scannerArea').classList.remove('hidden');
  $('scanStatusText').textContent = '正在啟動後置相機…';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      },
      audio: false
    });

    state.scanner.stream = stream;
    state.scanner.active = true;
    state.scanner.frameTick = 0;

    if ('BarcodeDetector' in window) {
      try {
        state.scanner.detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch (_) {
        state.scanner.detector = null;
      }
    }

    const video = $('qrVideo');
    video.srcObject = stream;
    video.setAttribute('playsinline', 'true');
    await video.play();
    $('scanStatusText').textContent = '請將電腦螢幕上的 QR Code 對準黃框';

    state.scanner.timer = setInterval(scanOneVideoFrame, 180);
  } catch (err) {
    stopQrScanner();
    showCfgAlert('err', '❌ 無法開啟相機（請確認已允許相機權限，或改用「📸 拍照掃描 QR Code」）：' + (err.message || String(err)));
  }
}

function stopQrScanner() {
  state.scanner.active = false;
  if (state.scanner.timer) {
    clearInterval(state.scanner.timer);
    state.scanner.timer = null;
  }
  if (state.scanner.stream) {
    state.scanner.stream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
    state.scanner.stream = null;
  }
  const video = $('qrVideo');
  if (video) {
    try { video.pause(); } catch (_) {}
    video.srcObject = null;
  }
  const area = $('scannerArea');
  if (area) area.classList.add('hidden');
}

async function scanOneVideoFrame() {
  if (!state.scanner.active) return;
  const video = $('qrVideo');
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

  state.scanner.frameTick++;

  // 引擎 1：優先使用原生硬體 BarcodeDetector（Android Chrome）
  if (state.scanner.detector) {
    try {
      const codes = await state.scanner.detector.detect(video);
      if (codes && codes.length && codes[0].rawValue) {
        await onQrCodeDecoded(codes[0].rawValue);
        return;
      }
    } catch (_) {
      state.scanner.detector = null;
    }
  }

  // 引擎 2：純本機離線 jsQR（iPhone Safari / iPhone 桌面 App / 全平台通用）
  if (typeof window.jsQR !== 'function') return;
  const canvas = $('qrCanvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  // 奇數幀掃中央取景框、偶數幀掃全畫面，兼顧近距離與遠距離
  const cropCenter = (state.scanner.frameTick % 2 === 1);
  const sx = cropCenter ? Math.floor(vw * 0.12) : 0;
  const sy = cropCenter ? Math.floor(vh * 0.12) : 0;
  const sw = cropCenter ? Math.floor(vw * 0.76) : vw;
  const sh = cropCenter ? Math.floor(vh * 0.76) : vh;

  const maxDim = 960;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const dw = Math.max(1, Math.floor(sw * scale));
  const dh = Math.max(1, Math.floor(sh * scale));

  canvas.width = dw;
  canvas.height = dh;
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
  const imgData = ctx.getImageData(0, 0, dw, dh);
  const found = window.jsQR(imgData.data, dw, dh, { inversionAttempts: 'attemptBoth' });
  if (found && found.data) {
    await onQrCodeDecoded(found.data);
  }
}

async function handlePhotoQrScan(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  stopQrScanner();

  if (typeof window.jsQR !== 'function') {
    showCfgAlert('err', '❌ 本機 QR 解碼模組尚未載入，請點「🔄 檢查並強制更新至最新版 App」後重試。');
    return;
  }

  showCfgAlert('ok', '🔍 正在解析照片中的 QR Code…');
  try {
    const imgUrl = URL.createObjectURL(file);
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('無法讀取圖片'));
      el.src = imgUrl;
    });
    URL.revokeObjectURL(imgUrl);

    const canvas = $('qrCanvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let decoded = '';

    // 嘗試多組縮放尺度以提高高畫素手機照片辨識率
    for (const targetMax of [1200, 800, 1600]) {
      const scale = Math.min(1, targetMax / Math.max(img.width, img.height));
      const w = Math.max(1, Math.floor(img.width * scale));
      const h = Math.max(1, Math.floor(img.height * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(img, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h);
      const hit = window.jsQR(data.data, w, h, { inversionAttempts: 'attemptBoth' });
      if (hit && hit.data) {
        decoded = hit.data;
        break;
      }
    }

    if (!decoded) {
      showCfgAlert('err', '❌ 照片中未能辨識到清晰 QR Code，請拉近對焦電腦螢幕上的 QR Code 再試一次。');
      return;
    }
    await onQrCodeDecoded(decoded);
  } catch (err) {
    showCfgAlert('err', '❌ 照片解析失敗：' + (err.message || String(err)));
  }
}

async function onQrCodeDecoded(rawText) {
  stopQrScanner();
  if (navigator.vibrate) {
    try { navigator.vibrate(80); } catch (_) {}
  }
  await processIncomingPairText(rawText, '相機掃碼');
}

// ============================================================================
// QR Code / #pair 零外洩自動配對（支援 PAIR-V2 臨時密碼雙重加密 ＋ 舊版向下相容）
// ============================================================================

function parsePairingEnvelope(rawInput) {
  const txt = String(rawInput || '').trim();
  const matchHash = txt.match(/#pair=([A-Za-z0-9\-_=]+)/);
  let b64url = matchHash ? matchHash[1] : txt.replace(/^pair=/i, '').replace(/\s+/g, '');
  b64url = b64url.replace(/=+$/, '');
  if (!b64url || !/^[A-Za-z0-9\-_]+$/.test(b64url)) {
    throw new Error('找不到有效配對碼（請確認掃描的是電腦「🏗️ 工程管理」產生的配對 QR Code）');
  }
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const jsonStr = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  const obj = JSON.parse(jsonStr);

  if (obj && obj.v === 2) {
    return { encrypted: true, envelope: obj };
  }
  const apiUrl = obj.u
    ? String(obj.u).trim()
    : (obj.d ? `https://script.google.com/macros/s/${String(obj.d).trim()}/exec` : '');
  const apiSecret = String(obj.s || '').trim();
  const name = obj.n ? String(obj.n).trim() : '';
  return { encrypted: false, apiUrl, apiSecret, name };
}

function encodePairingToken(apiUrl, apiSecret, name = '') {
  const m = String(apiUrl || '').match(/\/macros\/s\/([a-zA-Z0-9_\-]+)\/exec$/);
  const payload = m ? { d: m[1], s: apiSecret } : { u: apiUrl, s: apiSecret };
  if (name) payload.n = String(name).trim().slice(0, 40);
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64url = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${window.location.origin}${window.location.pathname}#pair=${b64url}`;
}

function openPinUnlockPanel(envelope) {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(envelope.exp || 0);
  if (!exp || nowSec > exp) {
    showCfgAlert('err', '⏰ 此配對 QR Code 已過期（超過 10 分鐘），請在電腦點「🔄 換新密碼與 QR」後重掃。');
    return false;
  }
  state.pendingEncryptedPair = envelope;
  $('pinUnlockProjectName').textContent = envelope.n || '新標案';
  const expStr = new Date(exp * 1000).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('pinUnlockExpireHint').textContent = `請輸入電腦畫面上顯示的 6 位數臨時配對密碼（有效至 ${expStr}）`;
  $('pinUnlockInput').value = '';
  $('pinUnlockBox').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => $('pinUnlockInput').focus(), 100);
  showCfgAlert('ok', '🔐 已讀取加密 QR Code！請在下方輸入電腦畫面的 6 位數臨時密碼完成解鎖。');
  return true;
}

function closePinUnlockPanel() {
  state.pendingEncryptedPair = null;
  const box = $('pinUnlockBox');
  if (box) box.classList.add('hidden');
  const inp = $('pinUnlockInput');
  if (inp) inp.value = '';
}

async function handleConfirmPinUnlock() {
  if (!state.pendingEncryptedPair) return;
  const pin = $('pinUnlockInput').value.trim();
  const btn = $('btnConfirmPinUnlock');
  btn.disabled = true;
  btn.textContent = '🔓 驗證臨時密碼與解密中…';
  try {
    const { apiUrl, apiSecret, name } = await decryptPairingPayloadV2(state.pendingEncryptedPair, pin);
    const check = validateApiSettings(apiUrl, apiSecret);
    if (!check.ok) throw new Error(check.errors.join('；'));

    const res = await upsertProject({ apiUrl, apiSecret, name, isCustomName: false });
    closePinUnlockPanel();
    renderAll();
    const verb = res.isNew ? '已解鎖並新增標案' : '已解鎖並更新標案';
    showCfgAlert('ok', `✅ ${verb}「${res.project.name}」，正在同步最新成本資料庫…`);
    showToast(`✅ ${verb}：${res.project.name}`);
    await handleSyncMaster(true);
  } catch (err) {
    showCfgAlert('err', err.message || String(err));
  } finally {
    btn.disabled = false;
    btn.textContent = '🔓 解鎖並立即新增／同步標案';
  }
}

async function processIncomingPairText(rawText, sourceLabel = '配對碼') {
  try {
    const parsed = parsePairingEnvelope(rawText);
    if (parsed.encrypted) {
      openPinUnlockPanel(parsed.envelope);
      return 'need_pin';
    }
    const check = validateApiSettings(parsed.apiUrl, parsed.apiSecret);
    if (!check.ok) throw new Error(check.errors.join('；'));
    const res = await upsertProject({
      apiUrl: parsed.apiUrl,
      apiSecret: parsed.apiSecret,
      name: parsed.name,
      isCustomName: false
    });
    renderAll();
    const verb = res.isNew ? '已新增並切換至標案' : '已更新標案設定';
    showCfgAlert('ok', `🔐 ${sourceLabel}成功：${verb}「${res.project.name}」，正在同步主檔…`);
    showToast(`🔐 ${verb}：${res.project.name}`);
    await handleSyncMaster(true);
    return 'synced_ready';
  } catch (err) {
    showCfgAlert('err', `❌ ${sourceLabel}失敗：` + (err.message || String(err)));
    return 'error';
  }
}

async function handleExportPairCode() {
  const proj = getActiveProject();
  const apiUrl = $('cfgUrl').value.trim() || (proj ? proj.apiUrl : '');
  const apiSecret = $('cfgSecret').value.trim() || (proj ? proj.apiSecret : '');
  const name = $('cfgProjectName').value.trim() || (proj ? proj.name : '');
  const check = validateApiSettings(apiUrl, apiSecret);
  if (!check.ok) {
    showCfgAlert('warn', '目前尚未有有效設定可複製：' + check.errors.join('；'));
    return;
  }
  const link = encodePairingToken(apiUrl, apiSecret, name);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(link);
      showCfgAlert('ok', `✅ 已複製「${name || '目前標案'}」的配對連結！切到另一裝置 → 設定同步 → 貼進配對框即可。`);
      showToast('✅ 已複製配對連結');
      return;
    }
  } catch (_) {}
  $('cfgPairInput').value = link;
  $('cfgPairInput').focus();
  $('cfgPairInput').select();
  showCfgAlert('ok', '已產生配對連結於配對框中，請長按全選複製。');
}

function showCfgAlert(type, msg) {
  const el = $('cfgAlertBox');
  el.className = `alert alert-${type}`;
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function tryAutoPairFromHash() {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#pair=')) return 'none';
  try {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch (_) {}
  try {
    const parsed = parsePairingEnvelope(hash);
    if (parsed.encrypted) {
      openPinUnlockPanel(parsed.envelope);
      return 'need_pin';
    }
    const check = validateApiSettings(parsed.apiUrl, parsed.apiSecret);
    if (!check.ok) throw new Error(check.errors.join('；'));
    const res = await upsertProject({
      apiUrl: parsed.apiUrl,
      apiSecret: parsed.apiSecret,
      name: parsed.name,
      isCustomName: false
    });
    const verb = res.isNew ? '已新增並切換至新標案' : '已更新標案安全設定';
    showCfgAlert('ok', `🔐 ${verb}「${res.project.name}」，正在同步主檔…`);
    showToast(`🔐 ${verb}：${res.project.name}`);
    return 'synced_ready';
  } catch (err) {
    showCfgAlert('err', '❌ QR Code 配對失敗：' + (err.message || String(err)));
    return 'error';
  }
}

async function handleManualPastePair() {
  const input = $('cfgPairInput').value.trim();
  if (!input) {
    showCfgAlert('warn', '請先在上方框框長按「貼上」配對連結，再點選套用。');
    return;
  }
  const outcome = await processIncomingPairText(input, '配對連結');
  if (outcome === 'need_pin' || outcome === 'synced_ready') {
    $('cfgPairInput').value = '';
  }
}

async function handleCheckAppUpdate() {
  if (!navigator.onLine) {
    showCfgAlert('warn', '🟠 目前處於離線狀態，請先連上網路再檢查更新。');
    return;
  }
  const btn = $('btnCheckUpdate');
  btn.disabled = true;
  btn.textContent = '🔄 正在清除舊快取並重新載入最新版…';
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        try { await reg.update(); } catch (_) {}
      }
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    showToast('🔄 正在載入最新版 App…');
    window.location.reload();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '🔄 檢查並強制更新至最新版 App';
    showCfgAlert('err', '更新檢查失敗：' + (err.message || String(err)));
  }
}

async function handleSaveSettings() {
  const name = $('cfgProjectName').value.trim();
  const apiUrl = $('cfgUrl').value.trim();
  const apiSecret = $('cfgSecret').value.trim();
  const check = validateApiSettings(apiUrl, apiSecret);
  if (!check.ok) {
    showCfgAlert('err', '❌ 設定檢查未通過：' + check.errors.join('；'));
    return false;
  }

  const mode = $('cfgEditingMode').value;
  const active = getActiveProject();
  if (mode === 'active' && active && normalizeUrl(active.apiUrl) === normalizeUrl(apiUrl)) {
    active.apiUrl = apiUrl;
    active.apiSecret = apiSecret;
    if (name) {
      active.name = name.slice(0, 40);
      active.customName = true;
    }
    await persistProjects();
    renderAll();
    showCfgAlert('ok', `✅ 已儲存「${active.name}」連線設定於本機內存。`);
    showToast('✅ 已儲存連線設定');
    return true;
  }

  const res = await upsertProject({ apiUrl, apiSecret, name, isCustomName: Boolean(name) });
  renderAll();
  const msg = res.isNew
    ? `✅ 已新增標案「${res.project.name}」並切換為使用中（原標案完整保留）！`
    : `✅ 已更新標案「${res.project.name}」連線設定。`;
  showCfgAlert('ok', msg);
  showToast(res.isNew ? `✅ 已新增標案：${res.project.name}` : '✅ 已儲存連線設定');
  return true;
}

async function handleSyncMaster(skipSavePrompt = false) {
  if (!navigator.onLine) {
    showCfgAlert('warn', '🟠 目前無網路，請於有網路時同步最新成本資料庫與工區清單。');
    return;
  }
  if (!skipSavePrompt) {
    const saved = await handleSaveSettings();
    if (!saved) return;
  }
  const proj = getActiveProject();
  if (!proj) {
    showCfgAlert('err', '❌ 請先新增或配對至少一個標案。');
    return;
  }
  const check = validateApiSettings(proj.apiUrl, proj.apiSecret);
  if (!check.ok) {
    showCfgAlert('err', '❌ 請先完成配對設定：' + check.errors.join('；'));
    return;
  }

  const btn = $('btnSyncMaster');
  btn.disabled = true;
  btn.textContent = '🔄 驗證簽章並下載主檔中…';

  try {
    const res = await postSignedForProject(proj, 'sync_master', {});
    if (!res.ok) {
      showCfgAlert('err', '❌ 同步失敗：' + (res.error || '未知錯誤'));
      return;
    }
    // 若使用者未自訂簡稱，且試算表有回傳檔名，自動帶入試算表檔名作為抬頭名稱
    if (!proj.customName && res.projectName && String(res.projectName).trim()) {
      proj.name = String(res.projectName).trim().slice(0, 40);
    }
    proj.master = {
      sites: res.sites || [],
      items: res.items || [],
      syncedAt: Date.now()
    };
    await persistProjects();
    renderAll();
    const okMsg = `✅ 【${proj.name}】同步成功！已快取 ${proj.master.sites.length} 個工區、${proj.master.items.length} 筆成本資料（現在可離線使用）`;
    showCfgAlert('ok', okMsg);
    showToast(`✅ 【${proj.name}】同步完成`);
  } catch (err) {
    showCfgAlert('err', '❌ 連線失敗：' + (err.message || String(err)));
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 同步目前標案「成本資料庫」與工區清單';
  }
}

async function postSignedForProject(proj, action, dataObj) {
  const signedBody = await buildSignedRequest(action, dataObj, proj.apiSecret);
  let resp;
  try {
    resp = await fetch(proj.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(signedBody),
      credentials: 'omit',
      redirect: 'follow'
    });
  } catch (netErr) {
    throw new Error(
      '連線遭阻擋（' + (netErr.message || 'Load failed') + '）。若瀏覽器正常但 iPhone 桌面 App 失敗，請確認 Apps Script「部署 → 管理部署作業」的『誰可以存取』必須為「所有人（Anyone）」！'
    );
  }
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP 錯誤碼 ${resp.status}`);
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Error('雲端回傳非 JSON（疑似要求登入 Google 帳號），請確認 Apps Script 部署權限「誰可以存取」已設為「所有人（Anyone）」！');
  }
}

function renderDiagnostics() {
  const proj = getActiveProject();
  const master = getActiveMaster();
  const swSupport = 'serviceWorker' in navigator ? '✅ 支援離線快取' : '⚠️ 不支援';
  const cryptoSupport = (window.crypto && window.crypto.subtle) ? '✅ 支援 HTTPS HMAC-SHA256' : '❌ 須使用 HTTPS 開啟';
  const syncedText = master.syncedAt
    ? new Date(master.syncedAt).toLocaleString('zh-TW')
    : '尚未同步';
  const sitesText = (master.sites || []).map((s) => s.siteName).join('、') || '無';

  $('diagInfo').innerHTML = `
    <div>• App 程式版本：<strong>${APP_VERSION}</strong></div>
    <div>• 已綁定標案總數：<strong>${state.projects.length} 案</strong>（目前：${escapeHtml(proj ? proj.name : '無')}）</div>
    <div>• 離線運作引擎（Service Worker）：<strong>${swSupport}</strong></div>
    <div>• 傳輸加密簽章（WebCrypto）：<strong>${cryptoSupport}</strong></div>
    <div>• 本標案快取工區：<strong>${escapeHtml(sitesText)}</strong></div>
    <div>• 本標案快取成本資料：<strong>${(master.items || []).length} 筆</strong></div>
    <div>• 最後同步主檔時間：<strong>${escapeHtml(syncedText)}</strong></div>
    <div>• 待上傳佇列：<strong>本案 ${getActiveOutbox().length} 筆 / 全部 ${state.outbox.length} 筆</strong></div>
  `;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

init();
