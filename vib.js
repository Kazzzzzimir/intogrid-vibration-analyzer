// Analiza vibracij iz pospeškometra telefona.
//  1. neenakomerni vzorci senzorja -> enakomerna časovna mreža (linearna interpolacija),
//  2. po oseh: odstranitev težnosti in trenda, pasovna omejitev (Butterworth 4. reda, v frekvenčnem prostoru),
//     integracija v hitrost (mm/s) in pomik (µm) z deljenjem z jω,
//  3. spektri (Welch, Hann, 50 % prekrivanje), prevladujoče frekvence, večkratniki vrtljajev (redovi),
//  4. ocena: ISO 20816 / 10816 (stroji, efektivna hitrost) in DIN 4150-3 (objekti, največja hitrost delcev).
// Brez odvisnosti od strani (DOM) – le številke, da se da preizkusiti tudi v Node.

export const G = 9.80665;

// ---------------------------------------------------------------- FFT in pomožne funkcije
/** FFT na mestu (radix 2), dolžina mora biti potenca 2 */
export function fft(re, im) {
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

/** inverzna FFT na mestu (re, im) */
function ifft(re, im) {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(re, im);
  for (let i = 0; i < n; i++) { re[i] /= n; im[i] = -im[i] / n; }
}

/** odstrani linearni trend (na mestu) */
export function detrend(x) {
  const n = x.length;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += x[i]; sxy += i * x[i]; sxx += i * i; }
  const den = n * sxx - sx * sx;
  const b = den ? (n * sxy - sx * sy) / den : 0, a = (sy - b * sx) / n;
  for (let i = 0; i < n; i++) x[i] -= a + b * i;
  return x;
}

