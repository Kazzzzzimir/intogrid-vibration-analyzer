// Način »Obrati«: merjenje vrtljajev na tri načine.
//  • Oznaka (tahometer s kamero): kamera gleda svetlo (odsevno) oznako na vrtečem se delu. Svetlost okna okoli
//    oznake utripa z vrtljaji; frekvenca se poišče z Fourierovo vsoto na dejanskih (neenakomernih) časih sličic –
//    vsota prvih treh harmonikov, nato natančna vrednost z zlatim rezom. Nad polovico hitrosti sličic se utripanje
//    potuji; tedaj uporabnik vnese pričakovane vrtljaje in iskanje se omeji na ±20 % okoli njih.
//  • Stroboskop: prikažejo se le sličice, ki padejo v isto fazo izbrane frekvence bliskov. Ko se ta ujema z
//    vrtljaji, vrteči se del na sliki obstane (bliske nadomešča kratka osvetlitev kamere).
//  • Žiroskop: telefon leži na vrtečem se delu in neposredno meri kotno hitrost (do ~2000 °/s ≈ 330 min⁻¹).
// Vir slike je kamera (getUserMedia) ali demo; žiroskop bere Expo (window.__gyro) ali brskalnik (devicemotion).
import { t } from './i18n.js';
import { FONT, PC, SYNC_LAG, clockSync, drawSeries, fitCanvas, hLine, label, nf, nfx, niceStep, tickLabel, vLine, waitText } from './plot.js';

const $ = id => document.getElementById(id);
const post = m => window.ReactNativeWebView?.postMessage(JSON.stringify(m));
const inApp = () => !!window.ReactNativeWebView;
const motionNeedsTap = () => typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const MODES = ['tacho', 'strobe', 'gyro'];
const MARKS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12];
const AW = 96;                    // širina pomanjšane slike za analizo (px)
const CELL = 4;                   // celica (px pomanjšane slike); okno oznake = 2 × 2 celici
const RING = 2048;                // sličic v medpomnilniku (8 s pri 240 sl/s)
const WIN = 8, MIN_WIN = 1.5;     // s – okno analize oznake
const HARM = [1, 0.5, 0.33];      // uteži prvih treh harmonikov
const SNR_MIN = 12;               // dB – pod tem ni zanesljivega utripanja
const STROBE_HITS = 1.5;          // fazno okno stroboskopa: ~3 osvežitve/s (±9° pri 60 sl/s, ±4,5° pri 120 sl/s)
const STROBE_GAP = 0.5;           // s – brez zadetka v oknu se prikaže najboljša sličica zadnje pol sekunde
const CLK_N = 1200;               // sličic za glajenje ure (premica indeks → čas), največ 20 s
const GYRO_LIM = 30;              // rad/s – blizu meje žiroskopa (2000 °/s = 34,9 rad/s)
const DEMO_FPS = 60, DEMO_ROT = 24.6;          // demo kamere: gred 1476 min⁻¹
const DEMO_TT = -100 / 3 / 60;                 // demo žiroskopa: gramofon 33⅓ min⁻¹, v smeri urinega kazalca

/** iskalni pas utripov [lo, hi] (Hz) okoli pričakovanih utripov fp: ±20 %, a ožji od fs/2 */
const bandAround = (fp, fs) => { const half = Math.min(fp * 0.2, fs * 0.24); return [Math.max(0.05, fp - half), fp + half]; };
const fmtRpm = v => nfx(v, v >= 1000 ? 0 : v >= 100 ? 1 : 2);
const fmtHz = v => nfx(v, v >= 100 ? 1 : v >= 10 ? 2 : 3);

// ---------------------------------------------------------------- matematika
/** odstrani povprečje in linearni trend (na mestu) */
function detrend(tt, x) {
  const n = x.length;
  let st = 0, sx = 0, stt = 0, stx = 0;
  for (let i = 0; i < n; i++) { st += tt[i]; sx += x[i]; stt += tt[i] * tt[i]; stx += tt[i] * x[i]; }
  const d = n * stt - st * st, b = d ? (n * stx - st * sx) / d : 0, a = (sx - b * st) / n;
  for (let i = 0; i < n; i++) x[i] -= a + b * tt[i];
}
/** |Σ x·e^(−iωt)|² pri frekvenci f (neenakomerni časi) */
function dft2(tt, x, f) {
  const w = 2 * Math.PI * f;
  let re = 0, im = 0;
  for (let i = 0; i < x.length; i++) { const a = w * tt[i]; re += x[i] * Math.cos(a); im -= x[i] * Math.sin(a); }
  return re * re + im * im;
}
const scoreAt = (tt, x, f) => HARM.reduce((s, w, h) => s + w * dft2(tt, x, (h + 1) * f), 0);

/** vsota harmonikov na mreži lo + j·df (j < G); kazalec se vrti z rekurzijo – brez kotnih funkcij v notranji zanki */
function harmonicGrid(tt, x, lo, df, G) {
  const sc = new Float64Array(G), re = new Float64Array(G), im = new Float64Array(G);
  for (let h = 0; h < HARM.length; h++) {
    re.fill(0); im.fill(0);
    const k = h + 1;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const a0 = -2 * Math.PI * k * lo * tt[i], da = -2 * Math.PI * k * df * tt[i];
      let cr = Math.cos(a0), ci = Math.sin(a0);
      const sr = Math.cos(da), si = Math.sin(da);
      for (let j = 0; j < G; j++) {
        re[j] += xi * cr; im[j] += xi * ci;
        const nr = cr * sr - ci * si;
        ci = cr * si + ci * sr; cr = nr;
      }
    }
    const w = HARM[h];
    for (let j = 0; j < G; j++) sc[j] += w * (re[j] * re[j] + im[j] * im[j]);
  }
  return sc;
}
/** najvišja vrednost vsote harmonikov na [f0 − df, f0 + df] (zlati rez) */
function refine(tt, x, f0, df) {
  const g = (Math.sqrt(5) - 1) / 2;
  let a = f0 - df, b = f0 + df, c = b - g * (b - a), d = a + g * (b - a);
  let fc = scoreAt(tt, x, c), fd = scoreAt(tt, x, d);
  for (let k = 0; k < 28; k++) {
    if (fc > fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = scoreAt(tt, x, c); }
    else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = scoreAt(tt, x, d); }
  }
  return (a + b) / 2;
}
function median(a) {
  const s = Float64Array.from(a).sort();
  return s.length ? s[s.length >> 1] : 0;
}

