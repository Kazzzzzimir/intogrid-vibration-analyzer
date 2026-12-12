import { Magnifier } from './mag.js';
import { Demo, DEMO_PROBE } from './demo.js';

const $ = id => document.getElementById(id);
const out = $('out'), video = $('video');
const nf = (v, d = 2) => v.toLocaleString('sl-SI', { maximumFractionDigits: d });

// ---------------------------------------------------------------- nastavitve
const KEY = 'ojacitev-gibanja-v1';
const DEF = { mode: 0, alpha: 20, fl: 4, fh: 8, order: 2, fs: 'auto', fsCustom: 100, res: 640, lambda: 20,
  gain: 5, view: 2, split: 0.5, loop: true, speed: 1, probe: [0.5, 0.5] };
const S = { ...DEF, ...load() };
function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { /* zasebni način */ } }

let mag = null;
try { mag = new Magnifier(out); } catch (e) { fatal(e.message); }

// ---------------------------------------------------------------- stanje vira
let src = null;               // { kind: 'file'|'camera'|'demo', ... }
let vfc = 0, rafId = 0;
let lastMT = null, needReset = false;
let dts = [], fsDetected = 0, dropped = 0;
let procMs = 0, procFps = 0, lastWall = 0, lastStats = 0, fpsCount = 0;
let probe = S.probe;          // [x, y] od zgoraj levo, 0..1
let rec = null;
let seekingUI = false;
let srcLabel = '';

const COMMON_FPS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 240, 480, 960];

function fsNow() {
  if (S.fs === 'custom') return Math.max(1, +S.fsCustom || 30);
  if (S.fs !== 'auto') return +S.fs;
  return fsDetected || 30;
}

// ---------------------------------------------------------------- parametri
const magParams = () => ({ mode: +S.mode, alpha: +S.alpha, fl: +S.fl, fh: +S.fh, order: +S.order,
  fs: fsNow(), lambdaC: +S.lambda });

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
  let t = `Vzorčenje ${nf(fs)} Hz · Nyquist ${nf(nyq)} Hz`;
  if (fsDetected) t += ` · zaznan video ${nf(fsDetected)} fps`;
  if (+S.fh > nyq * 0.95) t += ` · ⚠ zgornja meja omejena na ${nf(nyq * 0.95)} Hz`;
  $('fsInfo').textContent = t;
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
  if (W !== mag.W || H !== mag.H) { mag.setup(W, H); clearProbe(); }
  if (needReset) { mag.reset(); clearProbe(); needReset = false; steps = 1; }
  const t0 = performance.now();
  for (let i = 0; i < steps; i++) {
    mag.process(source, i > 0);
    const v = i === 0 ? mag.probe(probe[0], 1 - probe[1]) : pbuf[(pn - 1) % PB];
    pushProbe(v);
  }
  const t1 = performance.now();
  procMs = procMs ? procMs * 0.9 + (t1 - t0) * 0.1 : t1 - t0;
  // obdelane sličice na sekundo, merjeno v oknih po ~1 s
  fpsCount++;
  if (!lastWall) lastWall = t1;
  else if (t1 - lastWall >= 1000) { procFps = fpsCount * 1000 / (t1 - lastWall); fpsCount = 0; lastWall = t1; }
}

function show() {
  renderNow();
  const t = performance.now();
  if (t - lastProbeDraw > 120) drawProbe();
  if (t - lastStats > 300) updateStats();
}

function renderNow() {
  if (mag?.ready) mag.render({ view: +S.view, split: S.split, gain: +S.gain, probe: [probe[0], 1 - probe[1]], ring: !rec });
}

function updateStats() {
  lastStats = performance.now();
  if (!mag?.ready) { $('stats').textContent = ''; return; }
  const p = [`${mag.W}×${mag.H}`, `${mag.N} ravni`, `${nf(procMs, 1)} ms`, `${nf(procFps, 0)} sl/s`];
  if (dropped) p.push(`⚠ izpuščenih ${dropped}`);
  const st = $('stats');
  st.textContent = p.join(' · ');
  st.classList.toggle('warn', dropped > 0);
  st.title = dropped ? 'Brskalnik izpušča sličice (nadomeščene s ponovitvijo prejšnje). Za natančnejši rezultat zmanjšaj hitrost predvajanja ali ločljivost obdelave.' : '';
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
  onSourceStart(name.length > 28 ? name.slice(0, 26) + '…' : name);
}

