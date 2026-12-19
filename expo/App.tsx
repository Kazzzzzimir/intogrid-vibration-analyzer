/*
 * Vibration analyzer (ojačitev gibanja in vibracije) – Expo ovoj okoli spletne aplikacije (../index.html, mag.js, app.js, acc.js …).
 * Spletna aplikacija je z scripts/build-web.mjs združena v en HTML (src/webapp.ts) in teče v WebView:
 * kamera prek getUserMedia (kot pri Streli), obdelava na GPU (WebGL2). Deluje brez povezave.
 * Posnetke (⏺) stran pošlje po kosih base64; aplikacija jih zapiše v datoteko in odpre meni za deljenje.
 * Pospeškometer (vibracije) bere aplikacija z expo-sensors (hitreje kot DeviceMotion v WebView) in vzorce
 * vsakih 100 ms pošlje strani; PDF poročilo (HTML s strani) natisne expo-print, CSV zapiše in deli.
 * Med živo sliko kamere aplikacija bere še žiroskop – stran iz njega opozori, da se telefon trese.
 * V orodju Zvok bere barometer (zračni tlak, iPhone ~1 vrednost/s); iOS ga daje po dovoljenju »Gibanje in telovadba«.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Appearance, PermissionsAndroid, Platform, StyleSheet } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useKeepAwake } from 'expo-keep-awake';
import { WebView } from 'react-native-webview';
import { File, Paths } from 'expo-file-system';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { Accelerometer, Barometer, Gyroscope } from 'expo-sensors';
import { WEB_HTML } from './src/webapp';

type Theme = 'dark' | 'light';
type Lang = 'sl' | 'en';
/** ozadje kot --bg na strani (Intogrid barve) */
const BG: Record<Theme, string> = { dark: '#0b0d10', light: '#f2f3f5' };

const TXT = {
  sl: {
    saved: 'Posnetek shranjen', share: 'Shrani ali deli posnetek', failed: 'Posnetka ni bilo mogoče shraniti',
    pdfShare: 'Shrani ali deli poročilo', pdfFailed: 'Poročila ni bilo mogoče pripraviti',
    fileShare: 'Shrani ali deli datoteko', fileFailed: 'Datoteke ni bilo mogoče shraniti',
  },
  en: {
    saved: 'Recording saved', share: 'Save or share the recording', failed: 'The recording could not be saved',
    pdfShare: 'Save or share the report', pdfFailed: 'The report could not be prepared',
    fileShare: 'Save or share the file', fileFailed: 'The file could not be saved',
  },
};

type PageMsg =
  | { type: 'prefs'; theme: Theme; lang: Lang }
  | { type: 'rec-begin'; name: string; mime: string; size: number }
  | { type: 'rec-chunk'; data: string }
  | { type: 'rec-end' }
  | { type: 'acc'; on: boolean }
  | { type: 'gyro'; on: boolean }
  | { type: 'baro'; on: boolean }
  | { type: 'report'; html: string; name: string }
  | { type: 'file'; name: string; mime: string; text: string };

type Rec = { file: File; mime: string; queue: Promise<void> };

