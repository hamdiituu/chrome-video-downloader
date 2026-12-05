// HLS akışlarını indirir: parçaları çeker, gerekiyorsa AES-128 çözer,
// tek bir Blob'da birleştirir ve blob URL'sini arka plana bildirir.
import { parsePlaylist } from './lib.js';
import { defragment } from './mp4.js';

const CONCURRENCY = 6;
const RETRIES = 3;
const jobs = new Map(); // id -> AbortController

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const notify = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

async function fetchRetry(url, { range, signal, as = 'arrayBuffer' } = {}) {
  const headers = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers, signal, credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return as === 'text' ? { text: await res.text(), url: res.url } : await res.arrayBuffer();
    } catch (e) {
      if (signal?.aborted || attempt >= RETRIES - 1) throw e;
      await sleep(600 * (attempt + 1));
    }
  }
}

function ivFor(segment) {
  const iv = new Uint8Array(16);
  const hex = segment.key.iv?.replace(/^0x/i, '');
  if (hex) {
    const padded = hex.padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(padded.substr(i * 2, 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, segment.seq);
  }
  return iv;
}

/**
 * MPEG-TS parçalarını (mux.js ile) parçalı MP4'e çevirir. Yeniden kodlama yok,
 * yalnızca kapsayıcı değişir. { init, frags } döner; çevrilemezse null
 * (çağıran .ts olarak kaydeder).
 */
async function tsToFragments(parts) {
  const Transmuxer = globalThis.muxjs?.mp4?.Transmuxer || globalThis.muxjs?.Transmuxer;
  if (!Transmuxer) return null;
  try {
    const frags = [];
    let init = null;
    const transmuxer = new Transmuxer();
    transmuxer.on('data', (seg) => {
      init ??= seg.initSegment;
      frags.push(seg.data);
    });
    for (let i = 0; i < parts.length; i++) {
      transmuxer.push(new Uint8Array(parts[i]));
      transmuxer.flush();
      if (i % 20 === 19) await sleep(0); // mesajlar (iptal vb.) işlenebilsin
    }
    return init && frags.length ? { init, frags } : null;
  } catch {
    return null;
  }
}

async function runJob(id, url) {
  const ctrl = new AbortController();
  jobs.set(id, ctrl);
  const { signal } = ctrl;

  try {
    let { text, url: finalUrl } = await fetchRetry(url, { signal, as: 'text' });
    let playlist = parsePlaylist(text, finalUrl);

    // Ana liste geldiyse en yüksek bit hızlı akışı seç.
    if (playlist.type === 'master') {
      const best = [...playlist.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
      if (!best) throw new Error('Akış bulunamadı');
      ({ text, url: finalUrl } = await fetchRetry(best.url, { signal, as: 'text' }));
      playlist = parsePlaylist(text, finalUrl);
    }

    const { segments, container } = playlist;
    if (!segments.length) throw new Error('Listede video parçası yok');
    if (segments.some((s) => s.key && s.key.method !== 'AES-128')) {
      throw new Error('Bu yayın DRM / desteklenmeyen şifreleme ile korunuyor');
    }

    // Şifre anahtarları ve init (MAP) parçaları: her biri bir kez indirilir.
    const keyCache = new Map();
    const getKey = (uri) => {
      if (!keyCache.has(uri)) {
        keyCache.set(
          uri,
          fetchRetry(uri, { signal }).then((raw) =>
            crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])
          )
        );
      }
      return keyCache.get(uri);
    };
    const mapCache = new Map();
    const mapId = (m) => `${m.url}|${m.range ? `${m.range.offset}-${m.range.length}` : ''}`;
    const getMap = (m) => {
      const k = mapId(m);
      if (!mapCache.has(k)) mapCache.set(k, fetchRetry(m.url, { range: m.range, signal }));
      return mapCache.get(k);
    };

    const parts = new Array(segments.length);
    let done = 0;
    let next = 0;
    let lastReport = 0;
    const total = segments.length;
    notify({ type: 'hls-progress', id, done, total });

    const worker = async () => {
      while (next < total) {
        const i = next++;
        const seg = segments[i];
        let data = await fetchRetry(seg.url, { range: seg.range, signal });
        if (seg.key) {
          const key = await getKey(seg.key.uri);
          data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data);
        }
        parts[i] = data;
        done++;
        const now = Date.now();
        if (now - lastReport > 300 || done === total) {
          lastReport = now;
          notify({ type: 'hls-progress', id, done, total });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));

    // Parçaları sırayla diz; init parçası değiştiği yerde araya ekle.
    let ordered = [];
    let ext = container;
    let prevMap = null;
    for (let i = 0; i < total; i++) {
      const m = segments[i].map;
      if (m && (!prevMap || mapId(m) !== mapId(prevMap))) {
        ordered.push(await getMap(m));
        prevMap = m;
      }
      ordered.push(parts[i]);
    }

    // Parçalı MP4'ü normal MP4'e çevir (süre ve tablolar başta olsun, her oynatıcıda açılsın).
    // Başarısız olursa parçalı hâliyle kaydedilir.
    let fragmented = null;
    if (container === 'ts') {
      fragmented = await tsToFragments(ordered);
      if (signal.aborted) return;
      if (fragmented) {
        ordered = [fragmented.init, ...fragmented.frags];
        ext = 'mp4';
      }
    } else if (container === 'mp4' && mapCache.size === 1 && segments.every((s) => s.map)) {
      const [init, ...frags] = ordered.map((b) => new Uint8Array(b));
      fragmented = { init, frags };
    }
    if (fragmented) {
      try {
        ordered = defragment(fragmented.init, fragmented.frags);
      } catch (e) {
        console.warn('MP4 birleştirme başarısız, parçalı kaydediliyor:', e);
      }
    }

    const mime = { mp4: 'video/mp4', ts: 'video/mp2t', aac: 'audio/aac', mp3: 'audio/mpeg' }[ext];
    const blobUrl = URL.createObjectURL(new Blob(ordered, { type: mime }));
    notify({ type: 'hls-done', id, blobUrl, ext });
  } catch (e) {
    if (!signal.aborted) notify({ type: 'hls-error', id, error: String(e?.message || e) });
  } finally {
    jobs.delete(id);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.type === 'hls-start') runJob(msg.id, msg.url);
  else if (msg.type === 'hls-cancel') jobs.get(msg.id)?.abort();
  else if (msg.type === 'revoke') URL.revokeObjectURL(msg.url);
});
