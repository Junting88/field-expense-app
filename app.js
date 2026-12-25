import { LocalDB } from './db.js';
import {
  generateUUID,
  validateRecord,
  validateApiSettings,
  buildSignedRequest
} from './security.js';

const state = {
  settings: { apiUrl: '', apiSecret: '' },
  master: { sites: [], items: [], syncedAt: null },
  outbox: [],
  history: []
};

const $ = (id) => document.getElementById(id);

// ============================================================================
// 初始化與 Service Worker 離線註冊
// ============================================================================

async function init() {
  registerServiceWorker();
  bindEvents();
  updateOnlineStatus();

  state.settings = await LocalDB.getKV('settings', { apiUrl: '', apiSecret: '' });
  state.master = await LocalDB.getKV('master', { sites: [], items: [], syncedAt: null });
  state.outbox = await LocalDB.getAllOutbox();
  state.history = await LocalDB.getAllHistory();

  $('cfgUrl').value = state.settings.apiUrl || '';
  $('cfgSecret').value = state.settings.apiSecret || '';
  $('fDate').value = getTodayLocalISO();

  const paired = await tryAutoPairFromHash();

  renderMasterSelectors();
  renderQueueAndHistory();
  renderDiagnostics();
  recalcPreview();

  if (paired) {
    switchTab('settings');
    await handleSyncMaster(true);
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

  $('fItemSelect').addEventListener('change', () => {
    const picked = $('fItemSelect').value;
    if (picked) {
      selectItemName(picked);
    }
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
  $('btnResetForm').addEventListener('click', resetForm);

  $('btnSyncAll').addEventListener('click', handleSyncOutbox);
  $('btnClearHistory').addEventListener('click', async () => {
    if (!confirm('確定要清除本機已同步留底紀錄嗎？（不影響雲端試算表資料）')) return;
    await LocalDB.clearHistory();
    state.history = [];
    renderQueueAndHistory();
    showToast('已清除本機留底紀錄');
  });

  $('btnApplyPair').addEventListener('click', handleManualPastePair);
  $('btnSaveCfg').addEventListener('click', handleSaveSettings);
  $('btnSyncMaster').addEventListener('click', () => handleSyncMaster(false));
  $('btnExportPair').addEventListener('click', handleExportPairCode);
}

function switchTab(tabName) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
  $(`view-${tabName}`).classList.add('active');
  document.querySelector(`.tab-btn[data-tab="${tabName}"]`).classList.add('active');
  if (tabName === 'queue') renderQueueAndHistory();
  if (tabName === 'settings') renderDiagnostics();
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
// 主檔三層連動下拉（工項 → 單位 → 廠商比價 → 參考單價）
// ============================================================================

function renderMasterSelectors() {
  const sites = state.master.sites || [];
  const items = state.master.items || [];

  $('masterWarning').classList.toggle('hidden', sites.length > 0 && items.length > 0);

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

  // 去重工項填入原生 <select>（iOS Safari / iOS Chrome / Android 皆 100% 支援原生滾輪選單）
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
    ? `本機已快取 ${uniqueItems.length} 種主檔工項（離線可下拉或關鍵字搜尋）`
    : '尚未同步主檔，請先至「⚙️ 設定同步」同步成本資料庫';

  renderUnitChips();
  renderVendorChips();
}

function selectItemName(name) {
  $('fItem').value = name;
  $('fItemSelect').value = name;
  $('itemSuggestList').classList.add('hidden');
  // 切換工項時清空舊單位與舊廠商，避免殘留前一個工項的單位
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
  const items = state.master.items || [];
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

  const matched = (state.master.items || []).filter((x) => x.item === itemVal);
  const units = [...new Set(matched.map((x) => x.unit).filter(Boolean))];
  if (!units.length) return;

  // 若此工項只有單一單位且目前欄位空白，自動帶入減少點擊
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

  let matched = (state.master.items || []).filter((x) => x.item === itemVal);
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
  const items = state.master.items || [];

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
    if (overwriteActualPrice) {
      $('fPrice').value = found.price;
    }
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
// 儲存本機與安全上傳
// ============================================================================

function collectFormRecord() {
  const existingUuid = $('editUuid').value.trim();
  return {
    uuid: existingUuid || generateUUID(),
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
  const rec = collectFormRecord();
  const allowedSites = (state.master.sites || []).map((s) => s.siteName);
  const check = validateRecord(rec, allowedSites);

  const errBox = $('formErrorBox');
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
  renderQueueAndHistory();
  resetForm(true);

  if (andSyncNow) {
    if (!navigator.onLine) {
      showToast('🟠 目前無網路，已安全存入本機待傳佇列');
      switchTab('queue');
      return;
    }
    switchTab('queue');
    await handleSyncOutbox();
  } else {
    showToast('✅ 已通過檢查並存入本機待傳佇列');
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
  const rec = state.outbox.find((r) => r.uuid === uuid);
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
// 待傳佇列渲染 ＋ 傳送前全批安全防錯閘門 ＋ 加密同步
// ============================================================================

function renderQueueAndHistory() {
  const count = state.outbox.length;
  $('outboxCountLabel').textContent = String(count);
  const badge = $('tabOutboxBadge');
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count === 0);
  $('btnSyncAll').disabled = count === 0;

  const allowedSites = (state.master.sites || []).map((s) => s.siteName);
  const outEl = $('outboxList');
  if (!count) {
    outEl.innerHTML = '<div class="helper-text" style="text-align:center;padding:16px 0;">目前沒有待傳紀錄，所有資料均已同步！</div>';
  } else {
    outEl.innerHTML = state.outbox.map((rec) => {
      const check = validateRecord(rec, allowedSites);
      const sub = Math.round(Number(rec.qty || 0) * Number(rec.actualPrice || 0));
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
          <div class="rec-actions">
            <button type="button" class="btn btn-outline btn-sm" data-edit="${escapeHtml(rec.uuid)}">編輯</button>
            <button type="button" class="btn btn-danger" data-del="${escapeHtml(rec.uuid)}">刪除</button>
          </div>
        </div>
      `;
    }).join('');

    outEl.querySelectorAll('[data-edit]').forEach((b) => {
      b.addEventListener('click', () => loadRecordForEdit(b.dataset.edit));
    });
    outEl.querySelectorAll('[data-del]').forEach((b) => {
      b.addEventListener('click', async () => {
        if (!confirm('確定刪除此筆待傳紀錄？')) return;
        await LocalDB.deleteOutbox(b.dataset.del);
        state.outbox = await LocalDB.getAllOutbox();
        renderQueueAndHistory();
      });
    });
  }

  const histEl = $('historyList');
  if (!state.history.length) {
    histEl.innerHTML = '<div class="helper-text" style="text-align:center;padding:12px 0;">尚無已同步紀錄</div>';
  } else {
    histEl.innerHTML = state.history.slice(0, 30).map((rec) => {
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

  if (!state.outbox.length) return;
  if (!navigator.onLine) {
    showSyncAlert('warn', '🟠 目前處於離線狀態，待恢復網路後再點擊上傳。');
    return;
  }

  const cfgCheck = validateApiSettings(state.settings.apiUrl, state.settings.apiSecret);
  if (!cfgCheck.ok) {
    showSyncAlert('err', '❌ 連線設定未完成：' + cfgCheck.errors.join('；'));
    return;
  }

  // 傳送前嚴格檢查：所有待傳紀錄必須 100% 通過才放行
  const allowedSites = (state.master.sites || []).map((s) => s.siteName);
  const invalidList = [];
  for (let i = 0; i < state.outbox.length; i++) {
    const check = validateRecord(state.outbox[i], allowedSites);
    if (!check.ok) {
      invalidList.push(`第 ${i + 1} 筆（${state.outbox[i].item || '未填工項'}）：${check.errors.join('、')}`);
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
    const res = await postSigned('submit_records', { records: state.outbox });
    if (!res.ok) {
      showSyncAlert('err', '❌ 雲端安全驗證拒收：' + escapeHtml(res.error || '未知錯誤'));
      return;
    }
    const resultMap = new Map((res.results || []).map((r) => [r.uuid, r]));
    let writtenCount = 0;
    for (const rec of [...state.outbox]) {
      const meta = resultMap.get(rec.uuid);
      if (meta && (meta.status === 'written' || meta.status === 'duplicate_ignored')) {
        await LocalDB.moveOutboxToHistory(rec, meta);
        writtenCount++;
      }
    }
    state.outbox = await LocalDB.getAllOutbox();
    state.history = await LocalDB.getAllHistory();
    renderQueueAndHistory();
    showSyncAlert('ok', `✅ 已安全寫入 ${writtenCount} 筆至對應工區分頁（02 APP 鎖定保護）！`);
    showToast(`✅ 成功同步 ${writtenCount} 筆紀錄`);
  } catch (err) {
    showSyncAlert('err', '❌ 上傳失敗（資料仍安全保留於手機本機）：' + escapeHtml(err.message || String(err)));
  } finally {
    btn.disabled = state.outbox.length === 0;
    btn.textContent = '🛡️ 全部檢查無誤並安全上傳至試算表';
  }
}

function showSyncAlert(type, htmlMsg) {
  const el = $('syncAlertBox');
  el.className = `alert alert-${type}`;
  el.innerHTML = htmlMsg;
  el.classList.remove('hidden');
}

// ============================================================================
// 設定儲存與主檔同步
// ============================================================================

// ============================================================================
// QR Code / #pair 零外洩自動配對（Hash 片段不會送至 GitHub 伺服器，讀完立即清除）
// ============================================================================

function decodePairingToken(rawInput) {
  const txt = String(rawInput || '').trim();
  const matchHash = txt.match(/#pair=([A-Za-z0-9\-_=]+)/);
  let b64url = matchHash ? matchHash[1] : txt.replace(/^pair=/i, '').replace(/\s+/g, '');
  b64url = b64url.replace(/=+$/, '');
  if (!b64url || !/^[A-Za-z0-9\-_]+$/.test(b64url)) {
    throw new Error('找不到有效配對碼（請確認內容包含 #pair=...，而非一般網址）');
  }
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const jsonStr = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  const obj = JSON.parse(jsonStr);
  const apiUrl = obj.u
    ? String(obj.u).trim()
    : (obj.d ? `https://script.google.com/macros/s/${String(obj.d).trim()}/exec` : '');
  const apiSecret = String(obj.s || '').trim();
  return { apiUrl, apiSecret };
}

function encodePairingToken(apiUrl, apiSecret) {
  const m = String(apiUrl || '').match(/\/macros\/s\/([a-zA-Z0-9_\-]+)\/exec$/);
  const payload = m ? { d: m[1], s: apiSecret } : { u: apiUrl, s: apiSecret };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64url = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${window.location.origin}${window.location.pathname}#pair=${b64url}`;
}

async function handleExportPairCode() {
  const apiUrl = $('cfgUrl').value.trim() || state.settings.apiUrl;
  const apiSecret = $('cfgSecret').value.trim() || state.settings.apiSecret;
  const check = validateApiSettings(apiUrl, apiSecret);
  if (!check.ok) {
    showCfgAlert('warn', '目前尚未有有效設定可複製：' + check.errors.join('；'));
    return;
  }
  const link = encodePairingToken(apiUrl, apiSecret);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(link);
      showCfgAlert('ok', '✅ 已複製完整配對連結！現在可直接切到 iPhone 桌面「工程記帳」App → 設定同步 → 貼進最上方框框即可。');
      showToast('✅ 已複製配對連結');
      return;
    }
  } catch (_) {}
  // 若系統剪貼簿權限受限，直接填入上方框框並選取方便手動複製
  $('cfgPairInput').value = link;
  $('cfgPairInput').focus();
  $('cfgPairInput').select();
  showCfgAlert('ok', '已產生配對連結於最上方框框，請長按全選複製後貼到桌面 App。');
}

async function applyPairingToken(rawInput) {
  const { apiUrl, apiSecret } = decodePairingToken(rawInput);
  const check = validateApiSettings(apiUrl, apiSecret);
  if (!check.ok) {
    throw new Error(check.errors.join('；'));
  }
  state.settings = { apiUrl, apiSecret };
  await LocalDB.setKV('settings', state.settings);
  $('cfgUrl').value = apiUrl;
  $('cfgSecret').value = apiSecret;
  return true;
}

function showCfgAlert(type, msg) {
  const el = $('cfgAlertBox');
  el.className = `alert alert-${type}`;
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function tryAutoPairFromHash() {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#pair=')) return false;
  // 先立刻清除網址列與歷史紀錄中的密鑰片段
  try {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch (_) {}
  try {
    await applyPairingToken(hash);
    showCfgAlert('ok', '🔐 已透過 QR Code 自動帶入安全設定，正在同步主檔…');
    showToast('🔐 已自動帶入安全設定');
    return true;
  } catch (err) {
    showCfgAlert('err', '❌ QR Code 配對失敗：' + (err.message || String(err)));
    return false;
  }
}

async function handleManualPastePair() {
  const input = $('cfgPairInput').value.trim();
  if (!input) {
    showCfgAlert('warn', '請先在上方框框長按「貼上」配對連結，再點選套用。');
    return;
  }
  try {
    await applyPairingToken(input);
    $('cfgPairInput').value = '';
    renderDiagnostics();
    showCfgAlert('ok', '🔐 配對連結解析成功，正在連線同步最新成本資料庫…');
    await handleSyncMaster(true);
  } catch (err) {
    showCfgAlert('err', '❌ 配對連結格式錯誤：' + (err.message || String(err)));
  }
}

async function handleSaveSettings() {
  const apiUrl = $('cfgUrl').value.trim();
  const apiSecret = $('cfgSecret').value.trim();
  const check = validateApiSettings(apiUrl, apiSecret);
  if (!check.ok) {
    showCfgAlert('err', '❌ 設定檢查未通過：' + check.errors.join('；'));
    return false;
  }
  state.settings = { apiUrl, apiSecret };
  await LocalDB.setKV('settings', state.settings);
  renderDiagnostics();
  showCfgAlert('ok', '✅ 已安全儲存連線設定於本機內存。');
  showToast('✅ 已儲存連線設定');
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
  const check = validateApiSettings(state.settings.apiUrl, state.settings.apiSecret);
  if (!check.ok) {
    showCfgAlert('err', '❌ 請先完成配對設定：' + check.errors.join('；'));
    return;
  }

  const btn = $('btnSyncMaster');
  btn.disabled = true;
  btn.textContent = '🔄 驗證簽章並下載主檔中…';

  try {
    const res = await postSigned('sync_master', {});
    if (!res.ok) {
      showCfgAlert('err', '❌ 同步失敗：' + (res.error || '未知錯誤'));
      return;
    }
    state.master = {
      sites: res.sites || [],
      items: res.items || [],
      syncedAt: Date.now()
    };
    await LocalDB.setKV('master', state.master);
    renderMasterSelectors();
    renderDiagnostics();
    const okMsg = `✅ 同步成功！已快取 ${state.master.sites.length} 個工區、${state.master.items.length} 筆成本資料（現在可離線使用）`;
    showCfgAlert('ok', okMsg);
    showToast(okMsg);
  } catch (err) {
    showCfgAlert('err', '❌ 連線失敗：' + (err.message || String(err)));
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 同步最新「成本資料庫」與工區清單';
  }
}

/**
 * 使用 text/plain;charset=utf-8 發送簽章 POST（避開 Apps Script CORS preflight）
 */
async function postSigned(action, dataObj) {
  const signedBody = await buildSignedRequest(action, dataObj, state.settings.apiSecret);
  let resp;
  try {
    resp = await fetch(state.settings.apiUrl, {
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
  const swSupport = 'serviceWorker' in navigator ? '✅ 支援離線快取' : '⚠️ 不支援';
  const cryptoSupport = (window.crypto && window.crypto.subtle) ? '✅ 支援 HTTPS HMAC-SHA256' : '❌ 須使用 HTTPS 開啟';
  const syncedText = state.master.syncedAt
    ? new Date(state.master.syncedAt).toLocaleString('zh-TW')
    : '尚未同步';
  const sitesText = (state.master.sites || []).map((s) => s.siteName).join('、') || '無';

  $('diagInfo').innerHTML = `
    <div>• App 程式版本：<strong>v1.3.1（iOS 獨立 App 優化版）</strong></div>
    <div>• 離線運作引擎（Service Worker）：<strong>${swSupport}</strong></div>
    <div>• 傳輸加密簽章（WebCrypto）：<strong>${cryptoSupport}</strong></div>
    <div>• 本機已快取工區：<strong>${escapeHtml(sitesText)}</strong></div>
    <div>• 本機已快取成本資料：<strong>${(state.master.items || []).length} 筆</strong></div>
    <div>• 最後同步主檔時間：<strong>${escapeHtml(syncedText)}</strong></div>
    <div>• 本機待上傳佇列：<strong>${state.outbox.length} 筆</strong></div>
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
