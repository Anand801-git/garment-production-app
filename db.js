(() => {
  "use strict";

  const DB_NAME = "GarmentProductionCosting";
  const DB_VERSION = 3;

  const STORE_NAMES = [
    "production",
    "materials",
    "purchases",
    "expenses",
    "costing",
    "approvals",
    "attachments",
    "settings",
    "designs",
    "vendors",
    "jobCards",
    "workOrders"
  ];

  let databasePromise;

  function openDatabase() {
    if (databasePromise) return databasePromise;

    databasePromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("This browser does not support local database storage."));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = event => {
        const db = event.target.result;
        STORE_NAMES.forEach(storeName => {
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: "id" });
          }
        });
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };

      request.onerror = () => {
        databasePromise = null;
        reject(request.error || new Error("Could not open the local database."));
      };

      request.onblocked = () => {
        console.warn("Database upgrade is waiting for another open app tab to close.");
      };
    });

    return databasePromise;
  }

  async function runRequest(storeName, mode, operation) {
    if (!STORE_NAMES.includes(storeName)) {
      throw new Error("Unknown data section: " + storeName);
    }
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
      let request;
      try { request = operation(store); }
      catch (error) { reject(error); return; }
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Database request failed."));
      transaction.onabort = () => reject(transaction.error || new Error("Database transaction was cancelled."));
    });
  }

  function add(storeName, record) {
    if (!record || typeof record !== "object" || !record.id) return Promise.reject(new Error("Each record must have a unique id."));
    return runRequest(storeName, "readwrite", store => store.add(record));
  }
  function save(storeName, record) {
    if (!record || typeof record !== "object" || !record.id) return Promise.reject(new Error("Each record must have a unique id."));
    return runRequest(storeName, "readwrite", store => store.put(record));
  }
  function get(storeName, id) { return runRequest(storeName, "readonly", store => store.get(id)); }
  function getAll(storeName) { return runRequest(storeName, "readonly", store => store.getAll()); }
  function remove(storeName, id) { return runRequest(storeName, "readwrite", store => store.delete(id)); }

  async function requestPersistentStorage() {
    if (!navigator.storage || !navigator.storage.persist) return { supported: false, granted: false };
    return { supported: true, granted: await navigator.storage.persist() };
  }
  async function getStorageEstimate() {
    if (!navigator.storage || !navigator.storage.estimate) return null;
    return navigator.storage.estimate();
  }


  async function exportAll() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAMES, "readonly");
      const backup = { format: "garment-production-backup", version: 1, databaseVersion: DB_VERSION, createdAt: new Date().toISOString(), stores: {} };
      STORE_NAMES.forEach(name => {
        const request = transaction.objectStore(name).getAll();
        request.onsuccess = () => { backup.stores[name] = request.result; };
        request.onerror = () => reject(request.error || new Error("Could not read " + name + " records."));
      });
      transaction.oncomplete = () => resolve(backup);
      transaction.onerror = () => reject(transaction.error || new Error("Could not create backup."));
      transaction.onabort = () => reject(transaction.error || new Error("Backup was cancelled."));
    });
  }

  async function restoreAll(backup) {
    if (!backup || backup.format !== "garment-production-backup" || backup.version !== 1 || !backup.stores || typeof backup.stores !== "object") {
      throw new Error("This file is not a supported Garment Production backup.");
    }
    const supplied = Object.keys(backup.stores).sort();
    const expected = STORE_NAMES.slice().sort();
    if (supplied.length !== expected.length || supplied.some((name, index) => name !== expected[index])) {
      throw new Error("The backup does not contain the exact data sections required by this app version. No data was changed.");
    }
    for (const name of STORE_NAMES) {
      const records = backup.stores[name];
      if (!Array.isArray(records)) throw new Error("The backup section " + name + " is invalid.");
      const ids = new Set();
      for (const record of records) {
        if (!record || typeof record !== "object" || typeof record.id !== "string" && typeof record.id !== "number" || String(record.id).length === 0 || ids.has(String(record.id))) {
          throw new Error("The backup contains a missing or duplicate record ID in " + name + ". No data was changed.");
        }
        ids.add(String(record.id));
      }
    }
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAMES, "readwrite");
      STORE_NAMES.forEach(name => {
        const store = transaction.objectStore(name);
        store.clear();
        backup.stores[name].forEach(record => store.put(record));
      });
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error || new Error("Restore failed. Your existing records were not replaced."));
      transaction.onabort = () => reject(transaction.error || new Error("Restore was cancelled. Your existing records were not replaced."));
    });
  }

  window.GarmentDB = Object.freeze({
    open: openDatabase, add, save, get, getAll, remove, exportAll, restoreAll,
    requestPersistentStorage, getStorageEstimate, stores: STORE_NAMES.slice()
  });

  window.addEventListener("load", () => {
    requestPersistentStorage().then(result => {
      if (result.supported && !result.granted) console.warn("Persistent storage was not granted. Please keep separate backups.");
    }).catch(error => console.warn("Could not request persistent storage:", error));
  });
})();