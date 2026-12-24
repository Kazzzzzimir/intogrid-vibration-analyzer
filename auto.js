/*
 * Samodejne nastavitve kamere: poišče nihanja v sliki in izmeri njihov premik v pikslih.
 *
 * MotionScan nekaj sekund shranjuje pomanjšano svetlost (raven Gaussove piramide, daljša stranica ~160 px). Nato:
 *   1. sliko razdeli na okna 8 × 8 px ravni (korak 4) in v vsakem po najmanjših kvadratih izračuna premik d(t)
 *      (Lucas–Kanade okoli povprečne slike); spremembe osvetlitve (odmik, nagib, ukrivljenost, ojačanje) so
 *      dodatne neznanke, zato utripanje luči in samodejna osvetlitev ne dasta lažnega premika;
 *   2. sličice poravna po skupnem premiku kadra (tresenje telefona) in odšteje še njegov ostanek;
 *   3. v spektrih oken poišče ozke vrhove, ki izrazito presegajo okolico, in jih združi po frekvenci.
 * autoParams iz najdenega nihanja izračuna pas in ojačanje. Brez DOM – preizkusi se v Node.
 */
import { detrend, fft } from './vib.js';

const TILE = 8, STEP = 4;                                  // okno in korak v px ravni
const SNR = 22, SNR_LOW = 7, MANY = 9;                     // moč vrha proti šumu: vsaj dve okni nad SNR ali MANY oken nad SNR_LOW
const MIN_AMP = 0.004;                                     // px obdelave: manjših premikov tudi α 150 ne pokaže
const STILL_TEXTURE = 0.003;                               // na pomanjšani sliki; v polni ločljivosti je vrednost ~2× večja (MIN_TEXTURE)
export const SCAN_SIDE = 160;                              // daljša stranica slike za iskanje (px)
export const SCAN_MIN = 48;                                // najmanj sličic za izračun

