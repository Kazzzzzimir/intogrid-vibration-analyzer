// Način »Zvok«: hrup in zvok strojev z mikrofonom telefona. Sprotni nivo (LAF, LAeq, LAFmax, LCeq − LAeq)
// in spekter, meritev z nivoji, tercami in tonskimi komponentami, kalibracija ob pravem merilniku,
// shranjene meritve s PDF poročilom in CSV. Surov zvok se ne shrani – le izračunani nivoji in spekter.
import { BLOCK, DEF_CAL, F_MIN, INFRA, SndProc, WF_NC, aWeight, analyzeSnd, bandLabel, findTones, sndSummary, specDb, wfFmax, wfView } from './sound.js';
import { addMeasurement, deleteMeasurements, getData, listMeasurements, persistent } from './vibstore.js';
import { fileStamp } from './vibreport.js';
import { buildSndCsv, buildSndReportHtml } from './sndreport.js';
import { getLang, t } from './i18n.js';
import { FONT, FONT_B, PC, SYNC_LAG, drawSeries, esc, fitCanvas, fmtDate, fmtVars, hLine, label, nf, nfx, niceMax, niceStep, paintWf, tickLabel, vLine, waitText, wfLut } from './plot.js';
import { baroStats, createBaro, heightOf, heightTxt } from './baro.js';

const $ = id => document.getElementById(id);
const post = m => window.ReactNativeWebView?.postMessage(JSON.stringify(m));
const inApp = () => !!window.ReactNativeWebView;

