// Zvok: obdelava signala z mikrofona – nivoji z uteževanjem A, C in Z, časovno uteževanje F, tercni pasovi,
// FFT spekter (slišno območje in infrazvok) ter tonske komponente.
// Vzorci so v enotah polne skale (±1). Moč je srednji kvadrat v teh enotah; dB = 10·log10(moč) + kalibracija.
import { fft } from './vib.js';
import { t } from './i18n.js';

export const BLOCK = 2048;            // blok za nivoje (pri 48 kHz 43 ms)
export const HI_N = 32768;            // FFT slišnega območja (pri 48 kHz ločljivost 1,46 Hz)
export const LO_N = 4096;             // FFT infrazvoka po decimaciji na ~1 kHz (ločljivost ~0,24 Hz)
// korak Welchovih odsekov: 1/8 okna (87,5 % prekrivanja) – živi spekter ~12-krat/s, infrazvok ~2-krat/s; povprečje meritve enako
const HI_HOP = HI_N / 8, LO_HOP = LO_N / 8;
export const LO_FS = 1000;            // ciljna hitrost vzorčenja po decimaciji
export const INFRA = 20;              // meja infrazvoka (Hz)
export const F_MIN = 2;               // najnižja prikazana in analizirana frekvenca
export const DEF_CAL = 105;           // privzeti prištevek: 0 dBFS ≈ 105 dB (neumerjeno, okvirno)
const TAU_F = 0.125;                  // časovno uteževanje F (Fast)
const ENBW = 1.5;                     // ekvivalentna šumna pasovna širina Hannovega okna (v razdelkih)

export const db = p => (p > 0 ? 10 * Math.log10(p) : -Infinity);

// ---------------------------------------------------------------- uteževanje A in C (IEC 61672-1)
const P1 = 20.598997, P2 = 107.65265, P3 = 737.86223, P4 = 12194.217;
export function aWeight(f) {
  if (!(f > 0)) return -Infinity;
  const q = f * f;
  const r = (P4 * P4 * q * q) / ((q + P1 * P1) * Math.sqrt((q + P2 * P2) * (q + P3 * P3)) * (q + P4 * P4));
  return 20 * Math.log10(r) + 2.0;
}
export function cWeight(f) {
  if (!(f > 0)) return -Infinity;
  const q = f * f;
  return 20 * Math.log10((P4 * P4 * q) / ((q + P1 * P1) * (q + P4 * P4))) + 0.062;
}

// ---------------------------------------------------------------- tercni pasovi (1/3 oktave, osnova 10)
const MANT = [1, 1.25, 1.6, 2, 2.5, 3.15, 4, 5, 6.3, 8];
/** pasovi od 2 Hz do 20 kHz, ki v celoti ležijo pod Nyquistom: { fc (točna), nom (nazivna), lo, hi } */
export function thirdBands(fs) {
  const out = [];
  for (let k = -27; k <= 13; k++) {
    const fc = 1000 * 10 ** (k / 10), lo = fc * 10 ** (-1 / 20), hi = fc * 10 ** (1 / 20);
    if (hi > fs / 2 * 0.98) break;
    const m = ((k % 10) + 10) % 10, dec = Math.floor(k / 10) + 3;
    out.push({ fc, nom: MANT[m] * 10 ** dec, lo, hi });
  }
  return out;
}
/** nazivna frekvenca za oznako (2 · 31,5 · 1k · 12,5k) */
export function bandLabel(nom, dec = ',') {
  const s = nom >= 1000 ? `${String(+(nom / 1000).toFixed(2))}k` : String(+nom.toFixed(2));
  return s.replace('.', dec);
}

/** moč v pasu [lo, hi) iz spektra moči P (amplitudno pravilno okno), z deležem robnih razdelkov */
function bandPower(P, df, lo, hi) {
  const k0 = Math.max(1, Math.floor(lo / df - 0.5)), k1 = Math.min(P.length - 1, Math.ceil(hi / df + 0.5));
  let s = 0;
  for (let k = k0; k <= k1; k++) {
    const a = Math.max(lo, (k - 0.5) * df), b = Math.min(hi, (k + 0.5) * df);
    if (b > a) s += P[k] * (b - a) / df;
  }
  return s / ENBW;
}

