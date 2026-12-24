import { Magnifier, butterBandpass } from './mag.js';
import { Demo, DEMO_PROBE } from './demo.js';
import { APP_VERSION, applyI18n, deviceLang, getLang, setLang, t } from './i18n.js';
import { fft, detrend } from './vib.js';
import { FONT, FONT_B, PC, fitCanvas, hLine, label, nf, nfx, niceMax, niceStep, readPlotColors, scaleOf, tickLabel, vLine, waitText } from './plot.js';
import { initAcc } from './acc.js';
import { initRpm } from './rpm.js';
import { initSnd } from './snd.js';
import { MIN_TEXTURE, PATCH, RefTracker, gyroJitter, shakeStats } from './stab.js';
import { MotionScan, SCAN_MIN, SCAN_SIDE, autoParams } from './auto.js';

const $ = id => document.getElementById(id);
const out = $('out'), video = $('video');

// ---------------------------------------------------------------- nastavitve
const KEY = 'ojacitev-gibanja-v1';
const DEF = { mode: 0, alpha: 20, fl: 4, fh: 8, order: 2, fs: 'auto', fsCustom: 100, res: 640, lambda: 20,
  gain: 5, view: 2, split: 0.5, loop: true, speed: 1, probe: [0.5, 0.5],
  theme: null, lang: null, specScale: 'lin', tool: 'cam', demoShake: false };    // null = po napravi
const S = { ...DEF, ...load() };
function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { /* zasebni način */ } }
setLang(S.lang || deviceLang());

let mag = null, fatalErr = null;
try { mag = new Magnifier(out); } catch (e) { fatal(e); }

// ---------------------------------------------------------------- stanje vira
let src = null;               // { kind: 'file'|'camera'|'demo', ... }
let vfc = 0, rafId = 0;
let lastMT = null, needReset = false;
let dts = [], fsDetected = 0, dropped = 0;
let procMs = 0, procFps = 0, lastWall = 0, lastStats = 0, fpsCount = 0;
let probe = S.probe;          // [x, y] od zgoraj levo, 0..1
let rec = null;
let seekingUI = false;
let srcLabel = {};            // { key: 'srcCam' } ali { text: 'ime.mp4' }
let srcGen = 0;               // poveča se ob vsaki menjavi vira (za zakasnjen zagon kamere)

const COMMON_FPS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 240, 480, 960];

function fsNow() {
  if (S.fs === 'custom') return Math.max(1, +S.fsCustom || 30);
  if (S.fs !== 'auto') return +S.fs;
  return fsDetected || 30;
}

// ---------------------------------------------------------------- parametri
const magParams = () => ({ mode: +S.mode, alpha: +S.alpha, fl: +S.fl, fh: +S.fh, order: +S.order,
  fs: fsNow(), lambdaC: +S.lambda });

// hitra drsnika pasu pod sliko: sredina (geometrijska) in širina (razmerje fh / fl), obe v log merilu
const Q_FMIN = 0.1, Q_KMIN = 1.15, Q_KMAX = 8;
let qCapShown = 0;
function qCap() { return fsNow() / 2 * 0.95; }
function bandRound(v) { return Math.round(v * (v < 10 ? 100 : 10)) / (v < 10 ? 100 : 10); }

function applyParams(reset) {
  if (!mag) return;
  mag.setParams(magParams());
  if (reset) mag.reset();
  if (!playingNow()) { mag.recompose(); renderNow(); }
  updateFsInfo();
  drawProbe();
}

function updateFsInfo() {
  const fs = fsNow(), nyq = fs / 2;
  // vsak podatek v svoji vrstici s stalno rezerviranim prostorom – okno nastavitev ne skače
  const lines = [
    t('fsInfo', { fs: nf(fs), nyq: nf(nyq) }),
    fsDetected ? t('fsDetected', { v: nf(fsDetected) }) : '',
    +S.fh > nyq * 0.95 ? t('fsCapped', { v: nf(nyq * 0.95) }) : '',
  ];
  ['fsLine', 'fsDet', 'fsCap'].forEach((id, i) => { $(id).textContent = lines[i]; });
  $('fsInfo').title = lines.filter(Boolean).join('\n');
  if (Math.abs(qCap() - qCapShown) > 1e-9) syncQuickBand();   // nova hitrost zajema: drugačen doseg drsnika frekvence
}

// ---------------------------------------------------------------- obdelava sličic
function procSize(w, h) {
  const s = Math.min(1, +S.res / Math.max(w, h));
  return [Math.max(32, Math.round(w * s)), Math.max(32, Math.round(h * s))];
}

/**
 * Obdela sličico. steps > 1 pomeni, da je bilo vmes izpuščenih (steps - 1) sličic: filter dobi
 * isto sličico večkrat (sample-and-hold), da časovna os in frekvence ostanejo pravilne.
 */
function feed(source, w, h, steps = 1) {
  if (!mag || !w || !h) return;
  const [W, H] = procSize(w, h);
  if (W !== mag.W || H !== mag.H) { mag.setup(W, H); clearProbe(); refPx = null; }
  if (needReset) { mag.reset(); clearProbe(); scanBreak(); needReset = false; steps = 1; }
  const t0 = performance.now();
  for (let i = 0; i < steps; i++) {
    mag.process(source, i > 0, refPt ? stabFrame : null);
    const v = i === 0 ? mag.probe(probe[0], 1 - probe[1]) : pbuf[(pn - 1) % PB];
    pushProbe(v);
  }
  if (scan) scanFrame(steps);
  const t1 = performance.now();
  procMs = procMs ? procMs * 0.9 + (t1 - t0) * 0.1 : t1 - t0;
  // obdelane sličice na sekundo, merjeno v oknih po ~1 s
  fpsCount++;
  if (!lastWall) lastWall = t1;
  else if (t1 - lastWall >= 1000) { procFps = fpsCount * 1000 / (t1 - lastWall); fpsCount = 0; lastWall = t1; }
}

function show() {
  renderNow();
  const now = performance.now();
  if (now - lastProbeDraw > 120) drawProbe();
  if (now - lastStats > 300) updateStats();
}

function renderNow() {
  if (!mag?.ready) return;
  const ref = !refPt ? null : refPx ? [refPx.x / mag.W, refPx.y / mag.H] : [refPt[0], 1 - refPt[1]];
  mag.render({ view: +S.view, split: S.split, gain: +S.gain, probe: [probe[0], 1 - probe[1]], ring: !rec, ref });
}

// ---------------------------------------------------------------- stabilizacija: referenčna točka
// Točka na nepremičnem delu slike; stab.js ji sledi s podpikselsko natančnostjo, mag.js premakne sličico nazaj.
let refPt = null;             // [x, y] od zgoraj levo, 0..1 (null = brez stabilizacije)
let refPx = null;             // { x, y } središče predloge v px obdelave (y navzgor); null = predlogo še zajamemo
let placingRef = false;
const tracker = new RefTracker();
const stabHist = [];          // zadnji premiki [dx, dy] za prikaz tresenja

/** kliče mag.process po nalaganju sličice: vrne premik vsebine [dx, dy] (px obdelave, y navzgor) */
function stabFrame(m) {
  const K = PATCH, cl = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lo = K / 2 + 1, hiX = m.W - K / 2 - 1, hiY = m.H - K / 2 - 1;
  if (!refPx) {                                            // prva sličica: zajem predloge
    refPx = { x: cl(Math.round(refPt[0] * m.W), lo, hiX), y: cl(Math.round((1 - refPt[1]) * m.H), lo, hiY) };
    tracker.setTemplate(m.readPatch(refPx.x, refPx.y, K));
    stabHist.length = 0;
    return [0, 0];
  }
  const d = tracker.d;
  const cx = cl(refPx.x + Math.round(d[0]), lo, hiX), cy = cl(refPx.y + Math.round(d[1]), lo, hiY);
  const out = tracker.track(m.readPatch(cx, cy, K), [cx - refPx.x, cy - refPx.y]);
  if (tracker.ok) { stabHist.push([out[0], out[1]]); if (stabHist.length > 2 * fsNow()) stabHist.splice(0, stabHist.length - Math.round(2 * fsNow())); }
  return [out[0], out[1]];
}

