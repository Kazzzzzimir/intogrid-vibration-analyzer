// Sintetičen testni posnetek: industrijska konstrukcija z nihanji, manjšimi od 1 piksla.
//   • konzolni nosilec:  6 Hz, konica ±0,35 px (navpično, upogibna oblika)
//   • motor:            14 Hz, ±0,30 px (vodoravno)
//   • viseča svetilka:  1,2 Hz, ±0,6 px (počasno nihanje – izven privzetega pasu)
// Dodan je šum senzorja (~2,5 sivine), da je prikaz podoben pravi kameri.
// Po želji (shake) se trese tudi kamera: cela slika se premika ~1–2 px (5,4 Hz in 11 Hz ter počasen zdrs),
// kar brez stabilizacije prekrije prava nihanja – za preizkus referenčne točke.

const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

export const DEMO_INFO = [
  { name: 'nosilec', f: 6, amp: 0.35 },
  { name: 'motor', f: 14, amp: 0.3 },
  { name: 'svetilka', f: 1.2, amp: 0.6 },
];

/** Merilna točka na zgornjem robu nosilca blizu konice (x, y od zgoraj levo, 0..1). */
export const DEMO_PROBE = [400 / 640, 121 / 360];

/** tresenje kamere v demu: premik cele slike [dx, dy] v px (y navzdol) ob času t */
export function demoShake(t) {
  const TAU = 2 * Math.PI;
  return [1.1 * Math.sin(TAU * 5.4 * t) + 0.5 * Math.sin(TAU * 11 * t + 0.4) + 1.5 * Math.sin(0.6 * t),
    0.8 * Math.sin(TAU * 6.3 * t + 1.1) + 0.4 * Math.sin(TAU * 9.2 * t) - 1.2 * Math.sin(0.45 * t + 0.5)];
}

export class Demo {
  constructor(w = 640, h = 360, fs = 60) {
    Object.assign(this, { w, h, fs });
    this.shake = false;
    this.canvas = mk(w, h);
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.bg = this._background();
    this.noise = this._noise(w + 97, h + 61);
  }

  _background() {
    const { w, h } = this, c = mk(w, h), g = c.getContext('2d');
    let gr = g.createLinearGradient(0, 0, 0, 300);
    gr.addColorStop(0, '#3d4556');
    gr.addColorStop(1, '#272d39');
    g.fillStyle = gr;
    g.fillRect(0, 0, w, h);

    // betonski paneli z vijaki
    g.strokeStyle = 'rgba(0,0,0,0.4)';
    g.lineWidth = 2;
    for (let x = 0; x <= w; x += 160) { g.beginPath(); g.moveTo(x + 1, 0); g.lineTo(x + 1, 300); g.stroke(); }
    g.beginPath(); g.moveTo(0, 165); g.lineTo(w, 165); g.stroke();
    g.fillStyle = 'rgba(210,220,240,0.28)';
    for (let x = 0; x < w; x += 160)
      for (const y of [55, 150, 180, 285])
        for (const dx of [16, 144]) { g.beginPath(); g.arc(x + dx, y, 3, 0, 7); g.fill(); }

    // cev v ozadju
    gr = g.createLinearGradient(0, 22, 0, 38);
    gr.addColorStop(0, '#6b7280'); gr.addColorStop(0.45, '#b8c0cc'); gr.addColorStop(1, '#4b5260');
    g.fillStyle = gr;
    g.fillRect(0, 22, w, 16);
    g.fillStyle = '#5a616e';
    for (let x = 60; x < w; x += 200) g.fillRect(x, 18, 10, 24);

    // tla
    g.fillStyle = '#1b1f27';
    g.fillRect(0, 300, w, h - 300);
    g.strokeStyle = 'rgba(255,255,255,0.07)';
    g.lineWidth = 1;
    for (let x = -400; x < w + 400; x += 80) { g.beginPath(); g.moveTo(w / 2 + (x - w / 2) * 0.35, 300); g.lineTo(x, h); g.stroke(); }

    // jekleni steber
    gr = g.createLinearGradient(88, 0, 122, 0);
    gr.addColorStop(0, '#4a505b'); gr.addColorStop(0.4, '#aab2bf'); gr.addColorStop(1, '#454b56');
    g.fillStyle = gr;
    g.fillRect(88, 70, 34, 230);
    g.fillStyle = '#6b7280';
    g.fillRect(76, 292, 58, 10);
    g.fillRect(84, 64, 42, 8);

    // podstavek motorja
    g.fillStyle = '#3f4652';
    g.fillRect(462, 272, 156, 28);
    g.fillStyle = '#e0b62f';
    for (let x = 466; x < 612; x += 18) g.fillRect(x, 292, 9, 6);

    return c;
  }

