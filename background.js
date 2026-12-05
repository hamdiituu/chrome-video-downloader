import { sanitizeName } from './lib.js';

// ---------------------------------------------------------------------------
// Yardımcılar
// ---------------------------------------------------------------------------

/** Okuma-değiştirme-yazma işlemlerini sıraya sokar (yarış durumlarını önler). */
function serial() {
  let q = Promise.resolve();
  return (fn) => (q = q.catch(() => {}).then(fn));
}

const mediaQ = serial();
const histQ = serial();

const HLS_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
]);
const VIDEO_EXT = /\.(mp4|webm|mov|mkv|m4v|ogv)$/;
const SKIP_EXT = /\.(ts|m4s|m4a|aac|mp3|vtt|srt|key)$/;
const MIN_FILE_SIZE = 100 * 1024;
const MAX_PER_TAB = 30;
const MAX_HISTORY = 200;

// ---------------------------------------------------------------------------
// Sekme başına algılanan medya
// ---------------------------------------------------------------------------

const tabKey = (tabId) => `tab:${tabId}`;

async function getTabMedia(tabId) {
  const k = tabKey(tabId);
  return (await chrome.storage.session.get(k))[k] || [];
}

function setBadge(tabId, count) {
  chrome.action.setBadgeBackgroundColor({ color: '#2563eb' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h?.value || '';
}

function classify(details) {
  if (details.statusCode !== 200 && details.statusCode !== 206) return null;
  let path;
  try {
    path = new URL(details.url).pathname.toLowerCase();
  } catch {
    return null;
  }
  const ct = header(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();

  if (HLS_TYPES.has(ct) || path.endsWith('.m3u8')) return { kind: 'hls', contentType: ct };
  if (SKIP_EXT.test(path) || ct === 'video/mp2t' || ct.startsWith('audio/')) return null;

  const hasExt = VIDEO_EXT.test(path);
  const isVideo = ct.startsWith('video/');
  if (!(isVideo && (details.type === 'media' || hasExt)) && !(details.type === 'media' && hasExt)) {
    return null;
  }

  let size = 0;
  const range = header(details.responseHeaders, 'content-range');
  const total = range.match(/\/(\d+)\s*$/);
  if (total) size = Number(total[1]);
  else if (details.statusCode === 200) size = Number(header(details.responseHeaders, 'content-length')) || 0;
  if (size && size < MIN_FILE_SIZE) return null;

  return { kind: 'file', contentType: ct, size };
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;

    // Gerçek sayfa geçişinde o sekmenin listesini sıfırla.
    if (details.type === 'main_frame') {
      mediaQ(async () => {
        await chrome.storage.session.remove(tabKey(details.tabId));
        setBadge(details.tabId, 0);
      });
      return;
    }

    const info = classify(details);
    if (!info) return;

    mediaQ(async () => {
      const list = await getTabMedia(details.tabId);
      const existing = list.find((m) => m.url === details.url);
      if (existing) {
        if (info.size && !existing.size) existing.size = info.size;
        else return;
      } else {
        list.unshift({ url: details.url, ...info, time: Date.now() });
        list.length = Math.min(list.length, MAX_PER_TAB);
      }
      await chrome.storage.session.set({ [tabKey(details.tabId)]: list });
      setBadge(details.tabId, list.length);
    });
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'media', 'xmlhttprequest', 'object', 'other'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  mediaQ(() => chrome.storage.session.remove(tabKey(tabId)));
});

// ---------------------------------------------------------------------------
// Geçmiş
// ---------------------------------------------------------------------------

async function getHistory() {
  return (await chrome.storage.local.get('history')).history || [];
}

/** fn geçmiş dizisini yerinde değiştirebilir ya da yeni bir dizi döndürebilir. */
function updateHistory(fn) {
  return histQ(async () => {
    const history = await getHistory();
    const next = (await fn(history)) ?? history;
    await chrome.storage.local.set({ history: next.slice(0, MAX_HISTORY) });
  });
}

function patchEntry(id, patch) {
  return updateHistory((h) => {
    const e = h.find((x) => x.id === id);
    if (e) Object.assign(e, patch);
  });
}

// ---------------------------------------------------------------------------
// Offscreen belge (HLS parçalarını birleştirip blob üretir)
// ---------------------------------------------------------------------------

let offscreenReady = null;

function ensureOffscreen() {
  offscreenReady ??= (async () => {
    if (!(await chrome.offscreen.hasDocument())) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: 'HLS video parçalarını indirip tek dosyada birleştirmek için.',
      });
    }
  })().finally(() => {
    offscreenReady = null;
  });
  return offscreenReady;
}

function toOffscreen(msg) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => {});
}

const isActiveHls = (e) => e.kind === 'hls' && e.state === 'downloading';

/** Aktif HLS işi kalmadıysa offscreen belgeyi kapatır (blob'lar da serbest kalır). */
async function cleanupOffscreen(revokeUrl) {
  const history = await getHistory();
  if (history.some(isActiveHls)) {
    if (revokeUrl) toOffscreen({ type: 'revoke', url: revokeUrl });
    return;
  }
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument().catch(() => {});
}