function setRef(p) {
  let x = p.x;
  if (+S.view === 3) x = x < 0.5 ? x * 2 : (x - 0.5) * 2;
  setRefImg(x, p.y);
}
/** referenčna točka v koordinatah slike (0..1 od zgoraj levo) */
function setRefImg(x, y) {
  refPt = [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  refPx = null;
  tracker.reset();
  stabHist.length = 0;
  placingRef = false;
  needReset = true;                                        // premik slike se spremeni -> filter znova
  if (!playingNow() && mag) { mag.reset(); clearProbe(); }
  updateStabUi();
  renderNow();
}

function clearRef() {
  if (!refPt && !placingRef) return;
  const had = !!refPt;
  refPt = null; refPx = null; placingRef = false;
  tracker.reset();
  stabHist.length = 0;
  if (had) needReset = true;
  updateStabUi();
  renderNow();
}

function updateStabUi() {
  const btn = $('refBtn'), info = $('refInfo');
  btn.textContent = t(placingRef ? 'refBtnOn' : 'refBtn');
  btn.classList.toggle('on', placingRef);
  $('refClear').hidden = !refPt && !placingRef;
  $('viewer').classList.toggle('placing', placingRef);
  let key = 'refNone', cls = '', vars;
  if (placingRef) key = 'refPlace';
  else if (refPt && !tracker.T) key = 'refWait';
  else if (refPt && tracker.lostFrames > 3) { key = 'refLost'; cls = 'bad'; }
  else if (refPt && tracker.texture < MIN_TEXTURE) { key = 'refWeak'; cls = 'warn'; }
  else if (refPt) {
    const st = shakeStats(stabHist);
    if (st) { key = 'refOk'; cls = 'ok'; vars = { rms: nfx(st.rms, 2), pp: nfx(st.pp, 1) }; } else key = 'refWait';
  }
  info.textContent = t(key, vars);
  info.className = 'hint ' + cls;
}

// ---------------------------------------------------------------- tresenje telefona (žiroskop)
// V aplikaciji bere žiroskop Expo (expo-sensors) in vzorce pošilja v window.__gyro; v brskalniku devicemotion.
// Kotni nemir zadnje sekunde se preračuna v premik slike: px ≈ kot · goriščna razdalja (~0,75 · širina slike).
const SHAKE_PX = 0.25;        // nad tem premikom (RMS, px obdelave) opozorilo; šum žiroskopa je ~0,01 px
const gyro = { on: false, kind: '', buf: [], lastWarn: -1e9, lastPx: 0, lastRx: 0 };
let gyroPerm = typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function' ? 'ask' : 'ok';

function gyroPush(tt, x, y, z) {
  const b = gyro.buf;
  b.push(tt, x, y, z);
  gyro.lastRx = performance.now();
  if (b.length > 4 * 600) b.splice(0, b.length - 4 * 400);
}
function onDeviceMotion(e) {
  const r = e.rotationRate;
  if (!r || r.alpha === null || r.alpha === undefined) return;
  const k = Math.PI / 180;                                 // °/s -> rad/s
  gyroPush(e.timeStamp / 1000, r.beta * k, r.gamma * k, r.alpha * k);
}
/** iOS Safari: dostop do senzorjev gibanja le ob dotiku */
function askGyroPerm() {
  if (gyroPerm !== 'ask' || window.ReactNativeWebView) return;
  gyroPerm = 'pending';
  DeviceMotionEvent.requestPermission()
    .then(r => { gyroPerm = r === 'granted' ? 'ok' : 'no'; if (src?.kind === 'camera') startGyro(); })
    .catch(() => { gyroPerm = 'ask'; });
}
function startGyro() {
  if (gyro.on) return;
  gyro.buf = [];
  gyro.lastWarn = -1e9;
  if (window.ReactNativeWebView) {
    window.__gyro = m => {
      if (m.err || !gyro.on) return;
      const a = m.s;
      for (let i = 0; i + 3 < a.length; i += 4) gyroPush(a[i], a[i + 1], a[i + 2], a[i + 3]);
    };
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'gyro', on: true }));
    gyro.on = true; gyro.kind = 'native';
    return;
  }
  if (typeof DeviceMotionEvent === 'undefined' || gyroPerm !== 'ok') return;
  window.addEventListener('devicemotion', onDeviceMotion);
  gyro.on = true; gyro.kind = 'web';
}
function stopGyro() {
  if (gyro.on) {
    if (gyro.kind === 'native') window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'gyro', on: false }));
    else window.removeEventListener('devicemotion', onDeviceMotion);
  }
  gyro.on = false;
  gyro.buf = [];
  $('shakeWarn').hidden = true;
}
function updateShake() {
  const el = $('shakeWarn'), now = performance.now();
  // le med živo sliko kamere in ob svežih vzorcih senzorja (brez senzorja ni opozorila)
  if (!gyro.on || !mag?.ready || src?.kind !== 'camera' || gyro.buf.length < 32 || now - gyro.lastRx > 1000) { el.hidden = true; return; }
  const px = gyroJitter(gyro.buf, 1) * 0.75 * Math.max(mag.W, mag.H);
  if (px > SHAKE_PX) { gyro.lastWarn = now; gyro.lastPx = px; }
  const strong = gyro.lastPx > 3;
  // zmerno tresenje, ki ga referenčna točka uspešno popravlja, ni vredno opozorila
  const corrected = refPt && tracker.ok && tracker.texture >= MIN_TEXTURE;
  const show = now - gyro.lastWarn < 1500 && (strong || !corrected);   // opozorilo ostane še 1,5 s
  el.hidden = !show;
  if (!show) return;
  el.textContent = t(strong ? 'shakeStrong' : 'shakeWarn', { px: nf(gyro.lastPx, gyro.lastPx < 10 ? 1 : 0) });
  el.classList.toggle('strong', strong);
}

function updateStats() {
  lastStats = performance.now();
  updateStabUi();
  updateShake();
  if (!mag?.ready) { $('stats').textContent = ''; return; }
  const p = [`${mag.W}×${mag.H}`, t('levels', { n: mag.N }), `${nf(procMs, 1)} ms`, `${nf(procFps, 0)} ${t('fpsUnit')}`];
  if (dropped) p.push(t('dropped', { n: dropped }));
  const st = $('stats');
  st.textContent = p.join(' · ');
  st.classList.toggle('warn', dropped > 0);
  st.title = dropped ? t('droppedT') : '';
  if (src?.kind === 'file' && !seekingUI && video.duration) {
    $('seek').value = Math.round(video.currentTime / video.duration * 1000);
    $('time').textContent = `${fmtT(video.currentTime)} / ${fmtT(video.duration)}`;
  } else if (src?.kind === 'demo') {
    $('time').textContent = fmtT(src.clock);
  }
}
const fmtT = s => Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '–:––';

