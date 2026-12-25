/**
 * IndexedDB 本機內存資料庫封裝
 * 資料完整保留於手機本機，關閉瀏覽器、重開機或山區斷網均不會遺失。
 */
const DB_NAME = 'ConstructionFieldAppDB';
const DB_VERSION = 1;

export const LocalDB = (() => {
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'uuid' });
        }
        if (!db.objectStoreNames.contains('history')) {
          db.createObjectStore('history', { keyPath: 'uuid' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function withStore(storeName, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const result = fn(store);
      tx.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 交易中止'));
    });
  }

  return {
    async getKV(key, fallback = null) {
      const row = await withStore('kv', 'readonly', (s) => s.get(key));
      return row ? row.value : fallback;
    },
    async setKV(key, value) {
      await withStore('kv', 'readwrite', (s) => s.put({ key, value }));
    },
    async getAllOutbox() {
      const rows = await withStore('outbox', 'readonly', (s) => s.getAll());
      return (rows || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },
    async putOutbox(record) {
      await withStore('outbox', 'readwrite', (s) => s.put(record));
    },
    async deleteOutbox(uuid) {
      await withStore('outbox', 'readwrite', (s) => s.delete(uuid));
    },
    async deleteOutboxByProject(projectId) {
      const rows = await this.getAllOutbox();
      const targets = rows.filter((r) => r.projectId === projectId);
      if (!targets.length) return;
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('outbox', 'readwrite');
        const store = tx.objectStore('outbox');
        for (const r of targets) store.delete(r.uuid);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async getAllHistory() {
      const rows = await withStore('history', 'readonly', (s) => s.getAll());
      return (rows || []).sort((a, b) => (b.syncedAt || 0) - (a.syncedAt || 0));
    },
    async deleteHistoryByProject(projectId) {
      const rows = await this.getAllHistory();
      const targets = rows.filter((r) => r.projectId === projectId);
      if (!targets.length) return;
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('history', 'readwrite');
        const store = tx.objectStore('history');
        for (const r of targets) store.delete(r.uuid);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async moveOutboxToHistory(record, syncMeta) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['outbox', 'history'], 'readwrite');
        tx.objectStore('outbox').delete(record.uuid);
        tx.objectStore('history').put({
          ...record,
          syncedAt: Date.now(),
          syncMeta
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async clearHistory() {
      await withStore('history', 'readwrite', (s) => s.clear());
    }
  };
})();