// ---------------------------------------------------------------------------
// İndirme
// ---------------------------------------------------------------------------

async function startDownload(msg) {
  const baseName = sanitizeName(msg.name);
  const id = crypto.randomUUID();
  const entry = {
    id,
    kind: msg.kind,
    baseName,
    name: msg.kind === 'file' ? `${baseName}.${msg.ext}` : baseName,
    url: msg.url,
    pageUrl: msg.pageUrl || '',
    pageTitle: msg.pageTitle || '',
    format: msg.format || '',
    quality: msg.quality || '',
    time: Date.now(),
    state: 'downloading',
  };
  await updateHistory((h) => [entry, ...h]);

  try {
    if (msg.kind === 'file') {
      const downloadId = await chrome.downloads.download({
        url: msg.url,
        filename: entry.name,
        conflictAction: 'uniquify',
      });
      await patchEntry(id, { downloadId });
    } else {
      await ensureOffscreen();
      await toOffscreen({ type: 'hls-start', id, url: msg.url });
    }
  } catch (e) {
    await patchEntry(id, { state: 'error', error: String(e?.message || e) });
  }
  return { id };
}

async function cancelEntry(entry) {
  if (entry.state !== 'downloading') return;
  if (entry.downloadId != null) {
    await chrome.downloads.cancel(entry.downloadId).catch(() => {});
  } else if (entry.kind === 'hls') {
    await toOffscreen({ type: 'hls-cancel', id: entry.id });
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state) return;
  let blobUrl = null;
  let touched = false;
  updateHistory((h) => {
    const e = h.find((x) => x.downloadId === delta.id);
    if (!e) return;
    touched = true;
    if (delta.state.current === 'complete') {
      e.state = 'complete';
    } else if (delta.state.current === 'interrupted') {
      const err = delta.error?.current || '';
      e.state = err === 'USER_CANCELED' ? 'cancelled' : 'error';
      if (e.state === 'error') e.error = err || 'İndirme kesildi';
    } else {
      return;
    }
    blobUrl = e.blobUrl || null;
    delete e.blobUrl;
  }).then(() => {
    if (touched) cleanupOffscreen(blobUrl);
  });
});

/** Tarayıcı/uzantı yeniden başladığında yarım kalan HLS işlerini işaretle. */
function markInterrupted() {
  updateHistory((h) => {
    for (const e of h) {
      if (isActiveHls(e) && e.downloadId == null) {
        e.state = 'error';
        e.error = 'Yarıda kesildi';
      }
    }
  });
}
chrome.runtime.onStartup.addListener(markInterrupted);
chrome.runtime.onInstalled.addListener(markInterrupted);

// ---------------------------------------------------------------------------
// Mesajlar
// ---------------------------------------------------------------------------

const handlers = {
  'get-media': (msg) => getTabMedia(msg.tabId),

  download: (msg) => startDownload(msg),

  cancel: async (msg) => {
    const e = (await getHistory()).find((x) => x.id === msg.id);
    if (!e) return;
    await cancelEntry(e);
    if (e.downloadId == null) {
      await patchEntry(e.id, { state: 'cancelled' });
      await cleanupOffscreen();
    }
  },

  'history-remove': async (msg) => {
    const e = (await getHistory()).find((x) => x.id === msg.id);
    if (e) await cancelEntry(e);
    await updateHistory((h) => h.filter((x) => x.id !== msg.id));
    await chrome.storage.session.remove(`progress:${msg.id}`);
    await cleanupOffscreen();
  },

  'history-clear': async () => {
    for (const e of await getHistory()) await cancelEntry(e);
    await updateHistory(() => []);
    await cleanupOffscreen();
  },

  // --- offscreen belgeden gelenler ---

  'hls-progress': (msg) =>
    chrome.storage.session.set({ [`progress:${msg.id}`]: { done: msg.done, total: msg.total } }),

  'hls-done': async (msg) => {
    await chrome.storage.session.remove(`progress:${msg.id}`);
    const e = (await getHistory()).find((x) => x.id === msg.id);
    if (!e || e.state !== 'downloading') {
      await cleanupOffscreen(msg.blobUrl);
      return;
    }
    const name = `${e.baseName}.${msg.ext}`;
    try {
      const downloadId = await chrome.downloads.download({
        url: msg.blobUrl,
        filename: name,
        conflictAction: 'uniquify',
      });
      await patchEntry(e.id, { downloadId, name, blobUrl: msg.blobUrl });
    } catch (err) {
      await patchEntry(e.id, { state: 'error', error: String(err?.message || err) });
      await cleanupOffscreen(msg.blobUrl);
    }
  },

  'hls-error': async (msg) => {
    await chrome.storage.session.remove(`progress:${msg.id}`);
    await updateHistory((h) => {
      const e = h.find((x) => x.id === msg.id);
      if (e && e.state === 'downloading') {
        e.state = 'error';
        e.error = msg.error;
      }
    });
    await cleanupOffscreen();
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;
  const handler = handlers[msg.type];
  if (!handler) return;
  Promise.resolve()
    .then(() => handler(msg))
    .then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
  return true;
});