// ---------------------------------------------------------------- video (datoteka, kamera)
/** Spremlja časovne žige; vrne, koliko korakov filtra pripada tej sličici (1 + izpuščene). */
function trackTime(mt) {
  let steps = 1;
  if (lastMT !== null) {
    const d = mt - lastMT;
    if (d < -1e-4 || d > 2) needReset = true;            // zanka ali preskok
    else if (d > 1e-5) {
      dts.push(d);
      if (dts.length > 120) dts.shift();
      if (dts.length >= 12 && dts.length % 6 === 0) detectFps();
      // izpuščene štejemo šele, ko je zaznava fps stabilna (začetni razmiki so lahko nepravilni)
      if (fsDetected && dts.length >= 30) {
        const k = Math.round(d * fsDetected);
        if (k >= 2) {
          dropped += k - 1;
          if (k <= 5) steps = k; else needReset = true;    // predolga vrzel: filter začne znova
        }
      }
    }
  }
  lastMT = mt;
  return steps;
}

function detectFps() {
  // Osnovni razmik = povprečje gruče »enojnih« razmikov (dvojni so izpuščene sličice, trepetanje se povpreči).
  const s = [...dts].sort((a, b) => a - b);
  const p20 = s[Math.floor(s.length * 0.2)];
  const one = s.filter(x => x < 1.5 * p20);
  let f = one.length / one.reduce((a, b) => a + b, 0);
  let best = null;                                       // pripni na najbližjo običajno vrednost (±4 %)
  for (const c of COMMON_FPS) {
    const e = Math.abs(c - f) / c;
    if (e < 0.04 && (!best || e < best.e)) best = { c, e };
  }
  if (best) f = best.c;
  if (!fsDetected || Math.abs(f - fsDetected) / fsDetected > 0.02) {
    fsDetected = f;
    dropped = 0;
    if (S.fs === 'auto') applyParams(true); else updateFsInfo();
  }
}

function onVFC(now, meta) {
  vfc = 0;
  if (!src?.video) return;
  const mt = src.kind === 'camera' ? (meta.captureTime ?? now) / 1000 : meta.mediaTime;
  const steps = trackTime(mt);
  if (!src.frozen) { feed(video, video.videoWidth, video.videoHeight, steps); show(); }
  vfc = video.requestVideoFrameCallback(onVFC);
}

function rafVideo() {                                     // brskalniki brez requestVideoFrameCallback
  rafId = requestAnimationFrame(rafVideo);
  if (!src?.video || video.readyState < 2) return;
  const mt = src.kind === 'camera' ? performance.now() / 1000 : video.currentTime;
  if (src.kind !== 'camera' && mt === lastMT) return;
  trackTime(mt);
  if (!src.frozen) { feed(video, video.videoWidth, video.videoHeight); show(); }
}

function startVideoLoop() {
  if ('requestVideoFrameCallback' in video) vfc = video.requestVideoFrameCallback(onVFC);
  else rafId = requestAnimationFrame(rafVideo);
}

function openBlob(blob, name = 'video') {
  if (!mag) return;
  stopSource();
  const url = URL.createObjectURL(blob);
  video.srcObject = null;
  video.loop = S.loop;
  video.muted = true;
  video.defaultPlaybackRate = video.playbackRate = +S.speed;
  video.src = url;
  src = { kind: 'file', video, url, name };
  video.addEventListener('loadedmetadata', () => {
    video.playbackRate = +S.speed;
    video.play().catch(() => {});
  }, { once: true });
  startVideoLoop();
  onSourceStart({ text: name.length > 28 ? name.slice(0, 26) + '…' : name });
}

/** auto: samodejni zagon ob odprtju – brez obvestila, če naprava kamere nima */
async function startCamera(auto = false) {
  if (!mag) return;
  if (!navigator.mediaDevices?.getUserMedia) return auto ? undefined : toast(t('errNoCam'));
  stopSource();
  const gen = srcGen;
  setStatus(t('camStarting'));
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
      facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } } });
    // med čakanjem na dovoljenje je uporabnik morda izbral drug vir (demo, video) – ta ima prednost
    if (gen !== srcGen) { stream.getTracks().forEach(tr => tr.stop()); return; }
    video.removeAttribute('src');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    src = { kind: 'camera', video, stream };
    const fr = stream.getVideoTracks()[0]?.getSettings?.().frameRate;
    onSourceStart({ key: 'srcCam' });
    if (fr) fsDetected = fr;
    startGyro();
    applyParams(true);
    startVideoLoop();
  } catch (e) {
    if (gen !== srcGen) return;
    if (!src) setStatus(t('statusNone'));
    if (!(auto && e.name === 'NotFoundError')) toast(t('errCam', { msg: e.message }));
  }
}

// ---------------------------------------------------------------- demo
function startDemo() {
  if (!mag) return;
  stopSource();
  const demo = new Demo(640, 360, 60);
  demo.label = t('demoLabel');
  demo.shake = !!S.demoShake;
  src = { kind: 'demo', demo, clock: 0, n: 0, last: performance.now(), playing: true };
  onSourceStart({ key: 'srcDemo' });
  fsDetected = 60;
  setProbeImg(DEMO_PROBE[0], DEMO_PROBE[1]);
  applyParams(true);
  rafId = requestAnimationFrame(demoTick);
}

function demoTick(now) {
  rafId = requestAnimationFrame(demoTick);
  const s = src;
  if (s?.kind !== 'demo') return;
  const dt = Math.min(0.25, (now - s.last) / 1000);
  s.last = now;
  if (!s.playing) return;
  s.clock += dt * +S.speed;
  const target = Math.floor(s.clock * s.demo.fs);
  if (target - s.n > 4) { dropped += target - s.n - 1; s.n = target; }
  let any = false;
  while (s.n <= target) {
    s.demo.render(s.n / s.demo.fs);
    feed(s.demo.canvas, s.demo.w, s.demo.h);
    s.n++;
    any = true;
  }
  if (any) show();
}

// ---------------------------------------------------------------- skupno za vire
function onSourceStart(label) {
  autoClear();
  lastMT = null; dts = []; dropped = 0; procFps = 0; procMs = 0; lastWall = 0; fpsCount = 0;
  clearRef();                                              // referenčna točka velja le za ta prizor
  needReset = true;
  clearProbe();
  $('empty').hidden = true;
  srcLabel = label;
  setStatus(srcText(), 'on');
  applyParams(true);
  updateTransport();
}

