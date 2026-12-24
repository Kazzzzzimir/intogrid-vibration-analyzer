# 〰️ Vibration analyzer

Vibracije strojev in objektov: ojačitev gibanja na videu (kamera), meritve s pospeškometrom telefona, merilnik obratov
in zvok (hrup, terce, tonske komponente) z mikrofonom.
Prej »Ojačitev gibanja«. Repozitorij in spletni naslov sta preimenovana v `intogrid-vibration-analyzer` (prej `vibration-analyzer`); lokalna mapa, Expo slug
in ključi shranjevanja (`ojacitev-gibanja`) so ostali enaki – zato se shranjene meritve in nastavitve ohranijo.

PWA, ki v videu ali živi sliki kamere naredi vidna majhna nihanja (pod 1 piksel) –
npr. nosilcev, cevi, motorjev, transformatorjev. Vsa obdelava teče v brskalniku na GPU (WebGL2).

**Odpri:** https://kazzzzzimir.github.io/intogrid-vibration-analyzer/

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

- viri: kamera (zadnja; vklopi se sama ob odprtju), video datoteka; za razvoj sintetični demo iz konzole
  (`gibanje.startDemo()` – nosilec 6 Hz, motor 14 Hz, svetilka 1,2 Hz)
- pogledi: primerjava z drsnikom, samo ojačano, drug ob drugem, samo gibanje, izvirnik
- merilna točka (klik na sliko): časovni potek svetlosti in spekter (FFT); vlečenje po spektru izbere pas
- kartica »Parametri« tik pod sliko: drsniki ojačanje α, frekvenca (geometrijska sredina pasu, log 0,1 Hz – 0,95 · fs/2),
  širina pasu (razmerje fh/fl 1,15–8, log), λc (le Euler) in kontrast (le »samo gibanje«); usklajeni z Nastavitvami.
  Med vlečenjem se pas uporabi brez ponastavitve filtra, ob spustu kot vpis pasu (zaokroži, shrani, ponastavi).
- **Samodejno nastavi** (`auto.js`): 5 s (največ 300 sličic) shranjuje raven piramide z daljšo stranico ≤ 160 px, v oknih 8 × 8
  (korak 4) izračuna premik (Lucas–Kanade z neznankami za osvetlitev, zato utripanje luči ne moti), sličice poravna po
  skupnem premiku kadra in v spektrih poišče ozke vrhove. Izbere nihanje z največjo vsoto amplitud² in nastavi: fazno
  metodo, pas (±15 %, šibko nihanje ±10 %, vsaj 1,2 / T), α za premik 3 px pri 640 px (nad ~4,5 px se pojavijo popačenja),
  kontrast in merilno točko; druga nihanja so gumbi. Če se v pasu trese telefon, doda referenčno točko na mirujoči del;
  če niha cel kader, na to opozori. Preizkus s sintetičnimi posnetki (šum 2,5 sivine): frekvenca ±0,01 Hz, premik
  +0–20 %, zaznava od ~0,03 px (0,015 px ne več), brez zadetkov v čistem šumu. Na telefonu še ni preizkušeno.
- doseg: najvišja frekvenca pasu je 0,475 · fps (60 sl/s → 28,5 Hz, 30 → 14 Hz, 120 → 57 Hz, 240 → 114 Hz); hitrejša
  nihanja se preslikajo na napačno, nižjo frekvenco
- frekvenca zajema za počasne posnetke (slow-mo 120/240 fps) – frekvence so v realnih Hz
- snemanje prikaza v MP4/WebM
- **stabilizacija z referenčno točko** (`stab.js`): točki na nepremičnem delu slike sledi Lucas–Kanade
  (zaplata 64 px, normalizacija svetlosti, grobo iskanje ob izgubi; napaka na demu ~0,015 px), sličica se premakne
  nazaj s kubično (Catmull–Rom) interpolacijo; prikaže tresenje v px in opozori na premalo teksture
