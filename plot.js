// Skupni pripomočki za grafe na <canvas> v slogu Magnetnega toka (oznake osi levo, mreža, enota pod osjo)
// in za izpis številk. Uporabljata jih način s kamero (app.js) in način s pospeškometrom (acc.js).
import { getLang } from './i18n.js';

const loc = () => (getLang() === 'sl' ? 'sl-SI' : 'en-GB');
/** število z največ d decimalkami (6 ali 6,25) */
export const nf = (v, d = 2) => v.toLocaleString(loc(), { maximumFractionDigits: d });
/** fiksno število decimalk (meritve: 6,00 Hz, ne 6 Hz) */
export const nfx = (v, d) => v.toLocaleString(loc(), { minimumFractionDigits: d, maximumFractionDigits: d });

/** število s ~3 mestnimi števkami (3,15 · 0,056 · 24,6 · 1476) */
export function fx(v) {
  if (!Number.isFinite(v)) return '–';
  const d = Math.min(3, Math.max(0, 2 - Math.floor(Math.log10(Math.abs(v) || 1))));
  return nfx(v, d);
}
/** datum in ura po jeziku (12. 12. 2026 14:05 · 2026-12-12 14:05) */
export function fmtDate(ts) {
  const d = new Date(ts), p = v => String(v).padStart(2, '0');
  return getLang() === 'sl'
    ? `${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`
    : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** spremenljivke opozoril za izpis: števila po jeziku, »max« (vrzel v s) v ms */
export function fmtVars(v) {
  if (!v) return v;
  const o = {};
  for (const k in v) o[k] = typeof v[k] === 'number' ? (k === 'max' ? nf(v[k] * 1000, 0) : fx(v[k])) : v[k];
  return o;
}
/** besedilo za vstavljanje v HTML */
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const FONT = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
export const FONT_B = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

/** barve grafov iz CSS spremenljivk trenutne teme (osveži ob menjavi teme) */
export const PC = {};
export function readPlotColors() {
  const cs = getComputedStyle(document.documentElement), v = n => cs.getPropertyValue(n).trim();
  Object.assign(PC, {
    grid: v('--grid'), muted: v('--muted'), faded: v('--faded'), accent: v('--accent-text'), text: v('--text'),
    band: v('--plot-band'), bandLine: v('--plot-band-line'), sel: v('--plot-sel'),
    x: v('--ax-x'), y: v('--ax-y'), z: v('--ax-z'), panel: v('--panel'),
  });
}

/** velikost platna po CSS (ostro na zaslonih z visoko gostoto); vrne [ctx, širina, višina] v CSS pikslih */
export function fitCanvas(c) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return [g, c.clientWidth, c.clientHeight];
}

export function niceStep(range, target) {
  const raw = range / target, p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map(k => k * p).find(s => s >= raw) || raw;
}

/** zaokroži navzgor na »lepo« vrednost (kot niceMax v Magnetnem toku) */
export function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** oznaka na osi brez odvečnih decimalk, s pravim minusom in decimalno vejico v slovenščini */
export function tickLabel(v) {
  const a = Math.abs(v);
  const s = a < 1e-12 ? '0' : a >= 10 ? a.toFixed(0) : String(Number(a.toPrecision(2)));
  return (v < -1e-12 ? '−' : '') + (getLang() === 'sl' ? s.replace('.', ',') : s);
}

/** navpična skala: lin 0..max (3 črte) ali log `decades` dekad pod zaokroženim vrhom */
export function scaleOf(max, mode, decades) {
  if (mode !== 'log') {
    const m = niceMax(max * 1.05);
    return { f: v => Math.max(0, Math.min(1, v / m)), ticks: [0, m / 2, m] };
  }
  const top = 10 ** Math.ceil(Math.log10(Math.max(max, 1e-9))), bot = top / 10 ** decades;
  return {
    f: v => Math.max(0, Math.min(1, (Math.log10(Math.max(v, bot)) - Math.log10(bot)) / decades)),
    ticks: Array.from({ length: decades + 1 }, (_, k) => bot * 10 ** k),
  };
}

export const hLine = (g, x0, x1, y) => { y = Math.round(y) + 0.5; g.beginPath(); g.moveTo(x0, y); g.lineTo(x1, y); g.stroke(); };
export const vLine = (g, x, y0, y1) => { x = Math.round(x) + 0.5; g.beginPath(); g.moveTo(x, y0); g.lineTo(x, y1); g.stroke(); };
export function label(g, s, x, y, align, color = PC.muted) { g.fillStyle = color; g.textAlign = align; g.fillText(s, x, y); }
export function waitText(g, w, y, msg) { label(g, msg, w / 2, y, 'center'); }