function stopSource() {
  srcGen++;
  autoClear();
  stopGyro();
  if (rec) rec.stop();
  if (vfc && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(vfc);
  vfc = 0;
  cancelAnimationFrame(rafId);
  rafId = 0;
  src?.stream?.getTracks().forEach(t => t.stop());
  video.pause();
  if (src?.url) URL.revokeObjectURL(src.url);
  video.removeAttribute('src');
  video.srcObject = null;
  video.load();
  src = null;
  fsDetected = 0;
}

function playingNow() {
  if (!src) return false;
  if (src.kind === 'file') return !video.paused;
  if (src.kind === 'demo') return src.playing;
  return !src.frozen;
}

function togglePlay() {
  if (!src) return;
  if (src.kind === 'file') { if (video.paused) video.play().catch(() => {}); else video.pause(); }
  else if (src.kind === 'demo') src.playing = !src.playing;
  else src.frozen = !src.frozen;
  updateTransport();
}

function updateTransport() {
  const pb = $('playBtn');
  pb.disabled = !src;
  pb.innerHTML = playingNow() ? ICON_PAUSE : ICON_PLAY;
  $('seek').disabled = src?.kind !== 'file';
  $('recBtn').disabled = !src;
  if (!src) $('time').textContent = '0:00 / 0:00';
}

/** napis vira v glavi: { key } se prevede, { text } (ime datoteke) ostane */
const srcText = () => (srcLabel.key ? t(srcLabel.key) : srcLabel.text || '');

function setStatus(text, cls = '', from = 'cam') {
  if (S.tool !== from) return;                             // v glavo piše le aktivno orodje
  const s = $('status');
  s.textContent = text;
  s.className = 'pill ' + cls;
}

// ---------------------------------------------------------------- merilna točka in spekter
const PB = 4096;
const pbuf = new Float32Array(PB);
let pn = 0, lastProbeDraw = 0, peakF = 0;
let selA = null, selB = null;

function pushProbe(v) { if (Number.isFinite(v)) pbuf[pn++ % PB] = v; }
function clearProbe() { pn = 0; peakF = 0; }
function lastSamples(n) {
  n = Math.min(n, pn, PB);
  const a = new Float64Array(n);
  for (let i = 0; i < n; i++) a[i] = pbuf[(pn - n + i) % PB];
  return a;
}

/** Točka na platnu (upošteva pogled »drug ob drugem«). */
function setProbe(p) {
  let x = p.x;
  if (+S.view === 3) x = x < 0.5 ? x * 2 : (x - 0.5) * 2;
  setProbeImg(x, p.y);
  renderNow();
  drawProbe();
}
/** Točka v koordinatah slike (0..1 od zgoraj levo). */
function setProbeImg(x, y) {
  probe = [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  S.probe = probe;
  clearProbe();
}

function spectrum() {
  let n = 1;
  while (n * 2 <= Math.min(pn, 2048)) n *= 2;
  if (n < 32) return null;
  const x = detrend(lastSamples(n));
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = x[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  fft(re, im);
  const m = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k++) m[k] = Math.hypot(re[k], im[k]) * 4 / n * 255;   // amplituda v sivinah
  return { m, n, df: fsNow() / n };
}

// ---- grafi v slogu Magnetnega toka (pripomočki v plot.js): izmerjeno kot blede pike, izračunano kot rumena črta
const SPEC = { L: 44, R: 6, T: 16, B: 22 };
function specX(f, w) { return SPEC.L + f / (fsNow() / 2) * (w - SPEC.L - SPEC.R); }
function specF(x, w) { return Math.max(0, Math.min(1, (x - SPEC.L) / (w - SPEC.L - SPEC.R))) * fsNow() / 2; }

/** pasovni filter (isti Butterworth kot pri ojačitvi) nad nizom vzorcev; DF2T, b1 = 0 */
function bandFilter(x) {
  if (!mag) return null;
  const [fl, fh] = mag.band, fs = fsNow();
  if (!(fh > fl) || fh >= fs / 2) return null;
  const y = Float64Array.from(x);
  for (const [b0, b2, a1, a2] of butterBandpass(fl, fh, fs, +S.order)) {
    let s1 = 0, s2 = 0;
    for (let i = 0; i < y.length; i++) {
      const xi = y[i], yi = b0 * xi + s1;
      s1 = -a1 * yi + s2;
      s2 = b2 * xi - a2 * yi;
      y[i] = yi;
    }
  }
  return y;
}

function drawProbe() {
  lastProbeDraw = performance.now();
  drawSpectrum();          // najprej spekter: določi vrh, po katerem se ravna časovno okno oscilograma
  drawWave();
}

// ---- oscilogram: okno ~8 nihajev vrha (0,25 … 8 s), os y simetrična v sivinah
const WINS = [0.25, 0.5, 1, 2, 4, 8];
let waveWin = 4, waveAmp = 0;

function drawWave() {
  const [g, w, h] = fitCanvas($('wave'));
  g.clearRect(0, 0, w, h);
  g.font = FONT;
  g.lineWidth = 1;
  const L = 44, R = 6, T = 8, B = 22, W = w - L - R, H = h - T - B, fs = fsNow();

  // okno se menja le, ko vrh izrazito zleze iz trenutnega (da os ne skače)
  const want = peakF > 0 ? 8 / peakF : 4;
  if (want > waveWin || want < waveWin / 2.5) waveWin = WINS.find(v => v >= want) ?? WINS[WINS.length - 1];
  const nWin = Math.max(8, Math.round(waveWin * fs));
  const n = Math.min(pn, nWin, PB);
  $('waveInfo').textContent = t('waveInfo', { w: nf(waveWin, 2), fs: nf(fs, 0) });

  // surovo (brez linearnega trenda) in v pasu (filtrirano z ogrevanjem na do 3× daljši zgodovini)
  let raw = null, filt = null;
  if (n >= 8) {
    raw = detrend(lastSamples(n)).map(v => v * 255);
    const nh = Math.min(pn, PB, nWin * 3), hist = lastSamples(nh);
    let mean = 0;
    for (const v of hist) mean += v / nh;
    const fa = bandFilter(hist.map(v => (v - mean) * 255));
    filt = fa && fa.subarray(nh - n);
    let mx = 0;
    for (const v of raw) mx = Math.max(mx, Math.abs(v));
    waveAmp = Math.max(mx, waveAmp * 0.94);           // os počasi upada, ne skače
  } else waveAmp = 0;

  const max = niceMax(Math.max(waveAmp, 0.5) * 1.05);
  const X = i => L + W * (1 - (n - 1 - i) / (nWin - 1));    // najnovejši vzorec na desnem robu
  const Y = v => T + (1 - (Math.max(-max, Math.min(max, v)) + max) / (2 * max)) * H;

  for (const q of [-1, -0.5, 0, 0.5, 1]) {
    g.strokeStyle = q === 0 ? PC.muted : PC.grid;
    hLine(g, L, L + W, Y(q * max));
    label(g, tickLabel(q * max), L - 4, Y(q * max) + 4, 'right');
  }
  const step = niceStep(waveWin, Math.max(2, Math.floor(W / 80)));
  g.strokeStyle = PC.grid;
  for (let k = 0; k <= waveWin + 1e-9; k += step) {
    const x = L + W * (1 - k / waveWin);
    vLine(g, x, T, T + H);
    label(g, k === 0 ? '0' : tickLabel(-k), x, h - 4, k === 0 ? 'right' : x - L < 12 ? 'left' : 'center');
  }
  label(g, '[s]', L - 4, h - 4, 'right');                 // enota levo pod osjo (kot [ms] v Magnetnem toku)
  if (!raw) return waitText(g, L + W / 2 + L / 2, T + H / 2 - 6, t('waveWait'));

  g.save();
  g.beginPath(); g.rect(L, T - 2, W, H + 4); g.clip();
  g.fillStyle = PC.faded;                                  // izmerjeni vzorci: blede pike
  for (let i = 0; i < n; i++) { g.beginPath(); g.arc(X(i), Y(raw[i]), 1.3, 0, 2 * Math.PI); g.fill(); }
  if (filt) {                                              // signal v pasu: rumena črta
    g.strokeStyle = PC.accent;
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.beginPath();
    for (let i = 0; i < n; i++) g.lineTo(X(i), Y(filt[i]));
    g.stroke();
  }
  g.restore();
}

// ---- spekter: rumena krivulja s polnilom, izbrani pas modro, vrh označen nad grafom
function drawSpectrum() {
  const [g, w, h] = fitCanvas($('spec'));
  g.clearRect(0, 0, w, h);
  g.font = FONT;
  g.lineWidth = 1;
  const { L, R, T, B } = SPEC, W = w - L - R, H = h - T - B, nyq = fsNow() / 2, base = T + H;

  // izbrani pas
  const fl = mag ? mag.band[0] : +S.fl, fh = mag ? mag.band[1] : +S.fh;
  $('mBand').textContent = nf(fl, 2) + '–' + nf(fh, 2);
  g.fillStyle = PC.band;
  g.fillRect(specX(fl, w), T, specX(fh, w) - specX(fl, w), H);
  g.strokeStyle = PC.bandLine;
  for (const f of [fl, fh]) vLine(g, specX(f, w), T, base);

  // os x: 0, ¼, ½, ¾, 1 Nyquista; enota [Hz] levo pod osjo
  [0, 0.25, 0.5, 0.75, 1].forEach((q, i) => {
    const f = q * nyq;
    label(g, i === 0 ? '0' : nf(f, f < 10 ? 2 : 1), specX(f, w), h - 4, i === 0 ? 'left' : i === 4 ? 'right' : 'center');
  });
  label(g, '[Hz]', L - 4, h - 4, 'right');

  const sp = spectrum();
  $('peakBtn').disabled = true;
  const metrics = (pk, amp, res) => { $('mPeak').textContent = pk; $('mAmp').textContent = amp; $('mRes').textContent = res; };
  if (!sp) {
    g.strokeStyle = PC.grid;
    for (const q of [0, 0.5, 1]) hLine(g, L, L + W, base - q * H);
    waitText(g, L + W / 2, T + H / 2, t('specWait'));
    metrics('–', '–', '–');
  } else {
    const { m, df } = sp, k0 = Math.max(2, Math.ceil(0.2 / df));
    let mx = 1e-12, kp = k0;
    for (let k = k0; k < m.length; k++) if (m[k] > mx) { mx = m[k]; kp = k; }
    const sc = scaleOf(mx, S.specScale, 3);
    const Y = v => base - sc.f(v) * H;

    g.strokeStyle = PC.grid;
    for (const v of sc.ticks) { hLine(g, L, L + W, Y(v)); label(g, tickLabel(v), L - 4, Y(v) + 4, 'right'); }

    // krivulja s polnilom
    g.save();
    g.beginPath(); g.rect(L, T - 1, W, H + 2); g.clip();
    g.beginPath();
    g.moveTo(specX(0, w), base);
    for (let k = 0; k < m.length; k++) g.lineTo(specX(k * df, w), Y(k < k0 ? 0 : m[k]));
    g.lineTo(specX((m.length - 1) * df, w), base);
    g.closePath();
    g.fillStyle = PC.accent;
    g.globalAlpha = 0.15;
    g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = PC.accent;
    g.lineWidth = 1.3;
    g.lineJoin = 'round';
    g.stroke();
    g.restore();

    // vrh s parabolično interpolacijo; oznaka nad grafom (kot številke harmonikov)
    let d = 0;
    if (kp > 0 && kp < m.length - 1) {
      const a = m[kp - 1], b = m[kp], c = m[kp + 1], den = a - 2 * b + c;
      if (den) d = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den));
    }
    peakF = (kp + d) * df;
    const x = specX(peakF, w), txt = nfx(peakF, 2) + ' Hz';
    g.strokeStyle = PC.accent;
    g.globalAlpha = 0.45;
    vLine(g, x, T, base);
    g.globalAlpha = 1;
    g.fillStyle = PC.accent;
    g.beginPath(); g.arc(x, Y(mx), 3, 0, 2 * Math.PI); g.fill();
    g.font = FONT_B;
    const tw = g.measureText(txt).width;
    label(g, txt, Math.min(L + W - tw / 2, Math.max(L + tw / 2, x)), T - 4, 'center', PC.accent);
    g.font = FONT;

    metrics(nfx(peakF, 2), nfx(mx, mx < 10 ? 2 : 1), nfx(df, df < 0.1 ? 3 : 2));
    $('peakBtn').disabled = false;
  }

  if (selA !== null && selB !== null) {
    g.fillStyle = PC.sel;
    const a = specX(Math.min(selA, selB), w), b = specX(Math.max(selA, selB), w);
    g.fillRect(a, T, Math.max(1, b - a), H);
  }
}