const pause = () => new Promise(r => setTimeout(r));
function median(a) {
  const s = Float64Array.from(a).sort(), m = s.length >> 1;
  return !s.length ? 0 : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/** obrne simetrično matriko (Gauss–Jordan); null, če je singularna */
function inverse(A) {
  const n = A.length, M = A.map((r, i) => [...r, ...r.map((_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-14) return null;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    for (let j = 0; j < 2 * n; j++) M[c][j] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const k = M[r][c]; if (k) for (let j = 0; j < 2 * n; j++) M[r][j] -= k * M[c][j]; }
  }
  return M.map(r => r.slice(n));
}

export class MotionScan {
  /** w, h: velikost ravni; scale: px obdelave na px ravni; cap: število sličic */
  constructor(w, h, scale, cap) {
    Object.assign(this, { w, h, scale, cap, n: 0, last: 0 });
    this.data = new Uint16Array(w * h * cap);
    this.idx = new Float64Array(cap);                      // časovni indeks sličice (izpuščene pustijo vrzel)
  }

  get full() { return this.n >= this.cap; }
  clear() { this.n = 0; this.last = 0; }

  /** px: svetlost 0..1 (w·h); steps: koliko sličic je minilo od prejšnje */
  push(px, steps = 1) {
    if (this.full) return;
    const o = this.n * this.w * this.h;
    for (let i = 0; i < px.length; i++) this.data[o + i] = px[i] * 65535 + 0.5;
    this.last = this.n ? this.last + steps : 0;
    this.idx[this.n++] = this.last;
  }

  /** premiki oken: [{ x, y, e: [ex, ey], d: Float64Array(n) }] – po ena ali dve neodvisni smeri na okno */
  async _tiles() {
    const { w, h, n, data } = this, N = w * h;
    const mean = new Float64Array(N);
    for (let k = 0; k < n; k++) { const o = k * N; for (let i = 0; i < N; i++) mean[i] += data[o + i]; }
    for (let i = 0; i < N; i++) mean[i] /= n * 65535;

    const comps = [];
    let tile = 0, work = 0;
    for (let y0 = 2; y0 + TILE + 1 < h; y0 += STEP) for (let x0 = 2; x0 + TILE + 1 < w; x0 += STEP) {
      const id = tile++, m = TILE * TILE, B = Array.from({ length: 10 }, () => new Float64Array(m)), at = new Int32Array(m);
      let mu = 0;
      for (let j = 0, q = 0; j < TILE; j++) for (let i = 0; i < TILE; i++, q++) {
        const p = (y0 + j) * w + x0 + i;
        at[q] = p;
        B[0][q] = (8 * (mean[p + 1] - mean[p - 1]) - mean[p + 2] + mean[p - 2]) / 12;
        B[1][q] = (8 * (mean[p + w] - mean[p - w]) - mean[p + 2 * w] + mean[p - 2 * w]) / 12;
        mu += mean[p] / m;
      }
      for (let j = 0, q = 0; j < TILE; j++) for (let i = 0; i < TILE; i++, q++) {
        const x = i / (TILE - 1) - 0.5, y = j / (TILE - 1) - 0.5, v = mean[at[q]] - mu;
        [1, x, y, x * x, y * y, v, v * x, v * y].forEach((u, r) => { B[r + 2][q] = u; });
      }
      // iz gradientov odstrani osvetlitev (tudi pasove utripanja luči): ostane del, ki ga razloži le premik
      const U = B.slice(2), G = U.map((a, i) => U.map((b, j) => a.reduce((s, v, q) => s + v * b[q], 0) + (i === j ? 1e-6 : 0)));
      const Gi = inverse(G);
      if (!Gi) continue;
      for (const g of [B[0], B[1]]) {
        const c = U.map(u => u.reduce((s, v, q) => s + v * g[q], 0)), k = Gi.map(r => r.reduce((s, v, j) => s + v * c[j], 0));
        for (let q = 0; q < m; q++) for (let j = 0; j < U.length; j++) g[q] -= k[j] * U[j][q];
      }
      let xx = 0, xy = 0, yy = 0;
      for (let q = 0; q < m; q++) { xx += B[0][q] ** 2; xy += B[0][q] * B[1][q]; yy += B[1][q] ** 2; }
      // lastni smeri: ob ravnem robu je merljiv le premik pravokotno nanj
      const tr = (xx + yy) / 2, dd = Math.hypot((xx - yy) / 2, xy), l1 = tr + dd, l2 = tr - dd;
      if (l1 < 2e-4) continue;                             // gladka ploskev brez robov
      const a = 0.5 * Math.atan2(2 * xy, xx - yy), ux = Math.cos(a), uy = Math.sin(a);
      for (const [l, ex, ey] of [[l1, ux, uy], [l2, -uy, ux]]) {
        if (l < 2e-4 || l < 0.04 * l1) continue;
        const W = new Float64Array(m), d = new Float64Array(n);
        for (let q = 0; q < m; q++) W[q] = -(ex * B[0][q] + ey * B[1][q]) / l / 65535;
        for (let k = 0; k < n; k++) {
          const o = k * N;
          let s = 0;
          for (let q = 0; q < m; q++) s += W[q] * data[o + at[q]];
          d[k] = s;
        }
        comps.push({ id, x: x0, y: y0, e: [ex, ey], l, d, at });
      }
      if (++work % 60 === 0) await pause();
    }
    return comps;
  }

  /** sličice premakne nazaj za skupni premik g (px ravni), kubična (Catmull–Rom) interpolacija */
  async _align(g) {
    const { w, h, n, data } = this, N = w * h, tmp = new Float32Array(N), cl = (v, m) => (v < 0 ? 0 : v > m ? m : v);
    const cr = f => [-0.5 * f ** 3 + f * f - 0.5 * f, 1.5 * f ** 3 - 2.5 * f * f + 1, -1.5 * f ** 3 + 2 * f * f + 0.5 * f, 0.5 * f ** 3 - 0.5 * f * f];
    for (let k = 0; k < n; k++) {
      const o = k * N, ix = Math.floor(g.x[k]), iy = Math.floor(g.y[k]), a = cr(g.x[k] - ix), b = cr(g.y[k] - iy);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const r = o + y * w, q = x + ix;
        tmp[y * w + x] = a[0] * data[r + cl(q - 1, w - 1)] + a[1] * data[r + cl(q, w - 1)] + a[2] * data[r + cl(q + 1, w - 1)] + a[3] * data[r + cl(q + 2, w - 1)];
      }
      for (let y = 0; y < h; y++) {
        const q = y + iy, r0 = cl(q - 1, h - 1) * w, r1 = cl(q, h - 1) * w, r2 = cl(q + 1, h - 1) * w, r3 = cl(q + 2, h - 1) * w;
        for (let x = 0; x < w; x++) data[o + y * w + x] = cl(b[0] * tmp[r0 + x] + b[1] * tmp[r1 + x] + b[2] * tmp[r2 + x] + b[3] * tmp[r3 + x] + 0.5, 65535);
      }
      if (k % 40 === 39) await pause();
    }
  }

  /** vrzeli izpuščenih sličic zapolni linearno, odstrani trend */
  _even(d) {
    const { n, idx } = this, len = idx[n - 1] + 1, out = new Float64Array(len);
    for (let k = 0, i = 0; i < len; i++) {
      while (k < n - 2 && idx[k + 1] <= i) k++;
      const t = (i - idx[k]) / (idx[k + 1] - idx[k]);
      out[i] = d[k] + t * (d[k + 1] - d[k]);
    }
    return detrend(out);
  }

  /** skupni premik kadra: iterativno uteženi najmanjši kvadrati, okna z lastnim gibanjem izgubijo utež */
  _global(comps) {
    const len = comps[0].d.length, gx = new Float64Array(len), gy = new Float64Array(len);
    const lm = median(comps.map(c => c.l));
    let wt = comps.map(c => c.l / (c.l + lm));
    for (let it = 0; it < 8; it++) {
      let a = 1e-12, b = 0, c = 1e-12;
      comps.forEach((q, i) => { a += wt[i] * q.e[0] ** 2; b += wt[i] * q.e[0] * q.e[1]; c += wt[i] * q.e[1] ** 2; });
      const det = a * c - b * b;
      if (!(det > 1e-6 * a * c)) return null;              // vsi robovi v isto smer
      gx.fill(0); gy.fill(0);
      comps.forEach((q, i) => {
        const kx = wt[i] * (c * q.e[0] - b * q.e[1]) / det, ky = wt[i] * (a * q.e[1] - b * q.e[0]) / det;
        for (let k = 0; k < len; k++) { gx[k] += kx * q.d[k]; gy[k] += ky * q.d[k]; }
      });
      const r = comps.map(q => { let s = 0; for (let k = 0; k < len; k++) s += (q.d[k] - q.e[0] * gx[k] - q.e[1] * gy[k]) ** 2; return s / len; });
      const rm = median(r) * 0.3 + 1e-14;
      wt = r.map(v => rm / (v + rm));
    }
    return { x: gx, y: gy };
  }

  /**
   * Poišče nihanja. fs: sličic na sekundo, fmax: najvišja še uporabna frekvenca.
   * Vrne { vibs: [{ f, amp, snr, area, x, y, contrast, whole, shaky }], shake, still, T }:
   *   amp premik (vrh) v px obdelave, area delež slike, x/y točka na nihajočem robu (0..1, y navzgor),
   *   whole = niha cel kader, shaky = v pasu nihanja se trese tudi telefon (potrebna je stabilizacija);
 *   shake = skupni premik kadra (RMS, px obdelave), still = mirujoča točka za stabilizacijo ali null.
   */
  async analyze(fs, fmax = fs * 0.475) {
    const { w, h, n, scale } = this;
    if (n < SCAN_MIN) return null;
    let comps = await this._tiles();
    // tresenje telefona: poravnaj sličice po skupnem premiku (ob večjem premiku v več korakih) in premike oken izmeri znova
    const total = { x: new Float64Array(n), y: new Float64Array(n) };
    for (let it = 0; it < 3 && comps.length > 3; it++) {
      const q = this._global(comps);
      if (!q) break;
      const m = Math.max(...q.x.map(Math.abs), ...q.y.map(Math.abs));
      if (m < 0.04) break;
      for (let k = 0; k < n; k++) { total.x[k] += q.x[k]; total.y[k] += q.y[k]; }
      await this._align(q);
      comps = await this._tiles();
    }
    const tiles = new Set(comps.map(c => c.id)).size;
    const len = this.idx[n - 1] + 1, T = len / fs;
    const res = { vibs: [], shake: 0, tiles, T };
    if (tiles < 2) return res;
    for (const c of comps) c.d = this._even(c.d);
    let g = this._global(comps);
    if (g) {
      const ex = this._even(total.x), ey = this._even(total.y);
      let s = 0;
      for (let k = 0; k < len; k++) s += (g.x[k] + ex[k]) ** 2 + (g.y[k] + ey[k]) ** 2;
      res.shake = Math.sqrt(s / len) * scale;
      s = 0;
      for (let k = 0; k < len; k++) s += g.x[k] ** 2 + g.y[k] ** 2;
      // okno skupni premik izmeri z rahlo drugačnim merilom (ostrina roba), zato odšteje svoj delež b ≈ 1
      const eps = s / len * 0.05 + median(comps.map(c => c.d.reduce((a, v) => a + v * v, 0) / len));
      for (const c of comps) {
        const q = Float64Array.from(g.x, (v, k) => c.e[0] * v + c.e[1] * g.y[k]);
        let a = eps * len, b = eps * len;
        for (let k = 0; k < len; k++) { a += q[k] * q[k]; b += q[k] * c.d[k]; }
        const m = Math.max(0.6, Math.min(1.6, b / a));
        for (let k = 0; k < len; k++) c.d[k] -= m * q[k];
      }
      for (let k = 0; k < len; k++) { g.x[k] += ex[k]; g.y[k] += ey[k]; }
      // deli, ki v izvirni sliki mirujejo: telefon stoji, »skupni premik« je velik predmet – odštevanje razveljavi
      const pow = a => a.reduce((e, v) => e + v * v, 0) / len, rest = median(comps.map(c => pow(c.d))), fixed = new Set();
      const back = comps.map(c => {
        const q = Float64Array.from(g.x, (v, k) => c.e[0] * v + c.e[1] * g.y[k]), e = pow(q), d = q.map((v, k) => v + c.d[k]);
        if (e > 6 * rest && pow(d) < 0.1 * e) fixed.add(c.id);
        return d;
      });
      if (fixed.size >= Math.max(3, 0.02 * tiles)) { comps.forEach((c, i) => { c.d = back[i]; }); g = null; res.shake = 0; }
    }

    let M = 64;
    while (M < 2 * len) M *= 2;
    const df = fs / M, p = M / len, win = new Float64Array(len);   // p = razdelkov na neodvisno frekvenco
    for (let k = 0; k < len; k++) win[k] = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / (len - 1));
    const k0 = Math.ceil(Math.max(0.4, 2.5 / T) / df), k1 = Math.min(M / 2 - 2, Math.floor(fmax / df));
    const spec = d => {
      const re = new Float64Array(M), im = new Float64Array(M), P = new Float32Array(M / 2);
      for (let k = 0; k < len; k++) re[k] = d[k] * win[k];
      fft(re, im);
      for (let k = 0; k < M / 2; k++) P[k] = (re[k] ** 2 + im[k] ** 2) * (4 / len * scale) ** 2;   // (amplituda v px obdelave)²
      return P;
    };
    /** moč šuma ob vrhu: najstrožja od okolice pod in nad njim ter pričakovanega šuma okna (iz vseh oken, po ostrini roba) */
    const floor = (P, k, l) => {
      const side = (a, b) => { const v = []; for (let q = Math.max(1, Math.round(a)); q <= Math.min(M / 2 - 1, b); q += Math.max(1, p / 2)) v.push(P[Math.round(q)] || 0); return v; };
      const lo = side(k - 14 * p, k - 3 * p), hi = side(k + 3 * p, k + 14 * p);
      return Math.max(lo.length >= 6 ? median(lo) : 0, hi.length >= 6 ? median(hi) : 0, noise / l) / Math.LN2;
    };
    for (const c of comps) c.P = spec(c.d);
    const noise = median(comps.map(c => median(c.P.subarray(k0, k1 + 1)) * c.l));
    await pause();
    const peaks = (P, l, smin) => {
      const out = [];
      for (let k = Math.max(k0, 2); k <= k1; k++) {
        if (P[k] < smin * noise / l || P[k] < P[k - 1] || P[k] <= P[k + 1]) continue;
        const s = P[k] / floor(P, k, l);
        if (s < smin) continue;
        const a = Math.sqrt(P[k - 1]), b = Math.sqrt(P[k]), c = Math.sqrt(P[k + 1]), den = a - 2 * b + c;
        out.push({ k: k + (den ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0), a: b, s });
      }
      return out;
    };

    // spekter skupnega premika (tresenje telefona ali predmet čez ves kader)
    const G = g ? (() => { const x = spec(g.x), y = spec(g.y); return x.map((v, k) => v + y[k]); })() : null;
    /** amplituda skupnega premika med frekvencama (px obdelave, vrh) */
    const shakeIn = (fa, fb) => { let e = 0; if (G) for (let k = Math.max(1, Math.round(fa / df)); k <= Math.min(M / 2 - 1, fb / df); k++) e += G[k]; return Math.sqrt(e / (1.5 * p)); };
    const shake = shakeIn(1.5, fs / 2);
    const near = (P, k) => { let m = 0; for (let q = Math.max(0, Math.round(k - p)); q <= Math.min(M / 2 - 1, k + p); q++) m = Math.max(m, P[q]); return Math.sqrt(m); };

    // vrhovi vseh oken: H = vsota amplitud² izrazitih (velik in obsežen premik je najbolje viden), C = število oken
    const H = new Float64Array(M / 2), C = new Float64Array(M / 2), hits = [];
    let work = 0;
    for (const c of comps) {
      for (const q of peaks(c.P, c.l, SNR_LOW)) {
        hits.push({ ...q, c });
        for (let k = Math.max(0, Math.ceil(q.k - p)); k <= Math.min(M / 2 - 1, q.k + p); k++) {
          if (q.s >= SNR) H[k] += q.a ** 2 * Math.cos(Math.PI / 2 * (k - q.k) / p) ** 2;
          C[k]++;
        }
      }
      if (++work % 60 === 0) await pause();
    }
    const used = [], vibs = [];
    const top = A => { let kb = -1; for (let k = k0; k <= k1; k++) if (A[k] > 0 && used.every(u => Math.abs(u - k) > 3 * p) && (kb < 0 || A[k] > A[kb])) kb = k; return kb; };
    for (let it = 0; it < 24; it++) {
      let kb = top(H);
      if (kb < 0) { kb = top(C); if (kb < 0 || C[kb] < MANY) break; }   // šibko nihanje: veliko oken pri isti frekvenci
      used.push(kb);
      const nh = hits.filter(q => Math.abs(q.k - kb) <= 1.5 * p), ids = new Set(nh.map(q => q.c.id));
      if (ids.size < 2) continue;
      const smax = Math.max(...nh.map(q => q.s)), sw = nh.reduce((v, q) => v + q.s, 0);
      const kf = nh.reduce((v, q) => v + q.k * q.s, 0) / sw, ki = Math.round(kf);
      const amp = new Map();                               // okna: obe smeri skupaj
      for (const { c, s } of nh) {
        const o = amp.get(c.id) || { a2: 0, s: 0, c };
        o.a2 += c.P[ki];
        if (s > o.s) { o.s = s; o.c = c; }
        amp.set(c.id, o);
      }
      // premik: zgornji kvartil, utežen z ostrino roba (na ostrih robovih je izmerjen najzanesljiveje)
      const list = [...amp.values()].filter(o => o.s >= 0.02 * smax).sort((x, y) => x.a2 - y.a2), lw = list.reduce((v, o) => v + o.c.l, 0);
      let acc = 0;
      const a = Math.sqrt(list.find(o => (acc += o.c.l) >= 0.75 * lw).a2), area = ids.size / tiles;
      if (a < MIN_AMP) continue;
      if (G) { const gf = near(G, ki); if (a < 0.4 * gf || (a < 1.5 * gf && area < 0.05) || a < 0.15 * shake) continue; }   // ostanek tresenja kadra
      const best = list.reduce((x, y) => (y.a2 * y.c.l > x.a2 * x.c.l ? y : x));   // tu svetlost najbolj niha
      vibs.push({ f: kf * df, amp: a, snr: smax, area, power: list.reduce((v, o) => v + o.a2, 0), whole: false, c: best.c, ids });
    }
    vibs.sort((x, y) => y.power - x.power);
    // izloči višje harmonike in stranske vrhove močnejšega nihanja
    const keep = [];
    for (const v of vibs) {
      const echo = keep.some(u => v.amp < 0.3 * u.amp && [2, 3, 4, 5].some(m => Math.abs(v.f - m * u.f) < 1.5 * m * p * df)) ||
        keep.some(u => v.amp < 0.08 * u.amp && Math.abs(v.f - u.f) < 10 * p * df) ||
        // ob tresenju kadra se na istem predmetu pojavi mešanica (vsota, razlika) obeh frekvenc – manj izrazita, a lahko večja
        (shake > 0.3 && vibs.some(u => v.snr < 0.1 * u.snr && [...v.ids].filter(i => u.ids.has(i)).length > 0.5 * v.ids.size));
      if (!echo) keep.push(v);
    }
    if (G) {
      const q = peaks(G, Infinity, SNR).filter(v => v.a >= 2 * MIN_AMP).sort((x, y) => y.a - x.a)[0];
      if (q && !keep.some(v => Math.abs(v.f / df - q.k) <= 2.5 * p))
        keep.push({ f: q.k * df, amp: q.a, snr: q.s, area: 1, power: 0, whole: true, c: comps.reduce((x, y) => (y.l > x.l ? y : x)) });
    }
    // giblje se vsako okno, ki mu po odštetem tresenju ostane izrazito več premika kot večini (nad lastnim šumom)
    const pw = comps.map(c => c.d.reduce((e, v) => e + v * v, 0) / len), pm = median(pw), nv = noise * len / (6 * scale ** 2 * Math.LN2);
    res.still = this._still(comps.filter((c, i) => pw[i] > 4 * (pm + nv / c.l)));
    res.vibs = keep.map(({ c, ids, ...v }) => {
      const band = shakeIn(0.75 * v.f, 1.3 * v.f), at = G ? near(G, v.f / df) : 0;
      return { ...v, ...this._point(c, v.f / fs), shaky: !v.whole && shake > 0.1 && band > 0.25 * v.amp && at < 0.7 * shake };
    });
    return res;
  }

  /**
   * Točka za stabilizacijo: zaplata sledenja (64 px obdelave) brez gibajočih se oken (busy) z največ vzorca v obe smeri
   * (enaka mera kot texture v stab.js, le na pomanjšani sliki). null, če je vzorca premalo.
   */
  _still(busy) {
    const { w, h, n, data, scale } = this, N = w * h, r = Math.ceil(32 / scale), mid = TILE / 2, mean = new Float64Array(N);
    for (let k = 0; k < n; k += Math.ceil(n / 30)) for (let i = 0; i < N; i++) mean[i] += data[k * N + i] / 65535 / Math.ceil(n / Math.ceil(n / 30));
    let best = null;
    for (let y = r + 1; y < h - r - 1; y += 2) for (let x = r + 1; x < w - r - 1; x += 2) {
      let free = true;
      for (const o of busy) if (Math.abs(o.x + mid - x) < r + mid && Math.abs(o.y + mid - y) < r + mid) { free = false; break; }
      if (!free) continue;
      let xx = 0, xy = 0, yy = 0;
      for (let j = -r; j < r; j++) for (let i = -r; i < r; i++) {
        const p = (y + j) * w + x + i, gx = (mean[p + 1] - mean[p - 1]) / 2, gy = (mean[p + w] - mean[p - w]) / 2;
        xx += gx * gx; xy += gx * gy; yy += gy * gy;
      }
      const e = (xx + yy) / 2 - Math.hypot((xx - yy) / 2, xy);
      if (!best || e > best.e) best = { e, x: x / w, y: y / h };
    }
    const texture = best ? Math.sqrt(Math.max(0, best.e) / (4 * r * r)) / scale : 0;
    return texture > STILL_TEXTURE ? { x: best.x, y: best.y, texture } : null;
  }

  /** točka v oknu, kjer svetlost pri frekvenci nu (nihajev na sličico) najbolj niha – tam je spekter merilne točke najčistejši */
  _point(c, nu) {
    const { w, h, n, data, idx } = this, N = w * h, co = new Float64Array(n), si = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const v = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / (n - 1)), a = 2 * Math.PI * nu * idx[k];
      co[k] = v * Math.cos(a); si[k] = v * Math.sin(a);
    }
    const sc = co.reduce((a, b) => a + b, 0) / n, ss = si.reduce((a, b) => a + b, 0) / n;
    let best = c.at[0], mx = -1, lo = Infinity, hi = 0;
    for (const p of c.at) {
      let a = 0, b = 0;
      for (let k = 0; k < n; k++) { const v = data[k * N + p]; a += v * (co[k] - sc); b += v * (si[k] - ss); }
      if (a * a + b * b > mx) { mx = a * a + b * b; best = p; }
      const v = data[p] / 65535;
      lo = Math.min(lo, v); hi = Math.max(hi, v);
    }
    return { x: (best % w + 0.5) / w, y: (Math.floor(best / w) + 0.5) / h, contrast: hi - lo };
  }
}

