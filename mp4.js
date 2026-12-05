// Parçalı (fragmented) MP4'ü normal, tek parça MP4'e çevirir.
// Parçalı dosyada süre ve örnek tabloları başta bulunmadığı için birçok oynatıcı
// süreyi gösteremez / görüntüyü açamaz. Burada moof/trun kutuları okunup klasik
// moov (stts, ctts, stss, stsc, stsz, co64) tabloları üretilir; veri yeniden kodlanmaz.

const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const u64 = (dv, o) => dv.getUint32(o) * 2 ** 32 + dv.getUint32(o + 4);

function* children(u8, start = 0, end = u8.byteLength) {
  const dv = view(u8);
  let o = start;
  while (o + 8 <= end) {
    let size = dv.getUint32(o);
    let hdr = 8;
    const type = String.fromCharCode(u8[o + 4], u8[o + 5], u8[o + 6], u8[o + 7]);
    if (size === 1) {
      size = u64(dv, o + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < hdr || o + size > end) throw new Error(`Bozuk MP4 kutusu: ${type}`);
    yield { type, start: o, body: o + hdr, end: o + size };
    o += size;
  }
}

function find(u8, type, start, end) {
  for (const b of children(u8, start, end)) if (b.type === type) return b;
  return null;
}

function box(type, ...parts) {
  const size = 8 + parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(size);
  view(out).setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/** Sayı dizisini big-endian 32 bit kelimelere çevirir (negatifler ikiye tümleyen). */
function words(arr) {
  const out = new Uint8Array(arr.length * 4);
  const dv = view(out);
  for (let i = 0; i < arr.length; i++) dv.setUint32(i * 4, arr[i] >>> 0);
  return out;
}

const table = (type, header, entries) => box(type, words(header.concat(entries)));

/** [a, a, b] -> [2, a, 1, b] */
function rle(arr) {
  const out = [];
  let prev;
  let n = 0;
  for (const v of arr) {
    if (n && v === prev) n++;
    else {
      if (n) out.push(n, prev);
      prev = v;
      n = 1;
    }
  }
  if (n) out.push(n, prev);
  return out;
}

/** mvhd / tkhd / mdhd kutusunun kopyasını, süre alanı güncellenmiş olarak döndürür. */
function withDuration(raw, type, duration) {
  const out = raw.slice();
  const dv = view(out);
  const v1 = out[8] === 1;
  const off = type === 'tkhd' ? (v1 ? 36 : 28) : v1 ? 32 : 24;
  if (v1) {
    dv.setUint32(off, Math.floor(duration / 2 ** 32));
    dv.setUint32(off + 4, duration % 2 ** 32);
  } else {
    dv.setUint32(off, Math.min(duration, 0xffffffff));
  }
  return out;
}

function parseInit(init) {
  const dv = view(init);
  const raw = (b) => init.subarray(b.start, b.end);
  const moov = find(init, 'moov');
  if (!moov) throw new Error('moov yok');
  const mvhd = find(init, 'mvhd', moov.body, moov.end);
  if (!mvhd) throw new Error('mvhd yok');

  const trex = new Map();
  const mvex = find(init, 'mvex', moov.body, moov.end);
  if (mvex) {
    for (const b of children(init, mvex.body, mvex.end)) {
      if (b.type !== 'trex') continue;
      trex.set(dv.getUint32(b.body + 4), {
        duration: dv.getUint32(b.body + 12),
        size: dv.getUint32(b.body + 16),
        flags: dv.getUint32(b.body + 20),
      });
    }
  }

  const tracks = [];
  for (const trak of children(init, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = find(init, 'tkhd', trak.body, trak.end);
    const mdia = find(init, 'mdia', trak.body, trak.end);
    const mdhd = mdia && find(init, 'mdhd', mdia.body, mdia.end);
    const hdlr = mdia && find(init, 'hdlr', mdia.body, mdia.end);
    const minf = mdia && find(init, 'minf', mdia.body, mdia.end);
    const stbl = minf && find(init, 'stbl', minf.body, minf.end);
    const stsd = stbl && find(init, 'stsd', stbl.body, stbl.end);
    if (!tkhd || !mdhd || !hdlr || !stsd) throw new Error('Eksik trak kutusu');
    const id = dv.getUint32(tkhd.start + (init[tkhd.start + 8] === 1 ? 28 : 20));
    tracks.push({
      id,
      timescale: dv.getUint32(mdhd.start + (init[mdhd.start + 8] === 1 ? 28 : 20)),
      handler: String.fromCharCode(...init.subarray(hdlr.body + 8, hdlr.body + 12)),
      tkhd: raw(tkhd),
      mdhd: raw(mdhd),
      hdlr: raw(hdlr),
      stsd: raw(stsd),
      minfHead: [...children(init, minf.body, minf.end)].filter((b) => b.type !== 'stbl').map(raw),
      trex: trex.get(id) || { duration: 0, size: 0, flags: 0 },
    });
  }
  return {
    mvhd: raw(mvhd),
    timescale: dv.getUint32(mvhd.start + (init[mvhd.start + 8] === 1 ? 28 : 20)),
    tracks,
  };
}

/**
 * @param {Uint8Array} init       ftyp+moov içeren başlangıç parçası
 * @param {Uint8Array[]} fragments moof+mdat çiftleri içeren parçalar (sıralı)
 * @returns {Uint8Array[]} Blob'a verilecek parçalar: ftyp, moov, mdat başlığı, veri...
 */
export function defragment(init, fragments) {
  const info = parseInit(init);
  const tracks = new Map(
    info.tracks.map((t) => [
      t.id,
      { ...t, durations: [], sizes: [], ctos: [], sync: [], chunks: [], hasCto: false, signedCto: false, first: null, clock: 0 },
    ])
  );

  const payloads = [];
  let cursor = 0; // yeni mdat içindeki konum

  for (const frag of fragments) {
    const dv = view(frag);
    let pending = [];

    for (const b of children(frag)) {
      if (b.type === 'moof') {
        pending = [];
        let prevEnd = b.start;
        let firstTraf = true;

        for (const traf of children(frag, b.body, b.end)) {
          if (traf.type !== 'traf') continue;
          const tfhd = find(frag, 'tfhd', traf.body, traf.end);
          if (!tfhd) continue;
          const tf = dv.getUint32(tfhd.body) & 0xffffff;
          const tr = tracks.get(dv.getUint32(tfhd.body + 4));
          if (!tr) continue;

          let o = tfhd.body + 8;
          let base = tf & 0x20000 || firstTraf ? b.start : prevEnd;
          firstTraf = false;
          let { duration: dDur, size: dSize, flags: dFlags } = tr.trex;
          if (tf & 0x1) {
            base = u64(dv, o);
            o += 8;
          }
          if (tf & 0x2) o += 4;
          if (tf & 0x8) {
            dDur = dv.getUint32(o);
            o += 4;
          }
          if (tf & 0x10) {
            dSize = dv.getUint32(o);
            o += 4;
          }
          if (tf & 0x20) dFlags = dv.getUint32(o);

          // Zaman çizelgesi: parçalar arası boşluk varsa önceki örneği uzat.
          const tfdt = find(frag, 'tfdt', traf.body, traf.end);
          const t = tfdt ? (frag[tfdt.body] === 1 ? u64(dv, tfdt.body + 4) : dv.getUint32(tfdt.body + 4)) : tr.clock;
          if (tr.first === null) {
            tr.first = t;
            tr.clock = t;
          } else if (t > tr.clock && t - tr.clock < 10 * tr.timescale && tr.durations.length) {
            tr.durations[tr.durations.length - 1] += t - tr.clock;
            tr.clock = t;
          }

          let dataPos = base;
          for (const trun of children(frag, traf.body, traf.end)) {
            if (trun.type !== 'trun') continue;
            const signed = frag[trun.body] === 1;
            const rf = dv.getUint32(trun.body) & 0xffffff;
            const n = dv.getUint32(trun.body + 4);
            let p = trun.body + 8;
            if (rf & 0x1) {
              dataPos = base + dv.getInt32(p);
              p += 4;
            }
            let firstFlags = null;
            if (rf & 0x4) {
              firstFlags = dv.getUint32(p);
              p += 4;
            }
            const runStart = dataPos;
            for (let i = 0; i < n; i++) {
              let dur = dDur;
              let size = dSize;
              let flags = i === 0 && firstFlags !== null ? firstFlags : dFlags;
              let cto = 0;
              if (rf & 0x100) {
                dur = dv.getUint32(p);
                p += 4;
              }
              if (rf & 0x200) {
                size = dv.getUint32(p);
                p += 4;
              }
              if (rf & 0x400) {
                flags = dv.getUint32(p);
                p += 4;
              }
              if (rf & 0x800) {
                cto = signed ? dv.getInt32(p) : dv.getUint32(p);
                p += 4;
              }
              tr.durations.push(dur);
              tr.sizes.push(size);
              tr.ctos.push(cto);
              if (cto) tr.hasCto = true;
              if (cto < 0) tr.signedCto = true;
              if (tr.handler !== 'vide' || !(flags & 0x10000)) tr.sync.push(tr.sizes.length);
              tr.clock += dur;
              dataPos += size;
            }
            if (n) pending.push({ tr, start: runStart, end: dataPos, n });
          }
          prevEnd = dataPos;
        }
      } else if (b.type === 'mdat') {
        for (const r of pending) {
          if (r.start < b.body || r.end > b.end) throw new Error('Örnek verisi mdat dışında');
          r.tr.chunks.push({ off: cursor + (r.start - b.body), n: r.n });
        }
        pending = [];
        payloads.push(frag.subarray(b.body, b.end));
        cursor += b.end - b.body;
      }
    }
    if (pending.length) throw new Error('mdat eksik');
  }

  const live = [...tracks.values()].filter((t) => t.sizes.length);
  if (!live.length) throw new Error('Örnek bulunamadı');
  const minStart = Math.min(...live.map((t) => t.first / t.timescale));

  const buildMoov = (base) => {
    let movieDur = 0;
    const traks = live.map((t) => {
      const mediaDur = t.durations.reduce((a, d) => a + d, 0);
      const delay = Math.round((t.first / t.timescale - minStart) * info.timescale);
      const shown = Math.round((mediaDur / t.timescale) * info.timescale);
      movieDur = Math.max(movieDur, delay + shown);

      const stsc = [];
      let prevN = -1;
      t.chunks.forEach((c, i) => {
        if (c.n !== prevN) stsc.push(i + 1, c.n, 1);
        prevN = c.n;
      });
      const stts = rle(t.durations);
      const co64 = [];
      for (const c of t.chunks) {
        const off = base + c.off;
        co64.push(Math.floor(off / 2 ** 32), off % 2 ** 32);
      }

      const stbl = [t.stsd, table('stts', [0, stts.length / 2], stts)];
      if (t.hasCto) {
        const ctts = rle(t.ctos);
        stbl.push(table('ctts', [t.signedCto ? 0x01000000 : 0, ctts.length / 2], ctts));
      }
      if (t.sync.length !== t.sizes.length) stbl.push(table('stss', [0, t.sync.length], t.sync));
      stbl.push(
        table('stsc', [0, stsc.length / 3], stsc),
        table('stsz', [0, 0, t.sizes.length], t.sizes),
        table('co64', [0, t.chunks.length], co64)
      );

      const parts = [withDuration(t.tkhd, 'tkhd', delay + shown)];
      if (delay > 0) {
        // Boş başlangıç düzenlemesi: bu iz diğerinden geç başlıyor (ses/görüntü eşzamanı).
        parts.push(box('edts', table('elst', [0, 2], [delay, -1, 0x10000, shown, 0, 0x10000])));
      }
      parts.push(
        box('mdia', withDuration(t.mdhd, 'mdhd', mediaDur), t.hdlr, box('minf', ...t.minfHead, box('stbl', ...stbl)))
      );
      return box('trak', ...parts);
    });
    return box('moov', withDuration(info.mvhd, 'mvhd', movieDur), ...traks);
  };

  const ftyp = box('ftyp', new TextEncoder().encode('isom'), words([0x200]), new TextEncoder().encode('isomiso2avc1mp41'));
  const big = cursor + 8 > 0xffffffff;
  const mdatHead = new Uint8Array(big ? 16 : 8);
  const mdv = view(mdatHead);
  mdatHead.set([0x6d, 0x64, 0x61, 0x74], 4); // 'mdat'
  if (big) {
    mdv.setUint32(0, 1);
    mdv.setUint32(8, Math.floor((cursor + 16) / 2 ** 32));
    mdv.setUint32(12, (cursor + 16) % 2 ** 32);
  } else {
    mdv.setUint32(0, cursor + 8);
  }

  // moov boyutu ofset değerlerinden bağımsız (co64 sabit genişlik): önce ölç, sonra gerçek ofsetle üret.
  const moovSize = buildMoov(0).byteLength;
  const moov = buildMoov(ftyp.byteLength + moovSize + mdatHead.byteLength);
  return [ftyp, moov, mdatHead, ...payloads];
}