function setBand(lo, hi) {
  const nyq = fsNow() / 2;
  hi = Math.min(hi, nyq * 0.95);
  lo = Math.max(0.05, Math.min(lo, hi * 0.9));
  S.fl = bandRound(lo); S.fh = bandRound(hi);
  $('fl').value = S.fl;
  $('fh').value = S.fh;
  save();
  applyParams(true);
  syncQuickBand();
}

function qPos(v, a, b) { return Math.round(1000 * Math.log(Math.min(b, Math.max(a, v)) / a) / Math.log(b / a)); }
function qVal(p, a, b) { return a * (b / a) ** (p / 1000); }
function quickLabels() {
  const f0 = Math.sqrt(S.fl * S.fh), ft = v => nf(v, v < 10 ? 2 : 1);
  $('qFreqVal').textContent = nfx(f0, f0 < 10 ? 2 : 1);
  $('qWidthVal').textContent = `${ft(+S.fl)}–${ft(+S.fh)}`;
}
/** položaj drsnikov iz shranjenega pasu */
function syncQuickBand() {
  const cap = qCap();
  qCapShown = cap;
  $('qFreq').value = qPos(Math.sqrt(S.fl * S.fh), Q_FMIN, cap);
  $('qWidth').value = qPos(S.fh / S.fl, Q_KMIN, Q_KMAX);
  quickLabels();
}
/** pas iz drsnikov; med vlečenjem brez ponastavitve filtra, ob spustu kot vpis pasu (zaokroži, shrani, ponastavi) */
function quickBand(final) {
  const cap = qCap(), f0 = qVal(+$('qFreq').value, Q_FMIN, cap), k = qVal(+$('qWidth').value, Q_KMIN, Q_KMAX);
  let lo = f0 / Math.sqrt(k), hi = f0 * Math.sqrt(k);
  if (hi > cap) { hi = cap; lo = cap / k; }
  if (final) { setBand(lo, hi); return; }
  S.fl = bandRound(Math.max(0.05, lo)); S.fh = bandRound(hi);
  $('fl').value = S.fl;
  $('fh').value = S.fh;
  quickLabels();
  applyParams(false);
}

// ---------------------------------------------------------------- samodejne nastavitve
// Gumb »Samodejno«: nekaj sekund meri premike po vsej sliki (auto.js), nato nastavi pas, ojačanje, kontrast in
// merilno točko za najbolj vidno nihanje. Ostala najdena nihanja so na voljo kot gumbi.
const SCAN_S = 5;             // s posnetka; pri hitrih posnetkih največ SCAN_CAP sličic
const SCAN_CAP = 300;
let scan = null;              // { m: MotionScan, k: raven, fs, cuts, busy }
let found = null;             // zadnji rezultat: { vibs, T, side, sel }
let autoMsg = null;           // { key, vars, cls } besedilo pod gumbom

function autoStart() {
  if (!mag || !src) { autoMsg = { key: 'autoNoSrc', cls: 'warn' }; autoUi(); return; }
  if (scan) { scan = null; autoMsg = null; autoUi(); return; }   // drugi dotik prekine
  scan = { m: null, fs: 0, cuts: 0, busy: false };
  found = null;
  autoMsg = null;
  if (!playingNow()) togglePlay();
  autoUi();
}
/** ob menjavi vira: brez starega rezultata */
function autoClear() { scan = null; found = null; autoMsg = null; autoUi(); }