function median(arr) {
  const s = Float64Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------------------------------------------------------------- enakomerna časovna os
/**
 * Vzorci senzorja (t v s, x/y/z v m/s² s težnostjo). Senzor vzorči s stalno hitrostjo, časovni žigi pa
 * trepetajo (dostava dogodkov). Zato vzorce vzamemo po vrsti, takšne kot so – interpolacija med njimi bi
 * dušila višje frekvence (linearna pri ¼ fs za ~30 %). Le kjer kakšen vzorec manjka (razmik > 1,5× običajnega),
 * vrzel zapolnimo z linearno interpolacijo, da časovna os ostane pravilna.
 * Vrne { fs, x, y, z, gaps, maxGap, jitter }; fs je povprečna hitrost (iz celotnega trajanja).
 */
export function resample(t, x, y, z) {
  const n0 = t.length;
  if (n0 < 16) return null;
  const d = [];
  for (let i = 1; i < n0; i++) d.push(t[i] - t[i - 1]);
  const pos = d.filter(v => v > 0);
  if (pos.length < 8) return null;
  const dt0 = median(pos);
  // koliko mest na časovni osi zasede vsak razmik (1 = naslednji vzorec, več = manjkajoči vmes)
  const slots = d.map(v => (v < 1.5 * dt0 ? 1 : Math.round(v / dt0)));
  const total = slots.reduce((s, k) => s + k, 0);
  let gaps = 0, maxGap = 0, s2 = 0, cnt = 0;
  for (let i = 0; i < d.length; i++) {
    if (slots[i] > 1) { gaps++; maxGap = Math.max(maxGap, d[i]); } else { s2 += (d[i] - dt0) ** 2; cnt++; }
  }
  const n = total + 1;
  const X = new Float32Array(n), Y = new Float32Array(n), Z = new Float32Array(n);
  X[0] = x[0]; Y[0] = y[0]; Z[0] = z[0];
  let o = 1;
  for (let i = 0; i < d.length; i++) {
    const k = slots[i];
    for (let j = 1; j <= k; j++) {
      const u = j / k;
      X[o] = x[i] + (x[i + 1] - x[i]) * u;
      Y[o] = y[i] + (y[i + 1] - y[i]) * u;
      Z[o] = z[i] + (z[i + 1] - z[i]) * u;
      o++;
    }
  }
  const span = t[n0 - 1] - t[0];
  return { fs: span > 0 ? total / span : 1 / dt0, x: X, y: Y, z: Z, gaps, maxGap, jitter: cnt ? Math.sqrt(s2 / cnt) / dt0 : 0 };
}

// ---------------------------------------------------------------- standardi
/**
 * ISO 10816-1 / 20816-1 (razredi I–IV) in ISO 20816-3 (skupini 1, 2; togo/podajno temeljenje):
 * meje con A/B, B/C, C/D za efektivno hitrost v mm/s.
 */
export const ISO_CLASSES = [
  { id: 'c1', b: [0.71, 1.8, 4.5] },     // razred I: majhni stroji (do ~15 kW)
  { id: 'c2', b: [1.12, 2.8, 7.1] },     // razred II: srednji (15–75 kW, do 300 kW na lastnih temeljih)
  { id: 'c3', b: [1.8, 4.5, 11.2] },     // razred III: veliki, togi temelji
  { id: 'c4', b: [2.8, 7.1, 18] },       // razred IV: veliki, podajni temelji
  { id: 'g2r', b: [1.4, 2.8, 4.5] },     // ISO 20816-3 skupina 2 (15–300 kW), togo
  { id: 'g2f', b: [2.3, 4.5, 7.1] },     // skupina 2, podajno
  { id: 'g1r', b: [2.3, 4.5, 7.1] },     // skupina 1 (> 300 kW), togo
  { id: 'g1f', b: [3.5, 7.1, 11] },      // skupina 1, podajno
];
export const isoClass = id => ISO_CLASSES.find(c => c.id === id) || ISO_CLASSES[1];

/**
 * DIN 4150-3, smernice za največjo hitrost delcev v mm/s:
 *  pts  – kratkotrajne vibracije na temelju, po frekvenci (1–10, 10–50, 50–100 Hz; nad 100 Hz vrednost za 100 Hz),
 *  top  – kratkotrajne, vodoravno v najvišjem nadstropju (vse frekvence),
 *  long – trajne vibracije, vodoravno v najvišjem nadstropju.
 * Med navedenimi frekvencami je meja interpolirana linearno po logaritmu frekvence.
 */
export const DIN_LINES = [
  { id: 1, pts: [[1, 20], [10, 20], [50, 40], [100, 50]], top: 40, long: 10 },   // poslovne, industrijske stavbe
  { id: 2, pts: [[1, 5], [10, 5], [50, 15], [100, 20]], top: 15, long: 5 },      // stanovanjske stavbe
  { id: 3, pts: [[1, 3], [10, 3], [50, 8], [100, 10]], top: 8, long: 2.5 },      // občutljive, spomeniško zaščitene
];
export const dinLine = id => DIN_LINES.find(l => l.id === +id) || DIN_LINES[1];

/** meja DIN 4150-3 (mm/s) za dano vrsto stavbe, frekvenco in mesto meritve ('found' | 'top' | 'long') */
export function dinLimit(lineId, f, place = 'found') {
  const L = dinLine(lineId);
  if (place === 'top') return L.top;
  if (place === 'long') return L.long;
  const p = L.pts;
  if (!(f > p[0][0])) return p[0][1];
  for (let i = 1; i < p.length; i++) {
    if (f <= p[i][0]) {
      const [f0, v0] = p[i - 1], [f1, v1] = p[i];
      return v0 + (v1 - v0) * Math.log(f / f0) / Math.log(f1 / f0);
    }
  }
  return p[p.length - 1][1];
}

/**
 * Frekvenčni pas analize glede na namen. hi je omejen na 0,45·fs (nad tem senzor in prevzorčenje nista zanesljiva).
 * std = zgornja meja pasu, ki jo predvideva standard (za opozorilo, če je telefon ne doseže).
 */
export function bandOf(cfg, fs) {
  const top = 0.45 * fs;
  if (cfg.profile === 'machine') return { lo: +cfg.rpm > 0 && +cfg.rpm < 600 ? 2 : 10, hi: Math.min(1000, top), std: 1000 };
  if (cfg.profile === 'building') return { lo: 1, hi: Math.min(315, top), std: 80 };
  return { lo: 1, hi: top, std: 0 };
}

// ---------------------------------------------------------------- analiza ene osi
/** pasovni filter |H| (Butterworth 4. reda, visoko- in nizkoprepustni del) pri frekvenci f */
const bandGain = (f, lo, hi) => (f > 0 ? 1 / Math.sqrt((1 + (lo / f) ** 8) * (1 + (f / hi) ** 8)) : 0);

function axisAnalysis(sig, fs, band) {
  const n = sig.length;
  const x = Float64Array.from(sig);
  detrend(x);                                              // težnost in počasno lezenje
  // mehko pojemanje na koncih (Hann), da integracija ne »zvoni«; statistika se računa brez teh delov
  const m = Math.min(Math.floor(n / 4), Math.max(Math.round(0.05 * n), Math.round(0.2 * fs)));
  for (let i = 0; i < m; i++) {
    const w = 0.5 - 0.5 * Math.cos(Math.PI * i / m);
    x[i] *= w; x[n - 1 - i] *= w;
  }
  let N = 1;
  while (N < 2 * n) N *= 2;                                // dopolnitev z ničlami: brez krožnega prekrivanja
  const ar = new Float64Array(N), ai = new Float64Array(N);
  ar.set(x);
  fft(ar, ai);
  const vr = new Float64Array(N), vi = new Float64Array(N), dr = new Float64Array(N), di = new Float64Array(N);
  for (let k = 0; k < N; k++) {
    const f = (k <= N / 2 ? k : k - N) * fs / N;
    const h = bandGain(Math.abs(f), band.lo, band.hi);
    ar[k] *= h; ai[k] *= h;
    if (f !== 0) {
      const w = 2 * Math.PI * f;                           // V = A / (jω),  D = V / (jω)
      vr[k] = ai[k] / w; vi[k] = -ar[k] / w;
      dr[k] = vi[k] / w; di[k] = -vr[k] / w;
    }
  }
  ifft(ar, ai); ifft(vr, vi); ifft(dr, di);
  const a = new Float32Array(n), v = new Float32Array(n), d = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = ar[i]; v[i] = vr[i] * 1e3; d[i] = dr[i] * 1e6; }   // m/s², mm/s, µm

  let sa = 0, sv = 0, aPeak = 0, vPeak = 0, dMin = Infinity, dMax = -Infinity;
  for (let i = m; i < n - m; i++) {
    sa += a[i] * a[i]; sv += v[i] * v[i];
    aPeak = Math.max(aPeak, Math.abs(a[i]));
    vPeak = Math.max(vPeak, Math.abs(v[i]));
    if (d[i] < dMin) dMin = d[i];
    if (d[i] > dMax) dMax = d[i];
  }
  const cnt = Math.max(1, n - 2 * m), aRms = Math.sqrt(sa / cnt), vRms = Math.sqrt(sv / cnt);
  // premik telefona: težnost na začetku in koncu meritve se razlikuje
  const q = Math.max(1, Math.floor(n / 10));
  let s0 = 0, s1 = 0;
  for (let i = 0; i < q; i++) { s0 += sig[i]; s1 += sig[n - 1 - i]; }
  return {
    a, v, d, m, aRms, aPeak, vRms, vPeak, dPP: dMax - dMin, crest: aRms > 0 ? aPeak / aRms : 0,
    mean: (s0 + s1) / (2 * q), drift: Math.abs(s1 - s0) / q,
  };
}

