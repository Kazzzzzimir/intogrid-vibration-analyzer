// Shranjene meritve vibracij v brskalniku (IndexedDB). Opis (ime, čas, nastavitve, povzetek) je v »meta«,
// vzorci (enakomerno vzorčeni x, y, z v m/s²) pa v »data«, da je seznam hiter tudi pri veliko meritvah.
// Če IndexedDB ni na voljo (zasebni način), se meritve hranijo le do zaprtja strani.

const DB_NAME = 'ojacitev-gibanja', DB_VER = 1;
let dbp = null;
const mem = { meta: new Map(), data: new Map(), id: 1 };

function db() {
  if (!dbp) {
    dbp = new Promise(resolve => {
      try {
        const r = indexedDB.open(DB_NAME, DB_VER);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id', autoIncrement: true });
          if (!d.objectStoreNames.contains('data')) d.createObjectStore('data');
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve(null);
        r.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  return dbp;
}

const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error); });

/** meritve ene vrste (brez vzorcev), najnovejša prva: 'acc' (vibracije, privzeto) ali 'snd' (zvok) */
export async function listMeasurements(kind = 'acc') {
  const d = await db();
  const all = d ? await req(d.transaction('meta').objectStore('meta').getAll()) : [...mem.meta.values()];
  return all.filter(m => (m.kind || 'acc') === kind).sort((a, b) => b.ts - a.ts);
}

/** shrani meritev; vrne njen id */
export async function addMeasurement(meta, data) {
  const d = await db();
  if (!d) {
    const id = mem.id++;
    mem.meta.set(id, { ...meta, id });
    mem.data.set(id, data);
    return id;
  }
  const tx = d.transaction(['meta', 'data'], 'readwrite');
  const id = await req(tx.objectStore('meta').add(meta));
  tx.objectStore('data').put(data, id);
  await done(tx);
  return id;
}

/** vzorci meritve { fs, x, y, z } ali null */
export async function getData(id) {
  const d = await db();
  if (!d) return mem.data.get(id) || null;
  return (await req(d.transaction('data').objectStore('data').get(id))) || null;
}

export async function updateMeta(id, patch) {
  const d = await db();
  if (!d) { const m = mem.meta.get(id); if (m) Object.assign(m, patch); return; }
  const tx = d.transaction('meta', 'readwrite'), st = tx.objectStore('meta');
  const m = await req(st.get(id));
  if (m) st.put({ ...m, ...patch });
  await done(tx);
}

export async function deleteMeasurements(ids) {
  const d = await db();
  if (!d) { for (const id of ids) { mem.meta.delete(id); mem.data.delete(id); } return; }
  const tx = d.transaction(['meta', 'data'], 'readwrite');
  for (const id of ids) { tx.objectStore('meta').delete(id); tx.objectStore('data').delete(id); }
  await done(tx);
}

/** true, če se meritve hranijo trajno (IndexedDB deluje) */
export async function persistent() { return !!(await db()); }