function scanFrame(steps) {
  if (scan.busy) return;
  const fs = fsNow();
  if (!scan.m || Math.abs(fs / scan.fs - 1) > 0.08) {      // začetek ali bistveno popravljena hitrost zajema
    const l = mag.levelFor(SCAN_SIDE);
    scan.m = new MotionScan(l.w, l.h, l.scale, Math.min(SCAN_CAP, Math.max(100, Math.round(SCAN_S * fs))));
    scan.k = l.k;
  }
  scan.fs = fs;
  scan.m.push(mag.readLevel(scan.k), steps);
  if (scan.m.full) scanDone();
  else if (scan.m.n % 6 === 0) autoUi();
}
/** zanka videa, preskok ali predolga vrzel: dovolj dolg kos uporabi, sicer začne znova */
function scanBreak() {
  if (!scan?.m || scan.busy || !scan.m.n) return;
  if (scan.m.n >= Math.max(SCAN_MIN, 0.4 * scan.m.cap) || (scan.m.n >= SCAN_MIN && scan.cuts >= 1)) scanDone();
  else if (++scan.cuts > 2) { scan = null; autoMsg = { key: 'autoShort', cls: 'warn' }; autoUi(); }
  else scan.m.clear();
}
async function scanDone() {
  const s = scan;
  s.busy = true;
  autoUi();
  const side = Math.max(mag.W, mag.H);
  let r = null;
  try { r = await s.m.analyze(s.fs); } catch (e) { console.error(e); }
  if (scan !== s) return;                                  // med računanjem prekinjeno ali zamenjan vir
  scan = null;
  if (!r || !r.vibs.length) autoMsg = { key: 'autoNone', vars: { f: s.fs * 0.475 }, cls: 'warn' };
  else { found = { vibs: r.vibs.slice(0, 4), T: r.T, side, still: r.still, sel: 0 }; autoApply(0); }
  autoUi();
}
/** nastavi parametre za najdeno nihanje i */
function autoApply(i) {
  const v = found.vibs[i], p = autoParams(v, { T: found.T, side: found.side, cap: qCap(), amax: +$('alpha').max, gmax: +$('gain').max });
  found.sel = i;
  S.mode = 0; S.order = 2;                                 // fazna metoda, strm filter
  S.alpha = p.alpha; S.gain = p.gain;
  $('mode').value = S.mode;
  $('order').value = String(S.order);
  for (const id of ['alpha', 'gain']) $(id).dispatchEvent(new Event('sync'));
  setProbeImg(v.x, 1 - v.y);
  const stab = v.shaky && found.still && !refPt;           // trese se telefon: sliko umiri po mirujočem delu
  if (stab) setRefImg(found.still.x, 1 - found.still.y);
  // nihajoči del mora biti v ojačani polovici slike
  if (+S.view === 1) { S.view = 0; $('view').value = '0'; }
  if (+S.view === 2 && S.split > v.x - 0.08) S.split = Math.max(0.02, v.x - 0.12);
  syncVisibility();
  setBand(p.fl, p.fh);                                     // shrani, ponastavi filter in osveži drsnika
  autoMsg = { key: v.whole ? 'autoWhole' : stab ? 'autoStab' : 'autoFound', vars: { f: v.f, a: v.amp }, cls: v.whole ? 'warn' : '' };
  autoUi();
}
function autoUi() {
  const btn = $('autoBtn'), info = $('autoInfo'), list = $('autoList');
  const left = scan?.m ? Math.ceil((scan.m.cap - scan.m.n) / scan.fs / (src?.kind === 'camera' ? 1 : +S.speed)) : 0;
  btn.textContent = !scan ? t('autoBtn') : scan.busy ? t('autoCalc') : scan.m ? t('autoRun', { s: left }) : t('autoWait');
  btn.classList.toggle('busy', !!scan);
  const v = autoMsg?.vars || {};
  info.textContent = scan ? t('autoHold') : autoMsg ? t(autoMsg.key, { f: nfx(v.f || 0, v.f < 10 ? 2 : 1), a: v.a ? nf(v.a, v.a < 0.1 ? 3 : 2) : '' }) : '';
  info.hidden = !info.textContent;
  info.classList.toggle('warn', !scan && autoMsg?.cls === 'warn');
  const many = !scan && found?.vibs.length > 1;
  list.hidden = !many;
  list.replaceChildren(...(many ? found.vibs.map((q, i) => {
    const b = document.createElement('button');
    b.className = 'ghost' + (i === found.sel ? ' on' : '');
    b.textContent = `${nfx(q.f, q.f < 10 ? 2 : 1)} Hz`;
    b.addEventListener('click', () => autoApply(i));
    return b;
  }) : []));
}