- **opozorilo, da se telefon trese**: žiroskop (v aplikaciji expo-sensors, v brskalniku devicemotion) → kotni nemir
  zadnje sekunde → premik slike v px (≈ kot · 0,75 · širina); nad 0,25 px opozorilo, nad 3 px močno opozorilo
- glava kot v ostalih Intogrid aplikacijah: info okno z navodili, svetla/temna tema, slovenščina/angleščina
- videz kot Analiza magnetnega polja: gumbi brez ikon, glavni rumen s črnim besedilom, ostali obrobljeni; v vmesniku ni gumbov za demo

## Pospeškometer (vibracije)

Preklop **Kamera / Pospeškometer / Obrati** pod naslovom. Meritev vibracij s pospeškometrom telefona:

- vir: v Expo aplikaciji `expo-sensors` (iPhone ~100 Hz, Android do 200 Hz), v brskalniku DeviceMotion (~60 Hz); za razvoj demo iz konzole (`gibanje.acc.startDemo()`, črpalka 24,6 Hz)
- namen **Stroj** – ISO 10816-1/20816-1 razredi I–IV in ISO 20816-3 skupini 1/2: hitrost v RMS, cone A–D, večkratniki vrtljajev 0,5×–3× (1× samodejno ali vnesen)
- namen **Objekt** – DIN 4150-3 vrste 1–3: največja hitrost komponente pri prevladujoči frekvenci proti meji
  (temelj; najvišje nadstropje kratkotrajno/trajno). Meja je med točkami 1/10/50/100 Hz interpolirana linearno v log f.
- namen **Splošno** – pospešek, hitrost, pomik, spekter, vrhovi
- analiza (`vib.js`): odstranitev trenda, Hannovi robovi, FFT z Butterworthovim pasom 4. reda, integracija v frekvenčnem
  prostoru (v v mm/s, d v µm), Welchev spekter, opozorila (pas, vzorčenje, vrzeli, premik, šum senzorja)
- meritve se shranijo (IndexedDB); iz označenih: **PDF poročilo** (v aplikaciji expo-print, v brskalniku tisk) in **CSV**

Telefon ni umerjen merilnik – rezultati so orientacijski, pas je omejen s hitrostjo vzorčenja.

## Obrati (vrtljaji)

Tri metode (`rpm.js`):

- **Oznaka** (tahometer s kamero): svetla/odsevna oznaka na vrtečem se delu; svetlost okna 2 × 2 celici
  (samodejno najdeno ali tapnjeno) → Fourierova vsota prvih treh harmonikov na dejanskih časih sličic
  (`captureTime` / `mediaTime`), zlati rez, izločitev utripanja luči (primerjava z vso sliko). Brez podatka meri do
  0,48 · fps · 60 / oznak min⁻¹ (60 sl/s, 1 oznaka → ~1700 min⁻¹); nad tem uporabnik vnese pričakovane vrtljaje,
  iskanje v pasu ±20 % (ožjem od fps/2), od potujenih vrhov se izbere najbližji. Natančnost po nekaj s ~0,1 %.
- **Stroboskop**: prikažejo se le sličice v isti fazi izbrane frekvence (okno ≈ 1,5/fps obrata, ~3 osvežitve/s);
  koraki ÷2, ±1 %, ±0,1 %, ×2, faza, »živa slika«, prevzem iz oznake. Na Androidu gumba lučka in kratka osvetlitev
  (če ju kamera podpira). Bliskavice telefona ni (predolgi, nenatančni bliski; na iOS v brskalniku ni nadzora).
