/*
 * Ojačitev gibanja – Expo ovoj okoli spletne aplikacije (../index.html, mag.js, app.js …).
 * Spletna aplikacija je z scripts/build-web.mjs združena v en HTML (src/webapp.ts) in teče v WebView:
 * kamera prek getUserMedia (kot pri Streli), obdelava na GPU (WebGL2). Deluje brez povezave.
 * Posnetke (⏺) stran pošlje po kosih base64; aplikacija jih zapiše v datoteko in odpre meni za deljenje.
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { Alert, PermissionsAndroid, Platform, StyleSheet } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useKeepAwake } from 'expo-keep-awake';
import { WebView } from 'react-native-webview';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { WEB_HTML } from './src/webapp';

const BG = '#0b1020';

type PageMsg =
  | { type: 'rec-begin'; name: string; mime: string; size: number }
  | { type: 'rec-chunk'; data: string }
  | { type: 'rec-end' };

type Rec = { file: File; mime: string; queue: Promise<void> };

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  useKeepAwake();
  const rec = useRef<Rec | null>(null);

  useEffect(() => {
    // Android: WebView dobi kamero le, če jo ima aplikacija (iOS vpraša sam ob getUserMedia)
    if (Platform.OS === 'android') PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA).catch(() => {});
  }, []);

  const onMessage = useCallback((raw: string) => {
    let m: PageMsg;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.type === 'rec-begin') {
      const file = new File(Paths.cache, m.name.replace(/[^\w.-]/g, '_'));
      try { file.create({ overwrite: true }); } catch (e) { return fail(e); }
      rec.current = { file, mime: m.mime, queue: Promise.resolve() };
    } else if (m.type === 'rec-chunk' && rec.current) {
      const r = rec.current, data = m.data;
      r.queue = r.queue.then(() => r.file.write(data, { encoding: 'base64', append: true }));
    } else if (m.type === 'rec-end' && rec.current) {
      const r = rec.current;
      rec.current = null;
      r.queue
        .then(async () => {
          if (!(await Sharing.isAvailableAsync())) { Alert.alert('Posnetek shranjen', r.file.uri); return; }
          await Sharing.shareAsync(r.file.uri, {
            mimeType: r.mime.split(';')[0] || 'video/mp4',   // brez ";codecs=…"
            UTI: r.mime.includes('mp4') ? 'public.mpeg-4' : undefined,
            dialogTitle: 'Shrani ali deli posnetek',
          });
        })
        .catch(fail);
    }
  }, []);

  return (
    <SafeAreaView style={s.root} edges={['top', 'left', 'right']}>
      {Platform.OS === 'web' ? (
        // spletni predogled (npx expo start --web): ista stran v iframe; posnetki se prenesejo kot na spletu
        React.createElement('iframe', {
          srcDoc: WEB_HTML, allow: 'camera; autoplay; fullscreen', title: 'Ojačitev gibanja',
          style: { border: 0, width: '100%', height: '100%', background: BG },
        })
      ) : (
        <WebView
          source={{ html: WEB_HTML, baseUrl: 'https://localhost' }}
          originWhitelist={['*']}
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          mediaCapturePermissionGrantType="grant"
          allowFileAccess
          bounces={false}
          overScrollMode="never"
          setSupportMultipleWindows={false}
          onMessage={e => onMessage(e.nativeEvent.data)}
          style={s.web}
        />
      )}
    </SafeAreaView>
  );
}

function fail(e: unknown) {
  Alert.alert('Posnetka ni bilo mogoče shraniti', e instanceof Error ? e.message : String(e));
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: BG },
  web: { flex: 1, backgroundColor: BG },
});
