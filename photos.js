/* Photos on stops, kept on this phone (IndexedDB), never in the trip itself. Each is { id, stop, at, blob }, found by its
 * stop's id. A video also has film: true, and video: the film itself (blob is a still picture from it).
 * trips.js sends the shared ones to the group (runPosts) and keeps the group's here too, marked from: true.
 * Also makes the photo file for slides: one PDF, a photo to a page, each with a heading (NotebookLM reads it as one source).
 * Exposes window.TPPhotos. */
(() => {
  'use strict';
  const DB = 'tp-photos', ST = 'photos', MAX = 10; // photos and videos for one stop
  const MAX_VIDEO = 100 * 1024 * 1024, PART = 3 * 1024 * 1024; // bytes; a video is sent in parts (relay/worker.js: MAX_PARTS)
  let dbp = null;
  function db() {
    if (!dbp) {
      dbp = new Promise((res, rej) => {
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(ST, { keyPath: 'id' }).createIndex('stop', 'stop');
        r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); dbp = null; }; r.result.onclose = () => { dbp = null; }; res(r.result); };
        r.onerror = () => rej(r.error);
      });
      dbp.catch(() => { dbp = null; }); // try again next time
    }
    return dbp;
  }
  async function run(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const tx = d.transaction(ST, mode), q = fn(tx.objectStore(ST));
      tx.oncomplete = () => res(q && q.result); tx.onerror = tx.onabort = () => rej(tx.error || new Error('Could not save.'));
    });
  }
  const byTime = (a, b) => a.at - b.at;
  const list = async (stop) => (await run('readonly', (s) => s.index('stop').getAll(stop))).sort(byTime);
  // Every photo of these stops: a Map from stop id to its photos.
  async function forStops(ids) {
    const want = new Set(ids), out = new Map();
    (await run('readonly', (s) => s.getAll())).sort(byTime).forEach((p) => { if (want.has(p.stop)) out.set(p.stop, (out.get(p.stop) || []).concat(p)); });
    return out;
  }
  let last = 0;
  async function add(stop, blob, video) {
    last = Math.max(Date.now(), last + 1); // several picked at once keep their order
    const p = { id: 'p' + last.toString(36) + Math.random().toString(36).slice(2, 7), stop, at: last, blob, ...(video ? { film: true, video } : {}) };
    await run('readwrite', (s) => s.put(p));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // ask the phone not to clear them
    return p;
  }
  const get = (id) => run('readonly', (s) => s.get(id));
  const put = (p) => run('readwrite', (s) => s.put(p));
  // Which stop each one is at: a Map from its id.
  const where = async () => new Map((await run('readonly', (s) => s.getAll())).map((p) => [p.id, p.stop]));
  const remove = (id) => run('readwrite', (s) => s.delete(id));
  // Photos whose stop is gone wait 60 days (the stop or its trip may be brought back), then go.
  async function sweep(ids) {
    const have = new Set(ids), now = Date.now();
    const all = await run('readonly', (s) => s.getAll());
    for (const p of all) {
      if (have.has(p.stop)) { if (p.lost) { delete p.lost; await run('readwrite', (s) => s.put(p)); } }
      else if (!p.lost) { p.lost = now; await run('readwrite', (s) => s.put(p)); }
      else if (now - p.lost > 60 * 864e5) await remove(p.id);
    }
  }

  /* ---------- videos ---------- */
  const isVideo = (f) => /^video\//.test(f.type) || (!f.type && /\.(mp4|m4v|mov|webm|3gp)$/i.test(f.name || ''));
  const wait = (el, ev, ms) => new Promise((res, rej) => { el.addEventListener(ev, res, { once: true }); el.addEventListener('error', () => rej(new Error('video')), { once: true }); setTimeout(() => rej(new Error('slow')), ms); });
  const drawn = (c) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not draw it.'))), 'image/jpeg', 0.85));
  // A picture from the start of a video. When the phone cannot draw it: a plain dark card, as it may still play elsewhere.
  async function still(file) {
    const c = document.createElement('canvas'), g = c.getContext('2d'), v = document.createElement('video'), url = URL.createObjectURL(file);
    try {
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
      const ready = wait(v, 'loadeddata', 8000); v.load(); v.play().catch(() => {}); // an iPhone loads nothing until it plays
      await ready; v.pause();
      if (v.duration > 1) { const there = wait(v, 'seeked', 4000); v.currentTime = 0.5; await there.catch(() => {}); }
      const k = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
      c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
      g.drawImage(v, 0, 0, c.width, c.height);
      return await drawn(c);
    } catch (e) {
      c.width = c.height = 600; g.fillStyle = '#2b3a42'; g.fillRect(0, 0, 600, 600);
      g.fillStyle = '#fff'; g.font = '600 72px sans-serif'; g.textAlign = 'center'; g.fillText('Video', 300, 325);
      return drawn(c);
    } finally { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
  }
  // Phones write where a video was taken into the file (MP4 and MOV: the boxes udta, meta and uuid). They are blanked in
  // place, as "free" boxes of the same size, so nothing else in the file moves. Other kinds of file come back as they are.
  const PLACE = new Set(['udta', 'meta', 'uuid']);
  function blank(b, from, to) { // the boxes inside moov, and inside each of its tracks
    const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let at = from; at + 8 <= to;) {
      const size = d.getUint32(at) || to - at, type = String.fromCharCode(...b.subarray(at + 4, at + 8)), end = at + size;
      if (size < 8 || end > to) return;
      if (PLACE.has(type)) { b.set([102, 114, 101, 101], at + 4); b.fill(0, at + 8, end); } else if (type === 'trak') blank(b, at + 8, end);
      at = end;
    }
  }
  async function noPlace(file) {
    const out = [];
    for (let at = 0; at < file.size;) {
      const h = new Uint8Array(await file.slice(at, at + 16).arrayBuffer()), d = new DataView(h.buffer);
      if (h.length < 8) { out.push(file.slice(at)); break; }
      const type = String.fromCharCode(...h.subarray(4, 8)); let size = d.getUint32(0);
      if (!at && type !== 'ftyp' && type !== 'moov' && type !== 'mdat' && type !== 'wide' && type !== 'free') return file; // not this kind of file
      if (size === 1 && h.length === 16) size = d.getUint32(8) * 2 ** 32 + d.getUint32(12); else if (!size) size = file.size - at;
      if (size < 8) { out.push(file.slice(at)); break; }
      const end = Math.min(at + size, file.size);
      if (type === 'moov') { const b = new Uint8Array(await file.slice(at, end).arrayBuffer()); blank(b, 8, b.length); out.push(b); }
      else if (PLACE.has(type)) { const b = new Uint8Array(await file.slice(at, end).arrayBuffer()); b.set([102, 114, 101, 101], 4); b.fill(0, 8); out.push(b); }
      else out.push(file.slice(at, end));
      at = end;
    }
    return new Blob(out, { type: file.type || 'video/mp4' });
  }

  // One page: the heading above the photo, drawn as a picture so any language's letters work.
  async function page(blob, title) {
    const bmp = await createImageBitmap(blob), W = 1400, pad = 40;
    const k = Math.min((W - 2 * pad) / bmp.width, 1400 / bmp.height), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
    const c = document.createElement('canvas'); c.width = W;
    const g = c.getContext('2d'), font = '600 44px sans-serif', lines = [''];
    g.font = font;
    title.split(/\s+/).forEach((t) => { const i = lines.length - 1, next = lines[i] ? lines[i] + ' ' + t : t; if (lines[i] && g.measureText(next).width > W - 2 * pad) lines.push(t); else lines[i] = next; });
    const top = pad + lines.length * 56 + 14;
    c.height = top + h + pad; // clears the canvas, so the font is set again
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, c.height);
    g.fillStyle = '#222'; g.font = font; g.textBaseline = 'top';
    lines.forEach((t, i) => g.fillText(t, pad, pad + i * 56));
    g.drawImage(bmp, Math.round((W - w) / 2), top, w, h);
    if (bmp.close) bmp.close();
    const out = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
    if (!out) throw new Error('Could not draw a photo.');
    return { w: W, h: c.height, data: new Uint8Array(await out.arrayBuffer()) };
  }
  // items: [{ blob, title }]. A plain PDF: each page is one JPEG.
  async function pdf(items, step) {
    const parts = [], at = [], enc = new TextEncoder();
    let len = 0;
    const put = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); len += b.length; };
    const obj = (n, head, data) => { at[n] = len; put(n + ' 0 obj\n' + head); if (data) { put('\nstream\n'); put(data); put('\nendstream'); } put('\nendobj\n'); };
    put('%PDF-1.4\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Count ' + items.length + ' /Kids [' + items.map((_, i) => 3 + i * 3 + ' 0 R').join(' ') + '] >>');
    for (let i = 0; i < items.length; i++) {
      if (step) step(i + 1, items.length);
      const p = await page(items[i].blob, items[i].title), n = 3 + i * 3, w = p.w / 2, h = p.h / 2;
      const draw = enc.encode('q ' + w + ' 0 0 ' + h + ' 0 0 cm /P Do Q');
      obj(n, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h + '] /Resources << /XObject << /P ' + (n + 2) + ' 0 R >> >> /Contents ' + (n + 1) + ' 0 R >>');
      obj(n + 1, '<< /Length ' + draw.length + ' >>', draw);
      obj(n + 2, '<< /Type /XObject /Subtype /Image /Width ' + p.w + ' /Height ' + p.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + p.data.length + ' >>', p.data);
    }
    const start = len, size = 3 + items.length * 3;
    put('xref\n0 ' + size + '\n0000000000 65535 f \n' + Array.from({ length: size - 1 }, (_, i) => String(at[i + 1]).padStart(10, '0') + ' 00000 n \n').join(''));
    put('trailer\n<< /Size ' + size + ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n');
    return new Blob(parts, { type: 'application/pdf' });
  }
  window.TPPhotos = { MAX, MAX_VIDEO, PART, list, forStops, get, put, where, add, remove, sweep, pdf, isVideo, still, noPlace };
})();
