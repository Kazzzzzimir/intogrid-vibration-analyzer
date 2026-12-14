// Način »Pospeškometer«: vibracije strojev (ISO 20816), objektov (DIN 4150-3) in splošna analiza.
// Vir vzorcev: v Expo aplikaciji senzor telefona (expo-sensors; vzorci pridejo prek window.__acc),
// v brskalniku DeviceMotionEvent (~60 vzorcev/s), na računalniku demo. Meritve se shranijo (vibstore.js),
// iz njih nastane PDF poročilo ali CSV (vibreport.js) kot v Magnetnem toku.
import { AXES, DIN_LINES, G, ISO_CLASSES, analyze, dinLimit, dinLine, resample, summaryOf } from './vib.js';
import { addMeasurement, deleteMeasurements, getData, listMeasurements, persistent } from './vibstore.js';
import { buildCsv, buildReportHtml, fileStamp } from './vibreport.js';
import { t } from './i18n.js';
import { FONT, FONT_B, PC, SYNC_LAG, clockSync, drawSeries, esc, fitCanvas, fmtDate, fmtVars, fx, hLine, label, nf, niceMax, niceStep, scaleOf, tickLabel, vLine, waitText } from './plot.js';

const $ = id => document.getElementById(id);
const post = m => window.ReactNativeWebView?.postMessage(JSON.stringify(m));
const inApp = () => !!window.ReactNativeWebView;
const motionNeedsTap = () => typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';

const DURS = [5, 10, 20, 30, 60, 120];
const PLACES = ['found', 'top', 'long'];
const RB = 65536;                                          // živi medpomnilnik (60-s okno do ~1 kHz)

// ---------------------------------------------------------------- demo: črpalka 1476 min⁻¹ + občasni sunki
const DEMO_FS = 200, DEMO_F1 = 24.6;
function demoSample(tt) {
  const w = 2 * Math.PI * DEMO_F1, n = () => (Math.random() + Math.random() - 1) * 0.03;
  // amplitude hitrosti (mm/s) -> pospešek a = v·ω
  const x = 0.15 + 4.2e-3 * w * Math.cos(w * tt) + 1.5e-3 * 2 * w * Math.cos(2 * w * tt + 0.7) + 0.4e-3 * 3 * w * Math.cos(3 * w * tt + 1.1);
  const y = -0.08 + 2.8e-3 * w * Math.cos(w * tt + 1.2) + 0.8e-3 * 2 * w * Math.cos(2 * w * tt + 2);
  const tau = tt % 8, wb = 2 * Math.PI * 9;               // vsakih 8 s sunek pri 9 Hz (npr. tovornjak)
  const z = 9.81 + 1.2e-3 * w * Math.cos(w * tt + 0.4) + 5e-3 * wb * Math.exp(-tau / 0.5) * Math.sin(wb * tau);
  return [x + n(), y + n(), z + n()];
}