/** povprečen amplitudni spekter (Welch, Hann, 50 % prekrivanje) v efektivnih vrednostih */
function welch(a, i0, i1, fs) {
  const len = i1 - i0;
  let L = 64;
  while (L * 4 <= len && L < 8192) L *= 2;                 // vsaj ~3 odseki s 50 % prekrivanjem
  while (L > len && L > 8) L /= 2;
  const w = new Float64Array(L);
  let sw = 0;
  for (let i = 0; i < L; i++) { w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (L - 1)); sw += w[i]; }
  const P = new Float64Array(L / 2 + 1), re = new Float64Array(L), im = new Float64Array(L);
  let segs = 0;
  for (let s = i0; s + L <= i1; s += L / 2) {
    for (let i = 0; i < L; i++) { re[i] = a[s + i] * w[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= L / 2; k++) P[k] += re[k] * re[k] + im[k] * im[k];
    segs++;
  }
  const amp = new Float32Array(L / 2 + 1);
  for (let k = 1; k <= L / 2; k++) amp[k] = Math.sqrt(P[k] / Math.max(1, segs)) * 2 / sw / Math.SQRT2;
  return { df: fs / L, amp, L, segs };
}

/** vrh spektra med indeksoma k0..k1 s parabolično interpolacijo; vrne { f, amp, k } */
function peakIn(amp, df, k0, k1) {
  k0 = Math.max(1, Math.floor(k0)); k1 = Math.min(amp.length - 2, Math.ceil(k1));
  let kp = -1, mx = 0;
  for (let k = k0; k <= k1; k++) if (amp[k] > mx) { mx = amp[k]; kp = k; }
  if (kp < 0) return { f: 0, amp: 0, k: -1 };
  const a = amp[kp - 1], b = amp[kp], c = amp[kp + 1], den = a - 2 * b + c;
  const d = den ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
  return { f: (kp + d) * df, amp: b, k: kp };
}