- **Žiroskop**: telefon leži na vrtečem se delu; srednji vektor kotne hitrosti zadnjih 2 s → vrtljaji, smer
  (gledano na zaslon); krivulja zadnjih 2, 10 ali 60 s (stikalo, velja tudi za »Osi«; ob zagonu vedno 10 s) iz vseh vzorcev (|ω|, zglajeno τ 0,15 s – sledi takoj, številka ostane 2-s povprečje); meja senzorja ~2000 °/s ≈ 330 min⁻¹. Nagib osi (kot do pravokotnice na
  zaslon) in opletanje (RMS vrtenja pravokotno na os, °/s); pogled »Osi« nariše vse vzorce izbranega okna (x, y, z s predznakom in skupna |ω|); sledi se vklopijo/izklopijo
  s tapom na legendo. Živi grafi (žiroskop, pospeškometer, oznaka) se rišejo ~30-krat/s na uri zaslona: `clockSync`
  (plot.js) prestavi čase vzorcev za najmanjšo zakasnitev paketov, desni rob je 0,1 s za zdaj – zato graf teče
  gladko, čeprav vzorci iz aplikacije pridejo v paketih (50 ms, ~100 Hz). Pri pospeškometru tap na X/Y/Z v
  legendi skrije os na vseh grafih (živo, potek, spekter, DIN). Živi graf pospeškometra ima okno 2 / 10 / 60 s
  (stikalo, ob zagonu vedno 10 s; pri več vzorcih kot pikslov ovojnica min–maks, medpomnilnik 65 536 vzorcev).
- za razvoj demo iz konzole (`gibanje.rpm.startDemo()`): gred z odsevno oznako 1476 min⁻¹ pri 60 sl/s; gramofon 33⅓ min⁻¹ (žiroskop)
- **Prenesi v meritev vibracij** prenese vrtljaje v pospeškometer (namen Stroj, 1×)

## Zvok (mikrofon)

Modula `sound.js` (obdelava) in `snd.js` (vmesnik), poročilo `sndreport.js`:

- zajem: `getUserMedia` brez obdelave za govor (`echoCancellation`, `noiseSuppression`, `autoGainControl` = false;
  kar brskalnik ne izklopi, se izpiše), AudioWorklet (rezerva ScriptProcessor), bloki po 2048 vzorcev
- nivoji: okno 4096 (Hann, 50 % prekrivanje, korak 43 ms), uteževanje A in C po IEC 61672 v frekvenčnem prostoru,
  časovno uteževanje F (125 ms); LAeq, LAFmax/min, LAF10/90, LCeq, LZeq, LZpeak, LCeq − LAeq (nad 20 dB: izrazit
  nizkofrekvenčni hrup). Preizkus s sinusi: 1 kHz in 8 kHz točno, 100 Hz +0,05 dB, 31,5 Hz +1,5 dB.
- spekter: Welch, Hann, 32 768 točk (1,46 Hz pri 48 kHz), korak 1/8 okna (živi spekter ~12-krat/s); infrazvok: Butterworth 8. reda (150 Hz), decimacija na
  ~1 kHz, 4096 točk (0,24 Hz). Terce 2 Hz–20 kHz (pod 18 Hz iz decimiranega dela).
- slap (spektrogram): vrstica za vsak Welchov odsek (~12/s, okno ~0,7 s), 240 log stolpcev 2 Hz–fmax (največji razdelek
  v stolpcu), pod 20 Hz iz zadnjega decimiranega odseka; živo zadnjih 10 s pod spektrom, v meritvi shranjen kot bajti
  (0,6 dB) in prikazan kot pogled »Slap« (Z/A) ter slika v PDF. Barve: ena modra lestvica od ozadja (`wfLut`, plot.js).
- tonske komponente: lokalni vrh vsaj 10 dB nad mediano okolice (±8 %) in največ 60 dB pod LZeq; oznaka n × 50 Hz
  (do 600 Hz, brnenje transformatorjev) in »tudi v vibracijah« (vrh prikazane meritve s pospeškometrom, ±1,5 %)
- kalibracija: prištevek dB = dBFS + cal (privzeto 105, neumerjeno); »Umeri« ga nastavi iz LAeq zadnjih 5 s in
  vrednosti s pravega merilnika
