# Vibration analyzer – Expo aplikacija (navodila)

Ista aplikacija kot spletna različica (https://kazzzzzimir.github.io/intogrid-vibration-analyzer/), zavita v Expo:
stran teče v vgrajenem WebView (kot kamera pri Streli), obdelava na grafični kartici telefona (WebGL2).

## Zagon na iPhonu brez računalnika (EAS Update)

Aplikacija je objavljena na Expo strežniku (projekt `@kazzzzzimir/ojacitev-gibanja`, kanal `production`).

- V **Expo Go** jo odpreš s povezavo (ostane enaka tudi ob novih različicah):
  `exp://u.expo.dev/42ea5c2b-a32f-4e40-a5a7-582400096e28?channel-name=production&runtime-version=exposdk%3A58.0.0`
  ali s QR kodo na nadzorni plošči Expo (Projects → ojacitev-gibanja → Updates → zadnja posodobitev → Preview).
- Prvi zagon potrebuje internet. Nato je aplikacija shranjena v Expo Go (»Recently opened«) in
  **deluje brez interneta**: celotna stran je vgrajena v aplikacijo.
- Aplikacija se odpre na **kameri** (zadnji); ob prvem zagonu iPhone vpraša za dovoljenje. Video ali demo izbereš z gumboma zgoraj.

## Nova različica

Spletna aplikacija (`../index.html`, `../app.js`, `../mag.js`, `../demo.js`, `../i18n.js`, `../style.css`, `../img/`) je edini vir.
Po spremembi jo združi v en HTML in objavi:

```powershell
cd C:\dev\ojacitev-gibanja\expo
node scripts/build-web.mjs
$env:EAS_NO_VCS='1'; npx eas-cli@latest update --branch production --environment production --message "opis" --platform all
```

## Zagon za razvoj

```powershell
cd C:\dev\ojacitev-gibanja\expo
npx expo start
```

QR kodo skeniraj s kamero iPhona (odpre se v Expo Go). Če se ne poveže: `npx expo start --tunnel`.
Spletni predogled: `npx expo start --web` (ista stran v iframe).

## Razlike od spletne različice

- **Posnetek (⏺ Snemaj)**: ob ustavitvi se odpre meni za deljenje – »Shrani video« ga shrani v Fotografije,
  lahko pa ga pošlješ naprej. (Na spletu se posnetek prenese kot datoteka.)
- **Odpri video**: izbirnik odpre galerijo/datoteke. Počasne posnetke (slow-mo 120/240 sl/s) posnemi
  v aplikaciji Kamera in jih odpri tu; v nastavitvah nastavi pravo frekvenco zajema.
- Zaslon med uporabo ostane prižgan.
- **🔄 Obrati → Žiroskop**: podatke pošilja `expo-sensors` (`Gyroscope`, ~100 Hz, paketi na 50 ms) prek `window.__gyro` – dovoljenje ni potrebno.
- **Zvok** (mikrofon): Expo Go ima dovoljenje za mikrofon vgrajeno – ob prvi uporabi iPhone vpraša »Expo Go« za dostop.
  WebView ga dobi prek `mediaCapturePermissionGrantType="grant"` (kot kamero), ovoj pa strani sporoči
  `window.__MIC = true` (`injectedJavaScriptBeforeContentLoaded`), sicer stran zavihek skrije. Če dostop zavrneš:
  Nastavitve → Expo Go → Mikrofon. Za morebitno lastno izdajo (`eas build`) sta v `app.json` že
  `NSMicrophoneUsageDescription` in `android.permission.RECORD_AUDIO` (Android vpraša ob prvi uporabi).

## Datoteke

| datoteka                  | vsebina                                                              |
|---------------------------|----------------------------------------------------------------------|
| `App.tsx`                 | WebView s stranjo, sprejem posnetka po kosih → datoteka → deljenje    |
| `src/webapp.ts`           | samodejno ustvarjena stran (ne urejaj ročno)                          |
| `scripts/build-web.mjs`   | združi `../*.html/css/js` v `src/webapp.ts`                           |
| `scripts/make-icons.mjs`  | ikone v `assets/`                                                     |