async function startCamera() {
  if (!mag) return;
  if (!navigator.mediaDevices?.getUserMedia) return toast('Kamera ni na voljo (potrebna je povezava https).');
  stopSource();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
      facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } } });
    video.removeAttribute('src');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    src = { kind: 'camera', video, stream };
    const fr = stream.getVideoTracks()[0]?.getSettings?.().frameRate;
    onSourceStart('kamera');
    if (fr) fsDetected = fr;
    applyParams(true);
    startVideoLoop();
  } catch (e) {
    toast('Dostop do kamere ni uspel: ' + e.message);
  }
}

// ---------------------------------------------------------------- demo
function startDemo() {
  if (!mag) return;
  stopSource();
  const demo = new Demo(640, 360, 60);
  src = { kind: 'demo', demo, clock: 0, n: 0, last: performance.now(), playing: true };
  onSourceStart('demo');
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
  lastMT = null; dts = []; dropped = 0; procFps = 0; procMs = 0; lastWall = 0; fpsCount = 0;
  needReset = true;
  clearProbe();
  $('empty').hidden = true;
  srcLabel = label;
  setStatus(label, 'on');
  applyParams(true);
  updateTransport();
}

function stopSource() {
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
  pb.textContent = playingNow() ? '⏸' : '▶';
  $('seek').disabled = src?.kind !== 'file';
  $('recBtn').disabled = !src;
  if (!src) $('time').textContent = '0:00 / 0:00';
}

function setStatus(text, cls = '') {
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

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < h; k++) {
        const a = i + k, b = a + h;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function detrend(x) {
  const n = x.length;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += x[i]; sxy += i * x[i]; sxx += i * i; }
  const den = n * sxx - sx * sx;
  const b = den ? (n * sxy - sx * sy) / den : 0, a = (sy - b * sx) / n;
  for (let i = 0; i < n; i++) x[i] -= a + b * i;
  return x;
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

function fitCanvas(c) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return [g, c.clientWidth, c.clientHeight];
}

function niceStep(range, target) {
  const raw = range / target, p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map(k => k * p).find(s => s >= raw) || raw;
}

const SPEC_PAD = { l: 8, r: 10, t: 8, b: 20 };
function specX(f, w) { return SPEC_PAD.l + f / (fsNow() / 2) * (w - SPEC_PAD.l - SPEC_PAD.r); }
function specF(x, w) { return Math.max(0, Math.min(1, (x - SPEC_PAD.l) / (w - SPEC_PAD.l - SPEC_PAD.r))) * fsNow() / 2; }

function drawProbe() {
  lastProbeDraw = performance.now();
  drawWave();
  drawSpectrum();
}

function drawWave() {
  const [g, w, h] = fitCanvas($('wave'));
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#0f1528';
  g.fillRect(0, 0, w, h);
  const n = Math.min(pn, Math.round(fsNow() * 4), 1024);
  g.font = '11px system-ui, sans-serif';
  if (n < 8) { g.fillStyle = '#8b95b3'; g.fillText('svetlost v merilni točki – čakam na podatke', 8, 16); return; }
  const x = detrend(lastSamples(n));
  let mx = 1e-9;
  for (const v of x) mx = Math.max(mx, Math.abs(v));
  g.strokeStyle = 'rgba(255,255,255,0.08)';
  g.beginPath(); g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();
  g.strokeStyle = '#ffd23f';
  g.lineWidth = 1.2;
  g.beginPath();
  for (let i = 0; i < n; i++) g.lineTo(i / (n - 1) * w, h / 2 - x[i] / mx * (h / 2 - 6));
  g.stroke();
  g.fillStyle = '#8b95b3';
  g.fillText(`svetlost · zadnjih ${nf(n / fsNow(), 1)} s · razpon ±${nf(mx * 255, 2)} sivine`, 8, 13);
}

