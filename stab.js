// Stabilizacija slike z referenčno točko: sledenje premiku nepremičnega dela slike (stena, ozadje)
// s podpikselsko natančnostjo. Izmerjeni premik d se odšteje od vsake sličice (mag.js premakne vzorčenje),
// tako da tresenje kamere ne pride v ojačitev in v merilno točko.
//
// Metoda: Lucas–Kanade (inverzno kompozicijska, le premik) na zaplati K×K okoli referenčne točke,
// z normalizacijo svetlosti (samodejna osvetlitev kamere) in grobim celoštevilskim iskanjem (ZNCC),
// kadar se sledenje izgubi. Zaplata se bere vsakič okoli zadnjega položaja, zato ji sledi tudi večji zamik.
// Koordinate so piksli obdelave z osjo y navzgor (kot v teksturah WebGL).

export const PATCH = 64;      // velikost zaplate (px obdelave)
export const MARGIN = 10;     // rob zaplate: največji premik med dvema sličicama za Lucas–Kanade

/** najmanjša »tekstura« (RMS gradient v najšibkejši smeri, svetlost 0..1 na px) za zanesljivo sledenje */
export const MIN_TEXTURE = 0.006;
const MIN_CORR = 0.75;        // pod tem ujemanjem (ZNCC) velja referenca za izgubljeno

/** zglajena kopija zaplate (binomski filter 3×3) – manj šuma, širše območje konvergence */
function smooth(P, K) {
  const a = new Float32Array(K * K), b = new Float32Array(K * K);
  for (let j = 0; j < K; j++) {
    const r = j * K;
    for (let i = 0; i < K; i++) {
      const l = P[r + Math.max(0, i - 1)], c = P[r + i], rr = P[r + Math.min(K - 1, i + 1)];
      a[r + i] = 0.25 * l + 0.5 * c + 0.25 * rr;
    }
  }
  for (let j = 0; j < K; j++) {
    const u = Math.max(0, j - 1) * K, c = j * K, d = Math.min(K - 1, j + 1) * K;
    for (let i = 0; i < K; i++) b[c + i] = 0.25 * a[u + i] + 0.5 * a[c + i] + 0.25 * a[d + i];
  }
  return b;
}

export class RefTracker {
  constructor(K = PATCH, M = MARGIN) {
    this.K = K;
    this.M = M;
    this.n = (K - 2 * M) ** 2;
    this.reset();
  }

  reset() {
    this.T = null;             // normalizirana predloga (notranje območje)
    this.d = [0, 0];           // zadnji izmerjeni premik vsebine (px obdelave)
    this.ok = false;           // zadnje sledenje uspešno
    this.corr = 0;             // ujemanje s predlogo (ZNCC)
    this.texture = 0;          // izrazitost teksture predloge
    this.frames = 0;
    this.lostFrames = 0;
  }

