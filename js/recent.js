// Most recently used files, kept in IndexedDB.
// Where the browser supports the File System Access API the entry holds a file handle, so reopening reads the
// current file on disk (and Save writes back to it). Otherwise a copy of the file is stored instead.
'use strict';
(function (F) {
  const DB_NAME = 'fuse';
  const STORE = 'recent';
  const MAX_ENTRIES = 10;
  const MAX_COPY_BYTES = 32 * 1024 * 1024;

  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  async function run(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = t.onabort = () => reject(t.error);
    });
  }

  // Newest first. Returns [] if storage is unavailable (e.g. some private browsing modes).
  async function list() {
    try {
      const all = await run('readonly', s => s.getAll());
      return all.sort((a, b) => b.time - a.time);
    } catch (e) {
      return [];
    }
  }

  async function isSameFile(entry, name, handle) {
    if (entry.handle && handle) {
      try { return await entry.handle.isSameEntry(handle); } catch (e) { return false; }
    }
    return entry.name === name;
  }

  // kind: 'fus' (document) or 'data' (data file, reopened with readerId). Needs a handle or a file to copy.
  // Calls are queued so that adding several files at once cannot interleave the read-modify-write.
  let queue = Promise.resolve();
  function add(info) {
    const p = queue.then(() => addNow(info));
    queue = p.catch(() => {});
    return p;
  }
  async function addNow({ name, kind, readerId = null, handle = null, file = null }) {
    if (!handle && !(file && file.size <= MAX_COPY_BYTES)) return false;
    try {
      const entries = await list();
      const drop = [];
      const keep = [];
      for (const e of entries) {
        if (e.kind === kind && await isSameFile(e, name, handle)) drop.push(e.id); else keep.push(e);
      }
      for (const e of keep.slice(MAX_ENTRIES - 1)) drop.push(e.id);
      const entry = { name, kind, readerId, time: Date.now(), handle: handle || null, blob: handle ? null : file };
      await run('readwrite', s => {
        for (const id of drop) s.delete(id);
        s.add(entry);
      });
      return true;
    } catch (e) {
      console.warn('Could not update the recent files list:', e);
      return false;
    }
  }

  async function remove(id) {
    try { await run('readwrite', s => s.delete(id)); } catch (e) { /* ignore */ }
  }

  async function clear() {
    try { await run('readwrite', s => s.clear()); } catch (e) { /* ignore */ }
  }

  // Must be called from a user gesture: reading a stored handle may need the user's permission again.
  async function getFile(entry) {
    if (entry.handle) {
      const opts = { mode: 'read' };
      if ((await entry.handle.queryPermission(opts)) !== 'granted' &&
          (await entry.handle.requestPermission(opts)) !== 'granted') {
        throw new Error('Permission to read the file was not granted.');
      }
      return entry.handle.getFile();
    }
    if (entry.blob) return entry.blob instanceof File ? entry.blob : new File([entry.blob], entry.name);
    throw new Error('The file is no longer available.');
  }

  F.recent = { list, add, remove, clear, getFile, MAX_ENTRIES };
})(window.Fuse = window.Fuse || {});
