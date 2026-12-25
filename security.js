/**
 * 前端資安與防錯模組
 * 1. 防公式注入（Formula Injection）與 XSS / 惡意腳本偵測
 * 2. 傳送前嚴格欄位型別、日期、金額與工區白名單檢查（未通過絕不放行傳送）
 * 3. Web Crypto API HMAC-SHA256 請求簽章（防中間人攔截竄改與重放攻擊）
 */

export function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 偵測疑似 Google Sheets 公式注入或惡意腳本毒碼
 */
export function hasMaliciousPayload(str) {
  if (!str) return false;
  const s = String(str);
  if (/^[=+\-@\t\r\n]/.test(s)) return true;
  if (/<\/?script|javascript:|onerror\s*=|onload\s*=|IMPORTXML\s*\(|IMPORTRANGE\s*\(|IMPORTDATA\s*\(|IMPORTHTML\s*\(|HYPERLINK\s*\(/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * 驗證單筆工地開銷紀錄（回傳 { ok, errors[] }）
 * @param {object} rec
 * @param {string[]} allowedSites 白名單工區名稱陣列
 */
export function validateRecord(rec, allowedSites = []) {
  const errors = [];
  if (!rec || typeof rec !== 'object') {
    return { ok: false, errors: ['紀錄物件損毀'] };
  }

  if (!rec.uuid || !/^[a-zA-Z0-9\-]{8,64}$/.test(String(rec.uuid))) {
    errors.push('缺少有效唯一單號（UUID）');
  }

  const siteName = String(rec.siteName || '').trim();
  if (!siteName) {
    errors.push('請選擇「工區」');
  } else if (allowedSites.length > 0 && !allowedSites.includes(siteName)) {
    errors.push(`工區「${siteName}」不在最新白名單內，請先同步主檔`);
  }

  const date = String(rec.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    errors.push('日期格式必須為 YYYY-MM-DD');
  } else {
    const dt = new Date(date + 'T00:00:00Z');
    if (isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== date) {
      errors.push(`日期「${date}」不是合法日曆日期`);
    }
  }

  const vendor = String(rec.vendor || '').trim();
  const item = String(rec.item || '').trim();
  const unit = String(rec.unit || '').trim();
  const note = String(rec.note || '').trim();

  if (!item) errors.push('請填寫或選擇「工項」');
  if (!unit) errors.push('請填寫或選擇「單位」');

  const textChecks = [
    { label: '廠商', val: vendor, max: 80 },
    { label: '工項', val: item, max: 100 },
    { label: '單位', val: unit, max: 40 },
    { label: '備註', val: note, max: 250 }
  ];
  for (const tc of textChecks) {
    if (tc.val.length > tc.max) {
      errors.push(`${tc.label}長度超過 ${tc.max} 字上限`);
    }
    if (hasMaliciousPayload(tc.val)) {
      errors.push(`${tc.label}含禁用字元（如開頭 = + - @ 或腳本標籤），已防毒碼攔截`);
    }
  }

  const qty = Number(rec.qty);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1000000) {
    errors.push('數量必須為大於 0 的合法數字');
  }

  const actualPrice = Number(rec.actualPrice);
  if (rec.actualPrice === '' || rec.actualPrice === null || !Number.isFinite(actualPrice) || actualPrice < 0 || actualPrice > 100000000) {
    errors.push('實際單價必須為 0 以上的合法數字');
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 驗證連線設定是否使用強制 HTTPS 與有效密鑰
 */
export function validateApiSettings(apiUrl, apiSecret) {
  const errors = [];
  const url = String(apiUrl || '').trim();
  const secret = String(apiSecret || '').trim();

  if (!url) {
    errors.push('請先至「設定」填入 Google Apps Script Web App 網址');
  } else if (!/^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_\-]+\/exec$/.test(url)) {
    errors.push('API 網址必須為合法 HTTPS 的 Google Apps Script /exec 端點');
  }

  if (!secret || secret.length < 32) {
    errors.push('API 密鑰長度不足（需至少 32 字元）');
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 使用瀏覽器原生 Web Crypto API 產生 HMAC-SHA256 簽章封包
 */
export async function buildSignedRequest(action, dataObj, apiSecret) {
  if (!crypto || !crypto.subtle) {
    throw new Error('此瀏覽器環境未啟用 HTTPS WebCrypto，為保障資安已拒絕傳送。');
  }
  const timestamp = Date.now();
  const nonce = generateUUID();
  const dataJson = JSON.stringify(dataObj || {});
  const canonical = `${action}|${timestamp}|${nonce}|${dataJson}`;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(apiSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', key, enc.encode(canonical));
  const signature = Array.from(new Uint8Array(sigBuffer), (b) => b.toString(16).padStart(2, '0')).join('');

  return {
    action,
    timestamp,
    nonce,
    dataJson,
    signature
  };
}