- shrani se le rezultat (nivoji po korakih, povprečna spektra), ne zvok; meritve so v isti IndexedDB kot vibracije
  (`meta.kind = 'snd'`)
- v aplikaciji (Expo) se zavihek pokaže, ko ovoj nastavi `window.__MIC = true` (App.tsx; Expo Go ima mikrofon vgrajen)
- zračni tlak (`baro.js`, le v aplikaciji): App.tsx bere expo-sensors Barometer (iOS CMAltimeter ~1 vrednost/s,
  dovoljenje »Gibanje in telovadba«; Android interval 100 ms) in pošilja `window.__baro({ s: [t, hPa, …] })` na 200 ms.
  Kartica »Zračni tlak«: tlak (hPa), razpon v oknu (Pa), graf odmika od povprečja na uri zaslona, okno 10 s / 60 s / 10 min
  (ob zagonu 60 s). Ob meritvi se vrednosti shranijo k meritvi (`data.baro`), v rezultatu, PDF in CSV.
  Višina od ničle (m) iz barometrske enačbe pri 15 °C (`H_SCALE` = 8434 m, 1 m ≈ 12 Pa), povprečje zadnjih ~3 s;
  ničla se nastavi samodejno po ~3 s podatkov ali z gumbom »Nastavi ničlo« in ostane do konca seje. Stikalo Pa / m:
  graf v m kaže višino glede na ničlo. Ničla se shrani k meritvi (`data.baro.ref`), višina je v rezultatu, PDF in CSV.
- za preizkus v brskalniku: `window.ReactNativeWebView = { postMessage() {} }` pred odprtjem Zvoka, nato
  `window.__baro({ s: [t, hPa, …] })`
- za razvoj demo iz konzole: `gibanje.snd.startDemo()`, `gibanje.snd.feedDemo(s)` (transformator 100/200/300 Hz,
  ventilator 147,6 Hz, gred 24,6 Hz, infrazvok 12 Hz, pisk 1800 Hz)

## Datoteke

| datoteka   | vsebina                                                        |
|------------|----------------------------------------------------------------|
| `mag.js`   | WebGL2 jedro: piramida, IIR filter, fazna/linearna ojačitev    |
| `app.js`   | viri, zanka, kontrole, merilna točka + FFT, snemanje           |
| `auto.js`  | samodejne nastavitve: iskanje nihanj v sliki, pas, α, točka        |
| `demo.js`  | sintetični testni posnetek                                     |
| `i18n.js`  | besedila SL/EN, prevod strani                                  |
| `stab.js`  | sledenje referenčni točki (stabilizacija), tresenje iz žiroskopa |
| `acc.js`   | pospeškometer: viri, meritev, rezultat, grafi, shranjene meritve |
| `rpm.js`   | obrati: tahometer z oznako, stroboskop, žiroskop, demo          |
| `sound.js` | zvok: nivoji A/C/Z, terce, spekter, tonske komponente            |
| `snd.js`   | zvok: mikrofon, sprotni prikaz, meritev, kalibracija, shranjene  |
| `sndreport.js` | PDF poročilo in CSV za zvok                                |
| `baro.js`  | zračni tlak in višina od ničle iz barometra (le v aplikaciji)   |
| `vib.js`   | analiza vibracij, ISO 20816, DIN 4150-3                        |
| `vibreport.js` | PDF poročilo (HTML + SVG) in CSV; skupna predloga poročila |
| `vibstore.js`  | shranjevanje meritev (IndexedDB)                           |
| `plot.js`  | skupni pripomočki za grafe in izpis številk                    |
| `logo.js`  | logotip Intogrid (SVG) za poročilo                             |

Lokalni razvoj: `node serve.js 8091` → http://localhost:8091
(kamera deluje le na `localhost` ali prek https).
