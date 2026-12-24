// Spletno aplikacijo iz nadrejene mape združi v eno samostojno HTML stran za WebView:
//   node scripts/build-web.mjs   ->   src/webapp.ts  (export const WEB_HTML)
// ES moduli (mag.js, demo.js, vib.js, acc.js, app.js …) postanejo funkcije v enem <script>, CSS in ikona sta vgrajena.
// Brez zunanjih paketov. Poženi po vsaki spremembi spletne aplikacije (pred eas update).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..', '..');
const read = f => readFileSync(join(web, f), 'utf8');

/** ES modul -> const __m_ime = (() => { ...; return { izvozi }; })(); */
function bundleModule(name, code) {
  const exported = [];
  code = code.replace(/^export\s+(async\s+function|const|let|function|class)\s+([A-Za-z_$][\w$]*)/gm, (_, kw, id) => {
    exported.push(id);
    return `${kw} ${id}`;
  });
  code = code.replace(/^import\s*\{([^}]+)\}\s*from\s*'\.\/([\w-]+)\.js';?\s*$/gm,
    (_, names, from) => `const {${names}} = __m_${from.replace(/-/g, '_')};`);
  const left = code.match(/^\s*(import|export)\b.*$/m);
  if (left) throw new Error(`${name}.js: nepodprt import/export: ${left[0]}`);
  return `const __m_${name} = (() => {\n${code}\nreturn { ${exported.join(', ')} };\n})();\n`;
}

// v vrstnem redu odvisnosti (vsak modul sme uvažati le iz modulov pred njim)
const js = ['i18n', 'demo', 'mag', 'stab', 'vib', 'sound', 'plot', 'auto', 'baro', 'logo', 'vibstore', 'vibreport', 'sndreport', 'acc', 'rpm', 'snd', 'app'].map(m => bundleModule(m, read(`${m}.js`))).join('\n');
const script = `window.__EMBED = true;\n(() => {\n'use strict';\n${js}\n})();`.replace(/<\/script/gi, '<\\/script');

// logotipa Intogrid (CSS url(img/…)) kot data URI
let css = read('style.css');
for (const f of ['img/intogrid-logo-white.png', 'img/intogrid-logo-dark.png']) {
  if (!css.includes(`url(${f})`)) throw new Error(`style.css: ni najdeno: url(${f})`);
  css = css.replace(`url(${f})`, `url(data:image/png;base64,${readFileSync(join(web, f)).toString('base64')})`);
}

let html = read('index.html');
const swap = (re, to, what) => {
  if (!re.test(html)) throw new Error(`index.html: ni najdeno: ${what}`);
  html = html.replace(re, () => to);
};
swap(/<link rel="stylesheet" href="style\.css">/, `<style>\n${css}</style>`, 'style.css');
swap(/\s*<link rel="manifest"[^>]*>/, '', 'manifest');
swap(/\s*<link rel="icon"[^>]*>/, '', 'icon');
swap(/\s*<link rel="apple-touch-icon"[^>]*>/, '', 'apple-touch-icon');
swap(/<script type="module" src="app\.js"><\/script>/, `<script>\n${script}\n</script>`, 'app.js');

const out = `// SAMODEJNO USTVARJENO z scripts/build-web.mjs iz ../*.{html,css,js} – ne urejaj ročno.\n` +
  `export const WEB_HTML: string = ${JSON.stringify(html)};\n`;
writeFileSync(join(here, '..', 'src', 'webapp.ts'), out);
console.log(`src/webapp.ts: ${(html.length / 1024).toFixed(1)} KiB`);
