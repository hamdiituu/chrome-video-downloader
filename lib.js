// Popup, arka plan ve offscreen belgesinin ortak kullandığı yardımcılar.

/** Dosya adında kullanılamayan karakterleri temizler (uzantı hariç ad). */
export function sanitizeName(name) {
  return (
    String(name || '')
      .replace(/[\\/:*?"<>|~\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 120)
      .trim() || 'video'
  );
}

function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

const afterColon = (line) => line.slice(line.indexOf(':') + 1);

/**
 * Bir M3U8 metnini ayrıştırır.
 * Ana liste  -> { type: 'master', variants: [{ url, width, height, bandwidth, separateAudio }] }
 * Medya liste -> { type: 'media', segments: [{ url, range, key, map, seq }], duration, endList, container }
 */
export function parsePlaylist(text, baseUrl) {
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new Error('Geçerli bir M3U8 listesi değil');
  }
  const abs = (u) => new URL(u, baseUrl).href;

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const audioGroups = new Set();
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttrs(afterColon(l));
        if (a.TYPE === 'AUDIO' && a.URI) audioGroups.add(a['GROUP-ID']);
      } else if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(afterColon(l));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j >= lines.length) break;
        const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
        variants.push({
          url: abs(lines[j]),
          width: w || 0,
          height: h || 0,
          bandwidth: Number(a.BANDWIDTH) || 0,
          audioGroup: a.AUDIO || null,
        });
        i = j;
      }
    }
    for (const v of variants) {
      v.separateAudio = !!v.audioGroup && audioGroups.has(v.audioGroup);
    }
    return { type: 'master', variants };
  }

  let seq = 0;
  let key = null;
  let map = null;
  let pendingRange = null;
  let lastEnd = { url: null, end: 0 };
  let duration = 0;
  let endList = false;
  const segments = [];

  for (const l of lines) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = Number(afterColon(l)) || 0;
    } else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(afterColon(l));
      key =
        a.METHOD === 'NONE'
          ? null
          : { method: a.METHOD, uri: a.URI ? abs(a.URI) : null, iv: a.IV || null };
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(afterColon(l));
      let range = null;
      if (a.BYTERANGE) {
        const [len, off] = a.BYTERANGE.split('@').map(Number);
        range = { offset: off || 0, length: len };
      }
      map = { url: abs(a.URI), range };
    } else if (l.startsWith('#EXTINF:')) {
      duration += parseFloat(afterColon(l)) || 0;
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = afterColon(l);
    } else if (l.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
    } else if (!l.startsWith('#')) {
      const url = abs(l);
      let range = null;
      if (pendingRange) {
        const [len, off] = pendingRange.split('@').map(Number);
        const offset = Number.isNaN(off) || off === undefined ? (lastEnd.url === url ? lastEnd.end : 0) : off;
        range = { offset, length: len };
        lastEnd = { url, end: offset + len };
        pendingRange = null;
      }
      segments.push({ url, range, key, map, seq: seq++ });
    }
  }

  let container = 'ts';
  if (segments.some((s) => s.map)) container = 'mp4';
  else if (segments[0]) {
    const p = new URL(segments[0].url).pathname.toLowerCase();
    if (p.endsWith('.aac')) container = 'aac';
    else if (p.endsWith('.mp3')) container = 'mp3';
    else if (p.endsWith('.mp4') || p.endsWith('.m4s')) container = 'mp4';
  }
  return { type: 'media', segments, duration, endList, container };
}
