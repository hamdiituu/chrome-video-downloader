import { parsePlaylist, sanitizeName } from './lib.js';

const $ = (sel) => document.querySelector(sel);
const send = (msg) => chrome.runtime.sendMessage(msg);

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

function fmtSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return `${bytes.toFixed(bytes >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtDuration(sec) {
  if (!sec) return '';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Sekmeler
// ---------------------------------------------------------------------------

function showView(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.view === name);
  $('#videos').hidden = name !== 'videos';
  $('#history').hidden = name !== 'history';
  $('#refresh').hidden = name !== 'videos';
}
for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => showView(t.dataset.view));

// ---------------------------------------------------------------------------
// Videoları bulma
// ---------------------------------------------------------------------------

/** Sayfaya enjekte edilir: <video> öğelerinin kaynaklarını toplar. */
function scanPage() {
  const out = [];
  for (const v of document.querySelectorAll('video')) {
    const urls = [];
    const add = (u, type) => {
      if (u && /^https?:/.test(u) && !urls.some((x) => x.url === u)) urls.push({ url: u, type: type || '' });
    };
    add(v.currentSrc);
    for (const s of v.querySelectorAll('source')) add(s.src, s.type);
    if (urls.length) {
      out.push({
        urls,
        current: v.currentSrc,
        height: v.videoHeight,
        duration: Number.isFinite(v.duration) ? v.duration : 0,
      });
    }
  }
  return out;
}

const isHlsUrl = (url, type = '') => /mpegurl/i.test(type) || /\.m3u8($|\?)/i.test(url);

function fileFormat(url, type = '') {
  let ext = '';
  try {
    ext = (new URL(url).pathname.match(/\.(mp4|webm|mov|mkv|m4v|ogv)$/i) || [])[1] || '';
  } catch {}
  if (!ext) ext = (type.match(/video\/(mp4|webm|ogg|quicktime|x-matroska)/i) || [])[1] || 'mp4';
  ext = { ogg: 'ogv', quicktime: 'mov', 'x-matroska': 'mkv' }[ext.toLowerCase()] || ext.toLowerCase();
  return ext;
}

/** TS parçalı yayınlar indirilirken MP4'e çevrilir. */
const outExt = (container) => (container === 'ts' ? 'mp4' : container);

async function fetchPlaylist(url) {
  const res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parsePlaylist(await res.text(), res.url);
}

/**
 * Algılanan istekleri ve sayfadaki <video> öğelerini kartlara dönüştürür.
 * Kart: { source, duration, warning, variants: [{ kind, url, format, ext, height, size, bandwidth }] }
 */
async function buildCards(detected, domVideos) {
  const cards = [];
  const usedFiles = new Set();
  const sizeOf = new Map(detected.filter((m) => m.kind === 'file').map((m) => [m.url, m.size || 0]));
  const hlsUrls = new Set(detected.filter((m) => m.kind === 'hls').map((m) => m.url));

  const fileVariant = (url, type, height) => {
    const ext = fileFormat(url, type);
    return { kind: 'file', url, format: ext.toUpperCase(), ext, height: height || 0, size: sizeOf.get(url) || 0 };
  };

  // 1) Sayfadaki <video> öğeleri (birden çok <source> = birden çok format)
  for (const v of domVideos) {
    const variants = [];
    for (const { url, type } of v.urls) {
      if (isHlsUrl(url, type)) hlsUrls.add(url);
      else if (!usedFiles.has(url)) {
        usedFiles.add(url);
        variants.push(fileVariant(url, type, url === v.current ? v.height : 0));
      }
    }
    if (variants.length) cards.push({ source: hostOf(variants[0].url), duration: v.duration, variants });
  }

  // 2) Ağ isteklerinden yakalanan, sayfada öğesi olmayan dosyalar
  for (const m of detected) {
    if (m.kind === 'file' && !usedFiles.has(m.url)) {
      usedFiles.add(m.url);
      cards.push({ source: hostOf(m.url), duration: 0, variants: [fileVariant(m.url, m.contentType)] });
    }
  }

  // 3) HLS akışları
  const parsed = await Promise.all(
    [...hlsUrls].slice(0, 12).map(async (url) => {
      try {
        return { url, playlist: await fetchPlaylist(url) };
      } catch {
        return null;
      }
    })
  );
  const lists = parsed.filter(Boolean);
  const masters = lists.filter((l) => l.playlist.type === 'master' && l.playlist.variants.length);
  const referenced = new Set(masters.flatMap((m) => m.playlist.variants.map((v) => v.url)));

  for (const { url, playlist } of masters) {
    // Kapsayıcıyı (ts / mp4) ve süreyi öğrenmek için ilk akışa bak.
    let container = 'ts';
    let duration = 0;
    const known = lists.find((l) => l.url === playlist.variants[0].url)?.playlist;
    try {
      const first = known || (await fetchPlaylist(playlist.variants[0].url));
      container = first.container;
      duration = first.endList ? first.duration : 0;
    } catch {}
    const seen = new Set();
    const variants = playlist.variants
      .filter((v) => !seen.has(v.url) && seen.add(v.url))
      .map((v) => ({
        kind: 'hls',
        url: v.url,
        format: `${outExt(container).toUpperCase()} (HLS)`,
        ext: outExt(container),
        height: v.height,
        size: 0,
        bandwidth: v.bandwidth,
      }));
    cards.push({
      source: hostOf(url),
      duration,
      variants,
      warning: playlist.variants.some((v) => v.separateAudio)
        ? 'Bu yayında ses ayrı bir akışta; inen dosya sessiz olabilir.'
        : null,
    });
  }

  for (const { url, playlist } of lists) {
    if (playlist.type !== 'media' || referenced.has(url) || !playlist.segments.length) continue;
    const encrypted = playlist.segments.some((s) => s.key && s.key.method !== 'AES-128');
    cards.push({
      source: hostOf(url),
      duration: playlist.endList ? playlist.duration : 0,
      variants: [
        {
          kind: 'hls',
          url,
          format: `${outExt(playlist.container).toUpperCase()} (HLS)`,
          ext: outExt(playlist.container),
          height: 0,
          size: 0,
        },
      ],
      warning: encrypted
        ? 'Bu yayın DRM ile korunuyor; indirilemez.'
        : playlist.endList
          ? null
          : 'Canlı yayın: yalnızca şu ana kadarki bölüm indirilir.',
    });
  }

  return cards;
}

function qualityLabel(v) {
  const parts = [v.height ? `${v.height}p` : 'Orijinal'];
  if (v.size) parts.push(fmtSize(v.size));
  else if (v.bandwidth) parts.push(`${(v.bandwidth / 1e6).toFixed(1)} Mbps`);
  return parts.join(' · ');
}

function renderCard(card, defaultName, tab) {
  const nameInput = el('input', { type: 'text', value: defaultName, spellcheck: false, title: 'Dosya adı' });
  const extLabel = el('span', { className: 'ext' });
  const formatSel = el('select');
  const qualitySel = el('select');
  const button = el('button', { className: 'primary', textContent: 'İndir' });

  const formats = [...new Set(card.variants.map((v) => v.format))];
  for (const f of formats) formatSel.append(el('option', { value: f, textContent: f }));
  formatSel.disabled = formats.length < 2;

  let options = [];
  const fillQualities = () => {
    options = card.variants
      .filter((v) => v.format === formatSel.value)
      .sort((a, b) => b.height - a.height || (b.bandwidth || 0) - (a.bandwidth || 0));
    qualitySel.replaceChildren(...options.map((v, i) => el('option', { value: String(i), textContent: qualityLabel(v) })));
    qualitySel.disabled = options.length < 2;
    extLabel.textContent = `.${options[0].ext}`;
  };
  fillQualities();
  formatSel.addEventListener('change', fillQualities);

  button.addEventListener('click', async () => {
    const v = options[Number(qualitySel.value)];
    button.disabled = true;
    await send({
      type: 'download',
      kind: v.kind,
      url: v.url,
      ext: v.ext,
      name: sanitizeName(nameInput.value),
      format: v.format,
      quality: v.height ? `${v.height}p` : 'Orijinal',
      pageUrl: tab.url,
      pageTitle: tab.title,
    });
    button.disabled = false;
    showView('history');
  });

  const meta = [card.source, fmtDuration(card.duration)].filter(Boolean).join(' · ');
  return el(
    'div',
    { className: 'card' },
    el('div', { className: 'name-row' }, nameInput, extLabel),
    el(
      'div',
      { className: 'controls' },
      el('label', {}, 'Format', formatSel),
      el('label', {}, 'Çözünürlük', qualitySel),
      button
    ),
    meta ? el('div', { className: 'meta', textContent: meta }) : null,
    card.warning ? el('div', { className: 'warn', textContent: card.warning }) : null
  );
}

async function loadVideos() {
  const status = $('#videos-status');
  const list = $('#video-list');
  list.replaceChildren();
  status.hidden = false;
  status.textContent = 'Sayfa taranıyor…';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    status.textContent = 'Etkin sekme bulunamadı.';
    return;
  }

  const detected = (await send({ type: 'get-media', tabId: tab.id })) || [];
  let domVideos = [];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scanPage,
    });
    domVideos = results.flatMap((r) => r.result || []);
  } catch {
    // chrome:// gibi erişilemeyen sayfalar
  }

  const cards = await buildCards(Array.isArray(detected) ? detected : [], domVideos);
  if (!cards.length) {
    status.textContent = 'Bu sayfada video bulunamadı. Videoyu oynatmaya başlayıp “Yenile”ye basın.';
    return;
  }

  status.hidden = true;
  const base = sanitizeName(tab.title);
  cards.forEach((card, i) => list.append(renderCard(card, i ? `${base} (${i + 1})` : base, tab)));
}

$('#refresh').addEventListener('click', loadVideos);

// ---------------------------------------------------------------------------
// Geçmiş
// ---------------------------------------------------------------------------

let history = [];

const STATUS_TEXT = {
  downloading: 'İndiriliyor…',
  complete: 'Tamamlandı',
  cancelled: 'İptal edildi',
};

function renderHistory() {
  const list = $('#history-list');
  $('#history-empty').hidden = history.length > 0;
  $('#clear-history').hidden = history.length === 0;
  $('#history-count').textContent = history.length ? `${history.length} indirme` : '';

  list.replaceChildren(
    ...history.map((e) => {
      const status = el('span', {
        className: `h-status ${e.state}`,
        textContent: e.state === 'error' ? `Hata: ${e.error || 'bilinmiyor'}` : STATUS_TEXT[e.state] || e.state,
      });
      const sub = el(
        'div',
        { className: 'h-sub' },
        status,
        el('span', { textContent: [e.format, e.quality].filter(Boolean).join(' · ') }),
        el('span', {
          textContent: new Date(e.time).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' }),
        })
      );

      if (e.state === 'downloading') {
        const cancel = el('button', { className: 'link', textContent: 'İptal' });
        cancel.addEventListener('click', () => send({ type: 'cancel', id: e.id }));
        sub.append(cancel);
      }
      if (e.state === 'complete' && e.downloadId != null) {
        const show = el('button', { className: 'link', textContent: 'Klasörde göster' });
        show.addEventListener('click', () => chrome.downloads.show(e.downloadId));
        sub.append(show);
      }
      if (/^https?:/.test(e.pageUrl)) {
        sub.append(
          el('a', { href: e.pageUrl, target: '_blank', rel: 'noreferrer', textContent: 'Kaynak sayfa', title: e.pageTitle })
        );
      }

      const remove = el('button', { className: 'h-remove', textContent: '×', title: 'Geçmişten kaldır' });
      remove.addEventListener('click', () => send({ type: 'history-remove', id: e.id }));

      const item = el(
        'div',
        { className: 'h-item' },
        el('div', { className: 'h-top' }, el('div', { className: 'h-name', textContent: e.name }), remove),
        sub
      );
      item.dataset.id = e.id;
      if (e.state === 'downloading') item.append(el('div', { className: 'bar' }, el('div')));
      return item;
    })
  );
  tickProgress();
}

async function tickProgress() {
  for (const e of history) {
    if (e.state !== 'downloading') continue;
    let pct = null;
    let label = 'İndiriliyor…';
    if (e.downloadId != null) {
      const [d] = await chrome.downloads.search({ id: e.downloadId });
      if (d?.totalBytes > 0) pct = d.bytesReceived / d.totalBytes;
      else if (d?.bytesReceived) label = `İndiriliyor… ${fmtSize(d.bytesReceived)}`;
      if (e.kind === 'hls') label = 'Kaydediliyor…';
    } else {
      const key = `progress:${e.id}`;
      const p = (await chrome.storage.session.get(key))[key];
      if (p?.total) pct = p.done / p.total;
    }
    const item = document.querySelector(`.h-item[data-id="${e.id}"]`);
    if (!item) continue;
    if (pct != null) {
      item.querySelector('.bar > div').style.width = `${Math.round(pct * 100)}%`;
      if (e.kind !== 'hls' || e.downloadId == null) label = `İndiriliyor… %${Math.round(pct * 100)}`;
    }
    item.querySelector('.h-status').textContent = label;
  }
}

$('#clear-history').addEventListener('click', () => {
  if (confirm('Tüm indirme geçmişi silinsin mi? (İndirilen dosyalar silinmez.)')) send({ type: 'history-clear' });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.history) {
    history = changes.history.newValue || [];
    renderHistory();
  }
});

// ---------------------------------------------------------------------------
// Başlangıç
// ---------------------------------------------------------------------------

history = (await chrome.storage.local.get('history')).history || [];
renderHistory();
setInterval(tickProgress, 600);
loadVideos();
