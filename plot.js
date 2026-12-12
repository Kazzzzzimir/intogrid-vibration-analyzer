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
    x: v('--ax-x'), y: v('--ax-y'), z: v('--ax-z'),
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
