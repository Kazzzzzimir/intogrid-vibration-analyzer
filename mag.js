// Vibration analyzer – WebGL2 jedro za ojačitev gibanja.
//
// • Fazna metoda: Rieszova piramida (Wadhwa, Rubinstein, Durand, Freeman, ICCP 2014).
//   Lokalna faza vsake ravni Laplaceove piramide se časovno filtrira in pomnoži z α,
//   kar premakne strukture (ojača gibanje), ne da bi ojačali šum svetlosti.
// • Linearna metoda: Eulerjeva povečava videa (Wu et al., SIGGRAPH 2012) –
//   filtrirani koeficient piramide pomnožen z α se prišteje sliki.
//
// Časovni filter: Butterworthov pasovni filter 1. ali 2. reda (1 ali 2 biquad odseka, bilinearna
// transformacija s predukrivljanjem), po slikovnih točkah v teksturah (direktna oblika II, transponirana).

const HDR = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

const VS = `#version 300 es
const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); }`;

const COMMON = `
float tf(sampler2D t, ivec2 p, ivec2 sz) { return texelFetch(t, clamp(p, ivec2(0), sz - 1), 0).r; }
// Približek Rieszove transformacije s 3-točkovnima diferencama (kot v članku).
vec3 riesz(sampler2D t, ivec2 p, ivec2 sz) {
  return vec3(texelFetch(t, p, 0).r,
    0.5 * (tf(t, p - ivec2(1, 0), sz) - tf(t, p + ivec2(1, 0), sz)),
    0.5 * (tf(t, p - ivec2(0, 1), sz) - tf(t, p + ivec2(0, 1), sz)));
}
`;

