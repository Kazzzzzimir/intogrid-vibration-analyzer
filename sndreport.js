// PDF poročilo in CSV za meritve zvoka (enaka predloga kot poročilo o vibracijah).
import { F_MIN, INFRA, aWeight, bandLabel, specDb, wfView } from './sound.js';
import { line, reportDoc, svgOpen, swBox, swLine, txt } from './vibreport.js';
import { getLang, t } from './i18n.js';
import { FONT, esc, fmtDate, fmtVars, nf, nfx, niceStep, paintWf, tickLabel, wfLut } from './plot.js';
import { baroStats, heightOf, heightTxt } from './baro.js';

const BLUE = '#1f6feb', GREY = '#9aa3ad', ACC = '#a86f00', BAND = '#1f6feb';
const OCT = new Set([2, 4, 8, 16, 31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
const FTICKS = [2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const swSolid = c => `<svg class="sw" width="12" height="10" viewBox="0 0 12 10"><rect width="12" height="10" fill="${c}"/></svg>`;
const d1 = v => (Number.isFinite(v) ? nfx(v, 1) : '–');
const fHz = f => nfx(f, f < 20 ? 2 : f < 1000 ? 1 : 0);
const dec = () => (getLang() === 'sl' ? ',' : '.');

function dbTicks(lo, hi, Y, L, W) {
  let s = '';
  const step = hi - lo > 60 ? 20 : 10;
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) s += line(L, Y(v), W, Y(v), '#eee') + txt(L - 4, Y(v) + 3.5, String(v));
  return s;
}

/** potek LAF z vodoravno črto LAeq */
function timeSvg(r) {
  const W = 500, H = 140, L = 38, R = 8, T = 8, B = 22, PW = W - L - R, PH = H - T - B, base = T + PH;
  const n = r.hist.length, dur = n * r.dt;
  const lo = Math.floor((r.lafmin - 3) / 10) * 10, hi = Math.ceil((r.lafmax + 3) / 10) * 10;
  const Y = v => base - Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * PH, X = s => L + (s / dur) * PW;
  let s = dbTicks(lo, hi, Y, L, W - R);
  const step = niceStep(dur, 8);
  for (let v = 0; v <= dur + 1e-9; v += step) s += txt(X(v), H - 8, tickLabel(v), v === 0 ? 'start' : 'middle');
  s += txt(L - 4, H - 8, '[s]');
  const cols = Math.min(n, 500), per = n / cols;
  let d = '';
  for (let c = 0; c < cols; c++) {                         // na stolpec največja vrednost (vrhovi ostanejo vidni)
    let m = -Infinity;
    for (let i = Math.floor(c * per); i < Math.floor((c + 1) * per); i++) m = Math.max(m, r.hist[i]);
    if (Number.isFinite(m)) d += `${d ? 'L' : 'M'}${X((c + 0.5) * per * r.dt).toFixed(1)},${Y(m + r.cal).toFixed(1)}`;
  }
  s += `<path d="${d}" fill="none" stroke="${BLUE}" stroke-width="1"/>`;
  s += line(L, Y(r.laeq), W - R, Y(r.laeq), ACC, ' stroke-dasharray="5 4" stroke-width="1.2"');
  return `${svgOpen(W, H)}${s}<rect x="${L}" y="${T}" width="${PW}" height="${PH}" fill="none" stroke="#ccc"/></svg>`;
}

/** tercni spekter: Z kot stolpci, A kot črta */
function bandsSvg(r) {
  const W = 500, H = 170, L = 38, R = 8, T = 10, B = 22, PW = W - L - R, PH = H - T - B, base = T + PH;
  const bands = r.bands;
  if (!bands.length) return '';
  const all = bands.flatMap(b => [b.z, b.a]).filter(Number.isFinite);
  const top = Math.ceil((Math.max(...all) + 3) / 10) * 10, bot = Math.max(top - 80, Math.floor((Math.min(...bands.map(b => b.z)) - 5) / 10) * 10);
  const Y = v => base - Math.max(0, Math.min(1, (v - bot) / (top - bot))) * PH, bw = PW / bands.length;
  const nInfra = bands.filter(b => b.infra).length;
  let s = nInfra ? `<rect x="${L}" y="${T}" width="${(nInfra * bw).toFixed(1)}" height="${PH}" fill="${BAND}" opacity="0.07"/>` : '';
  s += dbTicks(bot, top, Y, L, W - R);
  let a = '', pen = false;
  bands.forEach((b, i) => {
    const x = L + i * bw;
    if (Number.isFinite(b.z) && b.z > bot) s += `<rect x="${(x + bw * 0.15).toFixed(1)}" y="${Y(b.z).toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${(base - Y(b.z)).toFixed(1)}" fill="${b.infra ? GREY : BLUE}"/>`;
    if (Number.isFinite(b.a) && b.a > bot) { a += `${pen ? 'L' : 'M'}${(x + bw / 2).toFixed(1)},${Y(b.a).toFixed(1)}`; pen = true; } else pen = false;   // pod osjo se črta prekine
    if (OCT.has(b.nom)) s += txt(x + bw / 2, H - 8, bandLabel(b.nom, dec()), 'middle');
  });
  s += `<path d="${a}" fill="none" stroke="${ACC}" stroke-width="1.5"/>`;
  s += txt(L - 4, H - 8, '[Hz]');
  return `${svgOpen(W, H)}${s}<rect x="${L}" y="${T}" width="${PW}" height="${PH}" fill="none" stroke="#ccc"/></svg>`;
}

/** FFT spekter (Z) v log merilu frekvenc s tonskimi komponentami */
function fftSvg(r, data) {
  const W = 500, H = 170, L = 38, R = 8, T = 14, B = 22, PW = W - L - R, PH = H - T - B, base = T + PH;
  const sd = specDb(data.hi, data.hiDf, data.lo, data.loDf, r.cal), fmax = data.fs / 2 * 0.92;
  const X = f => L + (Math.log10(Math.max(F_MIN, f) / F_MIN) / Math.log10(fmax / F_MIN)) * PW;
  let mx = -Infinity;
  for (const g of [sd.lo, sd.hi]) if (g) for (const v of g.d) mx = Math.max(mx, v);
  const top = Math.ceil((mx + 3) / 10) * 10, bot = top - 70;
  const Y = v => base - Math.max(0, Math.min(1, (v - bot) / (top - bot))) * PH;
  let s = `<rect x="${X(F_MIN).toFixed(1)}" y="${T}" width="${(X(INFRA) - X(F_MIN)).toFixed(1)}" height="${PH}" fill="${BAND}" opacity="0.07"/>`;
  s += dbTicks(bot, top, Y, L, W - R);
  for (const f of FTICKS) if (f <= fmax) s += line(X(f), T, X(f), base, '#f0f0f0') + txt(X(f), H - 8, f >= 1000 ? `${f / 1000}k` : String(f), f === F_MIN ? 'start' : 'middle');
  s += txt(L - 4, H - 8, '[Hz]');
  for (const g of [sd.lo, sd.hi]) {
    if (!g) continue;
    const cols = new Map();                                 // na stolpec (0,5 px) največja vrednost
    for (let i = 0; i < g.d.length; i++) {
      const f = (g.k0 + i) * g.df;
      if (f < F_MIN || f > fmax) continue;
      const x = Math.round(X(f) * 2) / 2, y = Y(g.d[i]);
      if (!cols.has(x) || y < cols.get(x)) cols.set(x, y);
    }
    let d = '';
    for (const [x, y] of cols) d += `${d ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    s += `<path d="${d}" fill="none" stroke="${BLUE}" stroke-width="0.8"/>`;
  }
  const used = [];
  for (const tn of r.tones) {
    const x = X(tn.f), y = Y(tn.db), lab = fHz(tn.f), lx = Math.min(W - R - 12, Math.max(L + 12, x)), ly = Math.max(T + 8, y - 5);
    if (used.some(u => Math.abs(u.x - lx) < 30 && Math.abs(u.y - ly) < 10)) continue;
    used.push({ x: lx, y: ly });
    s += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2" fill="${ACC}"/>` + txt(lx, ly, lab, 'middle', ACC, ' font-weight="600"');
  }
  return `${svgOpen(W, H)}${s}<rect x="${L}" y="${T}" width="${PW}" height="${PH}" fill="none" stroke="#ccc"/></svg>`;
}

/** slap kot slika (platno → PNG), ista slika kot v aplikaciji, svetla lestvica */
function wfImg(r, data) {
  if (!data.wf || typeof document === 'undefined') return '';
  const W = 500, H = 210, k = 2, c = document.createElement('canvas');
  c.width = W * k; c.height = H * k;
  const g = c.getContext('2d');
  g.scale(k, k);
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  g.font = FONT;
  paintWf(g, W, H, {
    ...wfView(data.wf, r.cal, false), fmin: F_MIN, infra: INFRA, ticks: FTICKS,
    col: { lut: wfLut('#ffffff'), grid: '#cfd3d8', text: '#555', band: '#8aa4c8' },
  });
  return `<img class="wf" src="${c.toDataURL('image/png')}" alt="">`;
}

const srcText = m => t(m.demo ? 'rpSrc_demo' : 'rpSndSrcMic');
const calText = m => (m.calOk ? t('rpSndCalDone', { cal: nf(m.cal, 1) }) : t('rpSndCalNone'));
/** zračni tlak med meritvijo (le meritve iz aplikacije) ali '' */
function baroText(data) {
  const st = baroStats(data?.baro);
  if (!st) return '';
  const d = (st.max - st.min) * 100;
  return t('rpSndBaroVal', { p: nfx(st.mean, 1), d: nfx(d, d < 10 ? 1 : 0), m: nfx(st.dh, 2), n: st.n }) +
    (Number.isFinite(st.h) ? `; ${t('rpSndBaroH', { h: heightTxt(st.h) })}` : '');
}

function levelRows(r) {
  const row = (k, v, note = '') => `<tr><td>${k}${note ? ` <span class="n">${esc(note)}</span>` : ''}</td><td class="v">${v}</td></tr>`;
  return row('LAeq', `${d1(r.laeq)} dB(A)`, t('mLAeqN')) + row('LAFmax', `${d1(r.lafmax)} dB(A)`) + row('LAFmin', `${d1(r.lafmin)} dB(A)`) +
    row('LAF10', `${d1(r.l10)} dB(A)`, t('mL10N')) + row('LAF90', `${d1(r.l90)} dB(A)`, t('mL90N')) +
    row('LCeq', `${d1(r.lceq)} dB(C)`) + row('LZeq', `${d1(r.lzeq)} dB`) + row('LZpeak', `${d1(r.lzpk)} dB`) +
    row('LCeq − LAeq', `${d1(r.lcla)} dB`, t(r.lcla > 20 ? 'mLclaHi' : 'mLclaN'));
}

function tonesTable(r) {
  if (!r.tones.length) return `<p>${t('sndNoTones')}</p>`;
  const rows = r.tones.map(tn => `<tr><td>${fHz(tn.f)}</td><td>${d1(tn.db)}</td><td>${nf(tn.prom, 0)}</td><td class="l">${esc(
    [tn.n50 ? t('toneMains', { n: tn.n50 }) : '', tn.infra ? t('toneInfra') : '', tn.vib ? t('toneVib') : ''].filter(Boolean).join(' · '))}</td></tr>`).join('');
  return `<table class="grid small"><tr><th>f (Hz)</th><th>${t('thLevel')} (dB)</th><th>${t('thProm')} (dB)</th><th class="l">${t('thNote')}</th></tr>${rows}</table>`;
}

/** items: [{ meta, data, res }] (res = analyzeSnd(...)), urejeno po času */
export function buildSndReportHtml(items, opts = {}) {
  const summary = items.length > 1 ? `<h2>${t('rpSummary')}</h2>
<table class="grid"><tr><th>${t('rpMeas')}</th><th>${t('rpTime')}</th><th>${t('rpDur')}<br>s</th><th>LAeq<br>dB(A)</th><th>LAFmax<br>dB(A)</th><th>LCeq<br>dB(C)</th><th>LCeq − LAeq<br>dB</th><th>${t('rpSndTone')}<br>Hz</th></tr>
${items.map(({ meta, res: r }) => `<tr><td>${esc(meta.name)}${meta.demo ? ' · DEMO' : ''}</td><td>${fmtDate(meta.ts)}</td><td>${nf(meta.dur, 0)}</td><td>${d1(r.laeq)}</td><td>${d1(r.lafmax)}</td><td>${d1(r.lceq)}</td><td>${d1(r.lcla)}</td><td>${r.tones[0] ? fHz(r.tones[0].f) : '–'}</td></tr>`).join('')}</table>` : '';

  const pages = items.map(({ meta, data, res: r }, idx) => {
    const warns = [...(meta.demo ? [t('wDemo')] : []), ...r.warnings.map(w => t(w.code, fmtVars(w.vars)))].map(s => `<li>${esc(s)}</li>`).join('');
    return `<div class="${idx || items.length > 1 ? 'page' : ''}">
<h2>${t('rpMeas')}: ${esc(meta.name)}</h2>
<div class="meta">${t('rpTime')}: ${fmtDate(meta.ts)} · ${t('rpSource')}: ${srcText(meta)} · ${t('rpRate')}: ${nf(meta.fs / 1000, 1)} kHz · ${t('rpDur')}: ${nf(meta.dur, 1)} s</div>
<div class="meta">${t('rpSndCal')}: ${esc(calText(meta))}${baroText(data) ? ` · ${t('rpSndBaro')}: ${esc(baroText(data))}` : ''}</div>
${meta.demo ? `<div class="demo">${t('wDemo')}</div>` : ''}
${r.lcla > 20 ? `<div class="verdict zC">${esc(t('sndLfVerdict', { d: nf(r.lcla, 1) }))}</div>` : ''}
<div class="cols">
  <div><h3>${t('rpResults')}</h3><table class="kv">${levelRows(r)}</table></div>
  <div><h3>${t('sndTonesH')}</h3>${tonesTable(r)}</div>
</div>
<h3>${t('rpSndTime')}</h3>${timeSvg(r)}
<div class="legend"><span>${swLine(BLUE)}LAF</span><span>${swLine(ACC, '5 4')}LAeq ${d1(r.laeq)} dB(A)</span></div>
<h3>${t('rpSndBands')}</h3>${bandsSvg(r)}
<div class="legend"><span>${swSolid(BLUE)}Z</span><span>${swLine(ACC)}A</span><span>${swSolid(GREY)}Z, ${t('toneInfra')}</span><span class="u">dB</span></div>
<h3>${t('rpSndFft')}</h3>${fftSvg(r, data)}
<div class="legend"><span>${swLine(BLUE)}Z</span><span>${swBox(BAND)}${t('toneInfra')} (&lt; ${INFRA} Hz)</span><span class="u">${t('rpSndRes', { df: nf(data.hiDf, 2), dfl: nf(data.loDf, 2) })}</span></div>
${data.wf ? `<h3>${t('rpSndWf')}</h3>${wfImg(r, data)}<div class="legend"><span class="u">${esc(t('rpSndWfLeg'))}</span></div>` : ''}
<h3>${t('warnH')}</h3>${warns ? `<ul class="warn">${warns}</ul>` : `<p>${t('noWarn')}</p>`}
</div>`;
  });
  return reportDoc({
    title: t('rpSndTitle'), version: opts.version, body: `${summary}\n${pages.join('\n')}`, disclaimer: t('rpSndDisclaimer'),
    extraCss: '.wf{display:block;width:100%;height:auto;break-inside:avoid}.kv .n{color:#888;font-size:9px}.grid td.l,.grid th.l{text-align:left}\n',
  });
}

/**
 * CSV: povzetek vseh meritev; pri eni meritvi še terce, potek LAF in FFT spekter (dB, z upoštevano kalibracijo).
 * Slovenščina: ločilo »;« in decimalna vejica, angleščina: »,« in pika (kot CSV vibracij).
 */
export function buildSndCsv(items) {
  const sl = getLang() === 'sl', sep = sl ? ';' : ',';
  const num = (v, d = 1) => (Number.isFinite(v) ? (sl ? v.toFixed(d).replace('.', ',') : v.toFixed(d)) : '');
  const q = s => (String(s).includes(sep) || /["\r\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
  const row = cells => cells.map(q).join(sep);
  const out = [row([t('rpSndTitle')]), row([t('rpCreated'), fmtDate(Date.now())]), ''];
  out.push(row([t('rpMeas'), t('rpTime'), `${t('rpDur')} (s)`, t('rpSndCal'), 'LAeq dB(A)', 'LAFmax dB(A)', 'LAFmin dB(A)', 'LAF10 dB(A)', 'LAF90 dB(A)',
    'LCeq dB(C)', 'LZeq dB', 'LZpeak dB', 'LCeq-LAeq dB', `${t('rpSndTone')} (Hz)`, `${t('rpSndBaro')} (hPa)`, `${t('sndBaroHeight')} (m)`]));
  for (const { meta, data, res: r } of items) {
    out.push(row([meta.name + (meta.demo ? ' (DEMO)' : ''), fmtDate(meta.ts), num(meta.dur), calText(meta), num(r.laeq), num(r.lafmax), num(r.lafmin),
      num(r.l10), num(r.l90), num(r.lceq), num(r.lzeq), num(r.lzpk), num(r.lcla), r.tones[0] ? num(r.tones[0].f, 2) : '', num(baroStats(data?.baro)?.mean, 2), num(baroStats(data?.baro)?.h, 2)]));
  }
  if (items.length === 1) {
    const { data, res: r } = items[0];
    out.push('', row([t('sndTonesH')]), row(['f (Hz)', `${t('thLevel')} (dB)`, `${t('thProm')} (dB)`, t('thNote')]));
    for (const tn of r.tones) out.push(row([num(tn.f, 2), num(tn.db), num(tn.prom), [tn.n50 ? t('toneMains', { n: tn.n50 }) : '', tn.infra ? t('toneInfra') : ''].filter(Boolean).join(' · ')]));
    out.push('', row([t('rpSndBands')]), row([t('csvBand'), 'Z (dB)', 'A (dB)']));
    for (const b of r.bands) out.push(row([bandLabel(b.nom, sl ? ',' : '.'), num(b.z), num(b.a)]));
    out.push('', row([t('rpSndTime')]), row(['t (s)', 'LAF dB(A)']));
    for (let i = 0; i < r.hist.length; i++) out.push(row([num((i + 1) * r.dt, 3), num(r.hist[i] + r.cal, 2)]));
    if (data.baro?.p?.length) {
      const ref = data.baro.ref;                           // višina od ničle, če je bila ob meritvi nastavljena
      out.push('', row([t('rpSndBaroCsv')]), row(['t (s)', 'p (hPa)', ...(ref > 0 ? [`${t('sndBaroHeight')} (m)`] : [])]));
      for (let i = 0; i < data.baro.p.length; i++) {
        const p = data.baro.p[i];
        out.push(row([num(data.baro.t[i], 3), num(p, 4), ...(ref > 0 ? [num(heightOf(p, ref), 3)] : [])]));
      }
    }
    const sd = specDb(data.hi, data.hiDf, data.lo, data.loDf, r.cal);
    out.push('', row([t('rpSndFft')]), row(['f (Hz)', 'Z (dB)', 'A (dB)']));
    for (const g of [sd.lo, sd.hi]) if (g) for (let i = 0; i < g.d.length; i++) {
      const f = (g.k0 + i) * g.df;
      if (f >= F_MIN) out.push(row([num(f, 3), num(g.d[i], 2), num(g.d[i] + aWeight(f), 2)]));
    }
  }
  return '﻿' + out.join('\r\n');
}
