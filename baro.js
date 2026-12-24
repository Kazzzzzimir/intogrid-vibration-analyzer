/*
 * Zračni tlak (barometer telefona) za orodje Zvok.
 * Brskalniki barometra nimajo: tlak je na voljo le v aplikaciji (Expo, expo-sensors Barometer), ki vzorce pošilja
 * v window.__baro({ s: [t, p, t, p, …] }) (t v s po uri senzorja, p v hPa) ali { err: 'na' }.
 * iPhone da približno eno vrednost na sekundo, Android do ~10 na sekundo.
 * Iz tlaka oceni tudi višino glede na ničlo (barometrska enačba pri 15 °C).
 */
import { clockSync, nfx } from './plot.js';

const KEEP = 720;                                          // hrani zadnjih 12 min (najdaljše okno grafa je 10 min)
const AVG = 3;                                             // s: povprečje za ničlo in trenutno višino (iPhone ~1 vrednost/s)

/** višinska lestvica (m) = R·T / (M·g) pri 15 °C: pri morski gladini 1 m ≈ 12 Pa; 1 °C odmika spremeni višino za ~0,35 % */
export const H_SCALE = 8434;
/** višina tlaka p nad ničlo ref (oboje hPa) v m */
export const heightOf = (p, ref) => H_SCALE * Math.log(ref / p);
/** višina s predznakom (+1,25 · −0,40 · 0,00) */
export function heightTxt(v) {
  if (!Number.isFinite(v)) return '–';
  const d = Math.abs(v) < 100 ? 2 : 1, r = +v.toFixed(d);
  return (r > 0 ? '+' : r < 0 ? '−' : '') + nfx(Math.abs(r), d);
}

export function createBaro() {
  const t = [], p = [];                                    // t po uri senzorja (s), p v hPa
  const sync = clockSync();                                // ura senzorja → ura zaslona
  let on = false, err = '', since = 0;
  let ref = NaN, refAt = 0;                                // ničla višine (hPa) in kdaj je bila nastavljena (performance.now); ostane tudi ob ponovnem zagonu
  const post = m => window.ReactNativeWebView?.postMessage(JSON.stringify(m));

  /** povprečni tlak zadnjih sec sekund (hPa) */
  function avg(sec) {
    const n = t.length;
    if (!n) return NaN;
    let s = 0, k = 0;
    for (let i = n - 1; i >= 0 && t[n - 1] - t[i] <= sec; i--) { s += p[i]; k++; }
    return s / k;
  }
  function setZero() { ref = avg(AVG); refAt = performance.now(); }

  function onMsg(m) {
    if (m?.err) { err = m.err; on = false; return; }
    const s = m?.s;
    if (!on || !s?.length) return;
    for (let i = 0; i + 1 < s.length; i += 2) {
      const tt = s[i], pp = s[i + 1];
      if (!Number.isFinite(tt) || !(pp > 100 && pp < 1200)) continue;   // hPa: smiselne vrednosti
      if (t.length && tt <= t[t.length - 1]) continue;
      sync.seen(tt);
      t.push(tt);
      p.push(pp);
    }
    if (t.length > 50 && t[t.length - 1] - t[0] > KEEP + 60) {
      let k = 0;
      while (t[t.length - 1] - t[k] > KEEP) k++;
      t.splice(0, k);
      p.splice(0, k);
    }
    if (!(ref > 0) && t.length && t[t.length - 1] - t[0] >= AVG) setZero();   // prva ničla samodejno po ~3 s
  }

  return {
    /** zažene barometer (le v aplikaciji); vrne false, če ga ni */
    start() {
      if (!window.ReactNativeWebView) { err = 'na'; on = false; return false; }
      window.__baro = onMsg;
      t.length = 0;
      p.length = 0;
      sync.reset();
      err = '';
      on = true;
      since = performance.now();
      post({ type: 'baro', on: true });
      return true;
    },
    stop() {
      if (on) post({ type: 'baro', on: false });
      on = false;
    },
    get on() { return on; },
    get err() { return err; },
    /** čas zagona (performance.now) */
    get since() { return since; },
    get n() { return t.length; },
    get last() { return p.length ? p[p.length - 1] : NaN; },
    /** ničla višine (hPa) ali NaN */
    get ref() { return ref; },
    get refAt() { return refAt; },
    /** nastavi ničlo na povprečje zadnjih ~3 s; vrne false, če ni podatkov */
    zero() { if (!t.length) return false; setZero(); return true; },
    /** trenutna višina nad ničlo (m, povprečje zadnjih ~3 s) ali NaN */
    height() { return ref > 0 && t.length ? heightOf(avg(AVG), ref) : NaN; },
    /** odmik ure senzorja od ure zaslona (s) ali null */
    get off() { return sync.off; },
    t, p,
    /** vrednosti na sekundo v zadnjih 10 s */
    rate() {
      const n = t.length;
      if (n < 2) return 0;
      let i = n - 1;
      while (i > 0 && t[n - 1] - t[i - 1] <= 10) i--;
      return i < n - 1 ? (n - 1 - i) / (t[n - 1] - t[i]) : 0;
    },
    /**
     * vzorci med a − pad in b (s na uri zaslona, performance.now() / 1000): { t: s od a (pred začetkom negativno), p: hPa }
     * pad: pri ~1 vrednosti/s zajame še zadnjo vrednost pred začetkom
     */
    range(a, b, pad = 0) {
      const off = sync.off;
      const out = { t: [], p: [] };
      if (off === null) return out;
      for (let i = 0; i < t.length; i++) {
        const ts = t[i] + off;
        if (ts >= a - pad && ts <= b) { out.t.push(Math.round((ts - a) * 1000) / 1000); out.p.push(Math.round(p[i] * 1e4) / 1e4); }
      }
      return out;
    },
  };
}

/**
 * povzetek tlaka med meritvijo: povprečje, najmanjši, največji (hPa), razpon kot višina dh (m)
 * in višina povprečja nad ničlo h (m; NaN pri meritvah brez ničle)
 */
export function baroStats(b) {
  const p = b?.p;
  if (!p?.length) return null;
  let s = 0, lo = Infinity, hi = -Infinity;
  for (const v of p) { s += v; if (v < lo) lo = v; if (v > hi) hi = v; }
  const mean = s / p.length;
  return { mean, min: lo, max: hi, n: p.length, dh: heightOf(lo, hi), h: b.ref > 0 ? heightOf(mean, b.ref) : NaN };
}
