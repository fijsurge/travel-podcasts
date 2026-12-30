/* Reading and writing ease, for every screen (the rules are in CLAUDE.md, "Accessibility").
 * - Icons: every button gets an icon from icons/sprite.svg (Lucide), picked from its words by ICON_RULES, so
 *   buttons made later by app.js and trips.js get one too. data-icon="name" on a button picks it by hand;
 *   data-icon="none" leaves it out (list rows and cards that open something, not actions).
 * - Reading settings: text size, font, spacing and background tint, saved on this phone ("tp.reading").
 *   index.html applies them in <head> before anything draws; this file wires the controls in Settings.
 * - Speaking instead of typing: a microphone button on text fields where the browser can turn speech into text;
 *   elsewhere a hint to use the keyboard's own microphone.
 * Loads before app.js. Exposes window.TPUI. */
(() => {
  'use strict';
  const SPRITE = 'icons/sprite.svg';
  const NS = 'http://www.w3.org/2000/svg';

  /* ---------- icons ---------- */
  function ico(name, cls) {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('class', 'ico' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true'); s.setAttribute('focusable', 'false');
    s.dataset.icon = name;
    const u = document.createElementNS(NS, 'use'); u.setAttribute('href', SPRITE + '#' + name);
    s.append(u);
    return s;
  }
  // Words on a button (or its aria-label) to icon. First match wins, so the specific comes before the general.
  // Add a rule when a new button falls through to the fallback (the console says which).
  const ICON_RULES = [
    [/^(✕|×|x)$/i, 'x'], [/^clear the search/i, 'x'], [/^↑$/, 'arrow-up'], [/^↓$/, 'arrow-down'], [/^(⋯|…|\.\.\.)$/, 'ellipsis'],
    [/read (it |this |the day )?aloud|stop reading/i, 'volume-2'], [/^(speak|stop listening)/i, 'mic'],
    [/saved stop|another trip/i, 'bookmark'],
    [/calendar file|apple calendar|google calendar|add to calendar/i, 'calendar-plus'],
    [/subscribe/i, 'calendar-sync'], [/stop the calendar/i, 'calendar-x'], [/^calendar/i, 'calendar'],
    [/new link|invite link/i, 'link'], [/^invite/i, 'share-2'], [/^copy|copied/i, 'copy'],
    [/^(send|sending)/i, 'send'], [/report a problem|^report/i, 'flag'],
    [/ask claude|ask for something different|bring in an itinerary|import an itinerary|make episodes/i, 'sparkles'],
    [/check places|checking places/i, 'badge-check'],
    [/^slides|make slides|storybook/i, 'book-open'], [/open notebooklm/i, 'globe'],
    [/running behind|rework|min late/i, 'alarm-clock'], [/fit it back in|better time/i, 'clock'],
    [/^get ready to|what to pack|packing list/i, 'luggage'],
    [/where you (stay|are staying)/i, 'bed-double'],
    [/^rate\b/i, 'smile'],
    [/mark as visited|^visited/i, 'check'], [/^change plans/i, 'arrow-left-right'], [/put back on the list|bring back|^undo/i, 'undo-2'], [/^skip/i, 'redo-dot'],
    [/clear all check-offs/i, 'rotate-ccw'], [/missing map pins|search for all of them/i, 'map-pin'],
    [/directions/i, 'navigation'], [/walk, bus or taxi/i, 'bus'], [/start the walk/i, 'footprints'],
    [/show where i am|back to what's playing/i, 'locate-fixed'], [/turn off location/i, 'map-pin-off'], [/remove the location/i, 'map-pin-off'],
    [/full screen/i, 'maximize'], [/save map|download|save for the trip|save for offline|saved on this phone/i, 'download'],
    [/save a copy/i, 'download'], [/open a trip file|^open$/i, 'folder-open'], [/document or photo/i, 'paperclip'],
    [/^(delete|clear the queue|remove)/i, 'trash-2'], [/^(edit|rename)/i, 'pencil'],
    [/new trip|new playlist|new episode|add a stop|add an episode|^add\b|^＋/i, 'plus'],
    [/^mark as listened/i, 'check'], [/^mark as not listened/i, 'undo-2'],
    [/^hide listened/i, 'eye-off'], [/^show \d+ listened/i, 'eye'],
    [/^(play|listen|resume)/i, 'play'], [/^pause/i, 'pause'], [/test this voice/i, 'volume-2'],
    [/^back to today/i, 'sun'], [/^website/i, 'globe'], [/^book\b/i, 'ticket'], [/look it up|^find|search/i, 'search'],
    [/^today/i, 'sun'], [/day view|day by day/i, 'calendar-days'],
    [/^more\b/i, 'ellipsis'], [/details|read all|see all/i, 'list'],
    [/check again|newest version|update now|refresh/i, 'refresh-cw'],
    [/save and test/i, 'plug-zap'], [/save and check/i, 'key-round'], [/share/i, 'share-2'],
    [/^untick all/i, 'list-x'], [/^tick all/i, 'list-checks'], [/recently deleted/i, 'archive-restore'],
    [/^(save|set)\b/i, 'save'], [/^(apply|add this trip|use the new plan|got it|done|close|ok)\b/i, 'check'],
    [/turn it down/i, 'thumbs-down'], [/^(cancel|no thanks|not now|decide later)/i, 'x'],
    [/^episodes$/i, 'headphones'], [/^playlists$/i, 'list-music'], [/hidden episode/i, 'eye'],
    [/^version/i, 'layers'], [/^conversation/i, 'messages-square'], [/^narrated/i, 'book-open'],
    [/follow audio/i, 'scroll-text'], [/(show|hide) script/i, 'file-text'], [/^up next/i, 'list-ordered'], [/^sleep/i, 'moon'],
    [/^route\b|route from/i, 'route'], [/google maps/i, 'map'],
    [/use my location/i, 'locate-fixed'], [/^allow/i, 'check'],
    [/chicago trip/i, 'flask-conical'], [/move .*earlier|move up/i, 'arrow-up'], [/move .*later|move down/i, 'arrow-down'],
    [/^move it/i, 'list-ordered'], [/^options for|more options/i, 'ellipsis'], [/remove from/i, 'x'],
    // a leg between stops says how you get there
    [/by taxi/i, 'car-taxi-front'], [/by car/i, 'car'], [/by bike/i, 'bike'], [/by bus|tram or train/i, 'bus'], [/walk|next door/i, 'footprints'],
  ];
  const FALLBACK = 'chevron-right';
  const SEL = 'button, a.opt, a.btn-sm, a.map-fab, a.linkish, a.place-link, a.wide-link';
  // Content rows and cards (they open something and show their own words) and controls that already draw an icon.
  const SKIP = '.tile > button, .day-card, .day-row, .strip-btn, .cl-card, .trip-open, .tick, .st-main, .row-title, .cont-card, .hit, .mini-open, .trip-ep, .chip-btn, .ch-list button, .t-btn, .leaflet-container *, .tabbar *, [data-icon="none"]';
  const wordsOf = (el) => {
    const first = el.classList.contains('opt') ? el.querySelector(':scope > span:not(.ico)') : null;
    return ((first || el).textContent || '').replace(/\s+/g, ' ').trim();
  };
  function pick(el) {
    if (el.dataset.icon) return el.dataset.icon;
    const words = wordsOf(el), label = el.getAttribute('aria-label') || el.title || '';
    for (const t of [words, label]) {
      if (!t) continue;
      const hit = ICON_RULES.find(([re]) => re.test(t));
      if (hit) return hit[1];
    }
    if (words || label) console.info('ui.js: no icon rule for "' + (words || label) + '"; add one to ICON_RULES.');
    return FALLBACK;
  }
  function decorate(el) {
    if (!el.isConnected || el.matches(SKIP)) return;
    if (el.querySelector(':scope > svg:not(.ico), :scope > .ico:not(svg), :scope > span > svg:not(.ico)')) return; // draws its own icon
    const words = wordsOf(el);
    // Buttons that are values to choose from (stop numbers, speeds like "1.5×") show the number, not an icon.
    if (/^[\d.,:×\s]+$/.test(words) && /\d/.test(words) && !el.dataset.icon) return;
    // A button that is only a symbol (✕, ↑, ⋯) becomes just the icon; its aria-label already says what it does.
    if (words && words.length <= 2 && /^[^\p{L}\p{N}]+$/u.test(words) && !el.querySelector('.ico')) {
      if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', el.title || 'Option');
      const name = pick(el);
      el.dataset.icon = name; // the symbol is gone now, so keep the choice
      el.textContent = ''; el.append(ico(name)); el.classList.add('has-ico', 'ico-only');
      return;
    }
    const name = pick(el), own = el.querySelector(':scope > svg.ico');
    if (own && own.dataset.icon === name) return;
    if (own) own.remove();
    // A leading "＋" in the words is replaced by the plus icon.
    const tn = el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild : null;
    if (tn && /^\s*＋\s*/.test(tn.nodeValue)) tn.nodeValue = tn.nodeValue.replace(/^\s*＋\s*/, '');
    el.prepend(ico(name));
    el.classList.add('has-ico');
  }
  const queue = new Set();
  let queued = false;
  function soon(el) {
    queue.add(el);
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; const list = [...queue]; queue.clear(); list.forEach(decorate); });
  }
  function scan(root) {
    if (!(root instanceof Element)) return;
    // Buttons this adds (read aloud, microphone) come first, so the icon pass below includes them.
    root.querySelectorAll('.sheet > h2').forEach(addSheetSay);
    root.querySelectorAll('textarea, input').forEach(addMic);
    if (root.matches('textarea, input')) addMic(root);
    if (root.matches(SEL)) soon(root);
    root.querySelectorAll(SEL).forEach(soon);
  }

  /* ---------- reading settings ---------- */
  const READ_DEFAULT = { size: 'm', font: 'atkinson', spacing: 'normal', tint: 'none' };
  const READ_OPTS = { size: ['s', 'm', 'l', 'xl'], font: ['atkinson', 'lexend', 'system'], spacing: ['normal', 'wide'], tint: ['none', 'cream', 'blue', 'green', 'peach'] };
  function reading() {
    let r = {};
    try { r = JSON.parse(localStorage.getItem('tp.reading') || '{}') || {}; } catch (e) { /* blocked */ }
    const out = {};
    Object.keys(READ_DEFAULT).forEach((k) => { out[k] = READ_OPTS[k].includes(r[k]) ? r[k] : READ_DEFAULT[k]; });
    return out;
  }
  function applyReading(r) {
    const h = document.documentElement;
    Object.keys(r).forEach((k) => { h.dataset['read' + k[0].toUpperCase() + k.slice(1)] = r[k]; });
  }
  function wireReading() {
    const r = reading();
    Object.keys(READ_DEFAULT).forEach((k) => {
      const sel = document.getElementById('rd-' + k);
      if (!sel) return;
      sel.value = r[k];
      sel.addEventListener('change', () => {
        r[k] = sel.value;
        try { localStorage.setItem('tp.reading', JSON.stringify(r)); } catch (e) { /* blocked: still applies until reload */ }
        applyReading(r);
      });
    });
    const reset = document.getElementById('rd-reset');
    if (reset) reset.addEventListener('click', () => {
      Object.assign(r, READ_DEFAULT);
      try { localStorage.removeItem('tp.reading'); } catch (e) { /* blocked */ }
      applyReading(r);
      Object.keys(r).forEach((k) => { const s = document.getElementById('rd-' + k); if (s) s.value = r[k]; });
    });
    const hint = document.getElementById('rd-mic-hint');
    if (hint) hint.textContent = SR ? 'Tap the microphone in a text box to speak instead of typing.' : 'To speak instead of typing, tap the microphone on your keyboard.';
  }

  /* ---------- speaking instead of typing ---------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const TYPED = /^(text|search|)$/;
  let rec = null, recBtn = null;
  function toast(m) { if (window.TP && window.TP.showToast) window.TP.showToast(m); }
  function stopListening() {
    if (rec) { try { rec.stop(); } catch (e) { /* already stopped */ } }
  }
  function listen(field, b) {
    if (rec) { const same = recBtn === b; stopListening(); if (same) return; }
    const r = new SR();
    r.lang = navigator.language || 'en-US';
    r.interimResults = true; r.continuous = false;
    const before = field.value, gap = before && !/\s$/.test(before) ? ' ' : '';
    r.onresult = (e) => {
      let said = '';
      for (let i = 0; i < e.results.length; i++) said += e.results[i][0].transcript;
      field.value = before + gap + said.trim();
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('The microphone is blocked. Allow it for this site, or use your keyboard’s microphone.');
      else if (e.error === 'no-speech') toast('Didn’t hear anything. Tap the microphone and try again.');
      else if (e.error !== 'aborted') toast('Could not listen just now. Use your keyboard’s microphone instead.');
    };
    r.onend = () => {
      if (rec === r) { rec = null; recBtn = null; }
      b.setAttribute('aria-pressed', 'false'); b.setAttribute('aria-label', 'Speak instead of typing');
    };
    rec = r; recBtn = b;
    b.setAttribute('aria-pressed', 'true'); b.setAttribute('aria-label', 'Stop listening');
    try { r.start(); } catch (e) { r.onend(); toast('Could not start the microphone.'); }
  }
  function addMic(field) {
    if (!SR || field.dataset.mic === 'off' || field.readOnly || field.dataset.micDone) return;
    if (field.tagName === 'INPUT' && !TYPED.test(field.getAttribute('type') || '')) return;
    field.dataset.micDone = '1';
    // A field that already sits in its own positioned box (class "mic-host", like place search with its clear
    // button) gets the microphone in that box; any other is wrapped in one.
    let wrap = field.parentElement;
    if (!wrap.classList.contains('mic-host')) {
      wrap = document.createElement('span');
      wrap.className = 'mic-wrap' + (field.tagName === 'TEXTAREA' ? ' area' : '');
      field.replaceWith(wrap); wrap.append(field);
    }
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mic-btn'; b.dataset.icon = 'mic';
    b.setAttribute('aria-label', 'Speak instead of typing'); b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', (e) => { e.preventDefault(); listen(field, b); field.focus({ preventScroll: true }); });
    wrap.append(b);
  }

  /* ---------- read a sheet aloud: a speaker button beside each sheet's title ---------- */
  // What is on screen in the sheet, in order: headings, text, and the words of option buttons; not form values.
  function sheetWords(sheet) {
    const out = [];
    const w = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const el = n.parentElement;
        if (!n.nodeValue.trim() || !el || el.closest('select, option, textarea, script, style, .say-btn, .mic-btn, [hidden]')) return NodeFilter.FILTER_REJECT;
        const b = el.closest('button');
        if (b && !b.classList.contains('opt')) return NodeFilter.FILTER_REJECT;
        return el.getClientRects().length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let last = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const block = n.parentElement.closest('p, li, h2, h3, label, .opt span, .opt small, div') || n.parentElement;
      const t = n.nodeValue.replace(/\s+/g, ' ').trim();
      if (block === last) out[out.length - 1] += ' ' + t; else out.push(t);
      last = block;
    }
    return out.map((t) => (/[.!?:]$/.test(t) ? t : t + '.')).join(' ');
  }
  function addSheetSay(h2) {
    if (h2.querySelector(':scope > .say-btn') || !window.TP || !window.TP.speakBtn) return;
    h2.classList.add('has-say');
    h2.append(window.TP.speakBtn(() => sheetWords(h2.closest('.sheet')), 'Read this aloud'));
  }

  /* ---------- start ---------- */
  function start() {
    applyReading(reading());
    wireReading();
    scan(document.body);
    new MutationObserver((muts) => {
      muts.forEach((m) => {
        if (m.type === 'characterData') { const el = m.target.parentElement && m.target.parentElement.closest(SEL); if (el) soon(el); return; }
        const el = m.target.closest && m.target.closest(SEL);
        if (el) soon(el);
        if (m.target.matches && m.target.matches('.sheet > h2')) addSheetSay(m.target); // its words were replaced
        m.addedNodes.forEach((n) => scan(n));
      });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    document.addEventListener('close', stopListening, true); // a dialog closing stops the microphone
    // app.js provides reading aloud (window.TP) once it has started: add the sheet buttons then.
    const waitTP = setInterval(() => { if (window.TP && window.TP.speakBtn) { clearInterval(waitTP); document.querySelectorAll('.sheet > h2').forEach(addSheetSay); } }, 200);
  }
  window.TPUI = { ico, decorate, reading, canListen: !!SR, stopListening };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
