// Keeps the picked firmware files, the log and the backup of a display-hub write on this device (IndexedDB).
const open = () => new Promise((res, rej) => {
  const r = indexedDB.open('docktor', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('fw');
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
// strict: on the disk before we go on, because the erase relies on the stored backup
const run = async (mode, fn) => {
  const db = await open();
  return new Promise((res, rej) => { const tx = db.transaction('fw', mode, { durability: 'strict' }), q = fn(tx.objectStore('fw')); tx.oncomplete = () => { db.close(); res(q.result); }; tx.onerror = () => rej(tx.error); });
};
export const load = async () => (await run('readonly', (s) => s.get('files'))) || {};
export const save = (files) => run('readwrite', (s) => s.put(files, 'files'));
export const get = (key) => run('readonly', (s) => s.get(key));
export const put = (key, value) => run('readwrite', (s) => s.put(value, key));