export function initAcc(ctx) {
  const { S, save, setStatus, toast, version } = ctx;
  const DEF = { accProfile: 'machine', accIso: 'c2', accRpm: '', accDin: 2, accPlace: 'found', accDur: 10, accName: '', accQty: 'v', accScale: 'lin', accAxes: 'xyz', accSpan: 10 };
  for (const k in DEF) if (S[k] === undefined || S[k] === null) S[k] = DEF[k];
  S.accSpan = 10;                                         // okno živega grafa: ob vsakem zagonu 10 s, izbira velja do zaprtja

  // ------------------------------------------------------------ živi vzorci
  const LT = new Float64Array(RB), LX = new Float32Array(RB), LY = new Float32Array(RB), LZ = new Float32Array(RB);
  let ln = 0, lastSampleWall = 0;
  let src = null;                                          // { kind: 'native'|'motion'|'demo', stop, started }
  let srcMsg = '';                                         // obvestilo, ko senzorja ni
  let rec = null;                                          // { phase: 'count'|'run', end, dur, t, x, y, z, tStart }
  let shown = false, raf = 0, lastDraw = 0, lastUi = 0, liveAmp = 0;

  const accSync = clockSync();                                // ura senzorja → ura zaslona (gladek živi graf)
  const axOn = a => S.accAxes.includes(AXES[a]);
  function push(tt, x, y, z) {
    accSync.seen(tt);
    const i = ln % RB;
    LT[i] = tt; LX[i] = x; LY[i] = y; LZ[i] = z;
    ln++;
    lastSampleWall = performance.now();
    if (rec?.phase === 'run') {
      if (rec.tStart === null) rec.tStart = tt;
      rec.t.push(tt); rec.x.push(x); rec.y.push(y); rec.z.push(z);
      if (tt - rec.tStart >= rec.dur) finishMeasure();
    }
  }
  /** hitrost vzorčenja iz zadnjih ~2 s vzorcev */
  function rateNow() {
    const n = Math.min(ln, 400, RB);
    if (n < 20) return 0;
    const a = LT[(ln - n) % RB], b = LT[(ln - 1) % RB];
    return b > a ? (n - 1) / (b - a) : 0;
  }

  // ------------------------------------------------------------ viri
  function stopSrc() {
    src?.stop();
    src = null;
    ln = 0;
    accSync.reset();
    if (rec) { rec = null; toast(t('accCancelled')); }
  }
  /** quiet: samodejni zagon – brez obvestila, le napis pod grafom */
  function failSrc(code, quiet) {
    stopSrc();
    srcMsg = t(code);
    if (!quiet) toast(srcMsg);
    updateUi(performance.now());
  }

  async function startSensor(quiet = false) {
    stopSrc();
    srcMsg = '';
    if (inApp()) {                                         // Expo: senzor bere aplikacija in pošilja vzorce v g
      window.__acc = m => {
        if (m.err) return failSrc(m.err === 'na' ? 'errAccNa' : 'errAccDenied', quiet);
        const s = m.s;
        if (src?.kind !== 'native' || !s) return;
        for (let i = 0; i + 3 < s.length; i += 4) push(s[i], s[i + 1] * G, s[i + 2] * G, s[i + 3] * G);
      };
      post({ type: 'acc', on: true });
      src = { kind: 'native', started: performance.now(), stop: () => post({ type: 'acc', on: false }) };
      return;
    }
    if (typeof DeviceMotionEvent === 'undefined') return failSrc('errAccNa', quiet);
    if (typeof DeviceMotionEvent.requestPermission === 'function') {   // iOS Safari: le ob dotiku
      try {
        if (await DeviceMotionEvent.requestPermission() !== 'granted') return failSrc('errAccDenied', quiet);
      } catch { return failSrc('errAccTap', true); }
    }
    const h = e => {
      const a = e.accelerationIncludingGravity;
      if (a && a.x !== null && a.x !== undefined) push(e.timeStamp / 1000, a.x, a.y, a.z);
    };
    window.addEventListener('devicemotion', h);
    src = { kind: 'motion', started: performance.now(), quiet, stop: () => window.removeEventListener('devicemotion', h) };
  }

  function startDemo() {
    stopSrc();
    srcMsg = '';
    const t0 = performance.now() / 1000;
    let i = 0;
    const id = setInterval(() => {
      const now = performance.now() / 1000 - t0;
      while (i / DEMO_FS <= now) {
        const tt = i / DEMO_FS, [x, y, z] = demoSample(tt);
        push(tt + (Math.random() - 0.5) * 0.3 / DEMO_FS, x, y, z);       // trepetanje časovnih žigov
        i++;
      }
    }, 50);
    src = { kind: 'demo', started: performance.now(), stop: () => clearInterval(id) };
  }

  // ------------------------------------------------------------ meritev
  const cfgNow = () => ({ profile: S.accProfile, iso: S.accIso, rpm: +S.accRpm || 0, din: +S.accDin, place: S.accPlace });

  async function startMeasure() {
    if (rec) { rec = null; updateUi(performance.now()); return; }   // drugi pritisk = prekliči
    if (!src) await startSensor(false);
    if (!src) return;
    rec = { phase: 'count', end: performance.now() + 3000, dur: +S.accDur, t: [], x: [], y: [], z: [], tStart: null };
    updateUi(performance.now());
  }

  async function finishMeasure() {
    const r = rec;
    rec = null;
    updateUi(performance.now());
    const data = resample(r.t, r.x, r.y, r.z);
    if (!data) return toast(t('eShort'));
    const cfg = cfgNow();
    const res = analyze(data, cfg);
    if (!res.ok) return toast(t(res.error, fmtVars(res.vars)));
    const meta = {
      ts: Date.now(), name: (S.accName || '').trim() || t('defName', { n: list.length + 1 }),
      cfg, src: src?.kind || 'demo', demo: src?.kind === 'demo', fs: data.fs, dur: data.x.length / data.fs, sum: summaryOf(res),
    };
    let id;
    try { id = await addMeasurement(meta, data); } catch (e) { toast(t('errSave', { msg: e.message })); return; }
    await refreshList();
    cur = { meta: { ...meta, id }, res, data };
    renderResult();
    renderList();
    $('accRes').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ------------------------------------------------------------ shranjene meritve
  let list = [], cur = null, armedDel = 0;
  const checked = new Set();

  async function refreshList() {
    try { list = await listMeasurements(); } catch { list = []; }
    for (const id of [...checked]) if (!list.some(m => m.id === id)) checked.delete(id);
    renderList();
  }

  async function select(id) {
    const meta = list.find(m => m.id === id);
    if (!meta) return;
    const data = await getData(id);
    if (!data) return toast(t('errMissing'));
    cur = { meta, res: analyze(data, meta.cfg), data };
    renderResult();
    renderList();
  }

  const keyText = m => {
    const s = m.sum || {};
    if (s.error) return t(s.error);
    if (m.cfg.profile === 'machine') return `v ${fx(s.vRms)} mm/s · ${t('zone')} ${s.zone}`;
    if (m.cfg.profile === 'building') return `${fx(s.vPeak)} mm/s · ${nf(s.ratio * 100, 0)} % ${t('ofLimit')}`;
    return `v ${fx(s.vRms)} mm/s · a ${fx(s.aRms)} m/s²`;
  };

  function renderList() {
    const el = $('archList');
    $('archCount').textContent = list.length ? String(list.length) : '';
    if (!list.length) { el.innerHTML = `<p class="hint">${t('archEmpty')}</p>`; }
    else {
      el.innerHTML = list.map(m => `<div class="arch-row${cur?.meta.id === m.id ? ' on' : ''}" data-id="${m.id}">
  <input type="checkbox" data-chk="${m.id}"${checked.has(m.id) ? ' checked' : ''} aria-label="${esc(t('archCheck'))}">
  <div class="arch-txt"><div class="arch-name">${esc(m.name)}${m.demo ? ' <span class="tag">DEMO</span>' : ''}</div>
  <div class="dim">${fmtDate(m.ts)} · ${t('prof_' + m.cfg.profile)} · ${esc(keyText(m))}</div></div>
</div>`).join('');
    }
    const n = checked.size || (cur ? 1 : 0);
    for (const id of ['archPdf', 'archCsv', 'archDel']) $(id).disabled = !n;
    $('archDel').textContent = armedDel > performance.now() ? t('archDelSure', { n }) : t('archDel');
    $('archHint').textContent = checked.size ? t('archChecked', { n: checked.size }) : t('archHint');
  }

  const targetIds = () => (checked.size ? [...checked] : cur ? [cur.meta.id] : []);
  async function itemsFor(ids) {
    const out = [];
    for (const id of ids) {
      const meta = list.find(m => m.id === id) || (cur?.meta.id === id ? cur.meta : null);
      if (!meta) continue;
      const data = cur?.meta.id === id && cur.data ? cur.data : await getData(id);
      if (data) out.push({ meta, res: analyze(data, meta.cfg), data });
    }
    return out.sort((a, b) => a.meta.ts - b.meta.ts);
  }

  async function makePdf() {
    const items = await itemsFor(targetIds());
    if (!items.length) return;
    const html = buildReportHtml(items, { version });
    const name = `vibracije-porocilo-${fileStamp(new Date())}.pdf`;
    if (inApp()) { post({ type: 'report', html, name }); return; }
    // brskalnik: tiskanje poročila (»Shrani kot PDF«) iz skritega okvirja
    const f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    f.srcdoc = html;
    f.onload = () => {
      try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) { toast(t('errPrint', { msg: e.message })); }
      setTimeout(() => f.remove(), 60000);
    };
    document.body.append(f);
  }

  async function makeCsv() {
    const items = await itemsFor(targetIds());
    if (!items.length) return;
    const text = buildCsv(items);
    const name = `vibracije-${fileStamp(new Date())}.csv`;
    if (inApp()) { post({ type: 'file', name, mime: 'text/csv', text }); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  async function deleteSel() {
    const ids = targetIds();
    if (!ids.length) return;
    if (armedDel < performance.now()) {                    // prvi pritisk: »Res izbrišem?« (3 s)
      armedDel = performance.now() + 3000;
      renderList();
      setTimeout(renderList, 3100);
      return;
    }
    armedDel = 0;
    await deleteMeasurements(ids);
    for (const id of ids) checked.delete(id);
    if (cur && ids.includes(cur.meta.id)) cur = null;
    await refreshList();
    renderResult();
  }

  // ------------------------------------------------------------ prikaz rezultata
  const metric = (l, v, u = '', note = '') =>
    `<div class="metric"><div class="metric-l">${l}</div><div class="metric-v">${v}${u ? `<span class="metric-u"> ${u}</span>` : ''}</div>${note ? `<div class="metric-n">${note}</div>` : ''}</div>`;
  const axName = k => k.toUpperCase();

  function zoneBar(iso) {
    const [b1, b2, b3] = iso.b, top = b3 * 1.5, p = v => Math.min(100, (v / top) * 100);
    return `<div class="zonebar"><div class="zb zA" style="width:${p(b1)}%">A</div><div class="zb zB" style="width:${p(b2) - p(b1)}%">B</div>` +
      `<div class="zb zC" style="width:${p(b3) - p(b2)}%">C</div><div class="zb zD" style="flex:1">D</div>` +
      `<div class="zb-mark" style="left:${p(iso.v)}%"></div></div>` +
      `<div class="zb-ticks">${[b1, b2, b3].map(b => `<span style="left:${p(b)}%">${nf(b, 2)}</span>`).join('')}<span class="u">mm/s</span></div>`;
  }

  function verdictHtml(r) {
    if (r.iso) return `<div class="verdict z${r.iso.zone}">${t('zone')} ${r.iso.zone} – ${t('zone' + r.iso.zone)}</div>`;
    if (r.din) return `<div class="verdict ${r.din.ok ? 'zA' : 'zD'}">${t(r.din.ok ? 'dinOk' : 'dinOver', { p: nf(r.din.ratio * 100, 0) })}</div>`;
    return '';
  }

  function metricsHtml(r) {
    const m = r.main;
    if (r.iso) {
      const rpm = r.f1 ? nf(r.f1 * 60, 0) : '–';
      return metric(t('mVrms'), fx(m.vRms), 'mm/s', t('maxAxis', { a: axName(m.vAxis) })) +
        metric(t('mArms'), fx(m.aRms), 'm/s²') +
        metric(t('mFdom'), fx(m.fDom), 'Hz') +
        metric(t('mRpm'), rpm, 'min⁻¹', r.rpmAuto ? t('auto') : t('entered'));
    }
    if (r.din) {
      const w = r.din.items.find(it => it.k === r.din.axis);
      return metric(t('mVpk'), fx(w.vPeak), 'mm/s', t('axisN', { a: axName(w.k) })) +
        metric(t('mAtF'), fx(w.f), 'Hz') +
        metric(t('mLimit'), fx(w.limit), 'mm/s', t('dinShort', { n: r.din.line })) +
        metric(t('mRatio'), nf(r.din.ratio * 100, 0), '%');
    }
    return metric(t('mVrms'), fx(m.vRms), 'mm/s', t('maxAxis', { a: axName(m.vAxis) })) +
      metric(t('mArms'), fx(m.aRms), 'm/s²') +
      metric(t('mVpk'), fx(m.vPeak), 'mm/s') +
      metric(t('mDpp'), fx(m.dPP), 'µm') +
      metric(t('mApk'), fx(m.aPeak), 'm/s²') +
      metric(t('mFdom'), fx(m.fDom), 'Hz');
  }

  function axisTable(r) {
    const din = r.din ? Object.fromEntries(r.din.items.map(it => [it.k, it])) : null;
    const head = `<tr><th>${t('thAxis')}</th><th>a RMS</th><th>a ${t('thPk')}</th><th>v RMS</th><th>v ${t('thPk')}</th><th>d ${t('thPP')}</th><th>f</th>${din ? `<th>${t('thLimit')}</th><th>%</th>` : ''}</tr>
<tr class="units"><th></th><th>m/s²</th><th>m/s²</th><th>mm/s</th><th>mm/s</th><th>µm</th><th>Hz</th>${din ? '<th>mm/s</th><th></th>' : ''}</tr>`;
    const rows = r.axes.map(ax => {
      const d = din?.[ax.k];
      return `<tr><td class="ax-${ax.k}">${axName(ax.k)}</td><td>${fx(ax.aRms)}</td><td>${fx(ax.aPeak)}</td><td>${fx(ax.vRms)}</td><td>${fx(ax.vPeak)}</td><td>${fx(ax.dPP)}</td><td>${fx(ax.fDom)}</td>${
        din ? (d ? `<td>${fx(d.limit)}</td><td class="${d.ratio >= 1 ? 'bad' : ''}">${nf(d.ratio * 100, 0)}</td>` : '<td>–</td><td>–</td>') : ''}</tr>`;
    }).join('');
    return `<div class="tablewrap"><table class="axtab">${head}${rows}</table></div>`;
  }

  function ordersHtml(r) {
    if (!r.orders?.length) return '';
    const rows = r.orders.map(o => `<tr><td>${nf(o.o, 1)}×</td><td>${fx(o.f)}</td>${o.amps.map(a => `<td>${fx(a)}</td>`).join('')}</tr>`).join('');
    return `<h3 class="sub-h">${t('ordersH')}</h3><div class="tablewrap"><table class="axtab"><tr><th>${t('thOrder')}</th><th>f (Hz)</th><th class="ax-x">X</th><th class="ax-y">Y</th><th class="ax-z">Z</th></tr>${rows}</table></div>`;
  }

  function warningsHtml(r, meta) {
    const w = r.warnings.map(x => t(x.code, fmtVars(x.vars)));
    if (meta.demo) w.unshift(t('wDemo'));
    return w.length ? `<ul class="warns">${w.map(s => `<li>${esc(s)}</li>`).join('')}</ul>` : '';
  }

  function renderResult() {
    const el = $('accRes');
    if (!cur) {
      el.innerHTML = `<section class="card"><div class="card-head"><h2 class="card-title">${t('accResH')}</h2></div><p class="hint">${t('accNoRes')}</p></section>`;
      return;
    }
    const { meta, res: r } = cur;
    const info = `${fmtDate(meta.ts)} · ${nf(meta.dur, 0)} s · ${nf(meta.fs, 0)} Hz`;
    if (!r.ok) {
      el.innerHTML = `<section class="card"><div class="card-head"><h2 class="card-title">${esc(meta.name)}</h2><span class="dim">${info}</span></div><p class="warns">${esc(t(r.error, fmtVars(r.vars)))}</p></section>`;
      return;
    }
    const qty = S.accQty === 'a' ? 'a' : 'v', unit = qty === 'v' ? 'mm/s' : 'm/s²';
    const seg = (attr, opts, val) => `<div class="seg-sm">${opts.map(([v, l]) => `<button data-${attr}="${v}" class="${v === val ? 'on' : ''}">${l}</button>`).join('')}</div>`;
    const qtySeg = seg('qty', [['v', t('qtyV')], ['a', t('qtyA')]], qty);
    const peaks = r.peaks.length ? `<p class="hint">${t('peaksH')}: ${r.peaks.map(p => `<b>${fx(p.f)} Hz</b> (${fx(p.amp)} mm/s)`).join(' · ')}</p>` : '';
    const f1 = r.orders ? `1× = ${fx(r.f1)} Hz` : '';
    el.innerHTML = `
<section class="card">
  <div class="card-head"><h2 class="card-title">${esc(meta.name)}</h2><span class="dim">${info}</span></div>
  ${verdictHtml(r)}
  <div class="metrics">${metricsHtml(r)}</div>
  ${r.iso ? zoneBar(r.iso) : ''}
  <p class="hint">${esc(stdText(r))}</p>
  ${axisTable(r)}
  ${ordersHtml(r)}
  ${peaks}
  ${warningsHtml(r, meta)}
  <div class="btn-row"><button class="ghost" data-act="pdf">${t('btnPdf')}</button><button class="ghost" data-act="csv">${t('btnCsv')}</button></div>
</section>
<section class="card">
  <div class="card-head"><h2 class="card-title">${t('timeH')}</h2>${qtySeg}</div>
  <canvas id="accTime" class="plot"></canvas>
  <div class="legend3">${axLegend()}<span class="dim">${unit}</span></div>
</section>
<section class="card">
  <div class="card-head"><h2 class="card-title">${t('specH')}</h2><div class="head-segs">${qtySeg}${seg('scale', [['lin', 'Lin'], ['log', 'Log']], S.accScale)}</div></div>
  <canvas id="accSpec" class="plot"></canvas>
  <div class="legend3">${axLegend()}<span class="dim">${unit} RMS ${f1 ? '· ' + f1 : ''}</span></div>
  <p class="hint">${t('accSpecHint', { lo: nf(r.band.lo, 1), hi: nf(r.band.hi, 1) })}</p>
</section>
${r.din ? `<section class="card">
  <div class="card-head"><h2 class="card-title">${t('dinH')}</h2><span class="dim">${t('dinShort', { n: r.din.line })} · ${t('place_' + r.din.place)}</span></div>
  <canvas id="accDinPlot" class="plot"></canvas>
  <p class="hint">${t('dinHint')}</p>
</section>` : ''}`;
    drawCharts();
  }

  function stdText(r) {
    const c = r.cfg;
    if (c.profile === 'machine') return `ISO 20816 · ${t('iso_' + c.iso)} · ${t('bandTxt', { lo: nf(r.band.lo, 1), hi: nf(r.band.hi, 1) })}`;
    if (c.profile === 'building') return `DIN 4150-3 · ${t('din_' + c.din)} · ${t('place_' + c.place)} · ${t('bandTxt', { lo: nf(r.band.lo, 1), hi: nf(r.band.hi, 1) })}`;
    return t('bandTxt', { lo: nf(r.band.lo, 1), hi: nf(r.band.hi, 1) });
  }

  // ------------------------------------------------------------ grafi
  const AX_COL = k => PC[k];

  let liveT = new Float64Array(0), liveV = new Float32Array(0);
  function syncSpan() { for (const b of $("accSpan").children) b.classList.toggle("on", +b.dataset.s === S.accSpan); }
  function drawLive() {
    const c = $('accLive');
    if (!c?.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 44, R = 6, T = 8, B = 22, W = w - L - R, H = h - T - B, win = S.accSpan;   // okno 2, 10 ali 60 s (stikalo)
    const fs = rateNow(), n = fs ? Math.min(ln, RB, Math.round((win + SYNC_LAG + 0.3) * fs)) : 0;
    const arrs = [LX, LY, LZ], means = [0, 0, 0];
    let mx = 0;
    if (n > 4) {
      for (let a = 0; a < 3; a++) {
        let s = 0;
        for (let i = ln - n; i < ln; i++) s += arrs[a][i % RB];
        means[a] = s / n;
        if (axOn(a)) for (let i = ln - n; i < ln; i++) mx = Math.max(mx, Math.abs(arrs[a][i % RB] - means[a]));
      }
    }
    liveAmp = Math.max(mx, liveAmp * 0.98);
    const max = niceMax(Math.max(liveAmp, 0.02) * 1.1);
    const Y = v => T + (1 - (Math.max(-max, Math.min(max, v)) + max) / (2 * max)) * H;
    for (const q of [-1, -0.5, 0, 0.5, 1]) {
      g.strokeStyle = q === 0 ? PC.muted : PC.grid;
      hLine(g, L, L + W, Y(q * max));
      label(g, tickLabel(q * max), L - 4, Y(q * max) + 4, 'right');
    }
    g.strokeStyle = PC.grid;
    const step = win <= 2 ? 0.5 : win <= 10 ? 2 : 10;
    for (let k = 0; k <= win + 1e-9; k += step) {
      const x = L + W * (1 - k / win);
      vLine(g, x, T, T + H);
      label(g, k === 0 ? '0' : tickLabel(-k), x, h - 4, k === 0 ? 'right' : k > win - 1e-9 ? 'left' : 'center');
    }
    label(g, '[s]', L - 4, h - 4, 'right');
    if (n < 5) return waitText(g, L + W / 2 + L / 2, T + H / 2, src ? t('accWaiting') : t('accSrcOff'));
    // desni rob = zdaj − SYNC_LAG na uri zaslona: graf teče gladko, tudi ko vzorci pridejo v paketih
    const off = accSync.off ?? 0, right = accSync.off === null ? LT[(ln - 1) % RB] : performance.now() / 1000 - SYNC_LAG;
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.lineWidth = 1.2;
    g.lineJoin = 'round';
    // okno iz krožnega medpomnilnika v zaporedni niz; drawSeries pri več vzorcih kot pikslov nariše ovojnico (min–maks)
    const i0 = ln - n;
    if (liveT.length < n) { liveT = new Float64Array(n); liveV = new Float32Array(n); }
    for (let i = 0; i < n; i++) liveT[i] = LT[(i0 + i) % RB];
    const X = i => L + W * (1 - (right - liveT[i] - off) / win);
    for (let a = 2; a >= 0; a--) {
      if (!axOn(a)) continue;
      const arr = arrs[a], m = means[a];
      for (let i = 0; i < n; i++) liveV[i] = arr[(i0 + i) % RB] - m;
      g.strokeStyle = AX_COL(AXES[a]);
      drawSeries(g, liveV, 0, n, X, Y);
    }
    g.restore();
  }

  /** legenda osi kot gumbi za vklop/izklop (velja za vse grafe pospeškometra) */
  const axLegend = () => AXES.map((k, a) => `<button class="lg l${k}${axOn(a) ? '' : ' off'}" data-ax="${k}">${k.toUpperCase()}</button>`).join('');
  function syncAxLegends() {
    for (const el of $('accView').querySelectorAll('.legend3 [data-ax]')) el.classList.toggle('off', !S.accAxes.includes(el.dataset.ax));
  }

  function drawCharts() {
    if (!cur?.res?.ok || !shown) return;
    drawTime();
    drawSpec();
    if (cur.res.din) drawDin();
  }

  function drawTime() {
    const c = $('accTime');
    if (!c?.clientWidth) return;
    const r = cur.res, q = S.accQty === 'a' ? 'a' : 'v';
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 44, R = 6, T = 8, B = 22, W = w - L - R, H = h - T - B;
    const i0 = r.m, i1 = r.n - r.m, dur = (i1 - 1 - i0) / r.fs;
    let mx = 0;
    r.axes.forEach((ax, a) => { if (axOn(a)) for (let i = i0; i < i1; i++) mx = Math.max(mx, Math.abs(ax[q][i])); });
    const max = niceMax(Math.max(mx, 1e-6) * 1.05);
    const X = i => L + ((i - i0) / Math.max(1, i1 - 1 - i0)) * W;
    const Y = v => T + (1 - (Math.max(-max, Math.min(max, v)) + max) / (2 * max)) * H;
    for (const qq of [-1, -0.5, 0, 0.5, 1]) {
      g.strokeStyle = qq === 0 ? PC.muted : PC.grid;
      hLine(g, L, L + W, Y(qq * max));
      label(g, tickLabel(qq * max), L - 4, Y(qq * max) + 4, 'right');
    }
    const step = niceStep(dur, Math.max(2, Math.floor(W / 70)));
    g.strokeStyle = PC.grid;
    for (let s = 0; s <= dur + 1e-9; s += step) {
      const x = L + (s / dur) * W;
      vLine(g, x, T, T + H);
      label(g, tickLabel(s), x, h - 4, s === 0 ? 'left' : x > L + W - 12 ? 'right' : 'center');
    }
    label(g, '[s]', L - 4, h - 4, 'right');
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.lineWidth = 1;
    // največja os spodaj, manjše čez njo – gosto nihanje sicer zapolni pas in prekrije ostale
    const peak = s => { let p = 0; for (let i = i0; i < i1; i++) p = Math.max(p, Math.abs(s[i])); return p; };
    const order = [0, 1, 2].filter(axOn).sort((a, b) => peak(r.axes[b][q]) - peak(r.axes[a][q]));
    for (const a of order) {
      g.strokeStyle = AX_COL(AXES[a]);
      drawSeries(g, r.axes[a][q], i0, i1, X, Y);
    }
    g.restore();
  }

  function drawSpec() {
    const c = $('accSpec');
    if (!c?.clientWidth) return;
    const r = cur.res, q = S.accQty === 'a' ? 'aSpec' : 'vSpec';
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 44, R = 8, T = 16, B = 22, W = w - L - R, H = h - T - B, base = T + H;
    const fmax = r.fs / 2, df = r.df, X = f => L + (f / fmax) * W;
    // pas analize
    g.fillStyle = PC.band;
    g.globalAlpha = 0.45;                                    // pas je širok: le rahlo obarvan
    g.fillRect(X(r.band.lo), T, X(r.band.hi) - X(r.band.lo), H);
    g.globalAlpha = 1;
    g.strokeStyle = PC.bandLine;
    for (const f of [r.band.lo, r.band.hi]) vLine(g, X(f), T, base);
    // os x
    const step = niceStep(fmax, Math.max(2, Math.floor(W / 60)));
    for (let f = 0; f <= fmax + 1e-9; f += step) {
      const x = X(f);
      label(g, f === 0 ? '0' : tickLabel(f), x, h - 4, f === 0 ? 'left' : x > L + W - 14 ? 'right' : 'center');
    }
    label(g, '[Hz]', L - 4, h - 4, 'right');
    const k0 = Math.max(1, Math.floor(r.band.lo / df)), k1 = Math.min(r.axes[0][q].length - 1, Math.ceil(r.band.hi / df));
    let mx = 1e-9;
    r.axes.forEach((ax, a) => { if (axOn(a)) for (let k = k0; k <= k1; k++) mx = Math.max(mx, ax[q][k]); });
    const sc = scaleOf(mx, S.accScale, 3), Y = v => base - sc.f(v) * H;
    g.strokeStyle = PC.grid;
    for (const v of sc.ticks) { hLine(g, L, L + W, Y(v)); label(g, tickLabel(v), L - 4, Y(v) + 4, 'right'); }
    // večkratniki vrtljajev 1×, 2×… (redovi; stroji)
    if (r.orders) {
      g.setLineDash([3, 3]);
      g.strokeStyle = PC.accent;
      g.globalAlpha = 0.6;
      for (const o of r.orders) vLine(g, X(o.f), T, base);
      g.setLineDash([]);
      g.globalAlpha = 1;
      g.font = FONT_B;
      let lastX = -99;
      for (const o of r.orders) {
        const x = X(o.f);
        if (x - lastX < 22) continue;
        lastX = x;
        label(g, `${nf(o.o, 1)}×`, x, T - 4, 'center', PC.accent);
      }
      g.font = FONT;
    }
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.lineWidth = 1.3;
    g.lineJoin = 'round';
    for (let a = 2; a >= 0; a--) {
      if (!axOn(a)) continue;
      const sp = r.axes[a][q];
      g.strokeStyle = AX_COL(AXES[a]);
      g.beginPath();
      for (let k = 1; k < sp.length; k++) g.lineTo(X(k * df), Y(sp[k]));
      g.stroke();
    }
    g.restore();
    if (!r.orders && r.peaks[0]) {                          // brez redov: oznaka najvišjega vrha
      const p = r.peaks[0], txt = `${fx(p.f)} Hz`;
      g.font = FONT_B;
      const tw = g.measureText(txt).width, x = X(p.f);
      label(g, txt, Math.min(L + W - tw / 2, Math.max(L + tw / 2, x)), T - 4, 'center', PC.accent);
      g.font = FONT;
    }
  }

  function drawDin() {
    const c = $('accDinPlot');
    if (!c?.clientWidth) return;
    const r = cur.res, d = r.din, line = dinLine(d.line);
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 44, R = 10, T = 10, B = 22, W = w - L - R, H = h - T - B, base = T + H;
    const X = f => L + (Math.log10(Math.min(100, Math.max(1, f))) / 2) * W;
    const lim = f => dinLimit(d.line, f, d.place);
    const lineMax = d.place === 'found' ? line.pts[line.pts.length - 1][1] : lim(1);
    const items = d.items.filter(it => S.accAxes.includes(it.k));
    const ymax = niceMax(Math.max(lineMax * 1.25, ...items.map(it => it.vPeak * 1.15)));
    const Y = v => base - Math.min(1, v / ymax) * H;
    g.strokeStyle = PC.grid;
    const ys = niceStep(ymax, Math.max(3, Math.floor(H / 34)));
    for (let v = 0; v <= ymax + 1e-9; v += ys) { hLine(g, L, L + W, Y(v)); label(g, tickLabel(v), L - 4, Y(v) + 4, 'right'); }
    for (const f of [1, 2, 5, 10, 20, 50, 100]) {
      vLine(g, X(f), T, base);
      label(g, String(f), X(f), h - 4, f === 1 ? 'left' : f === 100 ? 'right' : 'center');
    }
    label(g, '[Hz]', L - 4, h - 4, 'right');
    // meja in območje nad njo
    const fs = [];
    for (let i = 0; i <= 80; i++) fs.push(10 ** (i / 40));
    g.beginPath();
    fs.forEach((f, i) => (i ? g.lineTo(X(f), Y(lim(f))) : g.moveTo(X(f), Y(lim(f)))));
    g.lineTo(L + W, T); g.lineTo(L, T); g.closePath();
    g.fillStyle = 'rgba(224, 54, 46, 0.10)';
    g.fill();
    g.beginPath();
    fs.forEach((f, i) => (i ? g.lineTo(X(f), Y(lim(f))) : g.moveTo(X(f), Y(lim(f)))));
    g.strokeStyle = '#e0362e';
    g.lineWidth = 2;
    g.stroke();
    g.lineWidth = 1;
    // izmerjene komponente
    g.font = FONT_B;
    let lastY = -Infinity;                                   // oznake osi se ne prekrivajo (od zgoraj navzdol)
    for (const it of [...items].sort((a, b) => b.vPeak - a.vPeak)) {
      const x = X(it.f), y = Y(it.vPeak);
      g.fillStyle = AX_COL(it.k);
      g.beginPath(); g.arc(x, y, 4.5, 0, 2 * Math.PI); g.fill();
      lastY = Math.max(y + 4, lastY + 11);
      label(g, axName(it.k), x + 8, lastY, 'left', AX_COL(it.k));
    }
    g.font = FONT;
  }

  // ------------------------------------------------------------ nadzor in sprotno stanje
  function updateUi(now) {
    const fs = rateNow();
    $('accRate').textContent = fs ? `m/s² · ${nf(fs, 0)} Hz` : 'm/s²';
    // nadzor: senzor ne pošilja (več) vzorcev
    if (src && now - src.started > 2500 && now - lastSampleWall > 2500) {
      if (!ln) return failSrc('errAccNa', src.quiet);
      if (rec) { rec = null; toast(t('errAccStopped')); }
    }
    let info = srcMsg;
    if (src && fs) info = t(src.kind === 'demo' ? 'accSrcDemo' : src.kind === 'native' ? 'accSrcNative' : 'accSrcMotion', { fs: nf(fs, 0), nyq: nf(fs * 0.45, 0) });
    else if (src) info = t('accWaiting');
    else if (!info) info = t('accSrcOff');
    $('accSrcInfo').textContent = info;
    // senzor teče: gumb ga zažene znova (kot pri žiroskopu in mikrofonu)
    const sensOn = src?.kind === 'native' || src?.kind === 'motion', sensTxt = t(sensOn ? 'srcRestart' : 'srcStart');
    $('accSensorBtn').classList.toggle('on', sensOn);
    if ($('accSensorBtn').textContent !== sensTxt) $('accSensorBtn').textContent = sensTxt;

    const btn = $('accStart'), prog = $('accProg');
    if (rec?.phase === 'count' && now >= rec.end) { rec.phase = 'run'; rec.tStart = null; }
    if (rec?.phase === 'count') {
      const s = Math.ceil((rec.end - now) / 1000);
      btn.textContent = t('accCount', { s });
      btn.classList.add('busy');
      prog.hidden = false;
      prog.firstElementChild.style.width = '0%';
      setStatus(t('statusCount', { s }), 'rec');
    } else if (rec?.phase === 'run') {
      const done = rec.tStart === null ? 0 : (LT[(ln - 1) % RB] - rec.tStart) / rec.dur;
      btn.textContent = t('accRun', { s: nf(Math.max(0, rec.dur * (1 - done)), 0) });
      btn.classList.add('busy');
      prog.hidden = false;
      prog.firstElementChild.style.width = `${Math.min(100, done * 100)}%`;
      setStatus(t('statusMeas'), 'rec');
    } else {
      btn.textContent = t('accStart');
      btn.classList.remove('busy');
      prog.hidden = true;
      if (src) setStatus(t(src.kind === 'demo' ? 'statusAccDemo' : 'statusAcc', { fs: fs ? nf(fs, 0) : '…' }), 'on');
      else setStatus(t('statusNone'));
    }
  }

  function tick(now) {
    raf = requestAnimationFrame(tick);
    if (now - lastDraw >= 30) { lastDraw = now; drawLive(); }       // ~30-krat/s
    if (now - lastUi > 250) { lastUi = now; updateUi(now); }
  }

  // vklop/izklop osi na vseh grafih (vsaj ena ostane)
  $('accView').addEventListener('click', e => {
    const el = e.target.closest('.legend3 [data-ax]');
    if (!el) return;
    const k = el.dataset.ax, on = S.accAxes.includes(k);
    if (on && S.accAxes.length === 1) return;
    S.accAxes = AXES.filter(x => (x === k ? !on : S.accAxes.includes(x))).join('');
    save(); syncAxLegends(); drawLive(); drawCharts();
  });
  syncAxLegends();
  syncSpan();
  for (const b of $("accSpan").children) b.addEventListener("click", () => { S.accSpan = +b.dataset.s; save(); syncSpan(); drawLive(); });

  // ------------------------------------------------------------ nastavitve meritve
  function fillSelects() {
    const opt = (sel, items, val) => {
      sel.replaceChildren(...items.map(([v, l]) => { const o = document.createElement('option'); o.value = v; o.textContent = l; return o; }));
      sel.value = String(val);
    };
    opt($('accIso'), ISO_CLASSES.map(c => [c.id, t('iso_' + c.id)]), S.accIso);
    opt($('accDin'), DIN_LINES.map(l => [l.id, t('din_' + l.id)]), S.accDin);
    opt($('accPlace'), PLACES.map(p => [p, t('place_' + p)]), S.accPlace);
    opt($('accDur'), DURS.map(d => [d, `${d} s`]), S.accDur);
  }

  function syncProfile() {
    for (const b of document.querySelectorAll('#profSeg button')) b.classList.toggle('on', b.dataset.p === S.accProfile);
    $('profMachine').hidden = S.accProfile !== 'machine';
    $('profBuilding').hidden = S.accProfile !== 'building';
    $('profHint').innerHTML = t('profHint_' + S.accProfile);
  }

  for (const b of document.querySelectorAll('#profSeg button')) b.addEventListener('click', () => { S.accProfile = b.dataset.p; save(); syncProfile(); });
  $('accIso').addEventListener('change', e => { S.accIso = e.target.value; save(); });
  $('accDin').addEventListener('change', e => { S.accDin = +e.target.value; save(); });
  $('accPlace').addEventListener('change', e => { S.accPlace = e.target.value; save(); });
  $('accDur').addEventListener('change', e => { S.accDur = +e.target.value; save(); });
  $('accRpm').value = S.accRpm || '';
  $('accRpm').addEventListener('change', e => { const v = Math.round(+e.target.value); S.accRpm = v > 0 ? v : ''; e.target.value = S.accRpm; save(); });
  $('accName').value = S.accName || '';
  $('accName').addEventListener('input', e => { S.accName = e.target.value; save(); });
  $('accStart').addEventListener('click', startMeasure);
  $('accSensorBtn').addEventListener('click', () => startSensor(false));
  $('archPdf').addEventListener('click', () => makePdf().catch(e => toast(t('errPrint', { msg: e.message }))));
  $('archCsv').addEventListener('click', () => makeCsv().catch(e => toast(t('errPrint', { msg: e.message }))));
  $('archDel').addEventListener('click', () => deleteSel().catch(e => toast(e.message)));
  $('archList').addEventListener('click', e => {
    const chk = e.target.closest('[data-chk]');
    if (chk) {
      const id = +chk.dataset.chk;
      if (chk.checked) checked.add(id); else checked.delete(id);
      renderList();
      return;
    }
    const row = e.target.closest('.arch-row');
    if (row) select(+row.dataset.id);
  });
  $('accRes').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.qty) { S.accQty = b.dataset.qty; save(); renderResult(); }
    else if (b.dataset.scale) { S.accScale = b.dataset.scale; save(); renderResult(); }
    else if (b.dataset.act === 'pdf') { checked.clear(); makePdf().catch(er => toast(t('errPrint', { msg: er.message }))); }
    else if (b.dataset.act === 'csv') { checked.clear(); makeCsv().catch(er => toast(t('errPrint', { msg: er.message }))); }
  });

  // ------------------------------------------------------------ vmesnik za app.js
  let listLoaded = false;
  async function show(on) {
    shown = on;
    $('accView').hidden = !on;
    if (!on) {
      cancelAnimationFrame(raf);
      raf = 0;
      stopSrc();
      return;
    }
    if (!listLoaded) {
      listLoaded = true;
      await refreshList();
      if (!(await persistent())) toast(t('archMem'));
      if (list.length && !cur) await select(list[0].id);
    }
    renderResult();
    if (!raf) raf = requestAnimationFrame(tick);
    // v aplikaciji in v brskalnikih brez dovoljenja (Android) senzor kar zaženemo; iOS Safari čaka na dotik
    if (!src && (inApp() || !motionNeedsTap())) startSensor(true);
    else if (!src) { srcMsg = t('errAccTap'); }
    updateUi(performance.now());
  }

  function relabel() {
    fillSelects();
    syncProfile();
    $('accName').placeholder = t('namePh');
    $('accRpm').placeholder = t('rpmPh');
    renderList();
    if (shown) { renderResult(); updateUi(performance.now()); }
  }

  fillSelects();
  syncProfile();
  return {
    show, relabel, redraw: () => { if (shown) { drawLive(); drawCharts(); } },
    startDemo, startSensor, startMeasure,
    get state() { return { src: src?.kind, ln, rate: rateNow(), rec: rec?.phase, list, cur, S }; },
  };
}