/**
 * Uskladitev ure senzorja z uro zaslona (performance.now() v s). Vzorci pridejo v paketih (aplikacija: vsakih 50 ms),
 * zato graf, ki se premika le ob paketu, poskakuje. off = najmanjša zakasnitev (najnovejši vzorec v paketu);
 * čas na zaslonu = t + off, desni rob grafa = zdaj − SYNC_LAG – graf teče gladko ob vsakem osveževanju.
 */
export const SYNC_LAG = 0.1;
export function clockSync() {
  let off = null;
  return {
    seen(tt) {
      const d = performance.now() / 1000 - tt;
      if (off === null || d < off || d - off > 2) off = d;       // nova ura ali zastoj: začne znova
      else off += (d - off) * 0.002;                            // počasi sledi lezenju ure
    },
    get off() { return off; },
    reset() { off = null; },
  };
}

/**
 * Dolg niz vzorcev kot črta: pri več vzorcih kot pikslov nariše za vsak stolpec min–max (ovojnica),
 * sicer navadno lomljenko. X(i) in Y(v) pretvorita indeks in vrednost v piksle.
 */
export function drawSeries(g, data, i0, i1, X, Y) {
  const n = i1 - i0;
  if (n < 2) return;
  const px = Math.abs(X(i1 - 1) - X(i0));
  g.beginPath();
  if (n <= px * 2) {
    for (let i = i0; i < i1; i++) g.lineTo(X(i), Y(data[i]));
  } else {
    const per = n / Math.max(1, px);
    for (let c = 0; c < px; c++) {
      const a = i0 + Math.floor(c * per), b = Math.min(i1, i0 + Math.floor((c + 1) * per));
      let lo = Infinity, hi = -Infinity;
      for (let i = a; i < b; i++) { const v = data[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      if (lo > hi) continue;
      const x = X(a);
      g.lineTo(x, Y(hi));
      g.lineTo(x, Y(lo));
    }
  }
  g.stroke();
}

// ---------------------------------------------------------------- slap (spektrogram)
const hexRgb = h => {
  let s = String(h || '').trim().replace('#', '');
  if (s.length === 3) s = s.replace(/./g, c => c + c);
  const n = parseInt(s, 16);
  return s.length === 6 && Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : null;
};

/**
 * barvna lestvica slapa (256 barv RGB): en odtenek – modra, svetlost monotona. Tiho se zlije z ozadjem bg,
 * glasno je na temni podlagi svetlo, na svetli temno.
 */
export function wfLut(bg) {
  const b = hexRgb(bg) || [21, 24, 29], dark = 0.2126 * b[0] + 0.7152 * b[1] + 0.0722 * b[2] < 128;
  const st = [b, ...(dark ? ['#0e3d7e', '#1b64be', '#338ced', '#84b9f3', '#e6f1fe'] : ['#cce3fd', '#6aabf1', '#2370cd', '#0f4a96', '#0a2a5c']).map(hexRgb)];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const u = (i / 255) * (st.length - 1), k = Math.min(st.length - 2, Math.floor(u)), f = u - k;
    for (let j = 0; j < 3; j++) lut[i * 3 + j] = st[k][j] + (st[k + 1][j] - st[k][j]) * f;
  }
  return lut;
}

let wfCnv = null, barCnv = null;
/**
 * slap: frekvenca vodoravno (log, poravnano z grafom FFT: levo 38, desno 8 px), čas navpično – najnovejše zgoraj,
 * barva = nivo med bot in top (dB). Spodaj oznake frekvenc in barvna lestvica. Več vrstic na piksel: največja.
 * o: { rows: i => vrstica dB (NaN = ni podatka; 0 = najstarejša), n, nc, rate (vrstic/s), span (višina v s),
 *      live (čas kot −s do zdaj, sicer od začetka meritve), add, off (prištevek po stolpcih), top, bot, unit,
 *      fmin, fmax, infra, ticks, col: { lut, grid, text, band }, empty }
 */
export function paintWf(g, w, h, o) {
  const L = 38, R = 8, T = 6, B = 34, W = w - L - R, H = h - T - B, nc = o.nc, lut = o.col.lut;
  const X = f => L + (Math.log10(f / o.fmin) / Math.log10(o.fmax / o.fmin)) * W;
  const cap = Math.max(1, Math.round(o.span * o.rate)), m = Math.min(o.n, cap);
  if (m > 0) {
    const k = Math.max(1, Math.ceil(m / Math.max(1, 2 * H))), mo = Math.ceil(m / k);
    if (!wfCnv) wfCnv = document.createElement('canvas');
    if (wfCnv.width !== nc || wfCnv.height !== mo) { wfCnv.width = nc; wfCnv.height = mo; }
    const cg = wfCnv.getContext('2d'), img = cg.createImageData(nc, mo), d = img.data, acc = new Float32Array(nc);
    const sc = 255 / (o.top - o.bot), add = o.add || 0, off = o.off;
    for (let r = 0; r < mo; r++) {                         // r = 0: najnovejše (zgoraj)
      acc.fill(-Infinity);
      const i1 = o.n - 1 - r * k, i0 = Math.max(o.n - m, i1 - k + 1);
      for (let i = i1; i >= i0; i--) { const row = o.rows(i); for (let c = 0; c < nc; c++) if (row[c] > acc[c]) acc[c] = row[c]; }
      for (let c = 0; c < nc; c++) {
        const j = (r * nc + c) * 4, v = acc[c];
        if (v === -Infinity) { d[j + 3] = 0; continue; }
        const q = Math.max(0, Math.min(255, Math.round((v + add + (off ? off[c] : 0) - o.bot) * sc))) * 3;
        d[j] = lut[q]; d[j + 1] = lut[q + 1]; d[j + 2] = lut[q + 2]; d[j + 3] = 255;
      }
    }
    cg.putImageData(img, 0, 0);
    g.save();
    g.imageSmoothingEnabled = true;
    g.drawImage(wfCnv, 0, 0, nc, mo, L, T, W, (H * m) / cap);
    g.restore();
  }
  // mreža frekvenc (poravnana s FFT), meja infrazvoka črtkano
  g.lineWidth = 1;
  const yb = T + H + 13;
  for (const f of o.ticks) {
    if (f < o.fmin || f > o.fmax) continue;
    const x = X(f);
    g.strokeStyle = o.col.grid;
    if (f !== o.infra) { g.globalAlpha = 0.3; vLine(g, x, T, T + H); g.globalAlpha = 1; }
    vLine(g, x, T + H, T + H + 3);
    label(g, f >= 1000 ? `${f / 1000}k` : String(f), x, yb, f === o.fmin ? 'left' : 'center', o.col.text);
  }
  label(g, '[Hz]', L - 4, yb, 'right', o.col.text);
  if (o.infra) { g.strokeStyle = o.col.band; g.setLineDash([3, 3]); vLine(g, X(o.infra), T, T + H); g.setLineDash([]); }
  g.strokeStyle = o.col.grid;
  g.strokeRect(L + 0.5, T + 0.5, W - 1, H - 1);
  // čas: živo 0 zgoraj (zdaj), meritev 0 spodaj (začetek)
  const st = niceStep(o.span, 3);
  for (let s = 0; s <= o.span + 1e-9; s += st) {
    const y = o.live ? T + (s / o.span) * H : T + H - (s / o.span) * H, last = s + st > o.span + 1e-9;
    g.strokeStyle = o.col.grid;
    hLine(g, L - 3, L, y);
    label(g, tickLabel(o.live ? -s : s) + (last ? ' s' : ''), L - 5, Math.max(T + 8, Math.min(T + H, y + 4)), 'right', o.col.text);
  }
  if (!m) label(g, o.empty || '', L + W / 2, T + H / 2 + 4, 'center', o.col.text);
  // barvna lestvica
  const bw = Math.max(20, W - 52), by = h - 11;
  if (!barCnv) { barCnv = document.createElement('canvas'); barCnv.width = 256; barCnv.height = 1; }
  const bc = barCnv.getContext('2d'), bi = bc.createImageData(256, 1);
  for (let i = 0; i < 256; i++) { bi.data[i * 4] = lut[i * 3]; bi.data[i * 4 + 1] = lut[i * 3 + 1]; bi.data[i * 4 + 2] = lut[i * 3 + 2]; bi.data[i * 4 + 3] = 255; }
  bc.putImageData(bi, 0, 0);
  g.save();
  g.imageSmoothingEnabled = true;
  g.drawImage(barCnv, L, by, bw, 7);
  g.restore();
  g.strokeStyle = o.col.grid;
  g.strokeRect(L + 0.5, by + 0.5, bw - 1, 6);
  label(g, tickLabel(o.bot), L - 5, h - 4, 'right', o.col.text);
  label(g, `${tickLabel(o.top)} ${o.unit || 'dB'}`, L + bw + 4, h - 4, 'left', o.col.text);
}