const FS = {
  // vir (RGB) -> svetlost Y v ločljivosti obdelave; u_shift = stabilizacija (premik vsebine v px obdelave).
  // Premaknjena slika se interpolira kubično (Catmull–Rom) na mreži obdelave: bilinearna interpolacija bi robove
  // glajila različno glede na delež piksla, kar bi tresenje spremenilo v lažno nihanje svetlosti.
  lum: `uniform sampler2D u_src; uniform vec2 u_size, u_shift; uniform float u_lod; out vec4 o;
float Y(vec2 p) { return dot(textureLod(u_src, p / u_size, u_lod).rgb, vec3(0.299, 0.587, 0.114)); }
vec4 cr(float t) {
  float t2 = t * t, t3 = t2 * t;
  return vec4(-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1.0, -1.5 * t3 + 2.0 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2);
}
void main() {
  vec2 p = gl_FragCoord.xy + u_shift;
  if (u_shift == vec2(0.0)) { o = vec4(Y(p), 0.0, 0.0, 1.0); return; }
  vec2 q = p - 0.5, i0 = floor(q), f = q - i0;
  vec4 wx = cr(f.x), wy = cr(f.y);
  float s = 0.0;
  for (int j = 0; j < 4; j++) {
    float r = 0.0;
    for (int i = 0; i < 4; i++) r += wx[i] * Y(i0 + vec2(float(i) - 0.5, float(j) - 0.5));
    s += wy[j] * r;
  }
  o = vec4(s, 0.0, 0.0, 1.0);
}`,

  // Gaussova piramida: filter [1 3 3 1]/8, centriran tako, da se ujema z bilinearnim povečanjem
  down: `uniform sampler2D u_in; out vec4 o;
const float K[4] = float[4](0.125, 0.375, 0.375, 0.125);
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2, sz = textureSize(u_in, 0);
  float s = 0.0;
  for (int j = 0; j < 4; j++)
    for (int i = 0; i < 4; i++) s += K[i] * K[j] * tf(u_in, p + ivec2(i - 1, j - 1), sz);
  o = vec4(s, 0.0, 0.0, 1.0);
}`,

  // Laplaceova raven: G_k - povečan(G_k+1)
  lap: `uniform sampler2D u_g, u_gn; out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 uv = (vec2(p) + 0.5) / vec2(textureSize(u_g, 0));
  o = vec4(texelFetch(u_g, p, 0).r - texture(u_gn, uv).r, 0.0, 0.0, 1.0);
}`,

  // Časovni filter (MRT): stanje A, stanje B, filtriran signal
  filter: `uniform sampler2D u_cur, u_prev, u_sa, u_sb, u_sc;
uniform vec4 u_c1, u_c2;          // odseka biquad: b0, b2, a1, a2  (b1 = 0)
uniform float u_mode, u_init, u_leak, u_order;
layout(location = 0) out vec4 o_sa;
layout(location = 1) out vec4 o_sb;
layout(location = 2) out vec4 o_sc;
layout(location = 3) out vec4 o_f;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), sz = textureSize(u_cur, 0);
  vec4 c1 = u_c1, c2 = u_c2;
  bool two = u_order > 1.5;
  vec4 sa = texelFetch(u_sa, p, 0), sb = texelFetch(u_sb, p, 0), sc = texelFetch(u_sc, p, 0);
  o_sb = vec4(0.0);
  o_sc = vec4(0.0);

  if (u_mode > 0.5) {
    // linearna: filtriramo kar koeficient piramide; ob začetku stacionarno stanje (brez prehodnega pojava)
    float x = texelFetch(u_cur, p, 0).r;
    if (u_init > 0.5) { o_sa = vec4(-c1.x * x, c1.y * x, 0.0, 0.0); o_f = vec4(0.0); return; }
    float y = c1.x * x + sa.x;                                   // 1. odsek, stanje sa.xy
    vec2 z = vec2(sa.y - c1.z * y, c1.y * x - c1.w * y);
    float y2 = y;
    vec2 w = sa.zw;
    if (two) { y2 = c2.x * y + sa.z; w = vec2(sa.w - c2.z * y2, c2.y * y - c2.w * y2); }   // 2. odsek, sa.zw
    o_sa = vec4(z, w);
    o_f = vec4(y2, 0.0, 0.0, 0.0);
    return;
  }

  // fazna: kvaternionska razlika faze med trenutno in prejšnjo sličico
  vec3 c = riesz(u_cur, p, sz), q = riesz(u_prev, p, sz);
  float re = dot(c, q);
  vec2 v = vec2(q.x * c.y - c.x * q.y, q.x * c.z - c.x * q.z);
  float vn = length(v);
  float dphi = atan(vn, re);                       // = acos(re/|q|), a natančno tudi za majhne kote
  vec2 d = vn > 1e-12 ? dphi * v / vn : vec2(0.0);
  float amp = sqrt(sqrt(re * re + vn * vn));
  if (u_init > 0.5) { o_sa = vec4(0.0); o_f = vec4(0.0, 0.0, amp, 0.0); return; }
  // stanje: sa = (faza, r0), sb = (r1, q0), sc = (q1, -);  r = 1. odsek, q = 2. odsek
  vec2 ph = sa.xy * u_leak + d;                    // kumulativna faza (rahlo pušča -> ostane omejena)
  vec2 y = c1.x * ph + sa.zw;
  vec2 r0 = sb.xy - c1.z * y, r1 = c1.y * ph - c1.w * y;
  vec2 y2 = y, q0 = sb.zw, q1 = sc.xy;
  if (two) { y2 = c2.x * y + sb.zw; q0 = sc.xy - c2.z * y2; q1 = c2.y * y - c2.w * y2; }
  o_sa = vec4(ph, r0);
  o_sb = vec4(r1, q0);
  o_sc = vec4(q1, 0.0, 0.0);
  o_f = vec4(y2 * amp, amp, 0.0);
}`,

  // Gaussov razmaz (σ = 2), uteženo z amplitudo: (faza·A, A) se razmaže, nato deli
  blur: `uniform sampler2D u_in; uniform vec2 u_dir; out vec4 o;
const float W[5] = float[5](0.2042, 0.1802, 0.1238, 0.0663, 0.0276);
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), sz = textureSize(u_in, 0), d = ivec2(u_dir);
  vec4 s = texelFetch(u_in, p, 0) * W[0];
  for (int k = 1; k < 5; k++)
    s += (texelFetch(u_in, clamp(p + d * k, ivec2(0), sz - 1), 0) +
          texelFetch(u_in, clamp(p - d * k, ivec2(0), sz - 1), 0)) * W[k];
  o = s;
}`,

  // Ojačitev ravni + sestavljanje piramide navzgor
  recon: `uniform sampler2D u_cur, u_f, u_up; uniform float u_alpha, u_mode; out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), sz = textureSize(u_cur, 0);
  float up = texture(u_up, (vec2(p) + 0.5) / vec2(sz)).r;
  float val;
  if (u_mode > 0.5) {
    val = texelFetch(u_cur, p, 0).r + u_alpha * texelFetch(u_f, p, 0).r;
  } else {
    vec3 c = riesz(u_cur, p, sz);
    vec4 f = texelFetch(u_f, p, 0);
    vec2 ph = u_alpha * f.xy / max(f.z, 1e-12);    // ojačan premik faze
    float m = length(ph);
    vec2 e = m > 1e-12 ? ph / m * sin(m) : vec2(0.0);
    val = cos(m) * c.x - e.x * c.y - e.y * c.z;    // realni del koeficienta s premaknjeno fazo
  }
  o = vec4(val + up, 0.0, 0.0, 1.0);
}`,

  // Prikaz: 0 ojačano, 1 izvirnik, 2 primerjava z drsnikom, 3 drug ob drugem, 4 samo gibanje
  show: `uniform sampler2D u_src, u_y0, u_y1;
uniform vec2 u_res, u_img, u_probe, u_shift, u_ref;
uniform float u_view, u_split, u_gain, u_ring, u_lod, u_refOn;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  int view = int(u_view + 0.5);
  bool orig = view == 1 || (view == 2 && uv.x < u_split);
  if (view == 3) { orig = uv.x < 0.5; uv.x = fract(uv.x * 2.0); }
  vec3 c = textureLod(u_src, uv + u_shift / u_img, u_lod).rgb;   // stabilizirano kot obdelana slika
  float d = texture(u_y1, uv).r - texture(u_y0, uv).r;
  vec3 col = view == 4 ? vec3(0.5 + d * u_gain) : (orig ? c : c + d);
  if (view == 2 && abs(gl_FragCoord.x - u_split * u_res.x) < 1.0) col = vec3(1.0, 0.82, 0.25);
  if (u_ring > 0.5) {
    float r = length((uv - u_probe) * u_img);
    if (abs(r - 7.0) < 1.1) col = vec3(1.0, 0.82, 0.25);
    // referenčna točka (stabilizacija): moder kvadrat
    vec2 q = abs((uv - u_ref) * u_img);
    if (u_refOn > 0.5 && abs(max(q.x, q.y) - 22.0) < 1.0) col = vec3(0.18, 0.56, 1.0);   // notranje območje zaplate
  }
  o = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,

  // Zaplata K×K izvirne (nestabilizirane) svetlosti okoli u_c (px obdelave, y navzgor) za sledenje, 16 bitov
  patch: `uniform sampler2D u_src; uniform vec2 u_size, u_c; uniform float u_lod, u_k; out vec4 o;
void main() {
  vec3 c = textureLod(u_src, (u_c - 0.5 * u_k + gl_FragCoord.xy) / u_size, u_lod).rgb;
  float v = clamp(dot(c, vec3(0.299, 0.587, 0.114)), 0.0, 1.0) * 255.0;
  o = vec4(floor(v) / 255.0, fract(v), 0.0, 1.0);
}`,

  // Raven Gaussove piramide v 2 bajtih (16 bitov) za samodejno iskanje nihanj (auto.js)
  pack: `uniform sampler2D u_y; out vec4 o;
void main() {
  float v = clamp(texelFetch(u_y, ivec2(gl_FragCoord.xy), 0).r, 0.0, 1.0) * 255.0;
  o = vec4(floor(v) / 255.0, fract(v), 0.0, 1.0);
}`,

  // Povprečna svetlost 5×5 okoli merilne točke, zapisana v 2 bajta (16 bitov)
  probe: `uniform sampler2D u_y; uniform vec2 u_probe; out vec4 o;
void main() {
  ivec2 sz = textureSize(u_y, 0), c = ivec2(u_probe * vec2(sz));
  float s = 0.0;
  for (int j = -2; j <= 2; j++)
    for (int i = -2; i <= 2; i++) s += tf(u_y, c + ivec2(i, j), sz);
  float v = clamp(s / 25.0, 0.0, 1.0) * 255.0;
  o = vec4(floor(v) / 255.0, fract(v), 0.0, 1.0);
}`,
};

// ---- kompleksna aritmetika za načrtovanje filtra
const C = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1]],
  mul: (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]],
  sc: (a, k) => [a[0] * k, a[1] * k],
  div: (a, b) => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; },
  abs: a => Math.hypot(a[0], a[1]),
  sqrt: a => { const r = Math.hypot(a[0], a[1]); return [Math.sqrt((r + a[0]) / 2), Math.sign(a[1] || 1) * Math.sqrt((r - a[0]) / 2)]; },
};

/**
 * Butterworthov pasovni filter reda 1 ali 2 (-3 dB na fl in fh, ojačanje 1 na sredini pasu).
 * Vrne seznam biquad odsekov [b0, b2, a1, a2] z b1 = 0 in b2 = -b0.
 */
export function butterBandpass(fl, fh, fs, order = 2) {
  const wl = Math.tan(Math.PI * fl / fs), wh = Math.tan(Math.PI * fh / fs), bw = wh - wl, w0sq = wl * wh;
  if (order === 1) {
    // H(s) = B·s / (s² + B·s + ω0²), s = (1 - z⁻¹)/(1 + z⁻¹)
    const a0 = 1 + bw + w0sq;
    return [[bw / a0, -bw / a0, (2 * w0sq - 2) / a0, (1 - bw + w0sq) / a0]];
  }
  // pol nizkopasovnega prototipa p = -√½ + j√½ -> pola pasovnega filtra: s² - p·B·s + ω0² = 0
  const pb = C.sc([-Math.SQRT1_2, Math.SQRT1_2], bw);
  const sq = C.sqrt(C.sub(C.mul(pb, pb), [4 * w0sq, 0]));
  const om0 = 2 * Math.atan(Math.sqrt(w0sq)), zi = [Math.cos(om0), -Math.sin(om0)], zi2 = C.mul(zi, zi);
  return [C.sc(C.add(pb, sq), 0.5), C.sc(C.sub(pb, sq), 0.5)].map(s => {
    const z = C.div(C.add([1, 0], s), C.sub([1, 0], s));          // bilinearna: z = (1 + s)/(1 - s)
    const a1 = -2 * z[0], a2 = z[0] * z[0] + z[1] * z[1];
    const num = C.sub([1, 0], zi2), den = C.add(C.add([1, 0], C.sc(zi, a1)), C.sc(zi2, a2));
    const g = C.abs(den) / C.abs(num);                            // enotsko ojačanje na sredini pasu
    return [g, -g, a1, a2];
  });
}

export class Magnifier {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
    });
    // code: ključ za prevod sporočila v aplikaciji
    if (!gl) throw Object.assign(new Error('Brskalnik ne podpira WebGL2.'), { code: 'errWebGL2' });
    const f32 = !!gl.getExtension('EXT_color_buffer_float');
    const f16 = f32 || !!gl.getExtension('EXT_color_buffer_half_float');
    if (!f16) throw Object.assign(new Error('Grafična kartica/brskalnik ne podpira izrisa v float teksture.'), { code: 'errFloat' });
    const lin32 = f32 && !!gl.getExtension('OES_texture_float_linear');
    this.gl = gl;
    this.canvas = canvas;
    this.fmt = {
      state: f32 ? gl.RGBA32F : gl.RGBA16F,
      lap: f32 ? gl.R32F : gl.R16F,
      gauss: lin32 ? gl.R32F : gl.R16F,
    };
    this.precision = f32 ? '32-bit' : '16-bit';

    this.progs = {};
    for (const [k, src] of Object.entries(FS)) this.progs[k] = this._program(src);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    this.srcTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.probeTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.probeTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    this.probeFb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.probeTex, 0);
    this.px = new Uint8Array(4);
    this.patchK = 0;
    this.shift = [0, 0];      // stabilizacija: premik vsebine trenutne sličice (px obdelave, y navzgor)

    this._texs = [];
    this._fbs = [];
    this.W = 0; this.H = 0; this.N = 0; this.lod = 0;
    this.ready = false;
    this.needInit = true;
    this.modeStale = false;
    this.p = { mode: 0, alpha: 20, fl: 4, fh: 8, fs: 30, lambdaC: 20, order: 2 };
    this.coef = [[0, 0, 0, 0]];
    this.leak = 1;
    this.band = [4, 8];
    this.alphaK = [];
  }

  _program(fsSrc) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, HDR + COMMON + fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const locs = {};
    return { p, loc: n => (n in locs ? locs[n] : (locs[n] = gl.getUniformLocation(p, n))) };
  }

  _tex(w, h, fmt, linear) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h);
    const f = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this._texs.push(t);
    return t;
  }

  _fb(texs) {
    const gl = this.gl, fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    texs.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
    if (texs.length > 1) gl.drawBuffers(texs.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Framebuffer ni popoln (' + st + ')');
    this._fbs.push(fb);
    return fb;
  }

  _free() {
    const gl = this.gl;
    this._texs.forEach(t => gl.deleteTexture(t));
    this._fbs.forEach(f => gl.deleteFramebuffer(f));
    this._texs = [];
    this._fbs = [];
  }

  /** Pripravi piramido za ločljivost obdelave W×H. */
  setup(W, H) {
    this._free();
    const N = Math.max(2, Math.min(7, Math.floor(Math.log2(Math.min(W, H) / 10))));
    const L = [];
    for (let k = 0, w = W, h = H; k <= N; k++) {
      L.push({ w, h });
      w = Math.max(1, Math.ceil(w / 2));
      h = Math.max(1, Math.ceil(h / 2));
    }
    const F = this.fmt;
    const rt = (s, fmt, lin) => { const t = this._tex(s.w, s.h, fmt, lin); return { t, fb: this._fb([t]), w: s.w, h: s.h }; };
    const B = L.slice(0, N);
    this.gauss = L.map(s => rt(s, F.gauss, true));
    this.lap = [B.map(s => rt(s, F.lap, false)), B.map(s => rt(s, F.lap, false))];
    this.stA = [0, 1].map(() => B.map(s => this._tex(s.w, s.h, F.state, false)));
    this.stB = [0, 1].map(() => B.map(s => this._tex(s.w, s.h, F.state, false)));
    this.stC = [0, 1].map(() => B.map(s => this._tex(s.w, s.h, F.state, false)));
    this.filt = B.map(s => rt(s, F.state, false));
    this.tmp = B.map(s => rt(s, F.state, false));
    this.recon = B.map(s => rt(s, F.gauss, true));
    this.mrt = [0, 1].map(n => B.map((s, k) => this._fb([this.stA[n][k], this.stB[n][k], this.stC[n][k], this.filt[k].t])));
    this.W = W; this.H = H; this.N = N;
    this.li = 0; this.si = 0;
    this.needInit = true;
    this.ready = false;
    this._alphas();
  }

  /** Naslednja sličica znova inicializira časovni filter. */
  reset() { this.needInit = true; }

  setParams(p) {
    if (p.mode !== undefined && p.mode !== this.p.mode) this.modeStale = true;
    Object.assign(this.p, p);
    const fs = this.p.fs;
    const fh = Math.min(this.p.fh, fs * 0.475);
    const fl = Math.max(0.01, Math.min(this.p.fl, fh * 0.95));
    this.coef = butterBandpass(fl, fh, fs, this.p.order);
    this.leak = Math.exp(-2 * Math.PI * (fl / 20) / fs);
    this.band = [fl, fh];
    this._alphas();
  }

  _alphas() {
    const { mode, alpha, lambdaC } = this.p, N = this.N;
    const diag = Math.hypot(this.W, this.H);
    this.alphaK = [];
    for (let k = 0; k < N; k++) {
      if (mode === 0) { this.alphaK.push(alpha); continue; }
      // linearna: omejitev (1+α)·δ < λ/8 – fine ravni dobijo manjše ojačanje, najfinejša nič
      const lam = diag / 3 / 2 ** (N - k);
      const a = k === 0 ? 0 : 2 * (lam * (1 + alpha) / lambdaC - 1);
      this.alphaK.push(Math.max(0, Math.min(alpha, a)));
    }
  }

  _draw(prog, fb, w, h, tex, uni = {}) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    gl.useProgram(prog.p);
    let u = 0;
    for (const name in tex) {
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindTexture(gl.TEXTURE_2D, tex[name]);
      gl.uniform1i(prog.loc(name), u++);
    }
    for (const name in uni) {
      const l = prog.loc(name), v = uni[name];
      if (l === null) continue;
      if (typeof v === 'number') gl.uniform1f(l, v);
      else if (v.length === 2) gl.uniform2fv(l, v);
      else gl.uniform4fv(l, v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Obdela eno sličico (video, canvas ali slika). same = ista sličica kot zadnjič (brez ponovnega nalaganja).
   * stab(mag) -> [dx, dy]: po nalaganju nove sličice izmeri premik (npr. z readPatch); brez njega ni premika.
   */
  process(source, same = false, stab = null) {
    const gl = this.gl, P = this.progs, N = this.N;
    if (!same) {
      const sw = source.videoWidth || source.width, sh = source.videoHeight || source.height;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.generateMipmap(gl.TEXTURE_2D);
      this.lod = Math.max(0, Math.log2(Math.max(sw / this.W, sh / this.H)));
      this.shift = stab ? stab(this) : [0, 0];
    }

    const g = this.gauss;
    this._draw(P.lum, g[0].fb, this.W, this.H, { u_src: this.srcTex }, { u_size: [this.W, this.H], u_lod: this.lod, u_shift: this.shift });
    for (let k = 0; k < N; k++) this._draw(P.down, g[k + 1].fb, g[k + 1].w, g[k + 1].h, { u_in: g[k].t });

    const cur = this.lap[this.li], prev = this.needInit ? cur : this.lap[1 - this.li];
    for (let k = 0; k < N; k++) this._draw(P.lap, cur[k].fb, cur[k].w, cur[k].h, { u_g: g[k].t, u_gn: g[k + 1].t });

    const ns = 1 - this.si, mode = this.p.mode;
    for (let k = 0; k < N; k++) {
      const { w, h } = cur[k];
      this._draw(P.filter, this.mrt[ns][k], w, h,
        { u_cur: cur[k].t, u_prev: prev[k].t, u_sa: this.stA[this.si][k], u_sb: this.stB[this.si][k], u_sc: this.stC[this.si][k] },
        { u_c1: this.coef[0], u_c2: this.coef[1] || this.coef[0], u_order: this.coef.length,
          u_mode: mode, u_init: this.needInit ? 1 : 0, u_leak: this.leak });
      if (mode === 0) {
        this._draw(P.blur, this.tmp[k].fb, w, h, { u_in: this.filt[k].t }, { u_dir: [1, 0] });
        this._draw(P.blur, this.filt[k].fb, w, h, { u_in: this.tmp[k].t }, { u_dir: [0, 1] });
      }
    }
    this.curLap = cur;
    this.si = ns;
    this.li = 1 - this.li;
    this.needInit = false;
    this.modeStale = false;
    this.ready = true;
    this.recompose();
  }

  /** Ponovno sestavi ojačano sliko iz zadnjih filtriranih podatkov (npr. ob spremembi α med pavzo). */
  recompose() {
    if (!this.ready) return;
    const P = this.progs, N = this.N, cur = this.curLap;
    for (let k = N - 1; k >= 0; k--) {
      const up = k === N - 1 ? this.gauss[N].t : this.recon[k + 1].t;
      this._draw(P.recon, this.recon[k].fb, cur[k].w, cur[k].h,
        { u_cur: cur[k].t, u_f: this.filt[k].t, u_up: up },
        { u_alpha: this.modeStale ? 0 : this.alphaK[k], u_mode: this.p.mode });
    }
  }

  /** Izriše na platno. probe, ref = [x, y] v koordinatah teksture (y navzgor); ref = null brez oznake. */
  render({ view = 0, split = 0.5, gain = 5, probe = [0.5, 0.5], ring = true, ref = null } = {}) {
    if (!this.ready) return;
    const cw = view === 3 ? this.W * 2 : this.W, ch = this.H;
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    this._draw(this.progs.show, null, cw, ch,
      { u_src: this.srcTex, u_y0: this.gauss[0].t, u_y1: this.recon[0].t },
      { u_res: [cw, ch], u_img: [this.W, this.H], u_probe: probe, u_view: view, u_split: split,
        u_gain: gain, u_ring: ring ? 1 : 0, u_lod: this.lod,
        u_shift: this.shift, u_ref: ref || [0, 0], u_refOn: ref ? 1 : 0 });
  }

  /**
   * Zaplata K×K izvirne svetlosti (0..1) trenutne sličice s središčem (cx, cy) v px obdelave (y navzgor);
   * element [j·K + i] je piksel (cx − K/2 + i, cy − K/2 + j). Za sledenje referenčni točki.
   */
  readPatch(cx, cy, K) {
    const gl = this.gl;
    if (this.patchK !== K) {
      if (this.patchTex) { gl.deleteTexture(this.patchTex); gl.deleteFramebuffer(this.patchFb); }
      this.patchTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.patchTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, K, K);
      this.patchFb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.patchFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.patchTex, 0);
      this.patchPx = new Uint8Array(K * K * 4);
      this.patchK = K;
    }
    this._draw(this.progs.patch, this.patchFb, K, K, { u_src: this.srcTex },
      { u_size: [this.W, this.H], u_c: [cx, cy], u_lod: this.lod, u_k: K });
    gl.readPixels(0, 0, K, K, gl.RGBA, gl.UNSIGNED_BYTE, this.patchPx);
    const out = new Float32Array(K * K), px = this.patchPx;
    for (let i = 0; i < K * K; i++) out[i] = (px[i * 4] + px[i * 4 + 1] / 255) / 255;
    return out;
  }

  /** Raven piramide, katere daljša stranica ni večja od side: { k, w, h, scale } (scale = px obdelave na px ravni). */
  levelFor(side) {
    let k = 0;
    while (k < this.N && Math.max(this.gauss[k].w, this.gauss[k].h) > side) k++;
    return { k, w: this.gauss[k].w, h: this.gauss[k].h, scale: 2 ** k };
  }

  /** Svetlost (0..1) ravni k zadnje sličice, po vrsticah od spodaj navzgor. */
  readLevel(k) {
    const gl = this.gl, { t, w, h } = this.gauss[k];
    if (this.packW !== w || this.packH !== h) {
      if (this.packTex) { gl.deleteTexture(this.packTex); gl.deleteFramebuffer(this.packFb); }
      this.packTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.packTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      this.packFb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.packFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.packTex, 0);
      this.packPx = new Uint8Array(w * h * 4);
      this.packOut = new Float32Array(w * h);
      this.packW = w; this.packH = h;
    }
    this._draw(this.progs.pack, this.packFb, w, h, { u_y: t });
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.packPx);
    const out = this.packOut, px = this.packPx;
    for (let i = 0; i < out.length; i++) out[i] = (px[i * 4] + px[i * 4 + 1] / 255) / 255;
    return out;
  }

  /** Povprečna izvirna svetlost (0..1) okoli točke (x, y), y navzgor. */
  probe(x, y) {
    if (!this.ready) return NaN;
    this._draw(this.progs.probe, this.probeFb, 1, 1, { u_y: this.gauss[0].t }, { u_probe: [x, y] });
    this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, this.px);
    return (this.px[0] + this.px[1] / 255) / 255;
  }
}