// ---------------------------------------------------------------- snemanje
function toggleRec() {
  if (rec) { rec.stop(); return; }
  if (!out.captureStream || !window.MediaRecorder) return toast(t('errNoRec'));
  const types = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mime = types.find(ty => MediaRecorder.isTypeSupported(ty)) || '';
  const stream = out.captureStream(Math.min(60, Math.max(15, Math.round(procFps) || 30)));
  const chunks = [];
  let r;
  try { r = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: 8e6 }); }
  catch (e) { return toast(t('errRec', { msg: e.message })); }
  r.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  r.onstop = () => {
    stream.getTracks().forEach(tr => tr.stop());
    const type = r.mimeType || mime || 'video/webm';
    const blob = new Blob(chunks, { type });
    const d = new Date(), z = v => String(v).padStart(2, '0');
    const name = `vibration-analyzer-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
    rec = null;
    updateRec();
    if (window.ReactNativeWebView) { sendToApp(blob, name).catch(e => toast(t('errSend', { msg: e.message }))); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };
  r.start(1000);
  rec = r;
  updateRec();
}

/** V Expo aplikaciji (WebView) ni prenosov: posnetek pošljemo aplikaciji po kosih base64, ona ga shrani in deli. */
async function sendToApp(blob, name) {
  const post = m => window.ReactNativeWebView.postMessage(JSON.stringify(m));
  const buf = new Uint8Array(await blob.arrayBuffer());
  const b64 = u8 => {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  post({ type: 'rec-begin', name, mime: blob.type, size: buf.length });
  const CH = 3 * 256 * 1024;                              // večkratnik 3 -> vsak kos je samostojen base64
  for (let i = 0; i < buf.length; i += CH) post({ type: 'rec-chunk', data: b64(buf.subarray(i, i + CH)) });
  post({ type: 'rec-end' });
}

function updateRec() {
  const b = $('recBtn');
  b.textContent = rec ? t('recStop') : t('rec');
  b.classList.toggle('rec', !!rec);
  if (src) setStatus(rec ? t('statusRec') : srcText(), rec ? 'rec' : 'on');
  else setStatus(t('statusNone'));
  renderNow();
}

// ---------------------------------------------------------------- obvestila
let toastT = 0;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { el.hidden = true; }, 6000);
}
function fatal(err) {
  fatalErr = err;
  const e = $('empty');
  e.replaceChildren();
  const p1 = document.createElement('p'), b = document.createElement('b'), p2 = document.createElement('p');
  b.textContent = t('errFatal');
  p1.append(b);
  p2.className = 'hint';
  p2.textContent = err.code ? t(err.code) : err.message;
  e.append(p1, p2);
  document.querySelectorAll('.sources button, .sources .btn').forEach(el => { el.disabled = true; el.style.pointerEvents = 'none'; });
}

// ---------------------------------------------------------------- tema, jezik, info (kot v ostalih Intogrid aplikacijah)

const sysLight = window.matchMedia?.('(prefers-color-scheme: light)');
const themeNow = () => S.theme || (sysLight?.matches ? 'light' : 'dark');

function applyTheme() {
  const th = themeNow();
  document.documentElement.dataset.theme = th;
  $('themeBtn').textContent = (th === 'dark' ? '☀' : '☾') + '\uFE0E';    // znak, ne barvni emoji
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', th === 'dark' ? '#0b0d10' : '#f2f3f5');
  readPlotColors();
  drawProbe();
  acc?.redraw();
  rpm?.redraw();
  snd?.redraw();
  notifyApp();
}

/** prevede vse: statično besedilo in sproti ustvarjene napise */
function relabel() {
  applyI18n();
  for (const b of document.querySelectorAll('.lang-seg button')) b.classList.toggle('on', b.dataset.lang === getLang());
  for (const o of $('speed').options) o.textContent = nf(+o.value, 3) + '×';
  $('infoVersion').textContent = t('infoVersion', { v: APP_VERSION });
  syncQuickBand();                                         // števila v oznakah po jeziku
  const guide = $('guide');
  guide.replaceChildren();
  for (let i = 1; t('guide' + i) !== 'guide' + i && (MIC_OK || i < 12); i++) {   // 12 = Zvok
    const row = document.createElement('div'), num = document.createElement('div'), txt = document.createElement('div');
    row.className = 'guide-row'; num.className = 'guide-num'; txt.className = 'guide-text';
    num.textContent = i;
    txt.innerHTML = t('guide' + i);            // lastno statično besedilo iz i18n.js (z <b>, <i>)
    row.append(num, txt);
    guide.append(row);
  }
  if (src?.demo) src.demo.label = t('demoLabel');
  if (fatalErr) fatal(fatalErr);
  syncTool();
  updateStabUi();
  autoUi();
  acc?.relabel();
  rpm?.relabel();
  snd?.relabel();
  updateRec();
  updateFsInfo();
  updateStats();
  drawProbe();
  notifyApp();
}

/** Expo aplikaciji sporoči temo in jezik (vrstica stanja, ozadje, besedila obvestil) */
function notifyApp() {
  window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'prefs', theme: themeNow(), lang: getLang() }));
}

// ---------------------------------------------------------------- orodje: kamera, pospeškometer ali obrati
const TOOLS = { cam: 'subtitle', acc: 'subtitleAcc', rpm: 'subtitleRpm', snd: 'subtitleSnd' };
// Zvok potrebuje mikrofon: v aplikaciji (Expo) je na voljo, ko ovoj (App.tsx) to sporoči z window.__MIC
const MIC_OK = !window.__EMBED || window.__MIC === true;
const toolOk = tool => tool in TOOLS && (tool !== 'snd' || MIC_OK);
// ikoni predvajanja (SVG – na iPhonu se znaka ▶ ⏸ prikažeta kot barvna emoji)
const ICON_PLAY = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 2.5v11l9.5-5.5z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 2.5h3v11H4zM9 2.5h3v11H9z" fill="currentColor"/></svg>';

function syncTool() {
  for (const b of document.querySelectorAll('#toolSeg button')) b.classList.toggle('on', b.dataset.tool === S.tool);
  const sub = $('subtitle');
  sub.dataset.i18n = TOOLS[S.tool];
  sub.textContent = t(sub.dataset.i18n);
  $('camView').hidden = S.tool !== 'cam';
}

function setTool(tool, first = false) {
  const was = S.tool;
  S.tool = toolOk(tool) ? tool : 'cam';
  save();
  syncTool();
  // najprej ustavi orodje, ki ga zapuščamo (kamero lahko hkrati uporablja le eno)
  if (S.tool !== 'acc' && (was === 'acc' || first)) acc.show(false);
  if (S.tool !== 'rpm' && (was === 'rpm' || first)) rpm.show(false);
  if (S.tool !== 'snd' && (was === 'snd' || first)) snd.show(false);
  if (S.tool !== 'cam') {
    if (src) stopSource();                                   // sprosti kamero (in procesor)
    $('empty').hidden = false;
    updateTransport();
    ({ acc, rpm, snd })[S.tool].show(true);
  } else {
    setStatus(src ? srcText() : t('statusNone'), src ? 'on' : '');
    if (!src && !fatalErr && !/[?&]nocam\b/.test(location.search)) startCamera(true);
    drawProbe();
  }
}

function openInfo(open) {
  $('infoModal').hidden = !open;
  if (open) $('infoClose').focus();
}

// ---------------------------------------------------------------- vezava kontrol
/** drsnik v Nastavitvah in njegov par v hitrih drsnikih pod sliko: oba kažeta isto vrednost */
function bindRange(ids, key, onInput) {
  const els = ids.map(id => $(id));
  const show = () => {
    for (const el of els) {
      if (+el.value !== +S[key]) el.value = S[key];
      const lab = $(el.id + 'Val');
      if (lab) lab.textContent = S[key];
    }
  };
  show();
  for (const el of els) {
    el.addEventListener('input', () => {
      S[key] = +el.value;
      show();
      onInput();
    });
    el.addEventListener('change', save);
    el.addEventListener('sync', show);                     // vrednost je nastavil program (samodejne nastavitve)
  }
}

function syncVisibility() {
  $('lambdaRow').hidden = +S.mode !== 1;
  $('gainRow').hidden = +S.view !== 4;
  $('qLambdaRow').hidden = $('lambdaRow').hidden;
  $('qGainRow').hidden = $('gainRow').hidden;
  $('fsCustom').hidden = S.fs !== 'custom';
}

$('mode').value = S.mode;
$('mode').addEventListener('change', e => { S.mode = +e.target.value; syncVisibility(); save(); applyParams(true); });
$('order').value = String(S.order);
$('order').addEventListener('change', e => { S.order = +e.target.value; save(); applyParams(true); });
bindRange(['alpha', 'qAlpha'], 'alpha', () => applyParams(false));
bindRange(['lambda', 'qLambda'], 'lambda', () => applyParams(false));
bindRange(['gain', 'qGain'], 'gain', renderNow);
for (const id of ['qFreq', 'qWidth']) {
  $(id).addEventListener('input', () => quickBand(false));
  $(id).addEventListener('change', () => quickBand(true));
}
$('autoBtn').addEventListener('click', autoStart);
$('quickMore').addEventListener('click', () => document.querySelector('#camView .panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));

$('fl').value = S.fl;
$('fh').value = S.fh;
for (const id of ['fl', 'fh']) $(id).addEventListener('change', () => {
  const lo = parseFloat($('fl').value), hi = parseFloat($('fh').value);
  if (!(lo > 0) || !(hi > lo)) { $('fl').value = S.fl; $('fh').value = S.fh; return toast(t('errBand')); }
  setBand(lo, hi);
});

$('fs').value = String(S.fs);
if ($('fs').value !== String(S.fs)) { S.fs = 'auto'; $('fs').value = 'auto'; }
$('fsCustom').value = S.fsCustom;
$('fs').addEventListener('change', e => { S.fs = e.target.value; syncVisibility(); save(); applyParams(true); });
$('fsCustom').addEventListener('change', e => { S.fsCustom = +e.target.value || 100; save(); applyParams(true); });

$('res').value = String(S.res);
$('res').addEventListener('change', e => { S.res = +e.target.value; save(); needReset = true; });

$('view').value = String(S.view);
$('view').addEventListener('change', e => { S.view = +e.target.value; syncVisibility(); save(); renderNow(); });

$('loop').checked = S.loop;
$('loop').addEventListener('change', e => { S.loop = e.target.checked; video.loop = S.loop; save(); });

$('speed').value = String(S.speed);
$('speed').addEventListener('change', e => {
  S.speed = +e.target.value;
  video.defaultPlaybackRate = video.playbackRate = S.speed;
  dropped = 0;
  save();
});

$('resetBtn').addEventListener('click', () => { needReset = true; dropped = 0; if (!playingNow() && mag) { mag.reset(); clearProbe(); drawProbe(); } });
$('peakBtn').addEventListener('click', () => { if (peakF > 0) setBand(peakF * 0.85, peakF * 1.15); });

$('fileIn').addEventListener('change', e => {
  const f = e.target.files[0];
  if (f) openBlob(f, f.name);
  e.target.value = '';
});
$('camBtn').addEventListener('click', () => { askGyroPerm(); startCamera(); });
$('refBtn').addEventListener('click', () => {
  placingRef = !placingRef;
  if (placingRef && !src) toast(t('refPlace'));
  // na telefonu so nastavitve pod sliko: pomakni sliko v pogled, da jo lahko klikneš
  const r = $('viewer').getBoundingClientRect();
  if (placingRef && (r.top < 0 || r.bottom > innerHeight)) $('viewer').scrollIntoView({ behavior: 'smooth', block: 'center' });
  updateStabUi();
});
$('refClear').addEventListener('click', clearRef);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && placingRef) { placingRef = false; updateStabUi(); } });
$('playBtn').addEventListener('click', togglePlay);
$('recBtn').addEventListener('click', toggleRec);
video.addEventListener('play', updateTransport);
video.addEventListener('pause', updateTransport);
video.addEventListener('ended', () => {                    // konec videa brez ponavljanja: samodejne nastavitve iz zajetega
  if (!scan || scan.busy) return;
  if (scan.m?.n >= SCAN_MIN) scanDone();
  else { scan = null; autoMsg = { key: 'autoShort', cls: 'warn' }; autoUi(); }
});
video.addEventListener('error', () => { if (src?.kind === 'file') toast(t('errVideo')); });

// glava: info, tema, jezik
$('infoBtn').addEventListener('click', () => openInfo(true));
$('helpBtn').addEventListener('click', () => openInfo(true));
$('infoClose').addEventListener('click', () => openInfo(false));
$('infoModal').addEventListener('click', e => { if (e.target === e.currentTarget) openInfo(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('infoModal').hidden) openInfo(false); });
$('themeBtn').addEventListener('click', () => { S.theme = themeNow() === 'dark' ? 'light' : 'dark'; save(); applyTheme(); });
sysLight?.addEventListener?.('change', () => { if (!S.theme) applyTheme(); });
// spekter: navpična os Lin/Log
function syncSpecScale() { for (const b of document.querySelectorAll('#specScale button')) b.classList.toggle('on', b.dataset.v === S.specScale); }
for (const b of document.querySelectorAll('#specScale button')) b.addEventListener('click', () => {
  S.specScale = b.dataset.v; save(); syncSpecScale(); drawProbe();
});
syncSpecScale();
for (const b of document.querySelectorAll('.lang-seg button')) b.addEventListener('click', () => {
  S.lang = b.dataset.lang; save(); setLang(S.lang); relabel();
});

const seek = $('seek');
seek.addEventListener('input', () => {
  if (src?.kind !== 'file' || !Number.isFinite(video.duration) || !video.duration) return;
  seekingUI = true;
  video.currentTime = seek.value / 1000 * video.duration;
  needReset = true;
  $('time').textContent = `${fmtT(video.currentTime)} / ${fmtT(video.duration)}`;
});
seek.addEventListener('change', () => { seekingUI = false; });

document.addEventListener('keydown', e => {
  if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(e.target.tagName)) { e.preventDefault(); togglePlay(); }
});

// klik/vlečenje po sliki: merilna točka ali drsnik primerjave
function contentPoint(e) {
  const r = out.getBoundingClientRect(), cw = out.width, ch = out.height;
  if (!cw || !ch || !r.width) return null;
  const s = Math.min(r.width / cw, r.height / ch), w = cw * s, h = ch * s;
  const x = (e.clientX - r.left - (r.width - w) / 2) / w, y = (e.clientY - r.top - (r.height - h) / 2) / h;
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
}
let drag = null;
const nearSplit = p => p && +S.view === 2 && Math.abs(p.x - S.split) < 0.035;
out.addEventListener('pointerdown', e => {
  const p = contentPoint(e);
  askGyroPerm();
  if (!p || !mag?.ready) return;
  if (placingRef) { setRef(p); return; }
  out.setPointerCapture(e.pointerId);
  if (nearSplit(p)) drag = 'split';
  else { drag = 'probe'; setProbe(p); }
});
out.addEventListener('pointermove', e => {
  const p = contentPoint(e);
  if (!drag) { out.style.cursor = placingRef ? 'cell' : nearSplit(p) ? 'ew-resize' : 'crosshair'; return; }
  if (!p) return;
  if (drag === 'split') { S.split = Math.min(0.99, Math.max(0.01, p.x)); renderNow(); }
  else setProbe(p);
});
for (const t of ['pointerup', 'pointercancel']) out.addEventListener(t, () => { if (drag) save(); drag = null; });

// vlečenje po spektru: izbira pasu
const spec = $('spec');
const specFreq = e => specF(e.clientX - spec.getBoundingClientRect().left, spec.clientWidth);
spec.addEventListener('pointerdown', e => { spec.setPointerCapture(e.pointerId); selA = selB = specFreq(e); drawSpectrum(); });
spec.addEventListener('pointermove', e => { if (selA !== null) { selB = specFreq(e); drawSpectrum(); } });
spec.addEventListener('pointerup', e => {
  if (selA === null) return;
  const a = selA, b = specFreq(e);
  selA = selB = null;
  let lo = Math.min(a, b), hi = Math.max(a, b);
  if (hi - lo < fsNow() / 2 * 0.015) {                 // klik: ±20 % okoli kliknjene frekvence
    let c = (a + b) / 2;
    if (peakF && Math.abs(peakF - c) < fsNow() / 2 * 0.03) c = peakF;   // pripni na vrh
    lo = c * 0.8; hi = c * 1.2;
  }
  setBand(lo, hi);
});
spec.addEventListener('pointercancel', () => { selA = selB = null; drawSpectrum(); });

window.addEventListener('resize', () => { drawProbe(); acc.redraw(); rpm.redraw(); snd.redraw(); });
if (!MIC_OK) for (const el of document.querySelectorAll('#toolSeg [data-tool="snd"], [data-i18n="infoSndH"], [data-i18n="infoSnd"]')) el.remove();
for (const b of document.querySelectorAll('#toolSeg button')) b.addEventListener('click', () => { if (b.dataset.tool !== S.tool) setTool(b.dataset.tool); });

// pospeškometer (acc.js): meritve vibracij, shranjene meritve, poročila
const acc = initAcc({ S, save, setStatus: (txt, cls) => setStatus(txt, cls, 'acc'), toast, version: APP_VERSION });
// obrati (rpm.js): tahometer s kamero, stroboskop, žiroskop
const rpm = initRpm({ S, save, setStatus: (txt, cls) => setStatus(txt, cls, 'rpm'), toast, nocam: /[?&]nocam\b/.test(location.search) });
// zvok (snd.js): hrup, terce, tonske komponente; vrhovi prikazane meritve vibracij za primerjavo
const snd = initSnd({
  S, save, setStatus: (txt, cls) => setStatus(txt, cls, 'snd'), toast, version: APP_VERSION,
  vibRef: () => {
    const c = acc.state.cur, r = c?.res;
    if (!r?.ok) return null;
    return { name: c.meta.name, f: [...r.peaks.map(p => p.f), r.main?.fDom].filter(f => f > 0) };   // le izmerjeni vrhovi (redovi so pričakovane lege)
  },
});

syncVisibility();
readPlotColors();
applyTheme();
relabel();
updateTransport();
if (mag) mag.setParams(magParams());

// odpre se na zadnjem orodju; privzeto na kameri (?nocam v naslovu kamero izklopi, npr. za preizkušanje)
setTool(S.tool, true);

// service worker le na spletu (v Expo aplikaciji je stran vgrajena in deluje brez povezave sama po sebi)
if ('serviceWorker' in navigator && !window.__EMBED) navigator.serviceWorker.register('sw.js').catch(() => {});

// za preizkušanje iz konzole
window.gibanje = { openBlob, startDemo, startCamera, setTool, setRef, clearRef, tracker, gyro, acc, rpm, snd, S,
  autoStart, get auto() { return { scan, found, msg: autoMsg }; },
  get mag() { return mag; }, get src() { return src; } };
