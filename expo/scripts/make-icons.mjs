// Ustvari PNG ikone (dva vala: majhno gibanje sivo, ojačano rumeno) brez zunanjih paketov:
//   node scripts/make-icons.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const BG = [0x0b, 0x0d, 0x10];   // ozadje Intogrid aplikacij
const YELLOW = [0xff, 0xd2, 0x3f];
const GRAY = [0x4a, 0x56, 0x80];
const WHITE = [255, 255, 255];

// valova v enotah 512 (kot icon.svg): y = 256 - A·sin(2π(x-64)/256), x ∈ [64, 448]
const WAVES = [
  { amp: 14, half: 9, color: GRAY, mono: false },
  { amp: 120, half: 15, color: YELLOW, mono: true },
];

/** razdalja do vala x ∈ [64, 448] z okroglima koncema (kot stroke-linecap: round) */
function dist(x, y, amp) {
  const w = 2 * Math.PI / 256;
  const f = t => 256 - amp * Math.sin(w * (t - 64));
  const xc = Math.min(448, Math.max(64, x));
  const slope = -amp * w * Math.cos(w * (xc - 64));
  const approx = Math.abs(y - f(xc)) / Math.sqrt(1 + slope * slope);
  if (approx > 40 && x >= 64 && x <= 448) return approx;   // daleč od vala: približek zadošča
  let d = Infinity;                                         // blizu: natančno po točkah krivulje
  for (let t = Math.max(64, x - 40); t <= Math.min(448, x + 40); t += 0.5) d = Math.min(d, Math.hypot(x - t, y - f(t)));
  return d;
}

function render(size, { bg, mono = false, scale = 1 }) {
  const px = Buffer.alloc(size * size * 4);
  const k = 512 / size, ss = 3;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let col = bg ? [...bg] : [0, 0, 0], alpha = bg ? 1 : 0;
    for (const wv of WAVES) {
      if (mono && !wv.mono) continue;
      let cov = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        // koordinata v enotah 512, pomanjšano okoli središča
        const u = 256 + ((x + (sx + 0.5) / ss) * k - 256) / scale;
        const v = 256 + ((y + (sy + 0.5) / ss) * k - 256) / scale;
        if (dist(u, v, wv.amp) <= wv.half) cov++;
      }
      const a = cov / (ss * ss);
      if (!a) continue;
      const c = mono ? WHITE : wv.color;
      col = col.map((v, i) => c[i] * a + v * (1 - a));
      alpha = a + alpha * (1 - a);
    }
    const o = (y * size + x) * 4;
    for (let c = 0; c < 3; c++) px[o + c] = Math.round(alpha ? (bg ? col[c] : col[c] / alpha) : 0);
    px[o + 3] = Math.round(alpha * 255);
  }
  return png(size, px);
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = buf => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, px) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8 bit RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = new URL('../assets/', import.meta.url);
const files = {
  'icon.png': render(1024, { bg: BG }),
  'android-icon-foreground.png': render(1024, { scale: 0.6 }),
  'android-icon-background.png': render(1024, { bg: BG, scale: 100 }),
  'android-icon-monochrome.png': render(1024, { mono: true, scale: 0.6 }),
  'favicon.png': render(48, { bg: BG }),
};
for (const [name, buf] of Object.entries(files)) writeFileSync(new URL(name, out), buf);
console.log('Ikone:', Object.keys(files).join(', '));