  _noise(w, h) {
    const c = mk(w, h), g = c.getContext('2d'), img = g.createImageData(w, h), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.random() * 255;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    return c;
  }

  /** Nariše sličico za čas t [s]. */
  render(t) {
    const c = this.ctx, TAU = 2 * Math.PI;
    const d1 = 0.35 * Math.sin(TAU * 6 * t);
    const d2 = 0.30 * Math.sin(TAU * 14 * t);
    const d3 = 0.60 * Math.sin(TAU * 1.2 * t);
    c.save();
    if (this.shake) {
      const [sx, sy] = demoShake(t);
      c.fillStyle = '#272d39';
      c.fillRect(0, 0, this.w, this.h);
      c.translate(sx, sy);
    }
    c.drawImage(this.bg, 0, 0);

    // konzolni nosilec (oblika upogiba s²(3-s)/2)
    const x0 = 122, L = 300, yc = 130, ht = 9, n = 30;
    const shape = s => s * s * (3 - s) / 2;
    const gr = c.createLinearGradient(0, yc - ht, 0, yc + ht);
    gr.addColorStop(0, '#d5dbe4'); gr.addColorStop(0.35, '#9aa3b1'); gr.addColorStop(1, '#4c5360');
    c.fillStyle = gr;
    c.beginPath();
    for (let i = 0; i <= n; i++) c.lineTo(x0 + L * i / n, yc - ht + d1 * shape(i / n));
    for (let i = n; i >= 0; i--) c.lineTo(x0 + L * i / n, yc + ht + d1 * shape(i / n));
    c.closePath();
    c.fill();
    c.fillStyle = '#c3c9d3';
    c.fillRect(x0 + L - 4, yc - 15 + d1, 10, 30);
    c.fillStyle = '#2f343d';
    for (const y of [-8, 8]) { c.beginPath(); c.arc(x0 + 8, yc + y, 2.5, 0, 7); c.fill(); }

    // motor (vodoravno tresenje)
    c.save();
    c.translate(d2, 0);
    let g2 = c.createLinearGradient(0, 196, 0, 272);
    g2.addColorStop(0, '#5d8fc9'); g2.addColorStop(0.5, '#2f5f98'); g2.addColorStop(1, '#1d3c63');
    c.fillStyle = g2;
    c.fillRect(478, 196, 124, 76);
    c.fillStyle = 'rgba(10,20,35,0.55)';
    for (let x = 488; x < 596; x += 7) c.fillRect(x, 202, 2, 64);
    c.fillStyle = '#2a4d78';
    c.fillRect(522, 178, 40, 19);
    c.fillStyle = '#9aa3b1';
    c.fillRect(462, 228, 17, 12);
    c.fillStyle = '#e8edf4';
    c.fillRect(530, 183, 24, 9);
    c.restore();

    // viseča svetilka (nihalo)
    c.strokeStyle = '#111';
    c.lineWidth = 2;
    c.beginPath(); c.moveTo(540, 38); c.lineTo(540 + d3, 118); c.stroke();
    c.save();
    c.translate(540 + d3, 118);
    c.fillStyle = '#d9a43a';
    c.beginPath(); c.moveTo(-6, 0); c.lineTo(6, 0); c.lineTo(20, 18); c.lineTo(-20, 18); c.closePath(); c.fill();
    c.fillStyle = '#fff6d0';
    c.beginPath(); c.arc(0, 19, 6, 0, Math.PI); c.fill();
    c.restore();
    c.restore();                                           // konec tresenja kamere

    // šum senzorja (naključni zamik -> časovno nekoreliran)
    c.globalAlpha = 0.035;
    c.drawImage(this.noise, -Math.floor(Math.random() * 97), -Math.floor(Math.random() * 61));
    c.globalAlpha = 1;

    // napis (nastavi ga aplikacija, ker je odvisen od jezika); miruje, zato se ne ojača
    if (this.label) {
      c.fillStyle = 'rgba(255,255,255,0.55)';
      c.font = '13px system-ui, -apple-system, Segoe UI, sans-serif';
      const [sx, sy] = this.shake ? demoShake(t) : [0, 0];   // s kadrom, sicer bi se zdelo, da telefon miruje
      c.fillText(this.label, 12 + sx, this.h - 14 + sy);
    }
  }
}