function drawSpectrum() {
  const [g, w, h] = fitCanvas($('spec'));
  const P = SPEC_PAD, fs = fsNow(), nyq = fs / 2, ph = h - P.t - P.b;
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#0f1528';
  g.fillRect(0, 0, w, h);

  // izbrani pas
  const fl = mag ? mag.band[0] : +S.fl, fh = mag ? mag.band[1] : +S.fh;
  g.fillStyle = 'rgba(255,210,63,0.13)';
  g.fillRect(specX(fl, w), P.t, specX(fh, w) - specX(fl, w), ph);
  g.strokeStyle = 'rgba(255,210,63,0.6)';
  g.beginPath();
  for (const f of [fl, fh]) { const x = Math.round(specX(f, w)) + 0.5; g.moveTo(x, P.t); g.lineTo(x, P.t + ph); }
  g.stroke();

  // os in mreža
  const step = niceStep(nyq, Math.max(3, Math.floor(w / 70)));
  g.font = '11px system-ui, sans-serif';
  g.textAlign = 'center';
  for (let f = 0; f <= nyq + 1e-9; f += step) {
    const x = Math.round(specX(f, w)) + 0.5;
    g.strokeStyle = 'rgba(255,255,255,0.06)';
    g.beginPath(); g.moveTo(x, P.t); g.lineTo(x, P.t + ph); g.stroke();
    g.fillStyle = '#8b95b3';
    g.fillText(nf(f, 2), x, h - 5);
  }
  g.textAlign = 'left';

  const sp = spectrum();
  $('peakBtn').disabled = true;
  if (!sp) {
    g.fillStyle = '#8b95b3';
    g.fillText('spekter – zbiram vzorce …', P.l + 4, P.t + 14);
    $('peak').textContent = '';
  } else {
    const { m, df } = sp, k0 = Math.max(2, Math.ceil(0.2 / df));
    let mx = 1e-12, kp = k0;
    for (let k = k0; k < m.length; k++) if (m[k] > mx) { mx = m[k]; kp = k; }
    g.beginPath();
    g.moveTo(specX(0, w), P.t + ph);
    for (let k = 0; k < m.length; k++) g.lineTo(specX(k * df, w), P.t + ph - Math.min(1, (k < k0 ? 0 : m[k]) / mx) * ph);
    g.lineTo(specX((m.length - 1) * df, w), P.t + ph);
    g.closePath();
    g.fillStyle = 'rgba(79,163,255,0.25)';
    g.fill();
    g.strokeStyle = '#4fa3ff';
    g.lineWidth = 1.3;
    g.stroke();
    // vrh s parabolično interpolacijo
    let d = 0;
    if (kp > 0 && kp < m.length - 1) {
      const a = m[kp - 1], b = m[kp], c = m[kp + 1], den = a - 2 * b + c;
      if (den) d = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den));
    }
    peakF = (kp + d) * df;
    const x = specX(peakF, w);
    g.fillStyle = '#ffd23f';
    g.beginPath(); g.moveTo(x, P.t + 2); g.lineTo(x - 4, P.t - 4 + 2); g.lineTo(x + 4, P.t - 4 + 2); g.fill();
    $('peak').textContent = `vrh ${nf(peakF, 2)} Hz · ${nf(mx, 3)} sivine · ločljivost ${nf(df, 3)} Hz`;
    $('peakBtn').disabled = false;
  }

  if (selA !== null && selB !== null) {
    g.fillStyle = 'rgba(255,255,255,0.15)';
    const a = specX(Math.min(selA, selB), w), b = specX(Math.max(selA, selB), w);
    g.fillRect(a, P.t, Math.max(1, b - a), ph);
  }
}

function setBand(lo, hi) {
  const nyq = fsNow() / 2;
  hi = Math.min(hi, nyq * 0.95);
  lo = Math.max(0.05, Math.min(lo, hi * 0.9));
  const r = v => Math.round(v * (v < 10 ? 100 : 10)) / (v < 10 ? 100 : 10);
  S.fl = r(lo); S.fh = r(hi);
  $('fl').value = S.fl;
  $('fh').value = S.fh;
  save();
  applyParams(true);
}