/** varno ime datoteke v predpomnilniku */
const safeName = (n: string) => n.replace(/[^\w.-]/g, '_');

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  useKeepAwake();
  const web = useRef<WebView<object>>(null);   // <object>: privzeti tip WebView<undefined> ima props »never«
  const rec = useRef<Rec | null>(null);
  const acc = useRef<{ remove: () => void } | null>(null);
  const gyro = useRef<{ remove: () => void } | null>(null);
  const baro = useRef<{ remove: () => void } | null>(null);
  // tema in jezik pride od strani (gumba ☀/☾ in SL/EN v glavi); do prvega sporočila velja sistemska tema
  const [theme, setTheme] = useState<Theme>(Appearance.getColorScheme() === 'light' ? 'light' : 'dark');
  const lang = useRef<Lang>('sl');

  useEffect(() => {
    // Android: WebView dobi kamero le, če jo ima aplikacija (iOS vpraša sam ob getUserMedia)
    if (Platform.OS === 'android') PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA).catch(() => {});
  }, []);

  /** pošlje strani podatke senzorja: fn = '__acc' (acc.js), '__gyro' (app.js) ali '__baro' (snd.js) */
  const inject = useCallback((fn: '__acc' | '__gyro' | '__baro', m: object) => {
    web.current?.injectJavaScript(`window.${fn}&&window.${fn}(${JSON.stringify(m)});true;`);
  }, []);
  const toPage = useCallback((m: object) => inject('__acc', m), [inject]);

  const stopAcc = useCallback(() => {
    acc.current?.remove();
    acc.current = null;
  }, []);

  const startAcc = useCallback(async () => {
    stopAcc();
    if (!(await Accelerometer.isAvailableAsync().catch(() => false))) { toPage({ err: 'na' }); return; }
    // čim hitreje (interval v ms na obeh sistemih): iOS do ~100 Hz, Android do 200 Hz (5 ms; več zahteva posebno dovoljenje)
    Accelerometer.setUpdateInterval(Platform.OS === 'ios' ? 1 : 5);
    let buf: number[] = [];
    const sub = Accelerometer.addListener(m => { buf.push(m.timestamp, m.x, m.y, m.z); });
    // vzorci v paketih po ~50 ms (t v s, x/y/z v g): graf teče gladko, WebView ni preobremenjen
    const id = setInterval(() => {
      if (!buf.length) return;
      const s = buf;
      buf = [];
      toPage({ s });
    }, 50);
    acc.current = { remove: () => { sub.remove(); clearInterval(id); } };
  }, [stopAcc, toPage]);

  useEffect(() => stopAcc, [stopAcc]);

  const stopGyro = useCallback(() => {
    gyro.current?.remove();
    gyro.current = null;
  }, []);

  const startGyro = useCallback(async () => {
    stopGyro();
    if (!(await Gyroscope.isAvailableAsync().catch(() => false))) { inject('__gyro', { err: 'na' }); return; }
    // 10 ms ≈ 100 Hz (enota je ms na obeh sistemih; iPhone hitreje kot 100 Hz ne pošilja)
    Gyroscope.setUpdateInterval(10);
    let buf: number[] = [];
    const sub = Gyroscope.addListener(m => { buf.push(m.timestamp, m.x, m.y, m.z); });   // rad/s
    const id = setInterval(() => {
      if (!buf.length) return;
      const s = buf;
      buf = [];
      inject('__gyro', { s });
    }, 50);                                                    // paketi na 50 ms: graf obratov teče gladko
    gyro.current = { remove: () => { sub.remove(); clearInterval(id); } };
  }, [stopGyro, inject]);

  useEffect(() => stopGyro, [stopGyro]);

  const stopBaro = useCallback(() => {
    baro.current?.remove();
    baro.current = null;
  }, []);

  /** zračni tlak za Zvok (snd.js); iPhone pošlje ~1 vrednost na sekundo (interval je stalen), Android sledi intervalu */
  const startBaro = useCallback(async () => {
    stopBaro();
    if (!(await Barometer.isAvailableAsync().catch(() => false))) { inject('__baro', { err: 'na' }); return; }
    Barometer.setUpdateInterval(100);
    let buf: number[] = [];
    const sub = Barometer.addListener(m => { buf.push(m.timestamp, m.pressure); });   // s, hPa
    const id = setInterval(() => {
      if (!buf.length) return;
      const s = buf;
      buf = [];
      inject('__baro', { s });
    }, 200);
    baro.current = { remove: () => { sub.remove(); clearInterval(id); } };
  }, [stopBaro, inject]);

  useEffect(() => stopBaro, [stopBaro]);

  const onMessage = useCallback((raw: string) => {
    let m: PageMsg;
    try { m = JSON.parse(raw); } catch { return; }
    const tx = TXT[lang.current];

    if (m.type === 'prefs') {
      setTheme(m.theme === 'light' ? 'light' : 'dark');
      lang.current = m.lang === 'en' ? 'en' : 'sl';
    } else if (m.type === 'acc') {
      if (m.on) startAcc().catch(() => toPage({ err: 'na' }));
      else stopAcc();
    } else if (m.type === 'gyro') {
      if (m.on) startGyro().catch(() => inject('__gyro', { err: 'na' }));
      else stopGyro();
    } else if (m.type === 'baro') {
      if (m.on) startBaro().catch(() => inject('__baro', { err: 'na' }));
      else stopBaro();
    } else if (m.type === 'report') {
      // PDF A4 (595 × 842 pt); robovi so v CSS (@page), margins upošteva le iOS
      (async () => {
        const { uri } = await Print.printToFileAsync({ html: m.html, width: 595, height: 842, margins: { top: 34, bottom: 34, left: 30, right: 30 } });
        const nice = copyAs(uri, safeName(m.name));
        await share(nice, 'application/pdf', 'com.adobe.pdf', tx.pdfShare);
      })().catch(e => fail(tx.pdfFailed, e));
    } else if (m.type === 'file') {
      (async () => {
        const f = new File(Paths.cache, safeName(m.name));
        if (f.exists) f.delete();
        f.create();
        f.write(m.text);
        await share(f.uri, m.mime, m.mime === 'text/csv' ? 'public.comma-separated-values-text' : undefined, tx.fileShare);
      })().catch(e => fail(tx.fileFailed, e));
    } else if (m.type === 'rec-begin') {
      const file = new File(Paths.cache, safeName(m.name));
      try { file.create({ overwrite: true }); } catch (e) { return fail(tx.failed, e); }
      rec.current = { file, mime: m.mime, queue: Promise.resolve() };
    } else if (m.type === 'rec-chunk' && rec.current) {
      const r = rec.current, data = m.data;
      r.queue = r.queue.then(() => r.file.write(data, { encoding: 'base64', append: true }));
    } else if (m.type === 'rec-end' && rec.current) {
      const r = rec.current;
      rec.current = null;
      r.queue
        .then(async () => {
          if (!(await Sharing.isAvailableAsync())) { Alert.alert(tx.saved, r.file.uri); return; }
          await Sharing.shareAsync(r.file.uri, {
            mimeType: r.mime.split(';')[0] || 'video/mp4',   // brez ";codecs=…"
            UTI: r.mime.includes('mp4') ? 'public.mpeg-4' : undefined,
            dialogTitle: tx.share,
          });
        })
        .catch(e => fail(tx.failed, e));
    }
  }, [startAcc, stopAcc, toPage, startGyro, stopGyro, startBaro, stopBaro, inject]);

  const bg = { backgroundColor: BG[theme] };
  return (
    <SafeAreaView style={[s.root, bg]} edges={['top', 'left', 'right']}>
      <StatusBar style={theme === 'dark' ? 'light' : 'dark'} />
      {Platform.OS === 'web' ? (
        // spletni predogled (npx expo start --web): ista stran v iframe; posnetki, PDF in CSV kot na spletu
        React.createElement('iframe', {
          srcDoc: WEB_HTML, allow: 'camera; autoplay; fullscreen; accelerometer', title: 'Vibration analyzer',
          style: { border: 0, width: '100%', height: '100%', background: BG[theme] },
        })
      ) : (
        <WebView
          ref={web}
          source={{ html: WEB_HTML, baseUrl: 'https://localhost' }}
          originWhitelist={['*']}
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          mediaCapturePermissionGrantType="grant"
          // Zvok: aplikacija ima mikrofon (Expo Go ga ima vgrajenega, lastna izdaja prek app.json); Android vpraša ob prvi uporabi
          injectedJavaScriptBeforeContentLoaded={MIC_FLAG}
          allowFileAccess
          bounces={false}
          overScrollMode="never"
          setSupportMultipleWindows={false}
          onMessage={e => onMessage(e.nativeEvent.data)}
          onContentProcessDidTerminate={() => { stopAcc(); stopGyro(); stopBaro(); web.current?.reload(); }}
          style={[s.web, bg]}
        />
      )}
    </SafeAreaView>
  );
}

/** kopija datoteke (npr. PDF iz predpomnilnika) pod lepšim imenom; ob napaki ostane izvirnik */
function copyAs(uri: string, name: string): string {
  try {
    const dest = new File(Paths.cache, name);
    if (dest.exists) dest.delete();
    new File(uri).copy(dest);
    return dest.uri;
  } catch {
    return uri;
  }
}

async function share(uri: string, mimeType: string, UTI: string | undefined, dialogTitle: string) {
  if (!(await Sharing.isAvailableAsync())) { Alert.alert(dialogTitle, uri); return; }
  await Sharing.shareAsync(uri, { mimeType, UTI, dialogTitle });
}

function fail(title: string, e: unknown) {
  Alert.alert(title, e instanceof Error ? e.message : String(e));
}

/** stran pokaže zavihek Zvok le, če ovoj sporoči, da ima mikrofon (app.js: MIC_OK) */
const MIC_FLAG = 'window.__MIC = true; true;';

const s = StyleSheet.create({
  root: { flex: 1 },
  web: { flex: 1 },
});