// ---------------------------------------------------------------- Welch: segmenti s Hannovim oknom
function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
  return w;
}
/** spekter moči segmenta (enostranski, amplitudno pravilen: ton z efektivno vrednostjo r ima vrh r²) */
function makeSeg(n) {
  const w = hann(n), re = new Float64Array(n), im = new Float64Array(n);
  let sw = 0;
  for (let i = 0; i < n; i++) sw += w[i];
  const sc = 2 / (sw * sw);
  return (ring, pos, out) => {                             // ring: krožni medpomnilnik dolžine n, pos: najstarejši vzorec
    let mean = 0;
    for (let i = 0; i < n; i++) mean += ring[(pos + i) % n];
    mean /= n;
    for (let i = 0; i < n; i++) { re[i] = (ring[(pos + i) % n] - mean) * w[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= n / 2; k++) out[k] = (re[k] * re[k] + im[k] * im[k]) * sc;
    out[0] = 0;
    return out;
  };
}

/** nizkoprepustni Butterworthov filter 8. reda (4 bikvadratni členi) za decimacijo */
function makeLowpass(fs, fc) {
  const secs = [2.5629154, 0.8999762, 0.6013449, 0.5097956].map(Q => {
    const w0 = 2 * Math.PI * fc / fs, c = Math.cos(w0), al = Math.sin(w0) / (2 * Q), a0 = 1 + al;
    return { b0: (1 - c) / 2 / a0, b1: (1 - c) / a0, b2: (1 - c) / 2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0, z1: 0, z2: 0 };
  });
  return x => {
    for (const s of secs) {                                // transponirana direktna oblika II
      const y = s.b0 * x + s.z1;
      s.z1 = s.b1 * x - s.a1 * y + s.z2;
      s.z2 = s.b2 * x - s.a2 * y;
      x = y;
    }
    return x;
  };
}

// ---------------------------------------------------------------- sprotna obdelava
/**
 * Sprejema vzorce (feed) in sproti računa: nivoje po blokih (A, C, Z, vrh), LAF s časovno konstanto 125 ms,
 * povprečen spekter slišnega območja in infrazvoka. Med meritvijo (startRec) seštevki gredo v »rec«.
 */
export class SndProc {
  constructor(fs) {
    this.fs = fs;
    this.dt = BLOCK / fs;
    this.alpha = 1 - Math.exp(-this.dt / TAU_F);
    // nivoji: Hannovo okno 2·BLOCK s 50 % prekrivanjem (pravokotno okno razmaže nizke tone v višje frekvence
    // in preceni LA pri nizkih frekvencah); uteži A in C se uporabijo na spektru vsakega okna
    const LV = 2 * BLOCK, n2 = LV / 2;
    this.lvW = hann(LV);
    let s2 = 0;
    for (let i = 0; i < LV; i++) s2 += this.lvW[i] * this.lvW[i];
    this.lvNorm = 1 / (LV * s2);
    this.wa = new Float64Array(n2 + 1); this.wc = new Float64Array(n2 + 1);
    for (let k = 1; k <= n2; k++) { const f = k * fs / LV; this.wa[k] = 10 ** (aWeight(f) / 10); this.wc[k] = 10 ** (cWeight(f) / 10); }
    this.bre = new Float64Array(LV); this.bim = new Float64Array(LV);
    this.lvRing = new Float32Array(LV); this.lvPos = 0; this.lvFill = 0; this.bn = 0; this.hopPk = 0;
    // slišno območje
    this.hiRing = new Float32Array(HI_N); this.hiPos = 0; this.hiFill = 0; this.hiNew = 0;
    this.hiSeg = makeSeg(HI_N); this.hiTmp = new Float64Array(HI_N / 2 + 1); this.hiLive = null; this.hiDf = fs / HI_N;
    // infrazvok: decimacija
    this.D = Math.max(1, Math.round(fs / LO_FS)); this.loFs = fs / this.D; this.loDf = this.loFs / LO_N;
    this.lp = makeLowpass(fs, Math.min(150, this.loFs * 0.15)); this.dc = 0; this.di = 0;
    this.loRing = new Float32Array(LO_N); this.loPos = 0; this.loFill = 0; this.loNew = 0;
    this.loSeg = makeSeg(LO_N); this.loTmp = new Float64Array(LO_N / 2 + 1); this.loLive = null;
    // slap: vrstica za vsak odsek slišnega dela (~12/s), infrazvok iz zadnjega decimiranega odseka (osveži se 2-krat/s)
    this.wfF = wfFmax(fs); this.wfRate = fs / HI_HOP;
    this.wfHi = wfMap(this.wfF, this.hiDf, INFRA, Infinity); this.wfLo = wfMap(this.wfF, this.loDf, 0, INFRA);
    this.wf = []; this.wfLoOk = false;                     // zadnje vrstice (dBFS) za živi slap
    this.resetLive();
    this.rec = null;
    this.recent = [];                                      // moči A zadnjih ~10 s (kalibracija)
    this.samples = 0;
    this.lastPk = 0;
  }

  resetLive() {
    this.laf = 0; this.lafInit = false;
    this.run = { a: 0, c: 0, n: 0, max: 0, pk: 0 };
  }

  feed(x) {
    for (let i = 0; i < x.length; i++) {
      const v = x[i], av = v < 0 ? -v : v;
      // nivoji: vsakih BLOCK vzorcev okno zadnjih 2·BLOCK
      this.lvRing[this.lvPos] = v; this.lvPos = (this.lvPos + 1) % this.lvRing.length;
      if (this.lvFill < this.lvRing.length) this.lvFill++;
      if (av > this.hopPk) this.hopPk = av;
      if (++this.bn === BLOCK) { this.bn = 0; if (this.lvFill === this.lvRing.length) this.block(); }
      // slišno območje
      this.hiRing[this.hiPos] = v; this.hiPos = (this.hiPos + 1) % HI_N;
      if (this.hiFill < HI_N) this.hiFill++;
      if (++this.hiNew >= HI_HOP && this.hiFill === HI_N) { this.hiNew = 0; this.hiSegment(); }
      // infrazvok
      const y = this.lp(v);
      if (++this.di >= this.D) {
        this.di = 0;
        this.loRing[this.loPos] = y; this.loPos = (this.loPos + 1) % LO_N;
        if (this.loFill < LO_N) this.loFill++;
        if (++this.loNew >= LO_HOP && this.loFill === LO_N) { this.loNew = 0; this.loSegment(); }
      }
    }
    this.samples += x.length;
  }

  block() {
    const re = this.bre, im = this.bim, ring = this.lvRing, w = this.lvW, N = ring.length, pos = this.lvPos;
    const pk = this.hopPk;
    this.hopPk = 0;
    let mean = 0;
    for (let i = 0; i < N; i++) mean += ring[(pos + i) % N];
    mean /= N;
    for (let i = 0; i < N; i++) { re[i] = (ring[(pos + i) % N] - mean) * w[i]; im[i] = 0; }
    fft(re, im);
    let z = 0, a = 0, c = 0;
    const n2 = N / 2;
    for (let k = 1; k <= n2; k++) {
      const p = (re[k] * re[k] + im[k] * im[k]) * (k === n2 ? 1 : 2);
      z += p; a += p * this.wa[k]; c += p * this.wc[k];
    }
    const s = this.lvNorm;                                 // srednji kvadrat: Σ|X|² / (N·Σw²)
    z *= s; a *= s; c *= s;
    if (!this.lafInit) { this.laf = a; this.lafInit = true; } else this.laf += this.alpha * (a - this.laf);
    const r = this.run;
    r.a += a; r.c += c; r.n++; r.max = Math.max(r.max, this.laf); r.pk = Math.max(r.pk, pk);
    this.lastPk = pk;
    this.recent.push(a);
    if (this.recent.length > Math.round(10 / this.dt)) this.recent.shift();
    const R = this.rec;
    if (R) {
      R.z += z; R.a += a; R.c += c; R.n++;
      R.pk = Math.max(R.pk, pk);
      R.hist.push(db(this.laf));
    }
  }

  hiSegment() {
    const P = this.hiSeg(this.hiRing, this.hiPos, this.hiTmp);
    if (!this.hiLive) this.hiLive = Float64Array.from(P);
    else for (let k = 0; k < P.length; k++) this.hiLive[k] += 0.08 * (P[k] - this.hiLive[k]);   // τ ≈ 1 s
    if (this.rec) { const s = this.rec.hi; for (let k = 0; k < P.length; k++) s[k] += P[k]; this.rec.hiN++; }
    const row = new Float32Array(WF_NC).fill(NaN);
    wfFill(row, this.wfHi, P);
    if (this.wfLoOk) wfFill(row, this.wfLo, this.loTmp);
    this.wf.push(row);
    if (this.wf.length > WF_LIVE) this.wf.shift();
    if (this.rec) this.rec.wf.push(wfQuant(row));
    this.hiVer = (this.hiVer || 0) + 1;
  }

  loSegment() {
    const P = this.loSeg(this.loRing, this.loPos, this.loTmp);
    this.wfLoOk = true;
    if (!this.loLive) this.loLive = Float64Array.from(P);
    else for (let k = 0; k < P.length; k++) this.loLive[k] += 0.1 * (P[k] - this.loLive[k]);    // τ ≈ 5 s
    if (this.rec) { const s = this.rec.lo; for (let k = 0; k < P.length; k++) s[k] += P[k]; this.rec.loN++; }
    this.hiVer = (this.hiVer || 0) + 1;
  }

  startRec() {
    this.rec = { z: 0, a: 0, c: 0, n: 0, pk: 0, hist: [], hi: new Float64Array(HI_N / 2 + 1), hiN: 0, lo: new Float64Array(LO_N / 2 + 1), loN: 0, wf: [], start: this.samples };
  }
  get recSeconds() { return this.rec ? (this.samples - this.rec.start) / this.fs : 0; }

  /** konča meritev; vrne shranljive podatke (brez surovih vzorcev) */
  stopRec() {
    const R = this.rec;
    this.rec = null;
    if (!R || !R.n) return null;
    const hi = new Float32Array(R.hi.length), lo = R.loN ? new Float32Array(R.lo.length) : null;
    if (R.hiN) for (let k = 0; k < hi.length; k++) hi[k] = R.hi[k] / R.hiN;
    if (lo) for (let k = 0; k < lo.length; k++) lo[k] = R.lo[k] / R.loN;
    let wf = null;
    if (R.wf.length) {
      const q = new Uint8Array(R.wf.length * WF_NC);
      R.wf.forEach((r, i) => q.set(r, i * WF_NC));
      wf = { nc: WF_NC, fmax: this.wfF, rate: this.wfRate, q };
    }
    return {
      v: 1, fs: this.fs, dt: this.dt, hist: Float32Array.from(R.hist),
      z: R.z / R.n, a: R.a / R.n, c: R.c / R.n, pk: R.pk,
      hiDf: this.hiDf, hi: R.hiN ? hi : null, loDf: this.loDf, lo, wf,
    };
  }

  /** LAeq zadnjih `sec` sekund v dBFS (za kalibracijo); null, če je podatkov premalo */
  recentLeqA(sec) {
    const n = Math.round(sec / this.dt);
    if (this.recent.length < n) return null;
    let s = 0;
    for (let i = this.recent.length - n; i < this.recent.length; i++) s += this.recent[i];
    return db(s / n);
  }

  /** sprotne vrednosti v dBFS */
  get live() {
    const r = this.run;
    return {
      laf: this.lafInit ? db(this.laf) : null,
      laeq: r.n ? db(r.a / r.n) : null, lceq: r.n ? db(r.c / r.n) : null,
      lafmax: r.n ? db(r.max) : null, pk: r.pk, secs: r.n * this.dt,
    };
  }
}

// ---------------------------------------------------------------- analiza shranjene meritve
/** percentil (0..1) neurejenega niza */
function pct(arr, q) {
  if (!arr.length) return NaN;
  const s = Float32Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
}

/** tonske komponente: lokalni vrhovi, ki vsaj `prom` dB izstopajo iz mediane okolice (±8 %) in imajo moč vsaj minP */
export function findTones(P, df, fA, fB, count, prom = 10, minP = 0) {
  const k0 = Math.max(3, Math.ceil(fA / df)), k1 = Math.min(P.length - 4, Math.floor(fB / df));
  const cand = [];
  for (let k = k0; k <= k1; k++) {
    const p = P[k];
    if (p > P[k - 1] && p >= P[k + 1] && p > P[k - 2] && p >= P[k + 2]) cand.push(k);
  }
  cand.sort((a, b) => P[b] - P[a]);
  const out = [], buf = [];
  for (const k of cand.slice(0, 80)) {
    if ((P[k - 1] + P[k] + P[k + 1]) / ENBW < minP) break;           // urejeno po moči: naprej so le šibkejši
    if (out.some(o => Math.abs(o.k - k) < 4)) continue;
    const W = Math.max(8, Math.round(k * 0.08));
    buf.length = 0;
    for (let j = Math.max(1, k - W); j <= Math.min(P.length - 1, k + W); j++) if (Math.abs(j - k) > 3) buf.push(P[j]);
    if (buf.length < 6) continue;
    buf.sort((a, b) => a - b);
    const med = buf[buf.length >> 1], pr = db(P[k] / Math.max(med, 1e-30));
    if (pr < prom) continue;
    const a = db(P[k - 1]), b = db(P[k]), c = db(P[k + 1]), den = a - 2 * b + c;
    const d = den ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
    out.push({ k, f: (k + d) * df, p: (P[k - 1] + P[k] + P[k + 1]) / ENBW, prom: pr });
    if (out.length >= count) break;
  }
  return out;
}

/** n, če je f večkratnik 50 Hz do 600 Hz (n × 50 Hz – brnenje transformatorjev, dušilk, motorjev), sicer 0 */
export function mainsOrder(f) {
  const n = Math.round(f / 50);
  return n >= 1 && n <= 12 && Math.abs(f - 50 * n) <= Math.max(0.6, 0.004 * f) ? n : 0;
}

/**
 * Rezultat meritve v dB z upoštevanim prištevkom kalibracije (meta.cal).
 * vibF: frekvence vrhov zadnje meritve vibracij (za oznako »tudi v vibracijah«).
 */
export function analyzeSnd(meta, data, vibF = []) {
  const cal = meta.cal ?? DEF_CAL, L = p => db(p) + cal;
  const r = {
    ok: true, cal, fs: data.fs, dur: data.hist.length * data.dt,
    laeq: L(data.a), lceq: L(data.c), lzeq: L(data.z), lzpk: 20 * Math.log10(Math.max(data.pk, 1e-9)) + cal,
    hist: data.hist, dt: data.dt, warnings: [],
  };
  r.lcla = r.lceq - r.laeq;
  const h = Array.from(data.hist);
  r.lafmax = Math.max(...h) + cal; r.lafmin = Math.min(...h) + cal;
  r.l10 = pct(h, 0.9) + cal; r.l90 = pct(h, 0.1) + cal;

  // terce: infrazvok iz decimiranega spektra, ostalo iz slišnega
  r.bands = [];
  for (const b of thirdBands(data.fs)) {
    const useLo = b.fc < 18;
    const P = useLo ? data.lo : data.hi, df = useLo ? data.loDf : data.hiDf;
    if (!P || b.hi >= (useLo ? data.loDf * P.length * 0.8 : Infinity)) continue;
    const p = bandPower(P, df, b.lo, b.hi);
    r.bands.push({ ...b, z: L(p), a: L(p) + aWeight(b.fc), infra: b.fc < INFRA });
  }

  // tonske komponente: slišno območje (20 Hz–0,45·fs) in infrazvok (2–20 Hz)
  const tones = [];
  const minP = data.z * 1e-6;                              // ton največ 60 dB pod skupnim nivojem LZeq (sicer je šum)
  if (data.hi) for (const tn of findTones(data.hi, data.hiDf, INFRA, data.fs * 0.45, 8, 10, minP)) tones.push({ ...tn, infra: false });
  if (data.lo) for (const tn of findTones(data.lo, data.loDf, F_MIN, INFRA, 3, 10, minP)) tones.push({ ...tn, infra: true });
  r.tones = tones.map(tn => ({
    f: tn.f, db: L(tn.p), prom: tn.prom, infra: tn.infra, n50: tn.infra ? 0 : mainsOrder(tn.f),
    vib: vibF.some(f => Math.abs(f - tn.f) <= Math.max(0.3, 0.015 * tn.f)),
  })).sort((a, b) => b.db - a.db);

  if (!meta.calOk) r.warnings.push({ code: 'wSndCal' });
  if (meta.proc?.length) r.warnings.push({ code: 'wSndProc', vars: { list: meta.proc.map(k => t(k)).join(', ') } });
  if (data.pk >= 0.98) r.warnings.push({ code: 'wSndClip' });
  if (r.lcla > 20) r.warnings.push({ code: 'wSndLf', vars: { d: r.lcla } });
  if (r.tones.some(tn => tn.infra)) r.warnings.push({ code: 'wSndInfra' });
  return r;
}

/** povzetek za seznam shranjenih meritev */
export const sndSummary = r => ({ laeq: r.laeq, lceq: r.lceq, lafmax: r.lafmax, lzpk: r.lzpk });

/** spekter v dB za graf: infrazvok (F_MIN–20 Hz) iz decimiranega dela, nad tem slišni del */
export function specDb(hi, hiDf, lo, loDf, cal) {
  const seg = (P, df, fA, fB) => {
    if (!P) return null;
    const k0 = Math.max(1, Math.floor(fA / df)), k1 = Math.min(P.length - 1, Math.ceil(fB / df));
    const d = new Float32Array(k1 - k0 + 1);
    for (let k = k0; k <= k1; k++) d[k - k0] = db(P[k]) + cal;
    return { k0, df, d };
  };
  return { lo: seg(lo, loDf, F_MIN, INFRA), hi: seg(hi, hiDf, lo ? INFRA : F_MIN, hiDf * (hi?.length || 0) * 0.92) };
}

// ---------------------------------------------------------------- slap (spektrogram)
// stolpci: WF_NC log razmaknjenih frekvenc F_MIN–fmax (pri 48 kHz 60 na dekado), vrednost = največji razdelek v stolpcu
// (toni ostanejo vidni); ožji stolpci od razdelka dobijo linearno interpolacijo. Meritev shrani vrstice kot bajte.
export const WF_NC = 240;
const WF_LIVE = 256;                                       // živih vrstic (~22 s)
const WF_BASE = -150, WF_STEP = 0.6;                       // bajt q: dBFS = WF_BASE + (q − 1)·WF_STEP, q = 0: ni podatka
const WF_DEC = Float32Array.from({ length: 256 }, (_, q) => (q ? WF_BASE + (q - 1) * WF_STEP : NaN));
export const wfFmax = fs => fs / 2 * 0.92;

/** središčne frekvence stolpcev */
export function wfFreqs(fmax, nc = WF_NC) {
  const r = Math.log(fmax / F_MIN);
  return Float64Array.from({ length: nc }, (_, i) => F_MIN * Math.exp(r * (i + 0.5) / nc));
}

/** stolpci s središčem v [fA, fB): razpon razdelkov { k0, k1 } ali delni razdelek { k } za interpolacijo */
function wfMap(fmax, df, fA, fB) {
  const r = Math.log(fmax / F_MIN), m = [];
  for (let i = 0; i < WF_NC; i++) {
    const fa = F_MIN * Math.exp(r * i / WF_NC), fb = F_MIN * Math.exp(r * (i + 1) / WF_NC), fc = Math.sqrt(fa * fb);
    if (fc < fA || fc >= fB) { m.push(null); continue; }
    const k0 = Math.max(1, Math.ceil(fa / df)), k1 = Math.ceil(fb / df) - 1;
    m.push(k1 >= k0 ? { k0, k1 } : { k: fc / df });
  }
  return m;
}

function wfFill(row, map, P) {
  const last = P.length - 1;
  for (let i = 0; i < map.length; i++) {
    const m = map[i];
    if (!m) continue;
    let p = 0;
    if (m.k0 !== undefined) { for (let k = m.k0, e = Math.min(m.k1, last); k <= e; k++) if (P[k] > p) p = P[k]; }
    else { const k = Math.min(last - 1, Math.floor(m.k)), u = m.k - k; p = P[k] * (1 - u) + P[k + 1] * u; }
    row[i] = db(p);
  }
}

function wfQuant(row) {
  const q = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    q[i] = v === v ? Math.max(1, Math.min(255, 1 + Math.round((v - WF_BASE) / WF_STEP))) : 0;
  }
  return q;
}

/** shranjen slap za risanje (paintWf): vrstice v dBFS, prištevek kalibracije, po izbiri uteževanje A, lestvica 70 dB */
export function wfView(wf, cal, wA) {
  const nc = wf.nc, n = Math.floor(wf.q.length / nc), row = new Float32Array(nc);
  const off = wA ? Float32Array.from(wfFreqs(wf.fmax, nc), aWeight) : null;
  const rows = i => { const o = i * nc; for (let k = 0; k < nc; k++) row[k] = WF_DEC[wf.q[o + k]]; return row; };
  let mx = -Infinity;
  for (let i = 0; i < n; i++) { const r = rows(i); for (let k = 0; k < nc; k++) { const v = r[k] + (off ? off[k] : 0); if (v > mx) mx = v; } }
  const top = Number.isFinite(mx) ? Math.ceil((mx + cal + 3) / 10) * 10 : 80;
  return { rows, n, nc, rate: wf.rate, span: n / wf.rate, fmax: wf.fmax, off, add: cal, top, bot: top - 70 };
}