// ---------------------------------------------------------------- demo: gred z jermenico in odsevno oznako
class RotorDemo {
  constructor(w = 640, h = 360) {
    this.w = w; this.h = h;
    this.canvas = document.createElement('canvas');
    this.canvas.width = w; this.canvas.height = h;
    this.g = this.canvas.getContext('2d');
    this.label = '';
    this.bg = document.createElement('canvas');
    this.bg.width = w; this.bg.height = h;
    this.drawBg(this.bg.getContext('2d'));
  }
  drawBg(g) {
    const { w, h } = this;
    const wall = g.createLinearGradient(0, 0, 0, h);
    wall.addColorStop(0, '#3a4049'); wall.addColorStop(0.72, '#2b3038'); wall.addColorStop(0.72, '#1d2126'); wall.addColorStop(1, '#14171b');
    g.fillStyle = wall; g.fillRect(0, 0, w, h);
    // podstavek in ohišje motorja (desno), gred proti jermenici
    g.fillStyle = '#23272d'; g.fillRect(150, 268, 420, 26);
    g.fillStyle = '#2f5d8a'; g.fillRect(360, 110, 200, 150);
    g.fillStyle = '#284f75';
    for (let x = 372; x < 552; x += 14) g.fillRect(x, 112, 7, 146);
    g.fillStyle = '#3a6c9c'; g.fillRect(352, 150, 10, 70);
    g.fillStyle = '#9aa3ad'; g.fillRect(256, 176, 100, 16);
    g.fillStyle = '#4a515b'; g.fillRect(232, 250, 50, 22);
    g.fillStyle = '#ffd24a'; g.fillRect(392, 91, 104, 15);
    g.fillStyle = '#111'; g.font = '600 10px sans-serif'; g.fillText('400 V · 1480 min⁻¹', 397, 102);
  }
  rotor(g, cx, cy, R, a) {
    g.save();
    g.translate(cx, cy); g.rotate(a);
    g.fillStyle = '#2e333a'; g.beginPath(); g.arc(0, 0, R, 0, 2 * Math.PI); g.fill();
    g.strokeStyle = '#1b1e22'; g.lineWidth = 6; g.beginPath(); g.arc(0, 0, R - 3, 0, 2 * Math.PI); g.stroke();
    g.fillStyle = '#23272c';                                // luknje v jermenici (nizek kontrast)
    for (let k = 0; k < 5; k++) { const b = k * 2 * Math.PI / 5; g.beginPath(); g.arc(Math.cos(b) * R * 0.56, Math.sin(b) * R * 0.56, R * 0.17, 0, 2 * Math.PI); g.fill(); }
    g.fillStyle = '#5b636d'; g.beginPath(); g.arc(0, 0, R * 0.2, 0, 2 * Math.PI); g.fill();
    g.fillStyle = '#7d8691'; g.beginPath(); g.arc(R * 0.08, 0, R * 0.05, 0, 2 * Math.PI); g.fill();
    g.strokeStyle = '#fff6cf'; g.lineWidth = 15; g.lineCap = 'butt';   // odsevna oznaka na obodu (40°)
    g.beginPath(); g.arc(0, 0, R - 15, -0.35, 0.35); g.stroke();
    g.restore();
  }
  render(tt, exp = 0.0008) {
    const g = this.g;
    g.drawImage(this.bg, 0, 0);
    // osvetlitev (privzeto ~1/1000 s): povprečje leg med odprtjem zaklopa, vsaka ~10°
    const n = clamp(Math.ceil(exp * DEMO_ROT * 36), 3, 36);
    for (let i = 0; i < n; i++) {
      g.globalAlpha = 1 / (i + 1);
      this.rotor(g, 250, 184, 104, 2 * Math.PI * DEMO_ROT * (tt + exp * (i / (n - 1) - 0.5)));
    }
    g.globalAlpha = 0.015 + Math.random() * 0.02;            // šum osvetlitve
    g.fillStyle = Math.random() < 0.5 ? '#000' : '#fff';
    g.fillRect(0, 0, this.w, this.h);
    g.globalAlpha = 1;
    g.font = '13px -apple-system, Segoe UI, sans-serif';
    g.fillStyle = 'rgba(255,255,255,.75)';
    g.fillText(this.label, 12, this.h - 12);
  }
}