  /** Predloga iz zaplate (K×K, vrstice od spodaj navzgor, svetlost 0..1). Vrne izrazitost teksture. */
  setTemplate(P) {
    const { K, M } = this, S = smooth(P, K), m = K - 2 * M;
    const T = new Float32Array(m * m), gx = new Float32Array(m * m), gy = new Float32Array(m * m);
    let mean = 0;
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) mean += S[(j + M) * K + i + M];
    mean /= m * m;
    let v = 0;
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) { const q = S[(j + M) * K + i + M] - mean; v += q * q; }
    const sd = Math.sqrt(v / (m * m)) || 1e-6;
    // gradienti in strukturni tenzor (za izrazitost teksture tudi v nenormaliziranih enotah)
    let a = 0, b = 0, c = 0, ra = 0, rb = 0, rc = 0;
    for (let j = 0; j < m; j++) {
      for (let i = 0; i < m; i++) {
        const k = (j + M) * K + i + M, idx = j * m + i;
        const dx = 0.5 * (S[k + 1] - S[k - 1]), dy = 0.5 * (S[k + K] - S[k - K]);
        T[idx] = (S[k] - mean) / sd;
        gx[idx] = dx / sd;
        gy[idx] = dy / sd;
        a += gx[idx] * gx[idx]; b += gx[idx] * gy[idx]; c += gy[idx] * gy[idx];
        ra += dx * dx; rb += dx * dy; rc += dy * dy;
      }
    }
    const det = a * c - b * b;
    this.T = T; this.gx = gx; this.gy = gy;
    this.Hi = det > 1e-12 ? [c / det, -b / det, a / det] : null;
    // najmanjša lastna vrednost strukturnega tenzorja -> RMS gradient v najšibkejši smeri
    const tr = (ra + rc) / 2, dd = Math.sqrt(((ra - rc) / 2) ** 2 + rb * rb);
    this.texture = Math.sqrt(Math.max(0, tr - dd) / (m * m));
    this.d = [0, 0];
    this.ok = !!this.Hi;
    this.corr = 1;
    this.frames = 0;
    this.lostFrames = 0;
    return this.texture;
  }

  /** bilinearno vzorčenje zaplate na notranjem območju, premaknjeno za p; normalizirano (povprečje 0, std 1) */
  _warp(S, px, py, out) {
    const { K, M } = this, m = K - 2 * M;
    const fx = Math.floor(px), fy = Math.floor(py), ax = px - fx, ay = py - fy;
    let mean = 0;
    for (let j = 0; j < m; j++) {
      const r0 = (j + M + fy) * K + M + fx, r1 = r0 + K;
      for (let i = 0; i < m; i++) {
        const v = (1 - ay) * ((1 - ax) * S[r0 + i] + ax * S[r0 + i + 1]) + ay * ((1 - ax) * S[r1 + i] + ax * S[r1 + i + 1]);
        out[j * m + i] = v;
        mean += v;
      }
    }
    mean /= m * m;
    let v2 = 0;
    for (let k = 0; k < m * m; k++) { out[k] -= mean; v2 += out[k] * out[k]; }
    const sd = Math.sqrt(v2 / (m * m)) || 1e-6;
    for (let k = 0; k < m * m; k++) out[k] /= sd;
  }

  /** Lucas–Kanade od začetnega p; vrne { p, corr } ali null (zunaj zaplate, ne konvergira) */
  _lk(S, p0) {
    const { M, n, T, gx, gy, Hi } = this, lim = M - 1.01;
    const W = this._buf || (this._buf = new Float32Array(n));
    let px = p0[0], py = p0[1], err = 0;
    for (let it = 0; it < 30; it++) {
      if (Math.abs(px) > lim || Math.abs(py) > lim) return null;
      this._warp(S, px, py, W);
      let bx = 0, by = 0;
      err = 0;
      for (let k = 0; k < n; k++) {
        const e = W[k] - T[k];
        bx += gx[k] * e; by += gy[k] * e; err += e * e;
      }
      const dx = Hi[0] * bx + Hi[1] * by, dy = Hi[1] * bx + Hi[2] * by;
      px -= dx; py -= dy;
      if (dx * dx + dy * dy < 1e-8) break;
    }
    if (Math.abs(px) > lim || Math.abs(py) > lim) return null;
    this._warp(S, px, py, W);
    err = 0;
    for (let k = 0; k < n; k++) { const e = W[k] - T[k]; err += e * e; }
    return { p: [px, py], corr: 1 - err / (2 * n) };   // normalizirani vzorci: Σ(W−T)² = 2n(1−ρ)
  }

  /** celoštevilsko iskanje najboljšega ujemanja (ZNCC) znotraj roba zaplate */
  _search(S) {
    const { M, n, T } = this, R = M - 2;
    const W = this._buf || (this._buf = new Float32Array(n));
    let best = -2, bp = [0, 0];
    for (let y = -R; y <= R; y++) {
      for (let x = -R; x <= R; x++) {
        this._warp(S, x, y, W);
        let s = 0;
        for (let k = 0; k < n; k++) s += W[k] * T[k];
        if (s / n > best) { best = s / n; bp = [x, y]; }
      }
    }
    return { p: bp, corr: best };
  }

  /**
   * Sledenje v novi sličici. P: zaplata K×K, prebrana s središčem, zamaknjenim za off = [ox, oy]
   * (celi piksli) glede na referenco. Vrne premik vsebine d = [dx, dy] (px obdelave, y navzgor):
   * vsebina, ki je bila v referenci na a, je zdaj na a + d.
   */
  track(P, off) {
    if (!this.Hi) return this.d;
    const S = smooth(P, this.K);
    this.frames++;
    let r = this._lk(S, [this.d[0] - off[0], this.d[1] - off[1]]);
    if (!r || r.corr < MIN_CORR) {                         // izgubljeno: grobo iskanje, nato natančno
      const s = this._search(S);
      r = s.corr >= MIN_CORR - 0.15 ? this._lk(S, s.p) : null;
    }
    if (r && r.corr >= MIN_CORR) {
      this.d = [off[0] + r.p[0], off[1] + r.p[1]];
      this.ok = true;
      this.corr = r.corr;
      this.lostFrames = 0;
    } else {
      this.ok = false;
      this.corr = r ? r.corr : 0;
      this.lostFrames++;
    }
    return this.d;
  }
}