/** ciljni premik po ojačanju (vrh) kot delež daljše stranice slike: ~3 px pri 640 px */
export const TARGET = 3 / 640;

/**
 * Nastavitve za nihanje v: pas [fl, fh], ojačanje alpha in kontrast pogleda »samo gibanje«.
 * T: trajanje meritve (s), side: daljša stranica slike v px obdelave, cap: najvišja frekvenca pasu.
 */
export function autoParams(v, { T, side, cap, amax = 150, gmax = 40 }) {
  // pas: dovolj širok za ločljivost meritve in rahlo nihanje frekvence, pri šibkem nihanju ožji (manj šuma)
  const hw = Math.min(0.35 * v.f, Math.max(1.2 / T, (v.snr > 100 ? 0.15 : 0.1) * v.f));
  const fh = Math.min(cap, v.f + hw), fl = Math.max(0.05, Math.min(v.f - hw, fh / 1.15));
  const alpha = Math.max(1, Math.min(amax, Math.round(TARGET * side / v.amp)));
  const move = alpha * v.amp;                              // dejanski premik po ojačanju (px)
  const gain = Math.max(1, Math.min(gmax, Math.round(0.45 / Math.max(0.01, v.contrast * Math.min(1, move / 3)))));
  return { fl, fh, alpha, gain, move };
}
