// PDF poročilo in CSV za meritve vibracij (po zgledu Magnetnega toka).
// Poročilo je samostojen HTML z vgrajenimi SVG grafi in logotipom: v Expo aplikaciji ga expo-print pretvori
// v PDF, v brskalniku se natisne (»Shrani kot PDF«). Besedila so v jeziku aplikacije.
import { AXES, dinLimit, dinLine, isoClass } from './vib.js';
import { getLang, t } from './i18n.js';
import { esc, fmtDate, fmtVars, fx, nf, niceMax, niceStep, tickLabel } from './plot.js';
import { intogridLogoSvg } from './logo.js';

const COL = { x: '#e0362e', y: '#1f9d48', z: '#1f6feb' };     // osi kot v aplikaciji (svetla tema)
const ZONE_COL = { A: '#1f9d48', B: '#8cbf26', C: '#e58a00', D: '#c8322b' };
const ZONE_TXT = { A: '#17803d', B: '#55800f', C: '#a85800', D: '#b3261e' };   // temnejše za besedilo na belem
const ORD_COL = '#a86f00', BAND_COL = '#1f6feb', LIM_COL = '#e0362e';

// Oznake v legendah kot majhni SVG: tiskanje v PDF ozadij (CSS background) praviloma ne izriše.
export const swLine = (c, dash = '') => `<svg class="sw" width="16" height="8" viewBox="0 0 16 8"><line x1="1" y1="4" x2="15" y2="4" stroke="${c}" stroke-width="${dash ? 1.5 : 3}" stroke-linecap="${dash ? 'butt' : 'round'}"${dash ? ` stroke-dasharray="${dash}"` : ''}/></svg>`;
export const swDot = c => `<svg class="sw" width="9" height="9" viewBox="0 0 9 9"><circle cx="4.5" cy="4.5" r="4" fill="${c}"/></svg>`;
export const swBox = c => `<svg class="sw" width="14" height="10" viewBox="0 0 14 10"><rect x="0.5" y="0.5" width="13" height="9" fill="${c}" fill-opacity="0.12" stroke="${c}" stroke-opacity="0.6"/></svg>`;
const axisLegend = () => AXES.map(k => `<span>${swLine(COL[k])}<b style="color:${COL[k]}">${k.toUpperCase()}</b></span>`).join('');