/** najvišji lokalni vrhovi (vsaj 10 % največjega, razmaknjeni) */
function topPeaks(amp, df, k0, k1, count) {
  const cand = [];
  k0 = Math.max(1, Math.floor(k0)); k1 = Math.min(amp.length - 2, Math.ceil(k1));
  let mx = 0;
  for (let k = k0; k <= k1; k++) mx = Math.max(mx, amp[k]);
  for (let k = k0; k <= k1; k++) if (amp[k] >= 0.1 * mx && amp[k] >= amp[k - 1] && amp[k] > amp[k + 1]) cand.push(k);
  cand.sort((p, q) => amp[q] - amp[p]);
  const out = [];
  for (const k of cand) {
    if (out.some(o => Math.abs(o.k - k) < 3)) continue;
    out.push(peakIn(amp, df, k - 1, k + 1));
    if (out.length >= count) break;
  }
  return out;
}

// ---------------------------------------------------------------- celotna analiza
export const AXES = ['x', 'y', 'z'];

/**
 * rec: { fs, x, y, z } – enakomerno vzorčeno, m/s² s težnostjo (iz resample).
 * cfg: { profile: 'machine'|'building'|'general', iso, rpm, din, place }.
 */
export function analyze(rec, cfg) {
  const fs = rec.fs, n = rec.x.length, dur = n / fs;
  if (n < 64 || dur < 1) return { ok: false, error: 'eShort' };
  const band = bandOf(cfg, fs);
  if (!(band.hi > band.lo * 1.5)) return { ok: false, error: 'eRate', vars: { fs, lo: band.lo } };

  const axes = AXES.map(k => ({ k, ...axisAnalysis(rec[k], fs, band) }));
  const m = axes[0].m;
  let df = 0;
  for (const ax of axes) {
    const sp = welch(ax.a, m, n - m, fs);
    df = sp.df;
    ax.aSpec = sp.amp;
    ax.vSpec = new Float32Array(sp.amp.length);
    for (let k = 1; k < sp.amp.length; k++) ax.vSpec[k] = sp.amp[k] / (2 * Math.PI * k * df) * 1e3;   // mm/s
    ax.segs = sp.segs;
    const pk = peakIn(ax.vSpec, df, band.lo / df, band.hi / df);
    ax.fDom = pk.f;
    ax.fDomA = peakIn(ax.aSpec, df, band.lo / df, band.hi / df).f;
  }

  // kombinirano: največje vrednosti po oseh
  const by = key => axes.reduce((b, ax) => (ax[key] > b[key] ? ax : b), axes[0]);
  const vAx = by('vRms'), aAx = by('aRms'), vpAx = by('vPeak');
  const vSum = Math.sqrt(axes.reduce((s, ax) => s + ax.vRms ** 2, 0));
  const comb = new Float32Array(axes[0].vSpec.length);
  for (const ax of axes) for (let k = 0; k < comb.length; k++) comb[k] = Math.max(comb[k], ax.vSpec[k]);
  const peaks = topPeaks(comb, df, band.lo / df, band.hi / df, 5);

  const res = {
    ok: true, fs, n, dur, band, cfg: { ...cfg }, axes, df, m,
    gaps: rec.gaps || 0, maxGap: rec.maxGap || 0, jitter: rec.jitter || 0,
    main: {
      vRms: vAx.vRms, vAxis: vAx.k, vSum, aRms: aAx.aRms, aPeak: by('aPeak').aPeak, crest: aAx.crest,
      vPeak: vpAx.vPeak, vPeakAxis: vpAx.k, dPP: by('dPP').dPP, fDom: vAx.fDom,
    },
    peaks, iso: null, din: null, f1: 0, orders: null, warnings: [],
  };

  if (cfg.profile === 'machine') {
    const c = isoClass(cfg.iso), v = vAx.vRms;
    res.iso = { cls: c.id, b: c.b, v, axis: vAx.k, zone: v < c.b[0] ? 'A' : v < c.b[1] ? 'B' : v < c.b[2] ? 'C' : 'D' };
    // večkratniki vrtljajev (redovi): 1× iz vnosa ali prevladujoča frekvenca najmočnejše osi
    const f1 = +cfg.rpm > 0 ? cfg.rpm / 60 : vAx.fDom;
    if (f1 > 0) {
      res.f1 = f1;
      res.rpmAuto = !(+cfg.rpm > 0);
      res.orders = [0.5, 1, 2, 3, 4, 5].filter(o => o * f1 < band.hi && o * f1 > 0.5).map(o => {
        const kc = o * f1 / df, win = Math.max(2, 0.03 * kc);
        const amps = axes.map(ax => peakIn(ax.vSpec, df, kc - win, kc + win).amp);
        return { o, f: o * f1, amps, max: Math.max(...amps) };
      });
    }
    if (band.hi < band.std) res.warnings.push({ code: 'wBandIso', vars: { hi: band.hi } });
  } else if (cfg.profile === 'building') {
    const place = cfg.place || 'found';
    // v najvišjem nadstropju se ocenjujeta le vodoravni smeri (telefon leži na tleh: Z je navpično)
    const items = axes.filter(ax => place === 'found' || ax.k !== 'z').map(ax => {
      const limit = dinLimit(cfg.din, ax.fDom, place);
      return { k: ax.k, vPeak: ax.vPeak, f: ax.fDom, limit, ratio: ax.vPeak / limit };
    });
    const worst = items.reduce((b, it) => (it.ratio > b.ratio ? it : b), items[0]);
    res.din = { line: dinLine(cfg.din).id, place, items, ratio: worst.ratio, axis: worst.k, ok: worst.ratio < 1 };
    if (band.hi < band.std) res.warnings.push({ code: 'wBandDin', vars: { hi: band.hi } });
  }

  // opozorila o kakovosti meritve
  if (fs < 100) res.warnings.push({ code: 'wLowRate', vars: { fs, nyq: fs / 2 } });
  if (res.gaps) res.warnings.push({ code: 'wGaps', vars: { n: res.gaps, max: res.maxGap } });
  if (res.jitter > 0.25) res.warnings.push({ code: 'wJitter', vars: { j: res.jitter * 100 } });
  if (Math.max(...axes.map(ax => ax.drift)) > 0.5) res.warnings.push({ code: 'wMoved' });
  if (res.main.aRms < 0.04) res.warnings.push({ code: 'wWeak' });
  return res;
}

/** kratek povzetek za seznam meritev (shrani se ob meritvi) */
export function summaryOf(r) {
  if (!r.ok) return { error: r.error };
  const s = { vRms: r.main.vRms, aRms: r.main.aRms, vPeak: r.main.vPeak, f: r.main.fDom, fs: r.fs };
  if (r.iso) s.zone = r.iso.zone;
  if (r.din) s.ratio = r.din.ratio;
  return s;
}