const DURS = [5, 10, 30, 60, 120, 300];
const PROC_KEYS = { echoCancellation: 'procEc', noiseSuppression: 'procNs', autoGainControl: 'procAgc' };
const OCT = new Set([2, 4, 8, 16, 31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
const FTICKS = [2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const WF_SPAN = 10;                                        // živi slap: zadnjih 10 s

// zajem iz mikrofona: procesor v zvočni niti zbira bloke po BLOCK vzorcev in jih pošilja v glavno nit
const TAP_CODE = `class T extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(${BLOCK});this.n=0}
process(i){const c=i[0]&&i[0][0];if(c){for(let k=0;k<c.length;k++){this.b[this.n++]=c[k];if(this.n===${BLOCK}){this.port.postMessage(this.b,[this.b.buffer]);this.b=new Float32Array(${BLOCK});this.n=0}}}return true}}
registerProcessor('snd-tap',T)`;

// ---------------------------------------------------------------- demo (za preizkušanje iz konzole): transformator,
// ventilator s 6 lopaticami pri 1476 min⁻¹, gred 24,6 Hz, infrazvok 12 Hz in šum
const DEMO_FS = 48000;
function makeDemo() {
  let i = 0, lp = 0, lp2 = 0;
  const w = 2 * Math.PI;
  return n => {
    const x = new Float32Array(n);
    for (let j = 0; j < n; j++, i++) {
      const tt = i / DEMO_FS, wn = Math.random() * 2 - 1, ph = tt % 7;
      lp += 0.02 * (wn - lp);
      lp2 += 0.3 * (wn - lp2);
      x[j] = 0.02 * Math.sin(w * 100 * tt) + 0.009 * Math.sin(w * 200 * tt + 0.5) + 0.005 * Math.sin(w * 300 * tt + 1)
        + 0.006 * Math.sin(w * 147.6 * tt) + 0.002 * Math.sin(w * 295.2 * tt + 2)
        + 0.004 * Math.sin(w * 24.6 * tt + 0.3) + 0.03 * Math.sin(w * 12 * tt)
        + 0.05 * lp + 0.004 * lp2 + 0.0008 * wn
        + (ph < 0.6 ? 0.03 * Math.sin(w * 1800 * tt) * Math.sin(Math.PI * ph / 0.6) : 0);
    }
    return x;
  };
}

export function initSnd(ctx) {
  const { S, save, setStatus, toast, version } = ctx;
  const DEF = { sndDur: 10, sndName: '', sndCal: DEF_CAL, sndCalTs: 0, sndView: 'bands', sndW: 'z', sndBaroSpan: 60, sndBaroUnit: 'pa' };
  for (const k in DEF) if (S[k] === undefined || S[k] === null) S[k] = DEF[k];
  S.sndBaroSpan = 60;                                      // graf tlaka se ob vsakem zagonu odpre na 60 s (barometer da ~1 vrednost/s)
  const vibRef = () => { try { return ctx.vibRef?.() || null; } catch { return null; } };

  let src = null;                                          // { kind: 'mic'|'demo', fs, proc, started, stop, ac }
  let sp = null;                                           // SndProc
  let srcMsg = '', pending = null;
  let rec = null;                                          // { phase: 'count'|'run', end, dur }
  let shown = false, raf = 0, lastDraw = 0, lastNum = 0, lastUi = 0, lastData = 0, drawnVer = -1, liveTones = [];
  const baro = createBaro();                               // zračni tlak (le v aplikaciji)
  let lastBaro = 0, baroAmp = 0, baroRange = NaN;

  // ------------------------------------------------------------ viri
  function feed(x) {
    if (!sp) return;
    if (rec?.phase === 'count' && performance.now() >= rec.end) { rec.phase = 'run'; sp.startRec(); }
    sp.feed(x);
    lastData = performance.now();
    if (rec?.phase === 'run' && sp.recSeconds >= rec.dur) finishMeasure();
  }

  function stopSrc() {
    pending = null;
    src?.stop();
    src = null;
    sp = null;
    liveTones = [];
    if (rec) { rec = null; toast(t('accCancelled')); }
  }
  function failSrc(code, quiet) {
    stopSrc();
    srcMsg = t(code);
    if (!quiet) toast(srcMsg);
    updateUi(performance.now());
  }

  async function startMic(quiet = false) {
    if (src?.kind === 'mic' && src.ac.state === 'suspended') {   // iOS: zvok se zažene šele ob dotiku
      try { await src.ac.resume(); } catch { /* ostane ustavljen */ }
      updateUi(performance.now());
      return;
    }
    stopSrc();
    srcMsg = '';
    if (!navigator.mediaDevices?.getUserMedia) return failSrc('errMicNa', quiet);
    let ac;
    try { ac = new (window.AudioContext || window.webkitAudioContext)(); } catch { return failSrc('errMicNa', quiet); }
    const token = {};
    pending = token;
    const close = stream => { stream?.getTracks().forEach(tr => tr.stop()); ac.close().catch(() => {}); };
    let stream;
    try {
      // brez obdelave za govor (odmev, šum, samodejno ojačanje) – sicer so nivoji popačeni
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false,
      });
    } catch (e) {
      close(null);
      if (pending !== token) return;
      return failSrc(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? (window.__EMBED ? 'errMicDeniedApp' : 'errMicDenied') : 'errMicNa', quiet);
    }
    if (pending !== token || !shown) { close(stream); return; }
    const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
    const proc = Object.keys(PROC_KEYS).filter(k => settings[k] === true).map(k => PROC_KEYS[k]);
    const node = ac.createMediaStreamSource(stream), sink = ac.createGain();
    sink.gain.value = 0;
    sink.connect(ac.destination);
    let tap;
    try {
      const url = URL.createObjectURL(new Blob([TAP_CODE], { type: 'application/javascript' }));
      try { await ac.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      tap = new AudioWorkletNode(ac, 'snd-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
      tap.port.onmessage = e => feed(e.data);
    } catch {                                              // starejši brskalniki
      tap = ac.createScriptProcessor(BLOCK, 1, 1);
      tap.onaudioprocess = e => feed(new Float32Array(e.inputBuffer.getChannelData(0)));
    }
    if (pending !== token || !shown) { close(stream); return; }
    pending = null;
    node.connect(tap);
    tap.connect(sink);
    sp = new SndProc(ac.sampleRate);
    lastData = performance.now();
    src = {
      kind: 'mic', ac, fs: ac.sampleRate, proc, quiet, started: performance.now(),
      stop: () => { try { node.disconnect(); tap.disconnect(); } catch { /* že odklopljeno */ } close(stream); },
    };
    if (ac.state === 'suspended') { try { await ac.resume(); } catch { /* počaka na dotik */ } }
    updateUi(performance.now());
  }

  function startDemo() {
    stopSrc();
    srcMsg = '';
    const gen = makeDemo(), t0 = performance.now();
    let made = 0;
    sp = new SndProc(DEMO_FS);
    const id = setInterval(() => {
      const need = Math.floor((performance.now() - t0) / 1000 * DEMO_FS) - made;
      if (need > 0) { feed(gen(Math.min(need, DEMO_FS))); made += need; }
    }, 50);
    src = { kind: 'demo', fs: DEMO_FS, proc: [], started: performance.now(), stop: () => clearInterval(id), gen };
    updateUi(performance.now());
  }
  /** za preizkus: takoj obdela `sec` sekund demo zvoka */
  function feedDemo(sec) {
    if (src?.kind !== 'demo') startDemo();
    const n = Math.round(sec * DEMO_FS);
    for (let i = 0; i < n && src; i += 4800) feed(src.gen(Math.min(4800, n - i)));
  }

  // ------------------------------------------------------------ meritev
  async function startMeasure() {
    if (rec) { rec = null; sp?.stopRec(); updateUi(performance.now()); return; }   // drugi pritisk = prekliči
    if (!src) await startMic(false);
    if (!src) return;
    rec = { phase: 'count', end: performance.now() + 3000, dur: +S.sndDur };
    updateUi(performance.now());
  }

  async function finishMeasure() {
    rec = null;
    const data = sp?.stopRec();
    updateUi(performance.now());
    if (!data?.hi) return toast(t('eShort'));
    // zračni tlak med meritvijo (ura zaslona; barometer da ~1 vrednost/s, zato še 1 s pred začetkom)
    const nowS = performance.now() / 1000, bw = baro.range(nowS - data.hist.length * data.dt, nowS, 1);
    if (bw.p.length) {
      if (baro.ref > 0) bw.ref = Math.round(baro.ref * 1e4) / 1e4;   // ničla višine ob meritvi
      data.baro = bw;
    }
    const meta = {
      kind: 'snd', ts: Date.now(), name: (S.sndName || '').trim() || t('defName', { n: list.length + 1 }),
      src: src?.kind || 'demo', demo: src?.kind === 'demo', fs: data.fs, dur: data.hist.length * data.dt,
      cal: +S.sndCal, calOk: !!S.sndCalTs, proc: src?.proc || [],
    };
    meta.sum = sndSummary(analyzeSnd(meta, data));
    let id;
    try { id = await addMeasurement(meta, data); } catch (e) { toast(t('errSave', { msg: e.message })); return; }
    await refreshList();
    cur = { meta: { ...meta, id }, data };
    analyzeCur();
    renderResult();
    renderList();
    $('sndRes').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ------------------------------------------------------------ kalibracija (prištevek: dB = dBFS + cal)
  function calibrate() {
    const ref = parseFloat(String($('sndCalRef').value).replace(',', '.'));
    if (!(ref > 10 && ref < 150)) { toast(t('sndCalBad')); return; }
    const now = sp?.recentLeqA(5);
    if (!Number.isFinite(now)) { toast(t('sndCalNeedMic')); return; }
    S.sndCal = Math.round((ref - now) * 10) / 10;
    S.sndCalTs = Date.now();
    save();
    toast(t('sndCalOk', { cal: nf(S.sndCal, 1) }));
    updateCal();
  }
  function resetCal() {
    S.sndCal = DEF_CAL;
    S.sndCalTs = 0;
    save();
    updateCal();
  }
  function updateCal() {
    const st = $('sndCalState');
    st.textContent = S.sndCalTs ? t('sndCalDone', { date: fmtDate(S.sndCalTs), cal: nf(S.sndCal, 1) }) : t('sndCalNone');
    st.classList.toggle('warn', !S.sndCalTs);
    $('sndCalReset').disabled = !S.sndCalTs;
  }

  // ------------------------------------------------------------ shranjene meritve
  let list = [], cur = null, armedDel = 0;
  const checked = new Set();

  function analyzeCur() {
    if (!cur) return;
    const v = vibRef();
    cur.res = analyzeSnd(cur.meta, cur.data, v?.f || []);
    cur.vibName = v?.name || '';
  }

  async function refreshList() {
    try { list = await listMeasurements('snd'); } catch { list = []; }
    for (const id of [...checked]) if (!list.some(m => m.id === id)) checked.delete(id);
    renderList();
  }

  async function select(id) {
    const meta = list.find(m => m.id === id);
    if (!meta) return;
    const data = await getData(id);
    if (!data) return toast(t('errMissing'));
    cur = { meta, data };
    analyzeCur();
    renderResult();
    renderList();
  }

  const keyText = m => (m.sum ? `LAeq ${nf(m.sum.laeq, 1)} dB(A) · LCeq ${nf(m.sum.lceq, 1)} dB(C)` : '');

  function renderList() {
    const el = $('sndArchList');
    $('sndArchCount').textContent = list.length ? String(list.length) : '';
    if (!list.length) el.innerHTML = `<p class="hint">${t('archEmpty')}</p>`;
    else {
      el.innerHTML = list.map(m => `<div class="arch-row${cur?.meta.id === m.id ? ' on' : ''}" data-id="${m.id}">
  <input type="checkbox" data-chk="${m.id}"${checked.has(m.id) ? ' checked' : ''} aria-label="${esc(t('archCheck'))}">
  <div class="arch-txt"><div class="arch-name">${esc(m.name)}${m.demo ? ' <span class="tag">DEMO</span>' : ''}</div>
  <div class="dim">${fmtDate(m.ts)} · ${nf(m.dur, 0)} s · ${esc(keyText(m))}</div></div>
</div>`).join('');
    }
    const n = checked.size || (cur ? 1 : 0);
    for (const id of ['sndArchPdf', 'sndArchCsv', 'sndArchDel']) $(id).disabled = !n;
    $('sndArchDel').textContent = armedDel > performance.now() ? t('archDelSure', { n }) : t('archDel');
    $('sndArchHint').textContent = checked.size ? t('archChecked', { n: checked.size }) : t('archHint');
  }

  const targetIds = () => (checked.size ? [...checked] : cur ? [cur.meta.id] : []);
  async function itemsFor(ids) {
    const out = [], v = vibRef();
    for (const id of ids) {
      const meta = list.find(m => m.id === id) || (cur?.meta.id === id ? cur.meta : null);
      if (!meta) continue;
      const data = cur?.meta.id === id ? cur.data : await getData(id);
      if (data) out.push({ meta, data, res: analyzeSnd(meta, data, v?.f || []) });
    }
    return out.sort((a, b) => a.meta.ts - b.meta.ts);
  }

  async function makePdf() {
    const items = await itemsFor(targetIds());
    if (!items.length) return;
    const html = buildSndReportHtml(items, { version });
    const name = `zvok-porocilo-${fileStamp(new Date())}.pdf`;
    if (inApp()) { post({ type: 'report', html, name }); return; }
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
    const text = buildSndCsv(items);
    const name = `zvok-${fileStamp(new Date())}.csv`;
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
    if (armedDel < performance.now()) {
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
  const d1 = v => (Number.isFinite(v) ? nfx(v, 1) : '–');           // vedno ena decimalka (širina se ne spreminja)
  const fHz = f => nfx(f, f < 20 ? 2 : f < 1000 ? 1 : 0);          // frekvenca tona: natančnost po ločljivosti
  const metric = (l, v, u = '', note = '') =>
    `<div class="metric"><div class="metric-l">${l}</div><div class="metric-v">${v}${u ? `<span class="metric-u"> ${u}</span>` : ''}</div>${note ? `<div class="metric-n">${note}</div>` : ''}</div>`;

  function tonesHtml(r) {
    if (!r.tones.length) return `<h3 class="sub-h">${t('sndTonesH')}</h3><p class="hint">${t('sndNoTones')}</p>`;
    const rows = r.tones.map(tn => {
      const notes = [tn.n50 ? t('toneMains', { n: tn.n50 }) : '', tn.infra ? t('toneInfra') : '', tn.vib ? t('toneVib') : ''].filter(Boolean).join(' · ');
      return `<tr><td>${fHz(tn.f)}</td><td>${d1(tn.db)}</td><td>${nf(tn.prom, 0)}</td><td class="note">${esc(notes)}</td></tr>`;
    }).join('');
    const vibNote = r.tones.some(tn => tn.vib) && cur.vibName ? `<p class="hint">${esc(t('sndVibRef', { name: cur.vibName }))}</p>` : '';
    return `<h3 class="sub-h">${t('sndTonesH')}</h3><div class="tablewrap"><table class="axtab">
<tr><th>f</th><th>${t('thLevel')}</th><th>${t('thProm')}</th><th class="note">${t('thNote')}</th></tr>
<tr class="units"><th>Hz</th><th>dB</th><th>dB</th><th></th></tr>${rows}</table></div>${vibNote}`;
  }

  /** zračni tlak med meritvijo (le meritve iz aplikacije) */
  function baroLine(d) {
    const st = baroStats(d.baro);
    if (!st) return '';
    const s = t('sndBaroRes', { p: nfx(st.mean, 1), d: paTxt((st.max - st.min) * 100), m: nfx(st.dh, 2) }) +
      (Number.isFinite(st.h) ? ' ' + t('sndBaroResH', { h: heightTxt(st.h) }) : '');
    return `<p class="hint">${esc(s)}</p>`;
  }
  const paTxt = v => nfx(v, v < 10 ? 1 : 0);

  function warningsHtml(r, meta) {
    const w = r.warnings.map(x => t(x.code, fmtVars(x.vars)));
    if (meta.demo) w.unshift(t('wDemo'));
    return w.length ? `<ul class="warns">${w.map(s => `<li>${esc(s)}</li>`).join('')}</ul>` : '';
  }

  function renderResult() {
    const el = $('sndRes');
    if (!cur) {
      el.innerHTML = `<section class="card"><div class="card-head"><h2 class="card-title">${t('accResH')}</h2></div><p class="hint">${t('sndNoRes')}</p></section>`;
      return;
    }
    const { meta, res: r } = cur;
    const info = `${fmtDate(meta.ts)} · ${nf(meta.dur, 0)} s · ${nf(meta.fs / 1000, 1)} kHz`;
    const view = S.sndView === 'wf' && !cur.data.wf ? 'fft' : S.sndView;   // starejše meritve nimajo slapa
    const seg = (attr, opts, val) => `<div class="seg-sm">${opts.map(([v, l]) => `<button data-${attr}="${v}" class="${v === val ? 'on' : ''}">${l}</button>`).join('')}</div>`;
    el.innerHTML = `
<section class="card">
  <div class="card-head"><h2 class="card-title">${esc(meta.name)}</h2><span class="dim">${info}</span></div>
  ${r.lcla > 20 ? `<div class="verdict zC">${esc(t('sndLfVerdict', { d: nf(r.lcla, 1) }))}</div>` : ''}
  <div class="metrics">${
    metric('LAeq', d1(r.laeq), 'dB(A)', t('mLAeqN')) + metric('LAFmax', d1(r.lafmax), 'dB(A)', t('mLAFmaxN')) +
    metric('LCeq', d1(r.lceq), 'dB(C)', t('mLCeqN')) + metric('LZpeak', d1(r.lzpk), 'dB', t('mLZpkN')) +
    metric('LAF10', d1(r.l10), 'dB(A)', t('mL10N')) + metric('LAF90', d1(r.l90), 'dB(A)', t('mL90N')) +
    metric('LCeq − LAeq', d1(r.lcla), 'dB', t(r.lcla > 20 ? 'mLclaHi' : 'mLclaN')) + metric('LAFmin', d1(r.lafmin), 'dB(A)', t('mLAFminN'))}</div>
  ${meta.calOk ? `<p class="hint">${esc(t('sndCalUsed', { cal: nf(meta.cal, 1) }))}</p>` : ''}
  ${baroLine(cur.data)}
  ${tonesHtml(r)}
  ${warningsHtml(r, meta)}
  <div class="btn-row"><button class="ghost" data-act="pdf">${t('btnPdf')}</button><button class="ghost" data-act="csv">${t('btnCsv')}</button></div>
</section>
<section class="card">
  <div class="card-head"><h2 class="card-title">${t('sndTimeH')}</h2></div>
  <canvas id="sndTime" class="plot"></canvas>
  <div class="legend3"><span class="lg lz">LAF</span><span class="lg lacc">LAeq</span><span class="dim">dB(A)</span></div>
</section>
<section class="card">
  <div class="card-head"><h2 class="card-title">${t('specH')}</h2><div class="head-segs">${
    seg('view', [['bands', t('sndBands')], ['fft', 'FFT'], ...(cur.data.wf ? [['wf', t('sndWf')]] : [])], view)}${seg('w', [['z', 'Z'], ['a', 'A']], S.sndW)}</div></div>
  <canvas id="sndSpec" class="plot${view === 'wf' ? ' wf-tall' : ''}"></canvas>
  <p class="hint">${view === 'bands' ? t('sndBandsHint') : view === 'wf' ? t('sndWfHint') : t('sndFftHint', { fmax: nf(cur.data.fs / 2 * 0.92 / 1000, 1), df: nf(cur.data.hiDf, 2), dfl: nf(cur.data.loDf, 2) })}</p>
</section>`;
    drawCharts();
  }

  // ------------------------------------------------------------ grafi
  const logX = (fmin, fmax, L, W) => f => L + (Math.log10(Math.max(fmin, f) / fmin) / Math.log10(fmax / fmin)) * W;
  const fLabel = f => (f >= 1000 ? `${f / 1000}k` : String(f));

  /** os frekvenc (log) z mrežo in osenčenim infrazvokom */
  function freqAxis(g, X, fmax, T, base, h, L) {
    g.fillStyle = PC.band;
    g.globalAlpha = 0.45;
    g.fillRect(X(F_MIN), T, X(INFRA) - X(F_MIN), base - T);
    g.globalAlpha = 1;
    g.strokeStyle = PC.grid;
    for (const f of FTICKS) {
      if (f > fmax) break;
      const x = X(f);
      vLine(g, x, T, base);
      label(g, fLabel(f), x, h - 4, f === F_MIN ? 'left' : 'center');
    }
    label(g, '[Hz]', L - 4, h - 4, 'right');
    label(g, t('toneInfra'), X(F_MIN) + 3, T + 11, 'left');
  }

  function dbAxis(g, lo, hi, Y, L, W) {
    g.strokeStyle = PC.grid;
    const step = hi - lo > 60 ? 20 : 10;
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) { hLine(g, L, L + W, Y(v)); label(g, String(v), L - 4, Y(v) + 4, 'right'); }
  }

  /** črta spektra; pri več razdelkih na piksel se nariše njihov največji (ovojnica vrhov) */
  function specLine(g, seg, X, Y, xMax, wA) {
    if (!seg) return;
    let cx = null, cy = Infinity, started = false;
    g.beginPath();
    const flush = () => { if (cx !== null) { if (started) g.lineTo(cx, cy); else g.moveTo(cx, cy); started = true; } };
    for (let i = 0; i < seg.d.length; i++) {
      const f = (seg.k0 + i) * seg.df;
      if (f < F_MIN) continue;
      const x = Math.round(X(f));
      if (x > xMax) break;
      const y = Y(seg.d[i] + (wA ? aWeight(f) : 0));
      if (x === cx) { if (y < cy) cy = y; } else { flush(); cx = x; cy = y; }
    }
    flush();
    g.stroke();
  }

  /** spekter (FFT) v dB z oznakami tonskih komponent */
  function drawFft(c, sd, fmax, tones, wA, emptyMsg) {
    if (!c?.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 38, R = 8, T = 16, B = 22, W = w - L - R, H = h - T - B, base = T + H;
    const X = logX(F_MIN, fmax, L, W);
    let mx = -Infinity;
    for (const s of [sd?.lo, sd?.hi]) if (s) for (let i = 0; i < s.d.length; i++) { const f = (s.k0 + i) * s.df; if (f >= F_MIN) mx = Math.max(mx, s.d[i] + (wA ? aWeight(f) : 0)); }
    const top = Number.isFinite(mx) ? Math.ceil((mx + 3) / 10) * 10 : 80, bot = top - 70;
    const Y = v => base - Math.max(0, Math.min(1, (v - bot) / (top - bot))) * H;
    freqAxis(g, X, fmax, T, base, h, L);
    dbAxis(g, bot, top, Y, L, W);
    if (!sd || (!sd.hi && !sd.lo)) return waitText(g, L + W / 2 + L / 2, T + H / 2, emptyMsg);
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.lineWidth = 1.2;
    g.lineJoin = 'round';
    g.strokeStyle = PC.z;
    specLine(g, sd.lo, X, Y, L + W, wA);
    specLine(g, sd.hi, X, Y, L + W, wA);
    g.restore();
    // oznake tonskih komponent (najmočnejše najprej, brez prekrivanja)
    g.font = FONT_B;
    const used = [];
    for (const tn of tones) {
      const x = X(tn.f), y = Y(tn.db + (wA ? aWeight(tn.f) : 0)), txt = `${nfx(tn.f, tn.f < 20 ? 2 : tn.f < 1000 ? 1 : 0)} Hz`, tw = g.measureText(txt).width;
      const lx = Math.min(L + W - tw / 2, Math.max(L + tw / 2, x)), ly = Math.max(T + 9, y - 6);
      if (used.some(u => Math.abs(u.x - lx) < (u.w + tw) / 2 + 4 && Math.abs(u.y - ly) < 12)) continue;
      used.push({ x: lx, y: ly, w: tw });
      g.fillStyle = PC.accent;
      g.beginPath(); g.arc(x, y, 2.5, 0, 2 * Math.PI); g.fill();
      label(g, txt, lx, ly, 'center', PC.accent);
    }
    g.font = FONT;
  }

  /** tercni spekter: stolpci, infrazvok osenčen */
  function drawBands(c, bands, wA) {
    if (!c?.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 38, R = 8, T = 10, B = 22, W = w - L - R, H = h - T - B, base = T + H;
    if (!bands.length) return;
    const val = b => (wA ? b.a : b.z), vals = bands.map(val).filter(Number.isFinite);
    const top = Math.ceil((Math.max(...vals) + 3) / 10) * 10, bot = Math.max(top - 80, Math.floor((Math.min(...vals) - 5) / 10) * 10);
    const Y = v => base - Math.max(0, Math.min(1, (v - bot) / (top - bot))) * H;
    const bw = W / bands.length, nInfra = bands.filter(b => b.infra).length;
    if (nInfra) {
      g.fillStyle = PC.band;
      g.globalAlpha = 0.45;
      g.fillRect(L, T, nInfra * bw, H);
      g.globalAlpha = 1;
      label(g, t('toneInfra'), L + 3, T + 11, 'left');
    }
    dbAxis(g, bot, top, Y, L, W);
    bands.forEach((b, i) => {
      const x = L + i * bw, v = val(b);
      if (Number.isFinite(v) && v > bot) {
        g.fillStyle = b.infra ? PC.faded : PC.z;
        g.fillRect(x + bw * 0.15, Y(v), bw * 0.7, base - Y(v));
      }
      if (OCT.has(b.nom)) label(g, bandLabel(b.nom, getLang() === 'sl' ? ',' : '.'), x + bw / 2, h - 4, 'center');
    });
    label(g, '[Hz]', L - 4, h - 4, 'right');
  }

  /** potek LAF in LAeq */
  function drawTime(c, r) {
    if (!c?.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 38, R = 8, T = 8, B = 22, W = w - L - R, H = h - T - B, base = T + H;
    const n = r.hist.length, dur = n * r.dt;
    const lo = Math.floor((r.lafmin - 3) / 10) * 10, hi = Math.ceil((r.lafmax + 3) / 10) * 10;
    const Y = v => base - Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * H, X = s => L + (s / dur) * W;
    dbAxis(g, lo, hi, Y, L, W);
    const step = niceStep(dur, Math.max(2, Math.floor(W / 70)));
    g.strokeStyle = PC.grid;
    for (let s = 0; s <= dur + 1e-9; s += step) {
      const x = X(s);
      vLine(g, x, T, base);
      label(g, tickLabel(s), x, h - 4, s === 0 ? 'left' : x > L + W - 12 ? 'right' : 'center');
    }
    label(g, '[s]', L - 4, h - 4, 'right');
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.strokeStyle = PC.z;
    g.lineWidth = 1.2;
    g.beginPath();
    for (let i = 0; i < n; i++) g.lineTo(X((i + 1) * r.dt), Y(r.hist[i] + r.cal));
    g.stroke();
    g.setLineDash([5, 4]);
    g.strokeStyle = PC.accent;
    hLine(g, L, L + W, Y(r.laeq));
    g.setLineDash([]);
    g.restore();
  }

  function drawCharts() {
    if (!cur?.res || !shown) return;
    const r = cur.res, d = cur.data, wA = S.sndW === 'a';
    drawTime($('sndTime'), r);
    if (S.sndView === 'bands') drawBands($('sndSpec'), r.bands, wA);
    else if (S.sndView === 'wf' && d.wf) drawWf($('sndSpec'), { ...wfView(d.wf, r.cal, wA), unit: wA ? 'dB(A)' : 'dB' });
    else drawFft($('sndSpec'), specDb(d.hi, d.hiDf, d.lo, d.loDf, r.cal), d.fs / 2 * 0.92, r.tones, wA, '');
  }

  function drawLive() {
    const c = $('sndLive');
    const fs = sp?.fs || 48000;
    const sd = sp?.hiLive || sp?.loLive ? specDb(sp.hiLive, sp.hiDf, sp.loLive, sp.loDf, +S.sndCal) : null;
    drawFft(c, sd, fs / 2 * 0.92, liveTones, false, src ? t('sndWaiting') : srcMsg || t('sndSrcOff'));
    // živi slap: zadnjih 10 s, lestvica 70 dB pod najglasnejšim vidnim
    const rows = sp?.wf || [], rate = sp?.wfRate || 12, cal = +S.sndCal, m = Math.min(rows.length, Math.round(WF_SPAN * rate));
    let mx = -Infinity;
    for (let i = rows.length - m; i < rows.length; i++) { const r = rows[i]; for (let k = 0; k < r.length; k++) if (r[k] > mx) mx = r[k]; }
    const top = Number.isFinite(mx) ? Math.ceil((mx + cal + 3) / 10) * 10 : 80;
    drawWf($('sndWf'), {
      rows: i => rows[i], n: rows.length, nc: WF_NC, rate, span: WF_SPAN, live: true, fmax: wfFmax(fs), add: cal, top, bot: top - 70,
      empty: src ? t('sndWaiting') : srcMsg || t('sndSrcOff'),
    });
  }

  /** slap (spektrogram) na platno; barvna lestvica se prilagodi temi */
  let lut = null, lutBg = '';
  function drawWf(c, o) {
    if (!c?.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    if (lutBg !== PC.panel || !lut) { lutBg = PC.panel; lut = wfLut(PC.panel); }
    paintWf(g, w, h, { fmin: F_MIN, infra: INFRA, ticks: FTICKS, col: { lut, grid: PC.grid, text: PC.muted, band: PC.bandLine }, ...o });
  }

  /**
   * zračni tlak: odmik od povprečja vidnega okna (Pa) ali višina glede na ničlo (m; dokler ničle ni, glede na povprečje okna);
   * desni rob na uri zaslona kot pri drugih živih grafih
   */
  function drawBaro() {
    const c = $('sndBaroPlot');
    if (!c?.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    g.lineWidth = 1;
    const L = 38, R = 6, T = 8, B = 22, W = w - L - R, H = h - T - B, span = S.sndBaroSpan;
    const right = performance.now() / 1000 - SYNC_LAG, off = baro.off, bt = baro.t, bp = baro.p, n = bt.length;
    let i0 = n;                                            // prvi vidni vzorec (in še en levo od roba)
    if (off !== null) { while (i0 > 0 && bt[i0 - 1] + off >= right - span) i0--; if (i0 > 0) i0--; }
    const m = S.sndBaroUnit === 'm', k = n - i0;
    let sum = 0, lo = Infinity, hi = -Infinity;
    for (let i = i0; i < n; i++) { sum += bp[i]; lo = Math.min(lo, bp[i]); hi = Math.max(hi, bp[i]); }
    const mean = k ? sum / k : 0, base = baro.ref > 0 ? baro.ref : mean;
    baroRange = k ? (m ? heightOf(lo, hi) : (hi - lo) * 100) : NaN;
    const dev = new Float32Array(k);
    let amp = 0;
    for (let i = i0; i < n; i++) { const v = m ? heightOf(bp[i], base) : (bp[i] - mean) * 100; dev[i - i0] = v; amp = Math.max(amp, Math.abs(v)); }
    baroAmp = Math.max(amp, baroAmp * 0.98);
    const max = niceMax(Math.max(baroAmp, m ? 0.2 : 2) * 1.1);   // najmanj ±2 Pa oz. ±0,2 m
    const Y = v => T + (1 - (Math.max(-max, Math.min(max, v)) + max) / (2 * max)) * H;
    const ys = niceStep(max, 3);                           // okrogli koraki (npr. 1 Pa pri ±2,5 Pa, 0,1 m pri ±0,25 m)
    for (let v = -Math.floor(max / ys + 1e-9) * ys; v <= max + 1e-9; v += ys) {
      const q = Math.round(v / ys) * ys;
      g.strokeStyle = q === 0 ? PC.muted : PC.grid;
      hLine(g, L, L + W, Y(q));
      label(g, tickLabel(q), L - 4, Y(q) + 4, 'right');
    }
    const mins = span > 60, step = span <= 10 ? 2 : span <= 60 ? 10 : 120;
    g.strokeStyle = PC.grid;
    for (let k = 0; k <= span + 1e-9; k += step) {
      const x = L + W * (1 - k / span);
      vLine(g, x, T, T + H);
      label(g, k === 0 ? '0' : tickLabel(-(mins ? k / 60 : k)), x, h - 4, k === 0 ? 'right' : k > span - 1e-9 ? 'left' : 'center');
    }
    label(g, mins ? '[min]' : '[s]', L - 4, h - 4, 'right');
    if (n - i0 < 2) return waitText(g, w, T + H / 2, t(baro.err ? 'sndBaroNa' : 'sndBaroWait'));
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.strokeStyle = PC.z;
    g.lineWidth = 1.2;
    g.lineJoin = 'round';
    drawSeries(g, dev, 0, n - i0, i => L + W * (1 - (right - bt[i + i0] - off) / span), Y);
    g.restore();
  }

  /** kartica tlaka: vidna le v aplikaciji; stanje barometra in stikalo okna */
  function baroUi(now) {
    const card = $('sndBaroCard');
    card.hidden = !inApp();
    if (card.hidden) return;
    let txt, warn = false;
    if (baro.err) { txt = t('sndBaroNa'); warn = true; }
    else if (!baro.on) txt = t('sndBaroOff');
    else if (!baro.n) { warn = now - baro.since > 5000; txt = t(warn ? 'sndBaroNoData' : 'sndBaroWait'); }
    else txt = t(S.sndBaroUnit === 'm' ? 'sndBaroInfoM' : 'sndBaroInfo', { r: nf(baro.rate(), 1) });
    const el = $('sndBaroInfo');
    if (el.textContent !== txt) el.textContent = txt;
    el.classList.toggle('warn', warn);
    for (const b of $('sndBaroSpan').children) b.classList.toggle('on', +b.dataset.s === S.sndBaroSpan);
    for (const b of $('sndBaroUnit').children) b.classList.toggle('on', b.dataset.u === S.sndBaroUnit);
    $('sndBaroZero').disabled = !baro.n;
    const age = (now - baro.refAt) / 60000, zn = baro.ref > 0 ? (age < 1 ? t('sndBaroZeroNow') : t('sndBaroZeroAgo', { n: nf(Math.floor(age), 0) })) : '';
    if ($('sndBaroZeroN').textContent !== zn) $('sndBaroZeroN').textContent = zn;
  }

  /** skupna moč sprotnega spektra (za mejo tonskih komponent) */
  function liveTotal() {
    let s = 0;
    for (let k = 1; k < sp.hiLive.length; k++) s += sp.hiLive[k];
    return s / 1.5;
  }

  function updateNumbers() {
    const v = sp?.live, cal = +S.sndCal, f = x => (Number.isFinite(x) ? nfx(x + cal, 1) : '–');
    $('sndLaf').textContent = f(v?.laf);
    $('sndLeq').textContent = f(v?.laeq);
    $('sndMax').textContent = f(v?.lafmax);
    $('sndLcla').textContent = Number.isFinite(v?.laeq) && Number.isFinite(v?.lceq) ? nfx(v.lceq - v.laeq, 1) : '–';
    $('sndLeqN').textContent = v?.secs ? t('sndSince', { s: nf(v.secs, 0) }) : t('sndSinceNone');
    $('sndBaroP').textContent = baro.n ? nfx(baro.last, 1) : '–';
    const m = S.sndBaroUnit === 'm';
    $('sndBaroD').textContent = Number.isFinite(baroRange) && baro.n > 1 ? (m ? nfx(baroRange, 2) : paTxt(baroRange)) : '–';
    $('sndBaroDU').textContent = m ? ' m' : ' Pa';
    $('sndBaroHt').textContent = heightTxt(baro.height());
  }

  // ------------------------------------------------------------ nadzor in sprotno stanje
  function updateUi(now) {
    const fs = src?.fs;
    $('sndRate').textContent = fs ? `${nf(fs / 1000, 1)} kHz` : '';
    if (src?.kind === 'mic' && src.ac.state !== 'suspended' && now - src.started > 3000 && now - lastData > 3000) {
      if (!sp?.samples) return failSrc('errMicNa', src.quiet);
      if (rec) { rec = null; sp.stopRec(); toast(t('errMicStopped')); }
    }
    let info, warn = false;
    if (src?.kind === 'mic' && src.ac.state === 'suspended') { info = t('errMicTap'); warn = true; }
    else if (src && sp?.samples) {
      const k = nf(fs / 1000, 1);
      if (src.kind === 'demo') info = t('sndSrcDemo', { fs: k });
      else if (src.proc.length) { info = t('sndSrcMicProc', { fs: k, list: src.proc.map(p => t(p)).join(', ') }); warn = true; }
      else info = t('sndSrcMic', { fs: k });
    } else if (src) info = t('sndWaiting');
    else { info = srcMsg || t('sndSrcOff'); warn = !!srcMsg; }
    const si = $('sndSrcInfo');
    si.textContent = info;
    si.classList.toggle('warn', warn);
    // mikrofon teče: gumb ga zažene znova (kot pri žiroskopu in pospeškometru); ustavljen zvok (iOS) le nadaljuje
    const micOn = src?.kind === 'mic' && src.ac.state !== 'suspended', micTxt = t(micOn ? 'srcRestart' : 'srcStart');
    $('sndMicBtn').classList.toggle('on', micOn);
    if ($('sndMicBtn').textContent !== micTxt) $('sndMicBtn').textContent = micTxt;

    const btn = $('sndStart'), prog = $('sndProg');
    if (rec?.phase === 'count' && now >= rec.end && sp) { rec.phase = 'run'; sp.startRec(); }
    if (rec?.phase === 'count') {
      const s = Math.ceil((rec.end - now) / 1000);
      btn.textContent = t('accCount', { s });
      btn.classList.add('busy');
      prog.hidden = false;
      prog.firstElementChild.style.width = '0%';
      setStatus(t('statusCount', { s }), 'rec');
    } else if (rec?.phase === 'run') {
      const done = Math.min(1, (sp?.recSeconds || 0) / rec.dur);
      btn.textContent = t('accRun', { s: nf(Math.max(0, rec.dur * (1 - done)), 0) });
      btn.classList.add('busy');
      prog.hidden = false;
      prog.firstElementChild.style.width = `${done * 100}%`;
      setStatus(t('statusMeas'), 'rec');
    } else {
      btn.textContent = t('accStart');
      btn.classList.remove('busy');
      prog.hidden = true;
      if (src) setStatus(t(src.kind === 'demo' ? 'statusSndDemo' : 'statusSnd', { fs: nf(fs / 1000, 1) }), 'on');
      else setStatus(t('statusNone'));
    }
  }

  function tick(now) {
    raf = requestAnimationFrame(tick);
    if (now - lastNum > 150) { lastNum = now; updateNumbers(); }
    const ver = sp?.hiVer ?? -1;
    if (ver !== drawnVer || now - lastDraw > 1000) {
      if (ver !== drawnVer && sp?.hiLive) liveTones = findTones(sp.hiLive, sp.hiDf, INFRA, sp.fs * 0.45, 3, 10, liveTotal() * 1e-6).map(x => ({ f: x.f, db: 10 * Math.log10(x.p) + +S.sndCal }));
      drawnVer = ver;
      lastDraw = now;
      drawLive();
    }
    if (now - lastUi > 250) { lastUi = now; updateUi(now); baroUi(now); }
    if (now - lastBaro > 33 && !$('sndBaroCard').hidden) { lastBaro = now; drawBaro(); }
  }

  // ------------------------------------------------------------ nastavitve in dogodki
  function fillSelects() {
    const sel = $('sndDur');
    sel.replaceChildren(...DURS.map(d => { const o = document.createElement('option'); o.value = d; o.textContent = d >= 60 ? `${d / 60} min` : `${d} s`; return o; }));
    sel.value = String(S.sndDur);
  }

  $('sndDur').addEventListener('change', e => { S.sndDur = +e.target.value; save(); });
  $('sndName').value = S.sndName || '';
  $('sndName').addEventListener('input', e => { S.sndName = e.target.value; save(); });
  $('sndStart').addEventListener('click', startMeasure);
  $('sndMicBtn').addEventListener('click', () => startMic(false));
  $('sndResetBtn').addEventListener('click', () => { sp?.resetLive(); updateNumbers(); });
  $('sndBaroSpan').addEventListener('click', e => {
    const b = e.target.closest('button[data-s]');
    if (!b) return;
    S.sndBaroSpan = +b.dataset.s;
    save();
    baroAmp = 0;
    baroUi(performance.now());
    drawBaro();
  });
  $('sndBaroUnit').addEventListener('click', e => {
    const b = e.target.closest('button[data-u]');
    if (!b) return;
    S.sndBaroUnit = b.dataset.u;
    save();
    baroAmp = 0;
    baroUi(performance.now());
    drawBaro();
    updateNumbers();
  });
  $('sndBaroZero').addEventListener('click', () => {
    if (!baro.zero()) return;
    baroAmp = 0;
    baroUi(performance.now());
    drawBaro();
    updateNumbers();
  });
  $('sndCalBtn').addEventListener('click', calibrate);
  $('sndCalReset').addEventListener('click', resetCal);
  $('sndArchPdf').addEventListener('click', () => makePdf().catch(e => toast(t('errPrint', { msg: e.message }))));
  $('sndArchCsv').addEventListener('click', () => makeCsv().catch(e => toast(t('errPrint', { msg: e.message }))));
  $('sndArchDel').addEventListener('click', () => deleteSel().catch(e => toast(e.message)));
  $('sndArchList').addEventListener('click', e => {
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
  $('sndRes').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.view) { S.sndView = b.dataset.view; save(); renderResult(); }
    else if (b.dataset.w) { S.sndW = b.dataset.w; save(); renderResult(); }
    else if (b.dataset.act === 'pdf') { checked.clear(); makePdf().catch(er => toast(t('errPrint', { msg: er.message }))); }
    else if (b.dataset.act === 'csv') { checked.clear(); makeCsv().catch(er => toast(t('errPrint', { msg: er.message }))); }
  });

  // ------------------------------------------------------------ vmesnik za app.js
  let listLoaded = false;
  async function show(on) {
    shown = on;
    $('sndView').hidden = !on;
    if (!on) {
      cancelAnimationFrame(raf);
      raf = 0;
      stopSrc();
      baro.stop();
      return;
    }
    if (!src) startMic(true);                              // znotraj dotika zavihka (iOS: zvok le ob dotiku)
    if (inApp() && !baro.on) { baro.start(); baroAmp = 0; }
    baroUi(performance.now());
    updateCal();
    if (!listLoaded) {
      listLoaded = true;
      await refreshList();
      if (!(await persistent())) toast(t('archMem'));
      if (list.length && !cur) await select(list[0].id);
    } else analyzeCur();
    renderResult();
    if (!raf) raf = requestAnimationFrame(tick);
    updateUi(performance.now());
  }

  function relabel() {
    fillSelects();
    $('sndName').placeholder = t('sndNamePh');
    $('sndCalRef').placeholder = t('sndCalRefPh');
    updateCal();
    renderList();
    if (shown) { analyzeCur(); renderResult(); updateUi(performance.now()); baroUi(performance.now()); updateNumbers(); drawLive(); }
  }

  fillSelects();
  return {
    show, relabel, redraw: () => { if (shown) { drawLive(); drawCharts(); drawBaro(); } },
    startDemo, startMic, startMeasure, feedDemo, calibrate,
    get state() { return { src: src?.kind, sp, rec, list, cur, S, baro }; },
  };
}