// ---------------------------------------------------------------- modul
export function initRpm(ctx) {
  const { S, save, setStatus, toast } = ctx;
  const DEF = { rpmMode: 'tacho', rpmMarks: 1, rpmExpect: '', rpmStrobe: 1500, rpmPhase: 0, rpmLive: false, rpmGyroView: 'speed', rpmGyroTr: 'vxyz', rpmGyroSpan: 10 };
  for (const k in DEF) if (S[k] === undefined || S[k] === null) S[k] = DEF[k];
  if (!MODES.includes(S.rpmMode)) S.rpmMode = 'tacho';
  if (S.rpmGyroView !== 'axes') S.rpmGyroView = 'speed';
  S.rpmGyroSpan = 10;                                     // okno grafa: ob vsakem zagonu 10 s, izbira velja do zaprtja
  if (typeof S.rpmGyroTr !== 'string' || !/[vxyz]/.test(S.rpmGyroTr)) S.rpmGyroTr = 'vxyz';

  const video = $('rpmVideo'), out = $('rpmOut'), og = out.getContext('2d');
  const ac = document.createElement('canvas');               // pomanjšana slika za analizo
  const agx = ac.getContext('2d', { willReadFrequently: true });

  let shown = false, timer = 0;
  let cam = null, camGen = 0;          // { kind: 'camera'|'demo', stream, track, caps, torch, short, vfc, raf, ... }
  let outW = 0, outH = 0, AH = 0, ncx = 0, ncy = 0, nc = 0;
  const T = new Float64Array(RING), A = new Float32Array(RING);   // čas sličice, svetlost cele slike
  let cells = null;                    // svetlost celic: RING × nc
  let nS = 0;                          // število sličic
  let roiB = { x: 0, y: 0, auto: true, set: false };              // okno oznake (indeks leve zgornje celice)
  let res = null, fpsNow = 0;
  const hist = [];                     // zadnji rezultati oznake (raztros)
  const strobe = { t0: NaN, lastShow: -1e9, best: Infinity, bestTrue: NaN, shownTrue: NaN, hitTimes: [] };
  const sbuf = document.createElement('canvas'), sbx = sbuf.getContext('2d');   // najboljša sličica od zadnjega prikaza

  // ------------------------------------------------------------ sličice
  function frame(el, w, h, tt) {
    if (!w || !h) return;
    const ow = Math.min(w, 960), oh = Math.round(ow * h / w);
    if (ow !== outW || oh !== outH) { outW = out.width = ow; outH = out.height = oh; }
    const ah = Math.max(8, Math.round(AW * h / w));
    if (ah !== AH) {
      AH = ah; ac.width = AW; ac.height = AH;
      ncx = Math.floor(AW / CELL); ncy = Math.floor(AH / CELL); nc = ncx * ncy;
      cells = new Float32Array(RING * nc);
      nS = 0;
      if (!roiB.set) roiB = { x: (ncx >> 1) - 1, y: (ncy >> 1) - 1, auto: roiB.auto, set: true };
    }
    if (nS) {
      const prev = T[(nS - 1) % RING];
      if (tt <= prev) { if (tt < prev - 1) { nS = 0; hist.length = 0; } else return; }    // ponovljena sličica / nova ura
    }
    if (!Number.isFinite(strobe.t0)) strobe.t0 = tt;

    agx.drawImage(el, 0, 0, w, h, 0, 0, AW, AH);
    const d = agx.getImageData(0, 0, AW, AH).data;
    const r = nS % RING, base = r * nc;
    cells.fill(0, base, base + nc);
    let sum = 0;
    for (let y = 0, p = 0; y < AH; y++) {
      const cy = (y / CELL) | 0, row = cy < ncy ? base + cy * ncx : -1;
      for (let x = 0; x < AW; x++, p += 4) {
        const v = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
        sum += v;
        if (row >= 0) { const cx = (x / CELL) | 0; if (cx < ncx) cells[row + cx] += v; }
      }
    }
    const k = 1 / (CELL * CELL);
    for (let c = base; c < base + nc; c++) cells[c] *= k;
    T[r] = tt; A[r] = sum / (AW * AH);
    nS++;

    // prikaz: oznaka (in živa slika) vsako sličico, stroboskop le v fazi
    if (S.rpmMode !== 'strobe' || S.rpmLive) {
      og.drawImage(el, 0, 0, w, h, 0, 0, outW, outH);
      drawRoi();
    } else strobeFrame(el, w, h, tt);
  }

  /** stroboskop: sličica v faznem oknu se prikaže takoj; če je ni pol sekunde, se prikaže tista z najmanjšim
   *  faznim odmikom (izbrana faza ostane – slika ne skoči, tudi ko je frekvenca v razmerju s hitrostjo sličic) */
  function strobeFrame(el, w, h, tt) {
    const f = (+S.rpmStrobe || 0) / 60;
    const ph = f * (tt - strobe.t0) - (+S.rpmPhase || 0) / 360;
    const r = Math.abs(ph - Math.round(ph));
    const late = tt - strobe.lastShow > STROBE_GAP, trueT = cam?.trueT ?? tt;
    const show = (src, sw, sh, tTrue) => {
      og.drawImage(src, 0, 0, sw, sh, 0, 0, outW, outH);
      strobe.shownTrue = tTrue; strobe.lastShow = tt; strobe.best = Infinity;
      const now = performance.now();
      strobe.hitTimes.push(now);
      while (strobe.hitTimes.length && now - strobe.hitTimes[0] > 2000) strobe.hitTimes.shift();
    };
    if (r < clamp(STROBE_HITS / (fpsNow || 30), 0.012, 0.03) || (late && r <= strobe.best)) { show(el, w, h, trueT); return; }
    if (late) show(sbuf, outW, outH, strobe.bestTrue);       // ta sličica začne novo obdobje
    if (r < strobe.best) {
      if (sbuf.width !== outW || sbuf.height !== outH) { sbuf.width = outW; sbuf.height = outH; }
      sbx.drawImage(el, 0, 0, w, h, 0, 0, outW, outH);
      strobe.best = r; strobe.bestTrue = trueT;
    }
  }

  const roiAt = r => {
    const b = r * nc + roiB.y * ncx + roiB.x;
    return (cells[b] + cells[b + 1] + cells[b + ncx] + cells[b + ncx + 1]) / 4;
  };

  function drawRoi() {
    if (!cells) return;
    const sx = outW / AW, sy = outH / AH;
    og.lineWidth = Math.max(2, outW / 320);
    og.strokeStyle = '#ffd24a';
    og.setLineDash(roiB.auto ? [6, 4] : []);
    og.strokeRect(roiB.x * CELL * sx, roiB.y * CELL * sy, 2 * CELL * sx, 2 * CELL * sy);
    og.setLineDash([]);
  }

  // ------------------------------------------------------------ analiza oznake
  /** samodejno okno: blok 2 × 2 celic z največjim »utripanjem« (std · (1 + pozitivna asimetrija)) zadnji 2 s */
  function autoRoi(from, to) {
    const n = to - from;
    if (n < 10) return;
    let best = -1, bx = roiB.x, by = roiB.y, cur = 0;
    const s = new Float64Array(n);
    for (let y = 0; y < ncy - 1; y++) for (let x = 0; x < ncx - 1; x++) {
      const o = y * ncx + x;
      let m = 0;
      for (let k = 0; k < n; k++) {
        const b = ((from + k) % RING) * nc + o;
        const v = cells[b] + cells[b + 1] + cells[b + ncx] + cells[b + ncx + 1];
        s[k] = v; m += v;
      }
      m /= n;
      let m2 = 0, m3 = 0;
      for (let k = 0; k < n; k++) { const e = s[k] - m; m2 += e * e; m3 += e * e * e; }
      m2 /= n; m3 /= n;
      const sd = Math.sqrt(m2) / 4, skew = m2 > 1e-9 ? m3 / Math.pow(m2, 1.5) : 0;
      const score = sd * (1 + Math.max(0, skew));
      if (x === roiB.x && y === roiB.y) cur = score;
      if (score > best) { best = score; bx = x; by = y; }
    }
    if (best > 1.3 * cur && (bx !== roiB.x || by !== roiB.y)) { roiB.x = bx; roiB.y = by; hist.length = 0; }
  }

  function analyzeTacho() {
    if (!cells || !cam) { res = null; return; }
    const have = Math.min(nS, RING);
    if (have < 20) { res = { wait: true }; return; }
    const iEnd = nS - 1, tEnd = T[iEnd % RING];
    let n = 1;
    while (n < have && tEnd - T[(iEnd - n) % RING] <= WIN) n++;
    const i0 = nS - n, span = tEnd - T[i0 % RING];
    fpsNow = (n - 1) / Math.max(span, 1e-6);
    if (roiB.auto) autoRoi(Math.max(i0, nS - Math.ceil(fpsNow * 2)), nS);
    if (span < MIN_WIN) { res = { wait: true }; return; }

    const tt = new Float64Array(n), x = new Float64Array(n), gl = new Float64Array(n);
    let mx = 0, mg = 0;
    for (let k = 0; k < n; k++) {
      const r = (i0 + k) % RING;
      tt[k] = T[r] - tEnd; x[k] = roiAt(r); gl[k] = A[r];
      mx += x[k]; mg += gl[k];
    }
    mx /= n; mg /= n;
    detrend(tt, x); detrend(tt, gl);

    const M = +S.rpmMarks || 1, E = +S.rpmExpect || 0;
    let lo, hi;
    const fpE = M * E / 60;
    if (E > 0) [lo, hi] = bandAround(fpE, fpsNow);
    else { lo = Math.max(0.3, 3 / span); hi = fpsNow * 0.48; }
    if (!(hi > lo * 1.05)) { res = { ok: false }; return; }
    const G = Math.min(3000, Math.ceil((hi - lo) * 4 * span) + 1), df = (hi - lo) / (G - 1);
    const sc = harmonicGrid(tt, x, lo, df, G);
    const med = median(sc) || 1e-12;
    const spec = { lo, hi, df, sc, M, med };

    // vrhovi po velikosti; izloči utripanje luči (enako relativno utripa vsa slika)
    const peaks = [];
    for (let j = 0; j < G; j++) {
      const v = sc[j];
      if ((j === 0 || v >= sc[j - 1]) && (j === G - 1 || v > sc[j + 1])) peaks.push(j);
    }
    peaks.sort((a, b) => sc[b] - sc[a]);
    let flickTop = 0, top = 0;
    const ok = [];
    for (const j of peaks.slice(0, 12)) {
      const f = lo + j * df;
      const a = Math.sqrt(dft2(tt, x, f)) / Math.max(mx, 1), b = Math.sqrt(dft2(tt, gl, f)) / Math.max(mg, 1);
      if (a < 3 * b) { flickTop = Math.max(flickTop, sc[j]); continue; }
      if (!top) top = sc[j];
      if (sc[j] >= 0.65 * top) ok.push(j);
    }
    // opozorilo le, če bi izločeni vrh sicer lahko obveljal
    const flicker = flickTop >= med * 10 ** (SNR_MIN / 10) && flickTop >= 0.5 * (top || flickTop);
    if (!ok.length) { res = { ok: false, flicker, spec }; return; }
    // od enakovrednih vrhov: s pričakovanimi vrtljaji najbližji njim (potujeni zrcalni vrh je enako močan),
    // sicer najnižja frekvenca (pri ozki oznaki bi bil lahko 2. harmonik enako močan)
    const fAt = q => lo + q * df;
    const j = E > 0 ? ok.reduce((a, b) => Math.abs(fAt(b) - fpE) < Math.abs(fAt(a) - fpE) ? b : a) : Math.min(...ok);
    const f = refine(tt, x, lo + j * df, df);
    const snr = 10 * Math.log10(scoreAt(tt, x, f) / med);
    const rpm = f * 60 / M;
    const good = snr >= SNR_MIN;
    if (good) { hist.push(rpm); if (hist.length > 8) hist.shift(); }
    spec.f = f;
    res = { ok: good, f, rpm, snr, flicker, edge: !E && f > 0.9 * hi, spec };
  }

  function spread() {
    if (hist.length < 4) return null;
    const m = hist.reduce((a, b) => a + b, 0) / hist.length;
    return Math.sqrt(hist.reduce((a, b) => a + (b - m) * (b - m), 0) / (hist.length - 1));
  }

  // ------------------------------------------------------------ kamera in demo
  function stopCam() {
    camGen++;
    if (cam) {
      if (cam.vfc && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(cam.vfc);
      cancelAnimationFrame(cam.raf);
      cam.stream?.getTracks().forEach(tr => tr.stop());
      video.pause();
      video.srcObject = null;
      cam = null;
    }
    nS = 0; res = null; hist.length = 0;
  }
  function onCamStart() {
    nS = 0; res = null; hist.length = 0;
    strobe.t0 = NaN; strobe.lastShow = -1e9; strobe.best = Infinity; strobe.hitTimes = [];
    clk.raw = NaN;
    setStatus(t(cam.kind === 'demo' ? 'srcDemo' : 'srcCam'), 'on');
    ui();
  }

  async function startCam(auto = false) {
    stopCam();
    if (!navigator.mediaDevices?.getUserMedia) { if (!auto) toast(t('errNoCam')); setStatus(t('statusNone')); ui(); return; }
    const gen = camGen;
    setStatus(t('camStarting'));
    try {
      // višja hitrost sličic pomeni višje vrtljaje brez potujitve; ločljivost je manj pomembna
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
        facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 120 } } });
      if (gen !== camGen || !shown || S.rpmMode === 'gyro') { stream.getTracks().forEach(tr => tr.stop()); return; }
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      const track = stream.getVideoTracks()[0];
      let caps = {};
      try { caps = track.getCapabilities?.() || {}; } catch { /* brez zmožnosti */ }
      cam = { kind: 'camera', stream, track, caps, torch: false, short: false, vfc: 0, raf: 0, media: null, lastMedia: -1 };
      onCamStart();
      if ('requestVideoFrameCallback' in video) cam.vfc = video.requestVideoFrameCallback(onVFC);
      else {
        const loop = () => {
          if (cam?.kind !== 'camera') return;
          cam.raf = requestAnimationFrame(loop);
          if (video.readyState >= 2) frame(video, video.videoWidth, video.videoHeight, performance.now() / 1000);
        };
        cam.raf = requestAnimationFrame(loop);
      }
    } catch (e) {
      if (gen !== camGen) return;
      setStatus(t('statusNone'));
      if (!(auto && e.name === 'NotFoundError')) toast(t('errCam', { msg: e.message }));
      ui();
    }
  }

  // Ura sličic, kadar brskalnik ne da časa zajema: čas prikaza poskakuje za obdelavo in osveževanje zaslona (do ~17 ms,
  // pri 1500 min⁻¹ skoraj pol obrata), kamera pa zajema v enakih presledkih. Indeks sličice (tudi izpuščene) → čas:
  // premica skozi zadnjih CLK_N sličic da enakomerne čase z napako pod 1 ms.
  const clk = { raw: NaN, idx: 0, I: [], T: [], a: 0, b: 0, miss: 0, pf: NaN };
  function camTime(t, pf) {
    const c = clk;
    if (!(Math.abs(t - c.raw) <= 1)) { Object.assign(c, { raw: t, idx: 0, I: [0], T: [t], a: t, b: 0, miss: 0, pf }); return t; }
    if (t <= c.raw) return c.b > 0 ? c.a + c.b * c.idx : c.raw;   // ista sličica: frame() jo izpusti
    let P = c.b;
    if (!(P > 0)) {                                         // začetek: mediana presledkov
      const d = [t - c.raw];
      for (let i = 1; i < c.T.length; i++) d.push(c.T[i] - c.T[i - 1]);
      P = median(d);
    }
    // število sličic od prejšnje: iz presledka (ne iz napovedi premice, ki sledi počasnemu lezenju zakasnitve)
    const q = (t - c.raw) / P;
    let k = Math.max(1, Math.round(q));
    // števec prikazanih sličic je zanesljivejši od presledka, ki pri 30 sl/s na 60 Hz zaslonu niha za pol sličice
    const d = pf - c.pf;
    if (d >= 1 && Math.abs(q - d) < 0.75) k = d;
    c.pf = pf;
    // kamera je spremenila hitrost sličic (npr. pri slabi svetlobi): ura začne znova
    c.miss = c.b > 0 && Math.abs(q - k) > 0.45 ? c.miss + 1 : 0;
    if (c.miss > 8) { Object.assign(c, { raw: t, idx: 0, I: [0], T: [t], a: t, b: 0, miss: 0, pf }); return t; }
    c.idx += k;
    c.raw = t;
    c.I.push(c.idx); c.T.push(t);
    while (c.I.length > CLK_N || t - c.T[0] > 20) { c.I.shift(); c.T.shift(); }
    const n = c.I.length;
    if (n < 12) return t;
    const i0 = c.I[0], t0 = c.T[0];
    let si = 0, st = 0, sii = 0, sit = 0;
    for (let k = 0; k < n; k++) { const i = c.I[k] - i0, x = c.T[k] - t0; si += i; st += x; sii += i * i; sit += i * x; }
    const b = (n * sit - si * st) / (n * sii - si * si);
    if (!(b > 0)) return t;
    c.b = b;
    c.a = t0 + (st - b * si) / n - b * i0;
    return c.a + b * c.idx;
  }

  function onVFC(now, meta) {
    if (cam?.kind !== 'camera') return;
    cam.vfc = video.requestVideoFrameCallback(onVFC);
    // čas zajema, sicer čas v posnetku, če narašča, sicer zglajen čas prikaza
    let tt;
    if (meta.captureTime > 0) { tt = meta.captureTime / 1000; cam.clock = 'cap'; }
    else if (cam.media !== false && meta.mediaTime > cam.lastMedia) { tt = meta.mediaTime; cam.media = true; cam.clock = 'media'; }
    else {
      if (cam.media) { nS = 0; hist.length = 0; clk.raw = NaN; strobe.t0 = NaN; }
      cam.media = false; cam.clock = 'disp';
      tt = camTime(now / 1000, meta.presentedFrames);
    }
    cam.lastMedia = meta.mediaTime;
    frame(video, video.videoWidth, video.videoHeight, tt);
  }

  function startDemo() {
    if (S.rpmMode === 'gyro') { startGyroDemo(); return; }
    stopCam();
    const demo = new RotorDemo();
    demo.label = t('rpmDemoLabel');
    cam = { kind: 'demo', demo, start: performance.now(), n: 0, raf: 0, caps: {} };
    onCamStart();
    const tick = now => {
      if (cam?.kind !== 'demo') return;
      cam.raf = requestAnimationFrame(tick);
      const target = Math.floor((now - cam.start) / 1000 * DEMO_FPS);
      // dohiti do 0,5 s (skrit zavihek upočasni animacijo); časi sličic ostanejo točni
      if (target - cam.n > DEMO_FPS / 2) cam.n = target - DEMO_FPS / 2;
      while (cam.n <= target) {
        const tt = cam.n / DEMO_FPS;
        cam.demo.render(tt);
        frame(cam.demo.canvas, cam.demo.w, cam.demo.h, tt);
        cam.n++;
      }
    };
    cam.raf = requestAnimationFrame(tick);
  }

  async function setTorch(on) {
    if (cam?.kind !== 'camera') return;
    try { await cam.track.applyConstraints({ advanced: [{ torch: on }] }); cam.torch = on; }
    catch (e) { toast(t('rpmCamErr', { msg: e.message })); }
    ui();
  }
  async function setShort(on) {
    if (cam?.kind !== 'camera') return;
    const r = cam.caps.exposureTime || {};
    try {
      // enota je 100 µs: 10 = 1 ms
      if (on) await cam.track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: clamp(10, r.min ?? 1, r.max ?? 10) }] });
      else await cam.track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] });
      cam.short = on;
    } catch (e) { toast(t('rpmCamErr', { msg: e.message })); }
    ui();
  }

  // ------------------------------------------------------------ stroboskop
  function setStrobe(v) {
    v = clamp(+v || 0, 1, 1e6);
    const fOld = (+S.rpmStrobe || v) / 60, fNew = v / 60;
    // faza ostane zvezna: del na sliki se ob spremembi ne premakne
    if (nS && Number.isFinite(strobe.t0)) { const tl = T[(nS - 1) % RING]; strobe.t0 = tl - fOld * (tl - strobe.t0) / fNew; }
    S.rpmStrobe = Math.round(v * 100) / 100;
    strobe.best = Infinity;
    save();
    $('rpmStrobe').value = S.rpmStrobe;
    ui();
  }

  // ------------------------------------------------------------ žiroskop
  const gy = { on: false, kind: '', t: [], w: [], lastRx: 0, started: 0, demoId: 0, demoT: 0, err: false,
    perm: motionNeedsTap() ? 'ask' : 'ok', res: null };
  const gySync = clockSync();
  // krivulja hitrosti (pogled Hitrost): vsak vzorec |ω| v min⁻¹, zglajeno s τ = 0,15 s, zadnjih ~60 s;
  // številka »Vrtljaji« ostane 2-s povprečje (mirna), krivulja pa sledi spremembam brez zamika
  const gh = { t: [], v: [], last: -Infinity, s: null };
  function ghReset() { gh.t = []; gh.v = []; gh.last = -Infinity; gh.s = null; }
  function ghUpdate() {
    const n = gy.t.length, kr = 60 / (2 * Math.PI);
    let i = n;
    while (i > 0 && gy.t[i - 1] > gh.last) i--;
    for (; i < n; i++) {
      const tt = gy.t[i], j = 3 * i, m = Math.hypot(gy.w[j], gy.w[j + 1], gy.w[j + 2]) * kr;
      gh.s = gh.s === null ? m : gh.s + (1 - Math.exp(-Math.max(0, tt - gh.last) / 0.15)) * (m - gh.s);
      gh.t.push(tt); gh.v.push(gh.s); gh.last = tt;
    }
    if (gh.t.length && gh.last - gh.t[0] > 63) {
      let k = 0;
      while (k < gh.t.length && gh.last - gh.t[k] > 61) k++;
      gh.t.splice(0, k); gh.v.splice(0, k);
    }
  }
  function gyPush(tt, x, y, z) {
    gy.t.push(tt); gy.w.push(x, y, z);
    gySync.seen(tt);
    gy.lastRx = performance.now();
    if (gy.t.length > 7000) { gy.t.splice(0, 1000); gy.w.splice(0, 3000); }   // > 60 s pri 100 Hz (pogled Osi, 60 s)
  }
  function onMotion(e) {
    const r = e.rotationRate;
    if (!r || r.alpha === null || r.alpha === undefined) return;
    const k = Math.PI / 180;                                 // °/s -> rad/s
    gyPush(e.timeStamp / 1000, r.beta * k, r.gamma * k, r.alpha * k);
  }
  function stopGyro() {
    if (gy.on) {
      if (gy.kind === 'native') post({ type: 'gyro', on: false });
      else if (gy.kind === 'web') window.removeEventListener('devicemotion', onMotion);
      else if (gy.kind === 'demo') clearInterval(gy.demoId);
    }
    Object.assign(gy, { on: false, kind: '', t: [], w: [], res: null, err: false });
    gySync.reset();
    ghReset();
  }
  function startGyro(fromTap = false) {
    stopGyro();
    gy.started = performance.now();
    if (inApp()) {
      window.__gyro = m => {
        if (gy.kind !== 'native') return;
        if (m.err) { gy.err = true; return; }
        const a = m.s;
        for (let i = 0; i + 3 < a.length; i += 4) gyPush(a[i], a[i + 1], a[i + 2], a[i + 3]);
      };
      post({ type: 'gyro', on: true });
      gy.on = true; gy.kind = 'native';
    } else if (gy.perm === 'ask') {
      if (!fromTap) { ui(); return; }
      gy.perm = 'pending';
      DeviceMotionEvent.requestPermission()
        .then(r => { gy.perm = r === 'granted' ? 'ok' : 'no'; if (gy.perm === 'ok' && shown && S.rpmMode === 'gyro') startGyro(); else ui(); })
        .catch(() => { gy.perm = 'ask'; ui(); });
      return;
    } else if (typeof DeviceMotionEvent !== 'undefined' && gy.perm === 'ok') {
      window.addEventListener('devicemotion', onMotion);
      gy.on = true; gy.kind = 'web';
    } else { gy.err = true; }
    setStatus(t('srcGyro'), gy.on ? 'on' : '');
    ui();
  }
  function startGyroDemo() {
    stopGyro();
    gy.on = true; gy.kind = 'demo'; gy.started = performance.now(); gy.demoT = 0;
    const t0 = performance.now(), nz = () => (Math.random() - 0.5) * 0.02;
    gy.demoId = setInterval(() => {
      const now = (performance.now() - t0) / 1000;
      while (gy.demoT <= now) {
        const tt = gy.demoT, wob = 2 * Math.PI * 0.55 * tt;
        const w = 2 * Math.PI * DEMO_TT * (1 + 0.004 * Math.sin(wob));     // nihanje hitrosti ±0,4 %
        gyPush(tt, 0.03 * Math.sin(wob) + nz(), 0.03 * Math.cos(wob) + nz(), w + nz());
        gy.demoT += 0.02;
      }
    }, 100);
    setStatus(t('srcDemo'), 'on');
    ui();
  }

  function analyzeGyro() {
    const now = performance.now(), n = gy.t.length;
    if (!gy.on) { gy.res = gy.err ? { none: true } : null; return; }
    if (gy.err || (!n && now - gy.started > 1500) || (n && now - gy.lastRx > 1500)) { gy.res = { none: true }; return; }
    if (n < 5) { gy.res = { wait: true }; return; }
    const tEnd = gy.t[n - 1];
    let i0 = n - 1;
    while (i0 > 0 && tEnd - gy.t[i0 - 1] <= 2) i0--;
    const k = n - i0;
    if (k < 5) { gy.res = { wait: true }; return; }
    let sx = 0, sy = 0, sz = 0, mxAbs = 0;
    for (let i = i0; i < n; i++) {
      const x = gy.w[3 * i], y = gy.w[3 * i + 1], z = gy.w[3 * i + 2];
      sx += x; sy += y; sz += z;
      mxAbs = Math.max(mxAbs, Math.hypot(x, y, z));
    }
    sx /= k; sy /= k; sz /= k;
    // srednji vektor kotne hitrosti: os vrtenja in hitrost (opletanje se povpreči)
    const mag = Math.hypot(sx, sy, sz), idle = mag < 0.05;
    let v = 0, q = 0;
    if (!idle) {
      const ux = sx / mag, uy = sy / mag, uz = sz / mag;
      for (let i = i0; i < n; i++) {
        const x = gy.w[3 * i], y = gy.w[3 * i + 1], z = gy.w[3 * i + 2], a = x * ux + y * uy + z * uz;
        v += (a - mag) * (a - mag);                          // nihanje hitrosti okoli osi
        q += Math.max(0, x * x + y * y + z * z - a * a);     // vrtenje pravokotno na os: opletanje
      }
    }
    const rpm = mag * 60 / (2 * Math.PI);
    const flat = Math.abs(sz) >= 0.9 * mag;
    gy.res = {
      ok: true, idle, rpm, hz: mag / (2 * Math.PI), dps: mag * 180 / Math.PI,
      sd: Math.sqrt(v / k) * 60 / (2 * Math.PI), dir: flat ? (sz < 0 ? 'cw' : 'ccw') : 'tilt',
      tilt: idle ? 0 : Math.acos(Math.min(1, Math.abs(sz) / mag)) * 180 / Math.PI,   // os vrtenja proti pravokotnici na zaslon
      wob: Math.sqrt(q / k) * 180 / Math.PI,                                           // °/s
      limit: mxAbs >= GYRO_LIM, rate: (k - 1) / Math.max(1e-6, tEnd - gy.t[i0]),
    };
  }

  // ------------------------------------------------------------ vmesnik
  const metric = (l, v, u = '', note = '') =>
    `<div class="metric"><div class="metric-l">${l}</div><div class="metric-v">${v}${u ? `<span class="metric-u"> ${u}</span>` : ''}</div>${note ? `<div class="metric-n">${note}</div>` : ''}</div>`;

  function currentRpm() {
    if (S.rpmMode === 'gyro') return gy.res?.ok && !gy.res.idle ? gy.res.rpm : 0;
    if (S.rpmMode === 'strobe') return +S.rpmStrobe || 0;
    return res?.ok ? res.rpm : 0;
  }

  function ui() {
    if (!shown) return;
    const m = S.rpmMode, camMode = m !== 'gyro', real = cam?.kind === 'camera';
    $('rpmViewer').hidden = !camMode;
    $('rpmGyroPlot').hidden = camMode;
    $('rpmLiveH').textContent = t(camMode ? 'rpmLiveH' : 'rpmGyroH');
    $('rpmCamBtn').hidden = !camMode;
    $('rpmSensBtn').hidden = camMode;
    $('rpmGyroSeg').hidden = camMode;
    $('rpmGyroLeg').hidden = camMode || S.rpmGyroView !== 'axes';
    for (const b of $('rpmGyroSeg').children) b.classList.toggle('on', b.dataset.v === S.rpmGyroView);
    $('rpmGyroSpan').hidden = camMode;
    for (const b of $('rpmGyroSpan').children) b.classList.toggle('on', +b.dataset.s === S.rpmGyroSpan);
    $('rpmTorch').hidden = !(camMode && real && cam.caps.torch);
    $('rpmShort').hidden = !(camMode && real && cam.caps.exposureTime && (cam.caps.exposureMode || []).includes('manual'));
    $('rpmTorch').classList.toggle('on', !!(real && cam.torch));
    $('rpmShort').classList.toggle('on', !!(real && cam.short));
    $('rpmCamBtn').classList.toggle('on', real);
    $('rpmSensBtn').classList.toggle('on', gy.on && gy.kind !== 'demo');
    const sensTxt = t(gy.on && gy.kind !== 'demo' ? 'srcRestart' : 'srcStart');   // teče: začne znova (zbriše zgodovino)
    if ($('rpmSensBtn').textContent !== sensTxt) $('rpmSensBtn').textContent = sensTxt;
    $('rpmEmpty').hidden = !camMode || !!cam;
    $('rpmTachoPlots').hidden = m !== 'tacho';
    for (const b of $('rpmModeSeg').children) b.classList.toggle('on', b.dataset.m === m);
    $('rpmSetTacho').hidden = m !== 'tacho';
    $('rpmSetStrobe').hidden = m !== 'strobe';
    $('rpmModeHint').textContent = t('rpmHint_' + m);
    $('rpmPhaseVal').textContent = `${nf(+S.rpmPhase || 0, 0)}°`;

    // vir in hitrost sličic
    const fps = cam ? (fpsNow || (cam.kind === 'demo' ? DEMO_FPS : 0)) : 0;
    let srcInfo = '';
    if (camMode && cam?.kind === 'demo') srcInfo = t('rpmSrcDemo');
    else if (camMode && real) srcInfo = t('rpmSrcCam', { w: video.videoWidth, h: video.videoHeight, fs: fps ? nf(fps, 0) : '…', clk: t('rpmClk_' + (cam.clock || 'disp')) });
    else if (!camMode && gy.kind === 'demo') srcInfo = t('rpmSrcGyroDemo');
    else if (!camMode && gy.on && gy.res?.rate) srcInfo = t('rpmSrcGyro', { r: nf(gy.res.rate, 0) });
    $('rpmSrcInfo').textContent = srcInfo;
    $('rpmFps').textContent = camMode && fps ? `${nf(fps, 0)} ${t('fpsUnit')}` : '';

    // obseg merjenja oznake
    const M = +S.rpmMarks || 1, E = +S.rpmExpect || 0, fsR = fps || 30;
    if (E > 0) {
      const [a, b] = bandAround(M * E / 60, fsR);
      $('rpmRange').textContent = t('rpmRangeE', { lo: nf(a * 60 / M, 0), hi: nf(b * 60 / M, 0) });
    } else $('rpmRange').textContent = t('rpmRange', { fs: nf(fsR, 0), max: nf(fsR * 0.48 * 60 / M, 0) });
    $('rpmRoiInfo').textContent = t(roiB.auto ? 'rpmRoiAuto' : 'rpmRoiMan');
    $('rpmAutoBtn').hidden = roiB.auto;

    // stroboskop: napis na sliki
    const sHz = (+S.rpmStrobe || 0) / 60;
    $('rpmOvl').hidden = m !== 'strobe' || !cam;
    $('rpmOvl').textContent = `${fmtRpm(+S.rpmStrobe || 0)} min⁻¹ · ${fmtHz(sHz)} Hz${S.rpmLive ? ' · ' + t('rpmLiveTag') : ''}`;

    // rezultat
    let html = '', msg = '', warn = false;
    if (m === 'tacho') {
      const r = res, sp = spread();
      const rpmTxt = r?.ok ? fmtRpm(r.rpm) : '–';
      const note = !cam ? '' : r?.ok ? (sp !== null ? t('rpmSpread', { v: nf(sp, sp < 1 ? 2 : 1) }) : '') : t('rpmMeasuring');
      html = metric(t('mRpmV'), rpmTxt, 'min⁻¹', note) +
        metric(t('mRotF'), r?.ok ? fmtHz(r.rpm / 60) : '–', 'Hz', r?.ok && M > 1 ? t('rpmPulses', { f: fmtHz(r.f) }) : '') +
        metric(t('mSnr'), r?.snr ? nf(r.snr, 0) : '–', 'dB', r?.snr ? t(r.snr >= 20 ? 'rpmSnrGood' : r.snr >= SNR_MIN ? 'rpmSnrOk' : 'rpmSnrWeak') : '') +
        metric(t('mFps'), fps ? nf(fps, 0) : '–', t('fpsUnit'), fps ? t('rpmLimit', { max: nf(fsR * 0.48 * 60 / M, 0) }) : '');
      if (cam && r && !r.wait) {
        if (!r.ok) { msg = t('rpmWeak'); warn = true; }
        else if (r.edge) { msg = t('rpmEdge'); warn = true; }
        if (r.flicker) msg = (msg ? msg + ' ' : '') + t('rpmFlicker');
      }
    } else if (m === 'strobe') {
      const hits = strobe.hitTimes.length / 2;
      html = metric(t('mFlash'), fmtRpm(+S.rpmStrobe || 0), 'min⁻¹', `${fmtHz(sHz)} Hz`) +
        metric(t('mMark'), res?.ok ? fmtRpm(res.rpm) : '–', 'min⁻¹', t('rpmMarkNote')) +
        metric(t('mFps'), fps ? nf(fps, 0) : '–', t('fpsUnit'), cam && !S.rpmLive ? t('rpmRefresh', { n: nf(hits, 1) }) : '');
      if (fps) msg = t('rpmAliasNote', { fs: nf(fps, 0), d: nf(fps * 60, 0) });
    } else {
      const g = gy.res;
      if (g?.ok) {
        html = metric(t('mRpmV'), g.idle ? '0' : fmtRpm(g.rpm), 'min⁻¹', g.idle ? t('rpmGyroIdle') : t('rpmSpread', { v: nf(g.sd, g.sd < 1 ? 2 : 1) })) +
          metric(t('mRotF'), g.idle ? '0' : fmtHz(g.hz), 'Hz') +
          metric(t('mOmega'), nf(g.dps, g.dps < 10 ? 1 : 0), '°/s') +
          metric(t('mDir'), g.idle || g.dir === 'tilt' ? '–' : g.dir === 'cw' ? '↻' : '↺', '', g.idle ? '' : t('dir_' + g.dir) + (g.dir === 'tilt' ? '' : ', ' + t('dirNote'))) +
          metric(t('mTilt'), g.idle ? '–' : nfx(g.tilt, g.tilt < 10 ? 1 : 0) + '°', '', g.idle ? '' : t('tiltNote')) +
          metric(t('mWobble'), nfx(g.wob, g.wob < 10 ? 1 : 0), '°/s', g.idle ? '' : t('wobNote', { p: nf(g.wob / g.dps * 100, g.wob / g.dps < 0.1 ? 1 : 0) }));
        if (g.limit) { msg = t('rpmGyroLimit'); warn = true; }
      } else {
        html = metric(t('mRpmV'), '–', 'min⁻¹', gy.on ? t('rpmMeasuring') : '');
        if (g?.none) { msg = t('rpmGyroNone'); warn = true; }
        else if (!gy.on && gy.perm === 'ask' && !inApp()) msg = t('rpmGyroTap');
        else if (gy.perm === 'no') { msg = t('rpmGyroNone'); warn = true; }
      }
    }
    $('rpmMetrics').innerHTML = html;
    const mel = $('rpmMsg');
    mel.textContent = msg;
    mel.classList.toggle('warn', warn);
    $('rpmToAcc').disabled = !currentRpm();
    $('rpmFromTacho').disabled = !res?.ok;
  }

  // ------------------------------------------------------------ grafi
  function drawSig() {
    const c = $('rpmSig');
    if (!c.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    const L = 40, R = 6, Tp = 6, Bt = 18, W = w - L - R, H = h - Tp - Bt;
    const have = Math.min(nS, RING);
    if (!cells || have < 3) { waitText(g, w, h / 2, cam ? t('rpmMeasuring') : ''); return; }
    const tEnd = T[(nS - 1) % RING];
    let n = 1;
    while (n < have && tEnd - T[(nS - 1 - n) % RING] <= 2) n++;
    let lo = Infinity, hi = -Infinity;
    for (let k = nS - n; k < nS; k++) { const v = roiAt(k % RING); if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo < 4) { const m = (hi + lo) / 2; lo = m - 2; hi = m + 2; }
    const X = tt => L + (1 + (tt - tEnd) / 2) * W, Y = v => Tp + (1 - (v - lo) / (hi - lo)) * H;
    g.strokeStyle = PC.grid;
    g.lineWidth = 1;
    for (const q of [0, 0.5, 1]) { hLine(g, L, L + W, Tp + q * H); label(g, tickLabel(hi - q * (hi - lo)), L - 4, Tp + q * H + 4, 'right'); }
    for (const s of [-2, -1, 0]) { vLine(g, X(tEnd + s), Tp, Tp + H); label(g, tickLabel(s), X(tEnd + s), h - 4, s === 0 ? 'right' : s === -2 ? 'left' : 'center'); }
    g.strokeStyle = PC.accent;
    g.lineWidth = 1.3;
    g.beginPath();
    for (let k = nS - n; k < nS; k++) { const r = k % RING; g.lineTo(X(T[r]), Y(roiAt(r))); }
    g.stroke();
  }

  function drawSpec() {
    const c = $('rpmSpec');
    if (!c.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    const L = 12, R = 12, Tp = 16, Bt = 18, W = w - L - R, H = h - Tp - Bt;
    const sp = res?.spec;
    if (!sp) { waitText(g, w, h / 2, cam ? t('rpmMeasuring') : ''); return; }
    const k = 60 / sp.M, x0 = sp.lo * k, x1 = sp.hi * k, G = sp.sc.length;
    let mx = 0;
    for (const v of sp.sc) if (v > mx) mx = v;
    const X = r => L + (r - x0) / (x1 - x0) * W, Y = v => Tp + (1 - v / mx) * H;
    g.strokeStyle = PC.grid;
    g.lineWidth = 1;
    hLine(g, L, L + W, Tp + H);
    const step = niceStep(x1 - x0, Math.max(2, Math.floor(W / 80)));
    for (let r = Math.ceil(x0 / step) * step; r <= x1; r += step) {
      vLine(g, X(r), Tp, Tp + H);
      label(g, nf(r, step < 1 ? 1 : 0), X(r), h - 4, 'center');
    }
    g.fillStyle = PC.band;
    g.strokeStyle = PC.accent;
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(X(x0), Tp + H);
    for (let j = 0; j < G; j++) g.lineTo(X((sp.lo + j * sp.df) * k), Y(sp.sc[j]));
    g.lineTo(X(x1), Tp + H);
    g.fill();
    g.beginPath();
    for (let j = 0; j < G; j++) g.lineTo(X((sp.lo + j * sp.df) * k), Y(sp.sc[j]));
    g.stroke();
    if (res?.ok && sp.f) {
      const x = X(sp.f * k);
      g.strokeStyle = PC.text;
      g.setLineDash([3, 3]);
      vLine(g, x, Tp, Tp + H);
      g.setLineDash([]);
      label(g, `${fmtRpm(res.rpm)} min⁻¹`, clamp(x, L + 40, L + W - 40), Tp - 4, 'center', PC.text);
    }
  }

  const GY_TR = ['v', 'x', 'y', 'z'];                       // sledi v pogledu Osi: skupaj, x, y, z
  const trOn = k => S.rpmGyroTr.includes(k);
  function drawGyro() {
    const c = $('rpmGyroPlot');
    if (!c.clientWidth) return;
    const [g, w, h] = fitCanvas(c);
    g.clearRect(0, 0, w, h);
    g.font = FONT;
    const axes = S.rpmGyroView === 'axes';
    const L = 44, R = 8, Tp = 8, Bt = 22, W = w - L - R, H = h - Tp - Bt;
    // oba pogleda: zadnjih 2, 10 ali 60 s (stikalo). Hitrost: |ω| iz vseh vzorcev, zglajena; Osi: x, y, z s predznakom in |ω|, v min⁻¹.
    // Čas zaslona: vzorci so premaknjeni na uro zaslona (gySync), zato graf teče gladko tudi med paketi.
    ghUpdate();
    const right = performance.now() / 1000 - SYNC_LAG;
    const span = S.rpmGyroSpan, n = gy.t.length, kr = 60 / (2 * Math.PI), off = gySync.off ?? 0;
    let h0 = gh.t.length;
    if (!axes) while (h0 > 0 && gh.t[h0 - 1] + off >= right - span - 0.5) h0--;
    let ser = null;
    if (axes && n > 1 && gySync.off !== null) {
      let i0 = n - 1;
      while (i0 > 0 && gy.t[i0 - 1] + off >= right - span - 0.2) i0--;
      const m = n - i0;
      ser = { i0, x: new Float32Array(m), y: new Float32Array(m), z: new Float32Array(m), v: new Float32Array(m) };
      for (let i = 0; i < m; i++) {
        const j = 3 * (i0 + i), x = gy.w[j] * kr, y = gy.w[j + 1] * kr, z = gy.w[j + 2] * kr;
        ser.x[i] = x; ser.y[i] = y; ser.z[i] = z; ser.v[i] = Math.hypot(x, y, z);
      }
    }
    let mx = 0, mn = 0;
    if (ser) for (const k of GY_TR) if (trOn(k)) for (const v of ser[k]) { if (v > mx) mx = v; if (v < mn) mn = v; }
    if (!axes) for (let i = h0; i < gh.v.length; i++) if (gh.v[i] > mx) mx = gh.v[i];
    const st = niceStep(Math.max(mx * 1.15, 10) - (mn < 0 ? mn * 1.15 : 0), 4);
    const top = Math.ceil(Math.max(mx * 1.15, 10) / st) * st, bot = mn < 0 ? Math.floor(mn * 1.15 / st) * st : 0;   // meje na korak mreže
    const X = tt => L + (1 + (tt - right) / span) * W, Y = v => Tp + ((top - v) / (top - bot)) * H;
    g.strokeStyle = PC.grid;
    g.lineWidth = 1;
    for (let v = bot; v <= top + 1e-9; v += st) { hLine(g, L, L + W, Y(v)); label(g, tickLabel(v), L - 4, Y(v) + 4, 'right'); }
    const ts = span > 10 ? 10 : span > 2 ? 2 : 0.5;
    for (let s = -span; s <= 0; s += ts) { vLine(g, X(right + s), Tp, Tp + H); label(g, tickLabel(s), X(right + s), h - 6, s === 0 ? 'right' : s === -span ? 'left' : 'center'); }
    label(g, 'min⁻¹', L + 5, Tp + 12, 'left');
    if (axes ? !ser || ser.x.length < 2 : gh.v.length - h0 < 2 || gySync.off === null) { waitText(g, w, h / 2, gy.on ? t('rpmMeasuring') : t('rpmGyroStart')); return; }
    g.save();
    g.beginPath(); g.rect(L, Tp - 1, W, H + 2); g.clip();
    if (!axes) {
      g.strokeStyle = PC.accent;
      g.lineWidth = 1.6;
      g.lineJoin = 'round';
      drawSeries(g, gh.v, h0, gh.v.length, i => X(gh.t[i] + off), Y);
    } else {
      const XI = i => X(gy.t[ser.i0 + i] + off);
      g.lineWidth = 1;
      for (const k of ['x', 'y', 'z']) if (trOn(k)) { g.strokeStyle = PC[k]; drawSeries(g, ser[k], 0, ser[k].length, XI, Y); }
      if (trOn('v')) { g.strokeStyle = PC.accent; g.lineWidth = 1.4; drawSeries(g, ser.v, 0, ser.v.length, XI, Y); }
    }
    g.restore();
  }
  function syncGyroLegend() {
    for (const el of $('rpmGyroLeg').querySelectorAll('[data-tr]')) el.classList.toggle('off', !trOn(el.dataset.tr));
  }

  // živi grafi (žiroskop, svetlost oznake) se rišejo ob osveževanju zaslona (~30-krat/s); številke ostanejo na 4/s
  let plRaf = 0, plDrawn = 0;
  function plotLoop(ts) {
    plRaf = 0;
    if (!shown) return;
    const gyro = S.rpmMode === 'gyro', tacho = S.rpmMode === 'tacho';
    if (ts - plDrawn >= 30) { plDrawn = ts; if (gyro) drawGyro(); else if (tacho) drawSig(); }
    if ((gyro && gy.on) || (tacho && cam)) plRaf = requestAnimationFrame(plotLoop);
  }
  function plotAnim() { if (!plRaf) plRaf = requestAnimationFrame(plotLoop); }

  function drawPlots() {
    if (!shown) return;
    if (S.rpmMode === 'tacho') { drawSig(); drawSpec(); }
    else if (S.rpmMode === 'gyro') drawGyro();
  }

  function tick() {
    if (!shown) return;
    if (S.rpmMode === 'gyro') { analyzeGyro(); ui(); plotAnim(); return; }   // graf riše plotLoop
    analyzeTacho();
    ui();
    if (S.rpmMode === 'tacho') { drawSpec(); plotAnim(); } else drawPlots();
  }

  // ------------------------------------------------------------ načini, vezava
  function setMode(m) {
    if (!MODES.includes(m)) return;
    const was = S.rpmMode;
    S.rpmMode = m;
    save();
    if (m === 'gyro') {
      stopCam();
      setStatus(t('statusNone'));                            // startGyro ga zamenja, ko žiroskop teče
      if (!gy.on) startGyro(false);
    } else {
      if (was === 'gyro') { stopGyro(); setStatus(t('statusNone')); }
      if (!cam && !ctx.nocam) startCam(true);
      else if (cam) setStatus(t(cam.kind === 'demo' ? 'srcDemo' : 'srcCam'), 'on');
    }
    // stroboskop začne s pravo sliko (zadnja sličica ostane do prvega bliska)
    strobe.lastShow = -1e9;
    ui();
    drawPlots();
  }

  for (const b of $('rpmModeSeg').children) b.addEventListener('click', () => { if (b.dataset.m !== S.rpmMode) setMode(b.dataset.m); });
  for (const b of $('rpmGyroSeg').children) b.addEventListener('click', () => { S.rpmGyroView = b.dataset.v; save(); ui(); drawGyro(); });
  for (const b of $('rpmGyroSpan').children) b.addEventListener('click', () => { S.rpmGyroSpan = +b.dataset.s; save(); ui(); drawGyro(); });
  for (const el of $('rpmGyroLeg').querySelectorAll('[data-tr]')) el.addEventListener('click', () => {
    const k = el.dataset.tr, on = trOn(k);
    if (on && S.rpmGyroTr.length === 1) return;              // vsaj ena sled ostane
    S.rpmGyroTr = GY_TR.filter(x => (x === k ? !on : trOn(x))).join('');
    save(); syncGyroLegend(); drawGyro();
  });
  syncGyroLegend();
  $('rpmCamBtn').addEventListener('click', () => startCam(false));
  $('rpmSensBtn').addEventListener('click', () => startGyro(true));
  $('rpmTorch').addEventListener('click', () => setTorch(!cam?.torch));
  $('rpmShort').addEventListener('click', () => setShort(!cam?.short));
  $('rpmAutoBtn').addEventListener('click', () => { roiB.auto = true; hist.length = 0; ui(); });
  out.addEventListener('pointerdown', e => {
    if (S.rpmMode === 'gyro' || !cells) return;
    const r = out.getBoundingClientRect();
    const u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
    roiB = { x: clamp(Math.round(u * AW / CELL - 1), 0, ncx - 2), y: clamp(Math.round(v * AH / CELL - 1), 0, ncy - 2), auto: false, set: true };
    hist.length = 0;
    res = null;
    ui();
  });

  const marks = $('rpmMarks');
  for (const k of MARKS) marks.append(new Option(String(k), String(k)));
  marks.value = String(S.rpmMarks);
  marks.addEventListener('change', () => { S.rpmMarks = +marks.value; save(); hist.length = 0; ui(); });
  const exp = $('rpmExpect');
  exp.value = S.rpmExpect || '';
  exp.addEventListener('change', () => { const v = Math.round(+exp.value); S.rpmExpect = v > 0 ? v : ''; exp.value = S.rpmExpect; save(); hist.length = 0; ui(); });

  const sIn = $('rpmStrobe');
  sIn.value = S.rpmStrobe;
  sIn.addEventListener('change', () => { if (+sIn.value > 0) setStrobe(+sIn.value); else sIn.value = S.rpmStrobe; });
  $('rpmSteps').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setStrobe((+S.rpmStrobe || 1) * +b.dataset.k); });
  const ph = $('rpmPhase');
  ph.value = S.rpmPhase;
  ph.addEventListener('input', () => { S.rpmPhase = +ph.value; save(); strobe.best = Infinity; ui(); });
  const live = $('rpmLive');
  live.checked = !!S.rpmLive;
  live.addEventListener('change', () => { S.rpmLive = live.checked; save(); ui(); });
  $('rpmFromTacho').addEventListener('click', () => { if (res?.ok) setStrobe(res.rpm); else toast(t('rpmNoVal')); });
  $('rpmToAcc').addEventListener('click', () => {
    const v = Math.round(currentRpm());
    if (!v) { toast(t('rpmNoVal')); return; }
    S.accRpm = v;
    save();
    const el = $('accRpm');
    if (el) el.value = v;
    toast(t('rpmToAccDone', { rpm: nf(v, 0) }));
  });

  function relabel() {
    const steps = [['0.5', '÷2'], ['0.99', `−1 %`], ['0.999', `−${nf(0.1, 1)} %`], ['1.001', `+${nf(0.1, 1)} %`], ['1.01', '+1 %'], ['2', '×2']];
    $('rpmSteps').replaceChildren(...steps.map(([k, s]) => { const b = document.createElement('button'); b.dataset.k = k; b.textContent = s; return b; }));
    exp.placeholder = t('rpmExpectPh');
    if (cam?.kind === 'demo') cam.demo.label = t('rpmDemoLabel');
    ui();
    drawPlots();
  }

  function show(on) {
    shown = on;
    $('rpmView').hidden = !on;
    if (!on) {
      clearInterval(timer);
      timer = 0;
      stopCam();
      stopGyro();
      return;
    }
    if (!timer) timer = setInterval(tick, 250);
    if (S.rpmMode === 'gyro') { if (!gy.on) startGyro(false); setStatus(gy.on ? t('srcGyro') : t('statusNone'), gy.on ? 'on' : ''); }
    else if (!cam) { setStatus(t('statusNone')); if (!ctx.nocam) startCam(true); }
    relabel();
  }

  relabel();
  return {
    show, relabel, redraw: drawPlots, startDemo, startCam, setMode, setStrobe,
    // za preizkušanje iz konzole: n demo sličic takoj (neodvisno od hitrosti animacije), nato analiza
    _step(n, { fps = DEMO_FPS, clock = 'exact', exp = 0.0008 } = {}) {
      if (cam?.kind !== 'demo') return;
      for (let k = 0; k < n; k++) {
        const tt = cam.n / fps;
        cam.demo.render(tt, exp);
        cam.trueT = tt;
        // 'vsync': čas prikaza – naslednje osveževanje zaslona (60 Hz) po obdelavi 8–14 ms; dve v istem osveževanju → ena izpade
        const rep = clock === 'vsync' ? Math.ceil((tt + 0.008 + Math.random() * 0.006) * 60) / 60 + 10 : tt;
        if (clock === 'vsync' && rep > (cam.lastRep ?? -1)) { cam.lastRep = rep; cam.pf = (cam.pf ?? 0) + 1; }
        frame(cam.demo.canvas, cam.demo.w, cam.demo.h, clock === 'vsync' ? camTime(rep, cam.pf) : rep);
        cam.n++;
      }
      cam.trueT = undefined;
      cam.start = performance.now() - cam.n / DEMO_FPS * 1000;
      tick();
    },
    _tick: tick,
    get state() { return { mode: S.rpmMode, cam: cam?.kind, nS, fps: fpsNow, roi: { ...roiB }, res, gyro: gy.res, gyroCurve: gh.v.length ? gh.v[gh.v.length - 1] : null, strobe: { ...strobe, hits: strobe.hitTimes.length } }; },
  };
}
