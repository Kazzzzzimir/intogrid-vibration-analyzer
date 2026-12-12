# 〰️ Ojačitev gibanja (video motion amplification)

PWA, ki v videu ali živi sliki kamere naredi vidna majhna nihanja (pod 1 piksel) –
npr. nosilcev, cevi, motorjev, transformatorjev. Vsa obdelava teče v brskalniku na GPU (WebGL2).

**Odpri:** https://kazzzzzimir.github.io/ojacitev-gibanja/

Nova različica: commit in `git push` na vejo `main` – GitHub Pages jo objavi v ~1 minuti.

## Metode

- **Fazna (Riesz)** – Wadhwa et al., *Riesz Pyramids for Fast Phase-Based Video Magnification* (ICCP 2014).
  Laplaceova piramida + Rieszova transformacija → lokalna faza; časovno filtrirana razlika faze se pomnoži z α
  in uporabi kot premik faze. Ojača premike, ne pa šuma svetlosti. Priporočeno.
- **Linearna (Euler)** – Wu et al., *Eulerian Video Magnification* (SIGGRAPH 2012). Filtrirani koeficienti
  piramide × α se prištejejo sliki; λc omeji ojačanje finih ravni.

Časovni filter je Butterworthov pasovni filter 1. ali 2. reda (privzeto 2.; IIR) po slikovnih točkah – deluje sproti, brez medpomnjenja sličic.

## Expo različica (Expo Go)

Mapa [`expo/`](expo/) vsebuje Expo aplikacijo, ki to isto stran poganja v WebView – za Expo Go in EAS Update
kot ostale aplikacije. Navodila: [`expo/NAVODILA.md`](expo/NAVODILA.md).

## Funkcije

- viri: video datoteka, kamera (zadnja), sintetični demo (nosilec 6 Hz, motor 14 Hz, svetilka 1,2 Hz)
- pogledi: primerjava z drsnikom, samo ojačano, drug ob drugem, samo gibanje, izvirnik
- merilna točka (klik na sliko): časovni potek svetlosti in spekter (FFT); vlečenje po spektru izbere pas
- frekvenca zajema za počasne posnetke (slow-mo 120/240 fps) – frekvence so v realnih Hz
- snemanje prikaza v MP4/WebM

## Datoteke

| datoteka   | vsebina                                                        |
|------------|----------------------------------------------------------------|
| `mag.js`   | WebGL2 jedro: piramida, IIR filter, fazna/linearna ojačitev    |
| `app.js`   | viri, zanka, kontrole, merilna točka + FFT, snemanje           |
| `demo.js`  | sintetični testni posnetek                                     |

Lokalni razvoj: `node serve.js 8091` → http://localhost:8091
(kamera deluje le na `localhost` ali prek https).