export function fileStamp(d) {
  const p = v => String(v).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export const svgOpen = (W, H) => `<svg width="100%" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" font-size="10" font-family="Helvetica, Arial">`;
export const txt = (x, y, s, anchor = 'end', fill = '#555', extra = '') => `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" fill="${fill}"${extra}>${s}</text>`;
export const line = (x1, y1, x2, y2, stroke, extra = '') => `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${stroke}"${extra}/>`;

/** hitrost (mm/s) vseh treh osi v času; dolgi nizi kot ovojnica min–max po stolpcih */
function timeSvg(r) {
  const W = 500, H = 150, L = 44, R = 8, T = 8, B = 22, PW = W - L - R, PH = H - T - B;
  const i0 = r.m, i1 = r.n - r.m, dur = (i1 - 1 - i0) / r.fs;
  let mx = 1e-9;
  for (const ax of r.axes) for (let i = i0; i < i1; i++) mx = Math.max(mx, Math.abs(ax.v[i]));
  const max = niceMax(mx * 1.05), Y = v => T + (1 - (v + max) / (2 * max)) * PH;
  const cols = 400, per = (i1 - i0) / cols;
  // največja os spodaj, manjše čez njo – sicer jih prekrije (gosto nihanje zapolni pas)
  const peak = ax => { let p = 0; for (let i = i0; i < i1; i++) p = Math.max(p, Math.abs(ax.v[i])); return p; };
  const paths = [...r.axes].sort((a, b) => peak(b) - peak(a)).map(ax => {
    let d = '';
    for (let c = 0; c < cols; c++) {
      const a = i0 + Math.floor(c * per), b = Math.min(i1, i0 + Math.floor((c + 1) * per) + 1);
      let lo = Infinity, hi = -Infinity;
      for (let i = a; i < b; i++) { lo = Math.min(lo, ax.v[i]); hi = Math.max(hi, ax.v[i]); }
      if (lo > hi) continue;
      const x = (L + (c / (cols - 1)) * PW).toFixed(1);
      d += `${d ? 'L' : 'M'}${x},${Y(hi).toFixed(1)}L${x},${Y(lo).toFixed(1)}`;
    }
    return `<path d="${d}" fill="none" stroke="${COL[ax.k]}" stroke-width="0.9"/>`;
  }).join('');
  const step = niceStep(dur, 6);
  let grid = '';
  for (const q of [-1, -0.5, 0, 0.5, 1]) grid += line(L, Y(q * max), W - R, Y(q * max), q ? '#eee' : '#bbb') + txt(L - 4, Y(q * max) + 3.5, tickLabel(q * max));
  for (let s = 0; s <= dur + 1e-9; s += step) {
    const x = L + (s / dur) * PW;
    grid += line(x, T, x, H - B, '#f2f2f2') + txt(x, H - 8, tickLabel(s), s === 0 ? 'start' : 'middle');
  }
  return `${svgOpen(W, H)}${grid}${txt(L - 4, H - 8, '[s]')}${paths}<rect x="${L}" y="${T}" width="${PW}" height="${PH}" fill="none" stroke="#ccc"/></svg>`;
}

/** spekter hitrosti (mm/s RMS) vseh osi; pas analize modro, večkratniki vrtljajev (redovi) črtkano */
function specSvg(r) {
  const W = 500, H = 170, L = 44, R = 8, T = 14, B = 22, PW = W - L - R, PH = H - T - B, base = T + PH;
  const fmax = r.fs / 2, df = r.df, X = f => L + (f / fmax) * PW;
  const k0 = Math.max(1, Math.floor(r.band.lo / df)), k1 = Math.min(r.axes[0].vSpec.length - 1, Math.ceil(r.band.hi / df));
  let mx = 1e-9;
  for (const ax of r.axes) for (let k = k0; k <= k1; k++) mx = Math.max(mx, ax.vSpec[k]);
  const top = niceMax(mx * 1.05), Y = v => base - Math.min(1, v / top) * PH;
  let s = `<rect x="${X(r.band.lo).toFixed(1)}" y="${T}" width="${(X(r.band.hi) - X(r.band.lo)).toFixed(1)}" height="${PH}" fill="#1f6feb" opacity="0.07"/>`;
  for (const q of [0, 0.5, 1]) s += line(L, Y(q * top), W - R, Y(q * top), q ? '#eee' : '#999') + txt(L - 4, Y(q * top) + 3.5, tickLabel(q * top));
  const step = niceStep(fmax, 8);
  for (let f = 0; f <= fmax + 1e-9; f += step) s += txt(X(f), H - 8, tickLabel(f), f === 0 ? 'start' : 'middle');
  s += txt(L - 4, H - 8, '[Hz]');
  if (r.orders) {
    let lastX = -99;
    for (const o of r.orders) {
      const x = X(o.f);
      s += line(x, T, x, base, ORD_COL, ' stroke-dasharray="3 3" opacity="0.6"');
      if (x - lastX > 20) { s += txt(x, T - 3, `${nf(o.o, 1)}×`, 'middle', ORD_COL, ' font-weight="600"'); lastX = x; }
    }
  }
  for (const ax of [...r.axes].reverse()) {
    let d = '';
    for (let k = 1; k < ax.vSpec.length; k++) d += `${k > 1 ? 'L' : 'M'}${X(k * df).toFixed(1)},${Y(ax.vSpec[k]).toFixed(1)}`;
    s += `<path d="${d}" fill="none" stroke="${COL[ax.k]}" stroke-width="1"/>`;
  }
  return `${svgOpen(W, H)}${s}</svg>`;
}

/** DIN 4150-3: meja za izbrano vrsto stavbe (rdeče) in največje hitrosti komponent */
function dinSvg(r) {
  const d = r.din, L0 = dinLine(d.line);
  const W = 500, H = 180, L = 44, R = 10, T = 10, B = 22, PW = W - L - R, PH = H - T - B, base = T + PH;
  const X = f => L + (Math.log10(Math.min(100, Math.max(1, f))) / 2) * PW;
  const lim = f => dinLimit(d.line, f, d.place);
  const lineMax = d.place === 'found' ? L0.pts[L0.pts.length - 1][1] : lim(1);
  const ymax = niceMax(Math.max(lineMax * 1.25, ...d.items.map(it => it.vPeak * 1.15)));
  const Y = v => base - Math.min(1, v / ymax) * PH;
  let s = '';
  const ys = niceStep(ymax, 5);
  for (let v = 0; v <= ymax + 1e-9; v += ys) s += line(L, Y(v), W - R, Y(v), v ? '#eee' : '#999') + txt(L - 4, Y(v) + 3.5, tickLabel(v));
  for (const f of [1, 2, 5, 10, 20, 50, 100]) s += line(X(f), T, X(f), base, '#f0f0f0') + txt(X(f), H - 8, String(f), f === 1 ? 'start' : f === 100 ? 'end' : 'middle');
  s += txt(L - 4, H - 8, '[Hz]');
  const pts = [];
  for (let i = 0; i <= 80; i++) { const f = 10 ** (i / 40); pts.push(`${X(f).toFixed(1)},${Y(lim(f)).toFixed(1)}`); }
  s += `<path d="M${pts.join('L')}L${W - R},${T}L${L},${T}Z" fill="#e0362e" opacity="0.08"/>`;
  s += `<path d="M${pts.join('L')}" fill="none" stroke="#e0362e" stroke-width="2"/>`;
  let lastY = -Infinity;                                     // oznake osi se ne prekrivajo
  for (const it of [...d.items].sort((a, b) => b.vPeak - a.vPeak)) {
    const x = X(it.f), y = Y(it.vPeak);
    lastY = Math.max(y + 3.5, lastY + 11);
    s += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="${COL[it.k]}"/>` + txt(x + 7, lastY, it.k.toUpperCase(), 'start', COL[it.k], ' font-weight="600"');
  }
  return `${svgOpen(W, H)}${s}<rect x="${L}" y="${T}" width="${PW}" height="${PH}" fill="none" stroke="#ccc"/></svg>`;
}

/** cone ISO A–D kot barvni trak z oznako izmerjene vrednosti */
function isoSvg(iso) {
  const W = 500, H = 44, L = 10, R = 10, PW = W - L - R, [b1, b2, b3] = iso.b, top = b3 * 1.5;
  const X = v => L + Math.min(1, v / top) * PW;
  const seg = [[0, b1, 'A'], [b1, b2, 'B'], [b2, b3, 'C'], [b3, top, 'D']];
  let s = seg.map(([a, b, z]) => `<rect x="${X(a).toFixed(1)}" y="8" width="${(X(b) - X(a)).toFixed(1)}" height="14" fill="${ZONE_COL[z]}" opacity="0.85"/>` +
    txt((X(a) + X(b)) / 2, 18.5, z, 'middle', '#fff', ' font-weight="700"')).join('');
  for (const b of [b1, b2, b3]) s += txt(X(b), 36, nf(b, 2), 'middle');
  const x = X(iso.v);
  s += `<path d="M${x.toFixed(1)},6 l-5,-6 h10 z" fill="#222"/>${line(x, 6, x, 24, '#222', ' stroke-width="2"')}`;
  return `${svgOpen(W, H)}${s}${txt(W - R, 36, 'mm/s')}</svg>`;
}

const srcText = m => t(m.demo ? 'rpSrc_demo' : m.src === 'native' ? 'rpSrc_native' : 'rpSrc_motion');

function profileText(r) {
  const c = r.cfg;
  if (c.profile === 'machine') return `${t('prof_machine')} · ISO 20816 · ${t('iso_' + isoClass(c.iso).id)}`;
  if (c.profile === 'building') return `${t('prof_building')} · DIN 4150-3 · ${t('din_' + c.din)} · ${t('place_' + c.place)}`;
  return t('prof_general');
}

function verdictText(r) {
  if (r.iso) return { cls: r.iso.zone, s: `${t('zone')} ${r.iso.zone} – ${t('zone' + r.iso.zone)}` };
  if (r.din) return { cls: r.din.ok ? 'A' : 'D', s: t(r.din.ok ? 'dinOk' : 'dinOver', { p: nf(r.din.ratio * 100, 0) }) };
  return null;
}

function mainRows(r) {
  const m = r.main, row = (k, v) => `<tr><td>${esc(k)}</td><td class="v">${v}</td></tr>`, A = k => k.toUpperCase();
  const rows = [];
  if (r.din) {
    const w = r.din.items.find(it => it.k === r.din.axis);
    rows.push(row(t('mVpk'), `${fx(w.vPeak)} mm/s (${A(w.k)})`), row(t('mAtF'), `${fx(w.f)} Hz`),
      row(t('mLimit'), `${fx(w.limit)} mm/s`), row(t('mRatio'), `${nf(r.din.ratio * 100, 0)} %`));
  }
  rows.push(row(t('mVrms'), `${fx(m.vRms)} mm/s (${A(m.vAxis)})`), row(t('rpVsum'), `${fx(m.vSum)} mm/s`));
  if (!r.din) rows.push(row(t('mVpk'), `${fx(m.vPeak)} mm/s (${A(m.vPeakAxis)})`));
  rows.push(row(t('mArms'), `${fx(m.aRms)} m/s²`), row(t('mApk'), `${fx(m.aPeak)} m/s²`), row(t('mCrest'), fx(m.crest)),
    row(t('mDpp'), `${fx(m.dPP)} µm`), row(t('mFdom'), `${fx(m.fDom)} Hz`));
  if (r.iso && r.f1) rows.push(row(t('mRpm'), `${nf(r.f1 * 60, 0)} min⁻¹ (${r.rpmAuto ? t('auto') : t('entered')})`));
  return rows.join('');
}

function axisTable(r) {
  const din = r.din ? Object.fromEntries(r.din.items.map(it => [it.k, it])) : null;
  const head = `<tr><th>${t('thAxis')}</th><th>a RMS<br>m/s²</th><th>a ${t('thPk')}<br>m/s²</th><th>v RMS<br>mm/s</th><th>v ${t('thPk')}<br>mm/s</th><th>d ${t('thPP')}<br>µm</th><th>f<br>Hz</th>${din ? `<th>${t('thLimit')}<br>mm/s</th><th>%<br>&nbsp;</th>` : ''}</tr>`;
  const rows = r.axes.map(ax => {
    const d = din?.[ax.k];
    return `<tr><td>${swDot(COL[ax.k])}<b style="color:${COL[ax.k]}">${ax.k.toUpperCase()}</b></td><td>${fx(ax.aRms)}</td><td>${fx(ax.aPeak)}</td><td>${fx(ax.vRms)}</td><td>${fx(ax.vPeak)}</td><td>${fx(ax.dPP)}</td><td>${fx(ax.fDom)}</td>${
      din ? (d ? `<td>${fx(d.limit)}</td><td${d.ratio >= 1 ? ' class="bad"' : ''}>${nf(d.ratio * 100, 0)}</td>` : '<td>–</td><td>–</td>') : ''}</tr>`;
  }).join('');
  return `<table class="grid">${head}${rows}</table>`;
}

function ordersTable(r) {
  if (!r.orders?.length) return '';
  const rows = r.orders.map(o => `<tr><td>${nf(o.o, 1)}×</td><td>${fx(o.f)}</td>${o.amps.map(a => `<td>${fx(a)}</td>`).join('')}</tr>`).join('');
  return `<h3>${t('ordersH')}</h3><table class="grid small"><tr><th>${t('thOrder')}</th><th>f (Hz)</th><th>X</th><th>Y</th><th>Z</th></tr>${rows}</table>`;
}

/**
 * items: [{ meta, res }] (res = analyze(...)), urejeno po času. opts.version: različica aplikacije.
 */
export function buildReportHtml(items, opts = {}) {

  const summary = items.length > 1 ? `<h2>${t('rpSummary')}</h2>
<table class="grid"><tr><th>${t('rpMeas')}</th><th>${t('rpTime')}</th><th>${t('rpProfile')}</th><th>v RMS<br>mm/s</th><th>v ${t('thPk')}<br>mm/s</th><th>f<br>Hz</th><th>${t('rpVerdict')}</th></tr>
${items.map(({ meta, res: r }) => `<tr><td>${esc(meta.name)}${meta.demo ? ' · DEMO' : ''}</td><td>${fmtDate(meta.ts)}</td><td>${t('prof_' + meta.cfg.profile)}</td>${
    r.ok ? `<td>${fx(r.main.vRms)}</td><td>${fx(r.main.vPeak)}</td><td>${fx(r.main.fDom)}</td><td>${r.iso ? `${t('zone')} ${r.iso.zone}` : r.din ? `${nf(r.din.ratio * 100, 0)} % ${t('ofLimit')}` : '–'}</td>`
      : `<td colspan="4">${esc(t(r.error, fmtVars(r.vars)))}</td>`}</tr>`).join('')}</table>` : '';

  const pages = items.map(({ meta, res: r }, idx) => {
    const head = `<div class="${idx || items.length > 1 ? 'page' : ''}">
<h2>${t('rpMeas')}: ${esc(meta.name)}</h2>
<div class="meta">${t('rpTime')}: ${fmtDate(meta.ts)} · ${t('rpSource')}: ${srcText(meta)} · ${t('rpRate')}: ${nf(meta.fs, 1)} Hz · ${t('rpDur')}: ${nf(meta.dur, 1)} s</div>
${meta.demo ? `<div class="demo">${t('wDemo')}</div>` : ''}`;
    if (!r.ok) return `${head}<p class="warn">${esc(t(r.error, fmtVars(r.vars)))}</p></div>`;
    const v = verdictText(r);
    const warns = r.warnings.map(w => `<li>${esc(t(w.code, fmtVars(w.vars)))}</li>`).join('');
    return `${head}
<div class="meta">${t('rpProfile')}: ${esc(profileText(r))} · ${t('rpBand')}: ${nf(r.band.lo, 1)}–${nf(r.band.hi, 1)} Hz</div>
${v ? `<div class="verdict z${v.cls}">${esc(v.s)}</div>` : ''}
<div class="cols">
  <div><h3>${t('rpResults')}</h3><table class="kv">${mainRows(r)}</table></div>
  <div>${r.iso ? `<h3>${t('rpZones')}</h3>${isoSvg(r.iso)}` : ''}${r.din ? `<h3>DIN 4150-3</h3>${dinSvg(r)}
<div class="legend"><span>${swLine(LIM_COL)}${t('rpLimitLeg', { n: r.din.line })}</span>${AXES.filter(k => r.din.items.some(it => it.k === k)).map(k => `<span>${swDot(COL[k])}<b style="color:${COL[k]}">${k.toUpperCase()}</b></span>`).join('')}<span>${t('rpDinPts')}</span></div>` : ''}${ordersTable(r)}</div>
</div>
<h3>${t('rpAxes')}</h3>${axisTable(r)}
<p class="note">${t('rpAxesNote')}</p>
<h3>${t('rpTimeV')}</h3>${timeSvg(r)}
<div class="legend">${axisLegend()}<span class="u">mm/s</span></div>
<h3>${t('rpSpecV')}</h3>${specSvg(r)}
<div class="legend">${axisLegend()}<span>${swBox(BAND_COL)}${t('rpBand')} ${nf(r.band.lo, 1)}–${nf(r.band.hi, 1)} Hz</span>${
  r.orders ? `<span>${swLine(ORD_COL, '3 2')}${t('rpOrdersLeg')} (1× = ${fx(r.f1)} Hz, ${nf(r.f1 * 60, 0)} min⁻¹)</span>` : ''}</div>
<h3>${t('warnH')}</h3>${warns ? `<ul class="warn">${warns}</ul>` : `<p>${t('noWarn')}</p>`}
</div>`;
  });

  return reportDoc({ title: t('rpTitle'), version: opts.version, body: `${summary}\n${pages.join('\n')}`, disclaimer: t('rpDisclaimer') });
}

/** samostojen HTML poročila: glava z logotipom, naslov, čas izdelave, vsebina in opomba na dnu (vibracije in zvok) */
export function reportDoc({ title, version, body, disclaimer, extraCss = '' }) {
  const now = Date.now();
  const brand = `<div class="brand">${intogridLogoSvg(18)}<div class="app"><b>${esc(t('title'))}</b><br>v${esc(version || '')}</div></div>`;
  return `<!DOCTYPE html><html lang="${getLang()}"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page{margin:12mm 11mm}
*{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:-apple-system,Helvetica,Arial,sans-serif;color:#222;font-size:10.5px;margin:0}
@media screen{body{max-width:186mm;margin:0 auto;padding:8mm 6mm}}
h1{font-size:18px;margin:0 0 2px}
h2{font-size:14px;margin:14px 0 4px;border-bottom:1px solid #ccc;padding-bottom:2px}
h3{font-size:11.5px;margin:10px 0 3px}
.meta{color:#555;margin-bottom:3px}
.demo{background:#fff1e6;color:#c43e00;border:1.5px solid #e65100;font-weight:700;padding:5px 8px;border-radius:4px;margin:6px 0}
.verdict{font-weight:700;font-size:12px;padding:6px 9px;border-radius:4px;margin:6px 0;border:1.5px solid}
${Object.keys(ZONE_COL).map(z => `.verdict.z${z}{color:${ZONE_TXT[z]};border-color:${ZONE_COL[z]};background:${ZONE_COL[z]}1f}`).join('')}
.page{page-break-before:always}
.cols{display:flex;gap:18px}.cols>div{flex:1;min-width:0}
table{border-collapse:collapse;width:100%}
.kv td{padding:1.5px 0;border-bottom:1px solid #f0f0f0}.kv td.v{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.grid th,.grid td{border:1px solid #ddd;padding:2px 4px;text-align:right;font-variant-numeric:tabular-nums}
.grid th:first-child,.grid td:first-child{text-align:left}
.grid th{background:#f3f3f3;font-weight:600}
.grid td.bad{color:#c8322b;font-weight:700}
.small{font-size:9px}
.warn{color:#b71c1c}
ul{margin:2px 0;padding-left:16px}
.note{color:#666;font-size:9.5px;margin:3px 0}
.foot{margin-top:16px;color:#777;font-size:9px;border-top:1px solid #ddd;padding-top:4px}
svg{display:block}
.brand{display:flex;align-items:flex-end;justify-content:space-between;border-bottom:2px solid #cc3333;padding-bottom:6px;margin-bottom:12px}
.brand .app{text-align:right;color:#666;font-size:9px;line-height:1.35}
.brand .app b{color:#231f20;font-size:11px}
.legend{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;margin:4px 0 2px;color:#444}
.legend span{display:inline-flex;align-items:center;white-space:nowrap}
.legend .u{color:#777}
svg.sw{display:inline-block;vertical-align:middle;margin-right:5px;flex:0 0 auto}
${extraCss}</style></head><body>
${brand}
<h1>${esc(title)}</h1>
<div class="meta">${t('rpCreated')}: ${fmtDate(now)}</div>
${body}
<div class="foot">${disclaimer}</div>
</body></html>`;
}

/**
 * CSV: povzetek vseh meritev; pri eni meritvi še vrednosti po oseh in vsi vzorci (t, ax, ay, az v m/s² s težnostjo).
 * Slovenščina: ločilo »;« in decimalna vejica (Excel v slovenskih nastavitvah), angleščina: »,« in pika.
 */
export function buildCsv(items) {
  const sl = getLang() === 'sl', sep = sl ? ';' : ',';
  const num = (v, d = 4) => (Number.isFinite(v) ? (sl ? v.toFixed(d).replace('.', ',') : v.toFixed(d)) : '');
  // v narekovaje le polja z ločilom, narekovajem ali novo vrstico (decimalna vejica ob »;« ne)
  const q = s => (String(s).includes(sep) || /["\r\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
  const row = cells => cells.map(q).join(sep);
  const out = [row([t('rpTitle')]), row([t('rpCreated'), fmtDate(Date.now())]), ''];
  out.push(row([t('rpMeas'), t('rpTime'), t('rpProfile'), `${t('rpRate')} (Hz)`, `${t('rpDur')} (s)`, 'v RMS (mm/s)', `v ${t('thPk')} (mm/s)`,
    'a RMS (m/s²)', `a ${t('thPk')} (m/s²)`, 'f (Hz)', t('rpVerdict')]));
  for (const { meta, res: r } of items) {
    if (!r.ok) { out.push(row([meta.name, fmtDate(meta.ts), t('prof_' + meta.cfg.profile), num(meta.fs, 1), num(meta.dur, 1), t(r.error)])); continue; }
    const v = verdictText(r);
    out.push(row([meta.name + (meta.demo ? ' (DEMO)' : ''), fmtDate(meta.ts), profileText(r), num(r.fs, 2), num(r.dur, 2), num(r.main.vRms), num(r.main.vPeak),
      num(r.main.aRms), num(r.main.aPeak), num(r.main.fDom, 2), v ? v.s : '']));
  }
  if (items.length === 1 && items[0].res.ok && items[0].data) {
    const { res: r, data } = items[0];
    out.push('', row([t('rpAxes')]));
    out.push(row([t('thAxis'), 'a RMS (m/s²)', `a ${t('thPk')} (m/s²)`, 'v RMS (mm/s)', `v ${t('thPk')} (mm/s)`, `d ${t('thPP')} (µm)`, 'f (Hz)']));
    for (const ax of r.axes) out.push(row([ax.k.toUpperCase(), num(ax.aRms), num(ax.aPeak), num(ax.vRms), num(ax.vPeak), num(ax.dPP, 2), num(ax.fDom, 2)]));
    out.push('', row([t('csvData')]));
    out.push(row(['t (s)', 'ax (m/s²)', 'ay (m/s²)', 'az (m/s²)']));
    for (let i = 0; i < data.x.length; i++) out.push(row([num(i / data.fs, 5), num(data.x[i], 5), num(data.y[i], 5), num(data.z[i], 5)]));
  }
  return '﻿' + out.join('\r\n');
}