/**
 * Statistika tresenja iz zgodovine premikov (zadnji ~2 s): RMS okoli povprečja in vrh–vrh (px)
 * v obeh oseh skupaj.
 */
export function shakeStats(hist) {
  const n = hist.length;
  if (n < 4) return null;
  let mx = 0, my = 0;
  for (const [x, y] of hist) { mx += x; my += y; }
  mx /= n; my /= n;
  let s = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of hist) {
    s += (x - mx) ** 2 + (y - my) ** 2;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return { rms: Math.sqrt(s / n), pp: Math.hypot(x1 - x0, y1 - y0), mean: [mx, my] };
}

/**
 * Tresenje telefona iz žiroskopa (zadnja ~1 s): kotna hitrost [rad/s] se po odstranitvi odmika (bias)
 * integrira v kot, odstrani se linearni trend; vrne RMS kot v radianih (vse tri osi skupaj).
 * samples: [t (s), wx, wy, wz, ...] po vrsti.
 */
export function gyroJitter(samples, tSpan = 1) {
  const N = samples.length / 4;
  if (N < 8) return NaN;
  const tEnd = samples[(N - 1) * 4];
  let i0 = N - 1;
  while (i0 > 0 && tEnd - samples[(i0 - 1) * 4] <= tSpan) i0--;
  const n = N - i0;
  if (n < 8) return NaN;
  let total = 0;
  for (let ax = 1; ax <= 3; ax++) {
    let m = 0;
    for (let i = i0; i < N; i++) m += samples[i * 4 + ax];
    m /= n;
    // integracija (trapezno) v kot, nato odstranitev linearnega trenda
    const th = new Float64Array(n), tt = new Float64Array(n);
    for (let k = 1; k < n; k++) {
      const a = (i0 + k - 1) * 4, b = (i0 + k) * 4, dt = Math.min(0.1, Math.max(0, samples[b] - samples[a]));
      th[k] = th[k - 1] + 0.5 * (samples[a + ax] + samples[b + ax] - 2 * m) * dt;
      tt[k] = samples[b] - samples[i0 * 4];
    }
    let st = 0, sy = 0, stt = 0, sty = 0;
    for (let k = 0; k < n; k++) { st += tt[k]; sy += th[k]; stt += tt[k] * tt[k]; sty += tt[k] * th[k]; }
    const den = n * stt - st * st, sl = den > 0 ? (n * sty - st * sy) / den : 0, ic = (sy - sl * st) / n;
    let s = 0;
    for (let k = 0; k < n; k++) s += (th[k] - ic - sl * tt[k]) ** 2;
    total += s / n;
  }
  return Math.sqrt(total);
}