// ---------------------------------------------------------------- snemanje
function toggleRec() {
  if (rec) { rec.stop(); return; }
  if (!out.captureStream || !window.MediaRecorder) return toast('Snemanje v tem brskalniku ni podprto.');
  const types = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mime = types.find(t => MediaRecorder.isTypeSupported(t)) || '';
  const stream = out.captureStream(Math.min(60, Math.max(15, Math.round(procFps) || 30)));
  const chunks = [];
  let r;
  try { r = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: 8e6 }); }
  catch (e) { return toast('Snemanja ni mogoče začeti: ' + e.message); }
  r.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  r.onstop = () => {
    stream.getTracks().forEach(t => t.stop());
    const type = r.mimeType || mime || 'video/webm';
    const blob = new Blob(chunks, { type });
    const d = new Date(), z = v => String(v).padStart(2, '0');
    const name = `ojacitev-gibanja-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
    rec = null;
    updateRec();
    if (window.ReactNativeWebView) { sendToApp(blob, name).catch(e => toast('Posnetka ni bilo mogoče predati: ' + e.message)); return; }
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
  b.textContent = rec ? '⏹ Ustavi' : '⏺ Snemaj';
  b.classList.toggle('rec', !!rec);
  if (src) setStatus(rec ? '⏺ snemam' : srcLabel, rec ? 'rec' : 'on');
  renderNow();
}

// ---------------------------------------------------------------- obvestila
let toastT = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { t.hidden = true; }, 6000);
}
function fatal(msg) {
  const e = $('empty');
  e.innerHTML = `<p><b>Aplikacija ne more teči v tem brskalniku.</b></p><p class="hint">${msg}</p>`;
  document.querySelectorAll('.sources button, .sources .btn').forEach(b => { b.disabled = true; b.style.pointerEvents = 'none'; });
}

// ---------------------------------------------------------------- vezava kontrol
function bindRange(id, key, onInput) {
  const el = $(id), lab = $(id + 'Val');
  el.value = S[key];
  if (lab) lab.textContent = S[key];
  el.addEventListener('input', () => {
    S[key] = +el.value;
    if (lab) lab.textContent = S[key];
    onInput();
  });
  el.addEventListener('change', save);
}

function syncVisibility() {
  $('lambdaRow').hidden = +S.mode !== 1;
  $('gainRow').hidden = +S.view !== 4;
  $('fsCustom').hidden = S.fs !== 'custom';
}

$('mode').value = S.mode;
$('mode').addEventListener('change', e => { S.mode = +e.target.value; syncVisibility(); save(); applyParams(true); });
$('order').value = String(S.order);
$('order').addEventListener('change', e => { S.order = +e.target.value; save(); applyParams(true); });
bindRange('alpha', 'alpha', () => applyParams(false));
bindRange('lambda', 'lambda', () => applyParams(false));
bindRange('gain', 'gain', renderNow);

$('fl').value = S.fl;
$('fh').value = S.fh;
for (const id of ['fl', 'fh']) $(id).addEventListener('change', () => {
  const lo = parseFloat($('fl').value), hi = parseFloat($('fh').value);
  if (!(lo > 0) || !(hi > lo)) { $('fl').value = S.fl; $('fh').value = S.fh; return toast('Spodnja meja mora biti manjša od zgornje.'); }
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
$('camBtn').addEventListener('click', startCamera);
$('demoBtn').addEventListener('click', startDemo);
$('playBtn').addEventListener('click', togglePlay);
$('recBtn').addEventListener('click', toggleRec);
video.addEventListener('play', updateTransport);
video.addEventListener('pause', updateTransport);
video.addEventListener('error', () => { if (src?.kind === 'file') toast('Videa ni mogoče predvajati (nepodprt format ali kodek).'); });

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
  if (!p || !mag?.ready) return;
  out.setPointerCapture(e.pointerId);
  if (nearSplit(p)) drag = 'split';
  else { drag = 'probe'; setProbe(p); }
});
out.addEventListener('pointermove', e => {
  const p = contentPoint(e);
  if (!drag) { out.style.cursor = nearSplit(p) ? 'ew-resize' : 'crosshair'; return; }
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

window.addEventListener('resize', () => drawProbe());

syncVisibility();
updateFsInfo();
updateTransport();
drawProbe();
if (mag) mag.setParams(magParams());

// service worker le na spletu (v Expo aplikaciji je stran vgrajena in deluje brez povezave sama po sebi)
if ('serviceWorker' in navigator && !window.__EMBED) navigator.serviceWorker.register('sw.js').catch(() => {});

// za preizkušanje iz konzole
window.gibanje = { openBlob, startDemo, S, get mag() { return mag; }, get src() { return src; } };
