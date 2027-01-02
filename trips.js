/* Trips: plan a trip as days of stops, tick stops off on the day, and rework the rest of a day when plans slip.
 * Phase 1 keeps every trip on this phone (localStorage "tp.trips"). Nothing here needs a connection except map
 * tiles and place search; check-offs and the reshuffle work offline.
 * Changes the app proposes (reworking a day, fitting a missed stop back in) are shown as suggestions that only
 * apply when you tap Apply, the same cards Claude's suggestions will use later. Every change can be undone. */
(() => {
  'use strict';
  const T = window.TP;
  if (!T) return;
  const { $, mk, store, showToast } = T;

  /* ---------- the data ---------- */
  const KINDS = {
    sight: { label: 'Sight', dur: 60, icon: 'landmark' },
    meal: { label: 'Meal', dur: 75, icon: 'utensils' },
    drinks: { label: 'Drinks', dur: 60, icon: 'martini' },
    booking: { label: 'Booking', dur: 90, icon: 'ticket' },
    travel: { label: 'Travel', dur: 30, icon: 'train-front' },
  };
  // How a stop looks (its colour, icon and word). A booked meal saved as a "booking" still looks like a meal.
  const FOOD = /\b(breakfast|brunch|lunch|dinner|supper|restaurant|steakhouse|bistro|afternoon tea)\b/i;
  const lookOf = (s) => (s.kind === 'booking' && FOOD.test(s.name) ? 'meal' : s.kind);
  // "Meal, booked": the kind, and whether its time can't move.
  const bookedWord = (s) => { const k = lookOf(s); return k === 'booking' ? '' : s.kind === 'booking' || (s.fixed && k !== 'travel') ? 'Booked' : s.fixed ? 'Set time' : ''; };
  const kindWords = (s) => [KINDS[lookOf(s)].label, bookedWord(s)].filter(Boolean);
  const PARTS = { '': 'Any time', morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };
  const PART_START = { morning: 9 * 60, afternoon: 13 * 60, evening: 18 * 60 };
  const DAY_START = 9 * 60;      // a day with no times starts here
  const DAY_END = 23 * 60;       // the reshuffle never plans past this
  const MEAL_DRIFT = 120;        // a meal with a time that would slip more than this is better skipped than eaten at the wrong hour
  const WALK_KMH = 4.5, DETOUR = 1.3; // straight-line distance times DETOUR, at walking pace
  const DURS = [15, 30, 45, 60, 75, 90, 120, 150, 180, 240, 300, 480];

  const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

  // How you get to a stop from the one before (Claude fills this in; you can set it on the stop).
  const MODES = { walk: { text: 'walk', g: 'walking' }, transit: { text: 'by bus, tram or train', g: 'transit' }, taxi: { text: 'by taxi or ride share', g: 'driving' }, car: { text: 'by car', g: 'driving' }, bike: { text: 'by bike', g: 'bicycling' } };
  function normGo(g) {
    if (!g || typeof g !== 'object') return null;
    const mode = MODES[g.mode] ? g.mode : '', min = num(g.min) && g.min > 0 ? Math.min(600, Math.round(g.min)) : 0, how = String(g.how || '').slice(0, 200);
    return mode || min || how ? { mode, min, how } : null;
  }
  // What a check of the place found: still open, closed for good, or not sure; its hours on the trip's days.
  function normCheck(c) {
    if (!c || typeof c !== 'object' || !['open', 'closed', 'unsure'].includes(c.status)) return null;
    const at = num(c.at) || Date.parse(c.at) || Date.now();
    return { status: c.status, at, hours: String(c.hours || '').slice(0, 160), note: String(c.note || '').slice(0, 240) };
  }
  // Ratings: any emojis, in the order picked, repeats allowed (stop.rate). The app gives them no meaning of its own.
  const EMOJI = /\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?[\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)*/gu;
  const RATE_MAX = 30;
  const emojisIn = (v) => String(v).match(EMOJI) || [];
  // stop.memo: what the family wants to remember about it. One text, with a blank line between memories (so phones on
  // an older version, which know one memory a stop, keep them all). memosOf() and joinMemos() turn it into a list and back.
  const MEMO_MAX = 12000, MEMOS_MAX = 10;
  const memosOf = (s) => String((s && s.memo) || '').split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
  const joinMemos = (list) => list.map((t) => t.trim().replace(/\n\s*\n/g, '\n')).filter(Boolean).join('\n\n').slice(0, MEMO_MAX).trim();
  const normRate = (r) => (Array.isArray(r) ? r.flatMap(emojisIn).slice(0, RATE_MAX) : []);
  // Shown first in the sheet, after the ones already used on trips. Only a shortcut: the keyboard has the rest.
  const QUICK = ['😀', '😍', '🤩', '😋', '😂', '😌', '😐', '🙁', '😴', '😡', '🤯', '🥳', '🍾', '🥂', '🍷', '🍺', '☕', '🍕', '🍰', '⭐', '❤️', '🔥', '👍', '👎', '🎉', '📸', '🎨', '🎵', '🌅', '🌊', '🌧️', '💸'];
  const goodUrl = (u) => (/^https?:\/\/[^\s"<>]+$/i.test(String(u || '').trim()) ? String(u).trim().slice(0, 500) : '');
  function normStop(s) {
    s = s || {};
    const lat = num(s.lat), lon = num(s.lon), rate = normRate(s.rate), memo = String(s.memo || '').trim().slice(0, MEMO_MAX);
    return {
      id: String(s.id || uid('s')),
      name: String(s.name || 'Untitled stop').slice(0, 80),
      kind: KINDS[s.kind] ? s.kind : 'sight',
      time: /^\d{2}:\d{2}$/.test(s.time || '') ? s.time : '',
      part: PARTS[s.part] != null ? s.part || '' : '',
      dur: num(s.dur) && s.dur > 0 ? Math.round(s.dur) : 0,
      fixed: !!s.fixed,
      lat: lat != null && lon != null ? lat : null,
      lon: lat != null && lon != null ? lon : null,
      where: s.where === 'undefined' ? '' : String(s.where || '').slice(0, 200), // an older version could save that word
      notes: String(s.notes || '').slice(0, 1000),
      status: s.status === 'done' || s.status === 'skipped' ? s.status : 'todo',
      at: num(s.at),
      url: goodUrl(s.url),
      book: s.book === 'needed' || s.book === 'recommended' ? s.book : '',
      go: normGo(s.go),
      check: normCheck(s.check),
      ...(s.cal === 'in' || s.cal === 'out' ? { cal: s.cal } : {}), // in or out of the trip calendar, whatever its rule says
      ...(s.keep === true ? { keep: true } : {}), // saved for another trip (openSaved)
      ...(rate.length ? { rate } : {}),
      ...(normRate(s.theirs).length ? { theirs: normRate(s.theirs) } : {}), // on a guest's phone: the family's rating
      ...(typeof s.by === 'string' && s.by.trim() ? { by: s.by.trim().slice(0, 30) } : {}), // the guest who added this stop
      ...(/^[a-f0-9]{20}$/.test(s.byId || '') ? { byId: s.byId } : {}),
      ...(Array.isArray(s.aka) && s.aka.length ? { aka: [...new Set(s.aka.map(String))].slice(0, 20) } : {}), // stops put together with this one (foldStop)
      ...(memo ? { memo } : {}),
      ...(num(s.off) != null ? { off: s.off } : {}), // minutes the phone's clock was ahead of UTC when it was ticked, so `at` reads right back home
    };
  }
  // The trip's calendar: which stops go in, an alert before each, and (once subscribed) the feed's secret key.
  const CAL_ONLY = { timed: 'Timed stops and fixed bookings', all: 'Every stop', fixed: 'Fixed bookings only' };
  function normCal(c) {
    if (!c || typeof c !== 'object') return undefined;
    return { on: !!c.on, key: /^[a-z0-9]{24,48}$/.test(c.key || '') ? c.key : '', only: CAL_ONLY[c.only] ? c.only : 'timed', alarm: [0, 10, 30, 60].includes(c.alarm) ? c.alarm : 0, notes: c.notes !== false, google: c.google === true }; // google: written straight into Google Calendar by the relay
  }
  function goodTz(z) {
    if (!z || typeof z !== 'string') return '';
    try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch (e) { return ''; }
  }
  const stayText = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 40).trim() : '');
  const setStay = (day, v) => { if (stayText(v)) day.stay = stayText(v); else delete day.stay; };
  // The packing list: items (left out while it is the usual list) and, for each day you move, what is ticked.
  const PACK = ['Chargers', 'Medicines', 'Passports', 'Look in the safe', 'Look under the bed'];
  const packList = (v) => [...new Set((Array.isArray(v) ? v : []).map(stayText).filter(Boolean))].slice(0, 40);
  function normPack(p) {
    if (!p || typeof p !== 'object') return undefined;
    const done = {};
    Object.entries(p.done && typeof p.done === 'object' ? p.done : {}).slice(0, 60).forEach(([k, v]) => { const l = packList(v); if (l.length) done[k] = l; });
    const items = Array.isArray(p.items) && asText(packList(p.items)) !== asText(PACK) ? packList(p.items) : undefined;
    return items || Object.keys(done).length ? { ...(items ? { items } : {}), done } : undefined;
  }
  const packItems = (trip) => (trip.pack && trip.pack.items) || PACK;
  const packTicks = (trip, day) => ((trip.pack && trip.pack.done[trip.days[day].id]) || []);
  const allPacked = (trip, day) => packItems(trip).every((x) => packTicks(trip, day).includes(x));
  function normTrip(t) {
    t = t || {};
    const days = Array.isArray(t.days) && t.days.length ? t.days : [{ stops: [] }];
    return {
      id: String(t.id || uid('t')),
      name: String(t.name || 'Untitled trip').slice(0, 60),
      start: /^\d{4}-\d{2}-\d{2}$/.test(t.start || '') ? t.start : todayISO(),
      days: days.slice(0, 60).map((d) => ({ id: String((d && d.id) || uid('d')), stops: ((d && d.stops) || []).map(normStop), ...(stayText(d && d.stay) ? { stay: stayText(d.stay) } : {}) })), // stay: the town you sleep in that night
      created: num(t.created) || Date.now(),
      updated: num(t.updated) || Date.now(),
      sample: t.sample === 'chicago' ? 'chicago' : undefined,
      checked: num(t.checked) || undefined,      // when Claude last checked the places
      checkAsked: num(t.checkAsked) || undefined, // when a check was last asked for (either phone)
      tz: goodTz(t.tz) || undefined,                // the time zone the trip's times are in (for calendars)
      cal: normCal(t.cal),
      brief: normBrief(t.brief),                    // Claude's storybook brief for NotebookLM slides
      pack: normPack(t.pack),
    };
  }
  function normBrief(b) {
    if (!b || typeof b !== 'object' || typeof b.text !== 'string' || !b.text.trim()) return undefined;
    return { text: b.text.slice(0, 40000), prompt: String(b.prompt || '').slice(0, 4000), at: num(b.at) || Date.now() };
  }

  let trips = (store.get('tp.trips', []) || []).map(normTrip);
  function save(trip) {
    if (trip) trip.updated = Date.now();
    if (!store.set('tp.trips', trips)) showToast('This phone has no free storage for that change.');
    window.dispatchEvent(new Event('tp-trips')); // Home shows this trip's episodes
    syncSoon(1500);
  }
  const tripById = (id) => trips.find((t) => t.id === id);

  /* ---------- dates and times ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  function todayISO() { return iso(new Date()); }
  const parseISO = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parseISO(s); d.setDate(d.getDate() + n); return iso(d); };
  const dayDate = (trip, i) => addDays(trip.start, i);
  const dayLabel = (s, opts) => parseISO(s).toLocaleDateString([], opts || { weekday: 'short', day: 'numeric', month: 'short' });
  const hm = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const hhmm = (m) => pad(Math.floor(m / 60) % 24) + ':' + pad(Math.round(m) % 60);
  const clock = (m) => new Date(2000, 0, 1, 0, Math.round(m)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
  const durText = (m) => (m < 60 ? m + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : ''));
  const todayIndex = (trip) => { const i = Math.round((parseISO(todayISO()) - parseISO(trip.start)) / 864e5); return i >= 0 && i < trip.days.length ? i : -1; };
  function tripDates(trip) {
    const a = dayLabel(trip.start, { day: 'numeric', month: 'short' });
    if (trip.days.length === 1) return dayLabel(trip.start, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    return a + ' to ' + dayLabel(dayDate(trip, trip.days.length - 1), { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /* ---------- planning: when each stop happens ---------- */
  const durOf = (s) => s.dur || KINDS[s.kind].dur;
  const hasLoc = (s) => s.lat != null && s.lon != null;
  function metres(a, b) {
    const R = 6371000, r = Math.PI / 180;
    const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  // Minutes to get from a to b on foot. A "travel" stop (a cab, a ferry) carries its own time, so legs touching it are free.
  function travelMin(a, b) {
    if (!a || !b) return 0;
    if (b.go && b.go.min) return b.go.min; // a time someone (or Claude) set for this leg
    if (b.go && b.go.mode && b.go.mode !== 'walk' && hasLoc(a) && hasLoc(b)) return modeMin(a, b, b.go.mode);
    if (a.kind === 'travel' || b.kind === 'travel') return 0;
    if (!hasLoc(a) || !hasLoc(b)) return 10;
    const min = (metres(a, b) * DETOUR / 1000) / WALK_KMH * 60;
    return min < 2 ? 0 : Math.max(5, Math.ceil(min / 5) * 5);
  }
  // A rough door-to-door time for a leg in each mode (no paid routing service): city speeds, plus waiting for a bus
  // or a taxi. Google Maps (the Directions link) gives the real time, which can be typed in on the leg.
  const MODE_KMH = { transit: 14, taxi: 22, car: 25, bike: 13 }, MODE_WAIT = { transit: 10, taxi: 5, car: 5, bike: 0 };
  function modeMin(a, b, mode) {
    const km = metres(a, b) * DETOUR / 1000;
    if (!MODE_KMH[mode]) return Math.max(5, Math.ceil((km / WALK_KMH * 60) / 5) * 5);
    return Math.max(5, Math.ceil((km / MODE_KMH[mode] * 60 + MODE_WAIT[mode]) / 5) * 5);
  }
  const wantOf = (s) => (s.time ? hm(s.time) : s.part ? PART_START[s.part] : null);
  // Lays the stops out in order. from = minutes since midnight to start from, or null to start at the first stop's own time.
  // A fixed stop with a time always happens at that time (late > 0 says by how much you would miss it);
  // a flexible stop happens at its time or, if you are running behind, as soon as you get there.
  // prev = where you are now (the last stop you finished), so the first walk is counted too.
  function schedule(stops, from, prev) {
    let cur = from; prev = prev || null;
    return stops.map((s) => {
      const travel = prev ? travelMin(prev, s) : 0;
      const arrive = cur == null ? null : cur + travel;
      const want = wantOf(s);
      let start;
      if (arrive == null) start = want != null ? want : DAY_START;
      else if (s.fixed && s.time) start = want;
      else start = want != null ? Math.max(arrive, want) : arrive;
      const late = arrive != null && s.fixed && s.time ? Math.max(0, arrive - want) : 0;
      const row = { s, travel, start, end: start + durOf(s), late };
      cur = row.end; prev = s;
      return row;
    });
  }
  // Where a stop belongs in a day, from its time: an index into the day's other stops. A stop already in the day
  // (at index was) stays put while its time still fits there. "Afternoon" goes after the day's other afternoon stops.
  // With no time: straight after the last visited stop when the day is today (you are there now), otherwise last.
  const PART_END = { morning: PART_START.afternoon, afternoon: PART_START.evening, evening: 24 * 60 };
  function slotFor(trip, di, s, was) {
    const rest = trip.days[di].stops.filter((x) => x.id !== s.id);
    const late = (m) => (m < 180 ? m + 24 * 60 : m); // 12:30 AM ends the day, it does not start it
    const starts = schedule(rest, null).map((r) => (r.s.time ? late(hm(r.s.time)) : r.start));
    const want = s.time ? late(hm(s.time)) : s.part ? PART_END[s.part] - 1 : null;
    if (was != null) {
      const from = s.time ? want : s.part ? PART_START[s.part] : 0;
      const set = (x) => (x.time ? late(hm(x.time)) : null);
      if (want == null || rest.every((x, i) => set(x) == null || (i < was ? set(x) <= want : set(x) >= from))) return was;
    }
    if (want == null) {
      if (dayDate(trip, di) !== todayISO()) return rest.length;
      const k = rest.map((x) => x.status === 'done').lastIndexOf(true);
      return k < 0 ? rest.length : k + 1;
    }
    const at = starts.findIndex((m) => m > want);
    return at < 0 ? rest.length : at;
  }
  // Puts a stop in a day at an index into that day's other stops, taking it out of wherever it was.
  function placeStop(trip, s, di, at) {
    const f = findStop(trip, s.id);
    if (f) trip.days[f.d].stops.splice(f.i, 1);
    trip.days[di].stops.splice(at, 0, s);
  }
  const todo = (day) => day.stops.filter((s) => s.status === 'todo');
  const lastDone = (day) => day.stops.filter((s) => s.status === 'done').pop() || null;
  // When the rest of a day starts: now, once a day under way is today; otherwise when the last finished stop ends
  // as planned; or null (each stop at its own time) when nothing is done yet.
  function restFrom(trip, di) {
    const day = trip.days[di], left = todo(day);
    if (dayDate(trip, di) === todayISO()) {
      const first = schedule(left, null)[0];
      return lastDone(day) || (first && nowMin() > first.start) ? nowMin() : null;
    }
    const ld = lastDone(day);
    if (!ld) return null;
    const row = schedule(day.stops, null).find((r) => r.s === ld);
    return row ? row.end : null;
  }

  /* ---------- suggestions the app makes on the day ---------- */
  // An op is one change: { type: 'retime' | 'move' | 'place' | 'skip', stopId, ... , text, why }.
  // Running behind: push flexible times later; when a fixed stop would be missed, move flexible stops before it
  // to the next day (sights before meals, the latest first), and say so when even that is not enough.
  function reworkDay(trip, di, from) {
    const day = trip.days[di], here = lastDone(day);
    let keep = todo(day);
    const dropped = [], warnings = [];
    for (let guard = 0; guard < 60; guard++) {
      const sch = schedule(keep, from, here);
      let i = sch.findIndex((x) => x.late > 0);
      const drift = sch.findIndex((x) => x.s.kind === 'meal' && !x.s.fixed && x.s.time && x.start - hm(x.s.time) > MEAL_DRIFT);
      if (drift >= 0 && (i < 0 || drift < i)) {
        dropped.push({ s: keep[drift], meal: sch[drift].start });
        keep = keep.filter((s) => s !== keep[drift]);
        continue;
      }
      const overrun = i < 0 && sch.length && sch[sch.length - 1].end > DAY_END;
      if (i < 0 && !overrun) break;
      if (overrun) i = sch.length;
      const cands = keep.slice(0, i).filter((s) => !s.fixed);
      if (!cands.length) {
        if (!overrun) warnings.push(keep[i].name + ' is fixed at ' + clock(hm(keep[i].time)) + ', and you would get there about ' + sch[i].late + ' min late even with nothing before it.');
        break;
      }
      const pick = cands.filter((s) => s.kind !== 'meal').pop() || cands[cands.length - 1];
      dropped.push({ s: pick, before: overrun ? null : keep[i] });
      keep = keep.filter((s) => s !== pick);
    }
    const ops = [];
    schedule(keep, from, here).forEach((x) => {
      if (x.s.time && !x.s.fixed && x.start !== hm(x.s.time)) {
        ops.push({ type: 'retime', stopId: x.s.id, to: hhmm(x.start), text: x.s.name + ': ' + clock(hm(x.s.time)) + ' → ' + clock(x.start), why: 'Running behind, so it starts later.' });
      }
    });
    const order = (x) => day.stops.indexOf(x.s);
    dropped.sort((a, b) => order(a) - order(b)).forEach(({ s, before, meal }) => {
      if (meal != null) { ops.push({ type: 'skip', stopId: s.id, text: 'Skip ' + s.name, why: 'It would start at ' + clock(meal) + ', more than 2 hours after ' + clock(hm(s.time)) + '.' }); return; }
      const why = before ? 'No time for it before ' + before.name + ' at ' + clock(hm(before.time)) + '.' : 'No time left for it today.';
      if (di + 1 < trip.days.length) ops.push({ type: 'move', stopId: s.id, toDay: di + 1, clearTime: true, text: 'Move ' + s.name + ' to ' + dayLabel(dayDate(trip, di + 1)), why });
      else ops.push({ type: 'skip', stopId: s.id, text: 'Skip ' + s.name, why: why + ' This is the last day of the trip.' });
    });
    return { ops, warnings };
  }

  // Would you be near stop s at place i in day d? Looks at the stops around that place, up to a train or flight, then at
  // the days next to it. So a stop is never put in another town, before you arrive, or after the flight home.
  const TOWN_M = 30000;
  function nearAt(trip, s, d, i, list) {
    const ride = (x) => x.kind === 'travel', plan = (n) => trip.days[n].stops.filter((x) => x.status !== 'skipped' && x.id !== s.id);
    const verdict = (l) => { const pins = l.filter(hasLoc); return !l.length ? null : !hasLoc(s) || !pins.length || pins.some((x) => metres(x, s) <= TOWN_M); };
    const before = list.slice(0, i), after = list.slice(i), rides = [before.some(ride), after.some(ride)];
    const back = (l) => l.slice(l.map(ride).lastIndexOf(true) + 1), ahead = (l) => (l.some(ride) ? l.slice(0, l.findIndex(ride)) : l);
    const here = verdict(back(before).concat(ahead(after)));
    if (here != null) return here;
    const look = (step, part) => {
      for (let n = d + step; n >= 0 && n < trip.days.length; n += step) { const l = plan(n), v = verdict(part(l)); if (v != null) return v; if (l.some(ride)) return null; }
      return null;
    };
    const sides = [rides[0] ? null : look(-1, back), rides[1] ? null : look(1, ahead)];
    return sides.includes(true) || (sides.every((v) => v == null) && !rides[0] && !rides[1]);
  }
  // A missed stop: the best place for it on each day still to come (today from now on). The best place adds the least
  // walking, makes no fixed stop late and ends the day by DAY_END. Days with no room are left out.
  // Returns [{ d, start, where, detour, cost, ops, warnings }] in day order.
  function fitDays(trip, s) {
    const out = [], want = wantOf(s), eats = (s.kind === 'meal' || s.kind === 'drinks') && want != null; // a meal keeps to its usual hour
    for (let d = 0; d < trip.days.length; d++) {
      const date = dayDate(trip, d); if (date < todayISO()) continue;
      const day = trip.days[d], base = todo(day).filter((x) => x.id !== s.id), here = lastDone(day);
      const done = day.stops.filter((x) => x.status === 'done');
      let from = restFrom(trip, d);
      if (from == null && date === todayISO()) from = Math.max(nowMin(), Math.min(DAY_START, base.length && wantOf(base[0]) != null ? wantOf(base[0]) : DAY_START));
      const loose = Object.assign({}, s, { time: eats ? hhmm(want) : '', part: '', fixed: false, status: 'todo' });
      let best = null;
      for (let i = 0; i <= base.length; i++) {
        const sch = schedule(base.slice(0, i).concat([loose], base.slice(i)), from, here), at = sch[i];
        if (sch.some((x) => x.late > 0) || sch[sch.length - 1].end > DAY_END) continue;
        if (eats && at.start - want > MEAL_DRIFT) continue;
        if (!nearAt(trip, s, d, done.length + i, done.concat(base))) continue;
        const prev = base[i - 1] || here, next = base[i];
        const detour = Math.max(0, travelMin(prev, loose) + travelMin(loose, next) - (prev && next ? travelMin(prev, next) : 0));
        const pushed = sch.reduce((a, x) => a + (x.s !== loose && x.s.time && !x.s.fixed ? Math.max(0, x.start - hm(x.s.time)) : 0), 0);
        const dark = s.kind === 'sight' && !(want >= PART_START.evening) ? Math.max(0, at.end - PART_START.evening) : 0; // most sights close by evening
        const cost = detour + pushed / 2 + dark;
        if (!best || cost < best.cost) best = { cost, detour, sch, at, prev, next };
      }
      if (!best) continue;
      const { cost, detour, at, prev, next } = best;
      const where = prev && next ? 'between ' + prev.name + ' and ' + next.name : prev ? 'after ' + prev.name : next ? 'before ' + next.name : '';
      const op = { type: 'place', stopId: s.id, toDay: d, beforeId: next ? next.id : null, text: 'Fit ' + s.name + ' in ' + (date === todayISO() ? 'today' : dayLabel(date)) + ' at about ' + clock(at.start) + (where ? ', ' + where : ''), why: detourWords(detour) + '.' };
      if (eats) op.time = hhmm(at.start);
      const ops = [op];
      best.sch.forEach((x) => {
        if (x.s !== loose && x.s.time && !x.s.fixed && x.start !== hm(x.s.time)) ops.push({ type: 'retime', stopId: x.s.id, to: hhmm(x.start), text: x.s.name + ': ' + clock(hm(x.s.time)) + ' → ' + clock(x.start), why: 'Makes room for ' + s.name + '.' });
      });
      out.push({ d, start: at.start, where, detour, cost, ops, warnings: [] });
    }
    return out;
  }
  const detourWords = (m) => (m ? 'About ' + durText(m) + ' more travel' : 'No extra travel');

  // A skipped booking has missed its time, so putting it back in makes it a stop with no set time.
  const unbook = (s) => { if (s.fixed) { s.kind = lookOf(s); s.fixed = false; } };
  const canRefit = (s) => s.status === 'skipped' && (!s.fixed || s.kind !== 'travel');
  // On a day that has passed, "Bring back" would only hide a skipped stop there. It goes on a day to come instead.
  const canBring = (trip, di, s) => !(canRefit(s) && dayDate(trip, di) < todayISO() && !tripOver(trip));
  function findStop(trip, id) {
    for (let d = 0; d < trip.days.length; d++) {
      const i = trip.days[d].stops.findIndex((s) => s.id === id);
      if (i >= 0) return { d, i, s: trip.days[d].stops[i] };
    }
    return null;
  }
  function applyOps(trip, ops) {
    // Trip-wide changes first, so stops can be added to days a suggestion makes.
    const rank = (op) => (op.type === 'trip' || op.type === 'days' ? 0 : 1); // then everything else, in order
    ops.slice().sort((a, b) => rank(a) - rank(b)).forEach((op) => {
      if (op.type === 'trip') {
        const set = op.set || {};
        if (set.name) trip.name = String(set.name).slice(0, 60);
        if (/^\d{4}-\d{2}-\d{2}$/.test(set.start || '')) trip.start = set.start;
        return;
      }
      if (op.type === 'days') {
        // "before": days added at the start. The first day moves earlier by as many, so every stop keeps its date.
        const b = Math.min(60 - trip.days.length, Math.max(0, op.before | 0));
        for (let i = 0; i < b; i++) trip.days.unshift({ id: uid('d'), stops: [] });
        if (b) trip.start = addDays(trip.start, -b);
        const n = Math.min(60, op.count | 0);
        while (trip.days.length < n) trip.days.push({ id: uid('d'), stops: [] });
        return;
      }
      if (op.type === 'stay') { trip.days.slice(op.day, op.day + op.nights).forEach((d) => setStay(d, op.place)); return; }
      if (op.type === 'add') {
        const day = trip.days[op.toDay]; if (!day) return;
        const st = normStop(Object.assign({}, op.stop, { id: uid('s'), status: 'todo', at: null, rate: null, memo: '' }));
        const j = op.beforeId ? day.stops.findIndex((x) => x.id === op.beforeId) : -1;
        if (j >= 0) day.stops.splice(j, 0, st); else day.stops.push(st);
        return;
      }
      const f = findStop(trip, op.stopId); if (!f) return;
      if (op.type === 'remove') { trip.days[f.d].stops.splice(f.i, 1); return; }
      if (op.type === 'edit') {
        const from = editBase(f.s, op.set);
        const keep = { id: f.s.id, status: f.s.status, at: f.s.at, rate: from.rate, memo: f.s.memo, by: f.s.by, byId: f.s.byId, aka: f.s.aka }; // only people rate places and write memories
        delete f.s.rate;
        Object.assign(f.s, normStop(Object.assign({}, from, op.set || {}, keep)));
        return;
      }
      if (op.type === 'retime') f.s.time = op.to;
      else if (op.type === 'skip') { f.s.status = 'skipped'; f.s.at = Date.now(); f.s.off = -new Date().getTimezoneOffset(); }
      else if (op.type === 'move' || op.type === 'place') {
        trip.days[f.d].stops.splice(f.i, 1);
        // Claude's moves keep the stop's time (a whole day moving keeps its times); fitting a stop in, or pushing one to
        // tomorrow because the day ran late, clears it.
        const clear = op.type === 'place' || op.clearTime;
        if (op.type === 'place') unbook(f.s);
        Object.assign(f.s, { status: 'todo', at: null, time: clear ? '' : f.s.time, part: op.type === 'place' ? '' : f.s.part });
        if (/^\d{2}:\d{2}$/.test(op.time || '')) f.s.time = op.time;
        const list = (trip.days[op.toDay] || trip.days[f.d]).stops;
        const j = op.beforeId ? list.findIndex((x) => x.id === op.beforeId) : -1;
        if (j >= 0) list.splice(j, 0, f.s); else list.push(f.s);
      }
    });
  }

  /* ---------- undo: one step back for any change ---------- */
  let undoSnap = null, undoT = null;
  function remember(trip, label) {
    undoSnap = { json: trip ? JSON.stringify(trip) : null, all: trip ? null : JSON.stringify(trips), id: trip && trip.id, label };
  }
  // rate (optional): { trip, stop } ids of a place just visited, to offer rating it straight away.
  let undoRate = null;
  function offerUndo(text, rate) {
    $('trip-undo-text').textContent = text;
    undoRate = rate || null; $('trip-undo-rate').hidden = !rate;
    $('trip-undo').hidden = false;
    clearTimeout(undoT); undoT = setTimeout(() => { $('trip-undo').hidden = true; }, rate ? 20000 : 9000);
  }
  function undo() {
    if (!undoSnap) return;
    if (undoSnap.all) trips = JSON.parse(undoSnap.all).map(normTrip);
    else { const back = normTrip(JSON.parse(undoSnap.json)); const i = trips.findIndex((t) => t.id === back.id); if (i >= 0) trips[i] = back; else trips.push(back); }
    const also = undoSnap.also;
    save(); undoSnap = null; $('trip-undo').hidden = true;
    if (also) also(); // things that are not in the trip itself (moveStuff)
    showToast('Undone.'); render();
  }
  function commit(trip, label, change, rate) {
    remember(trip, label); change(); save(trip); offerUndo(label, rate); render();
  }

  /* ---------- sharing: every trip is also a file in the private trips repository, through the relay ----------
   * tp.tripsync remembers, for each trip, the version this phone last sent or received (its GitHub sha and its JSON).
   * A trip that differs from that copy has changes here to send; a sha that differs on GitHub means the other phone
   * saved. When both happened, the two are merged stop by stop and field by field (mergeTrips), then sent. */
  let syncRecs = store.get('tp.tripsync', {}) || {};
  const saveRecs = () => store.set('tp.tripsync', syncRecs);
  const sync = { state: 'off', at: store.get('tp.tripsync.at', 0) || 0, error: '', busy: false, again: false, can: null };
  let syncT = null;
  function syncSoon(ms) { clearTimeout(syncT); syncT = setTimeout(runSync, ms || 0); }
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const asText = (t) => JSON.stringify(t);
  const tripsVisible = () => !$('view-trips').hidden;
  const dialogOpen = () => !!document.querySelector('dialog[open]');

  // Three-way merge. base = the copy both phones started from; local = this phone's; remote = the other phone's.
  // Starts from remote, then replays what changed here: trip fields, days added or removed, stops added, deleted,
  // moved or edited (field by field). Where both phones changed the same field of the same stop, this phone wins.
  // A stop the other phone deleted stays deleted.
  function mergeTrips(base, local, remote) {
    base = base || remote;
    const out = clone(remote);
    // The other phone put two stops together: what was written here on the one that went moves to the one that stayed.
    if (remote.days.some((d) => d.stops.some((r) => r.aka))) local = clone(local);
    const at = (t, id) => t.days.flatMap((d) => d.stops).find((x) => x.id === id);
    remote.days.forEach((d) => d.stops.forEach((r) => (r.aka || []).forEach((id) => {
      const gone = at(local, id), keep = at(local, r.id), was = at(base, id); if (!gone || !keep || at(remote, id)) return;
      const to = at(local, r.id), had = memosOf(was), there = memosOf(r).concat(memosOf(to));
      const memo = memosOf(gone).filter((t) => !had.includes(t) && !there.includes(t)); if (memo.length) to.memo = joinMemos(memosOf(to).concat(memo));
      if (gone.rate && asText(gone.rate) !== asText(was && was.rate)) to.rate = [...new Set((to.rate || []).concat(gone.rate))];
      if (gone.status === 'done' && to.status === 'todo') Object.assign(to, { status: 'done', at: gone.at }, gone.off != null ? { off: gone.off } : {});
    })));
    ['name', 'start', 'tz', 'cal', 'brief', 'checked', 'checkAsked'].forEach((f) => { if (asText(local[f]) !== asText(base[f])) { if (local[f] === undefined) delete out[f]; else out[f] = clone(local[f]); } });
    // Both phones may tick the packing list on the same evening: keep what each one ticked, added or removed.
    if (asText(local.pack) !== asText(base.pack)) {
      const both = (b, l, r) => r.filter((x) => l.includes(x) || !b.includes(x)).concat(l.filter((x) => !b.includes(x) && !r.includes(x)));
      const ticks = (t, k) => (t.pack && t.pack.done && t.pack.done[k]) || [], done = {};
      new Set([base, local, remote].flatMap((t) => Object.keys((t.pack && t.pack.done) || {}))).forEach((k) => { done[k] = both(ticks(base, k), ticks(local, k), ticks(remote, k)); });
      out.pack = { items: both(packItems(base), packItems(local), packItems(remote)), done };
    }
    const bDays = new Set(base.days.map((d) => d.id)), lDays = new Set(local.days.map((d) => d.id));
    out.days = out.days.filter((d) => !(bDays.has(d.id) && !lDays.has(d.id)));
    local.days.forEach((d, i) => { if (!bDays.has(d.id) && !out.days.some((x) => x.id === d.id)) out.days.splice(Math.min(i, out.days.length), 0, { id: d.id, stops: [] }); });
    if (!out.days.length) out.days.push({ id: uid('d'), stops: [] });
    local.days.forEach((d) => { // where you stay each night: what changed here wins
      const was = base.days.find((x) => x.id === d.id), to = out.days.find((x) => x.id === d.id);
      if (to && (d.stay || '') !== ((was && was.stay) || '')) setStay(to, d.stay);
    });
    const where = (t) => { const m = new Map(); t.days.forEach((d) => d.stops.forEach((x) => m.set(x.id, { s: x, day: d.id }))); return m; };
    const B = where(base), L = where(local);
    const find = (id) => { for (const d of out.days) { const k = d.stops.findIndex((x) => x.id === id); if (k >= 0) return { d, k, s: d.stops[k] }; } return null; };
    // Which stops did this phone move? The ones outside the longest run that kept its order (and its day).
    const seq = (t) => t.days.flatMap((d) => d.stops.filter((x) => B.has(x.id) && L.has(x.id)).map((x) => d.id + '|' + x.id));
    const a = seq(base), b = seq(local);
    const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    const still = new Set();
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
      if (a[i] === b[j]) { still.add(b[j].split('|')[1]); i++; j++; } else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++; else j++;
    }
    B.forEach((x, id) => { if (!L.has(id)) { const f = find(id); if (f) f.d.stops.splice(f.k, 1); } }); // deleted here
    local.days.forEach((ld) => ld.stops.forEach((ls, k) => {
      const bs = B.get(ls.id), f = find(ls.id);
      if (bs && !f) return; // deleted on the other phone: stays deleted
      let item;
      if (!bs) item = f ? f.s : clone(ls);
      else {
        item = f.s;
        new Set([...Object.keys(ls), ...Object.keys(bs.s)]).forEach((key) => {
          if (asText(ls[key]) === asText(bs.s[key])) return;
          if (key === 'rate' && asText(item.rate) !== asText(bs.s.rate)) { // both phones changed it: keep what each one added
            if (asText(item.rate) === asText(ls.rate)) return;
            const less = (a, b) => { const left = (b || []).slice(); return (a || []).filter((e) => { const i = left.indexOf(e); if (i >= 0) left.splice(i, 1); return i < 0; }); };
            item.rate = less(item.rate, less(bs.s.rate, ls.rate)).concat(less(ls.rate, bs.s.rate));
            return;
          }
          if (key === 'memo' && asText(item.memo) !== asText(bs.s.memo)) { // both phones changed them: keep what each one wrote
            const was = memosOf(bs.s), here = memosOf(ls), there = memosOf(item);
            const all = there.filter((t) => here.includes(t) || !was.includes(t)).concat(here.filter((t) => !was.includes(t) && !there.includes(t)));
            if (all.length) item.memo = joinMemos(all); else delete item.memo;
            return;
          }
          if (ls[key] === undefined) delete item[key]; else item[key] = clone(ls[key]);
        });
      }
      if (bs && still.has(ls.id)) return;
      if (f) f.d.stops.splice(f.k, 1);
      const day = out.days.find((d) => d.id === ld.id) || out.days[out.days.length - 1];
      let at = 0; // just after the nearest stop before it (on this phone) that is still in that day
      for (let p = k - 1; p >= 0; p--) { const q = day.stops.findIndex((x) => x.id === ld.stops[p].id); if (q >= 0) { at = q + 1; break; } }
      day.stops.splice(at, 0, item);
    }));
    out.updated = Math.max(local.updated || 0, remote.updated || 0);
    return normTrip(out);
  }

  /* ---------- invites: a trip someone else shared with this phone by a link, with no family code ----------
   * tp.follow remembers, for each trip, where it comes from ({ relay, key }) and the copy last received (sha, base).
   * Updates come in and are merged around what changed here. Stops the guest adds go back (sendStops), and photos,
   * memories and ratings (runPosts); ticks and changes to other stops stay on the guest's phone. The entry outlives deleting the trip, so bringing the trip back resumes the updates. */
  let follows = store.get('tp.follow', {}) || {};
  const saveFollows = () => store.set('tp.follow', follows);
  const canInvite = () => T.relayReady() && store.get('tp.share.ok', false) === true;
  const inviteLink = (id, key) => location.href.split(/[?#]/)[0] + '#/join/' + id + '/' + key + '/' + encodeURIComponent(T.relayUrl().replace(/^https:\/\//, ''));
  function readInvite(text) { // the link may arrive with words around it, pasted from a message
    const m = String(text || '').match(/#\/join\/([a-z0-9]{6,40})\/([a-f0-9]{32})\/([\w.%:-]+)/i);
    if (!m) return null;
    let u; try { u = new URL('https://' + decodeURIComponent(m[3]).replace(/[.]+$/, '')); } catch (e) { return null; }
    return { id: m[1], key: m[2].toLowerCase(), relay: u.origin + u.pathname.replace(/\/+$/, '') };
  }
  async function fetchInvite(id, f) {
    const r = await fetch(f.relay + '/trip/' + id + '/' + f.key, { cache: 'no-store' });
    let d = null; try { d = await r.json(); } catch (e) { /* not json */ }
    if (d && d.gone) return { gone: true };
    if (!r.ok || !d || !d.trip || d.trip.id !== id || !Array.isArray(d.trip.days)) throw new Error((d && d.error) || 'Could not open that trip just now.');
    return { sha: d.sha, trip: normTrip(d.trip), posts: !!d.posts };
  }
  let followBusy = false;
  async function runFollows() {
    if (followBusy || !T.online() || dialogOpen()) return;
    followBusy = true;
    let changed = false;
    for (const id of Object.keys(follows)) {
      if (!tripById(id)) continue;
      const f = follows[id];
      for (let again = 0; again < 2; again++) {
        let sent = false;
        try {
          const d = await fetchInvite(id, f);
          if (dialogOpen()) { syncSoon(4000); break; } // a form opened meanwhile: leave the trip under it alone
          if (d.gone) { f.gone = true; f.off = false; break; }
          const now = tripById(id); // looked up again: it may have changed here while waiting
          if (!now || follows[id] !== f) break;
          f.gone = false; f.off = false; f.posts = d.posts; f.at = Date.now();
          if (d.sha !== f.sha) { replaceLocal(mergeTrips(baseWithOurs(f, now, d.trip), now, d.trip)); f.sha = d.sha; f.base = asText(d.trip); changed = true; }
          if (f.posts) sent = await sendStops(id, f);
        } catch (e) { f.off = true; }
        if (!sent) break; // sent something: fetch once more, so it counts as known
      }
    }
    saveFollows(); followBusy = false;
    if (changed && tripsVisible() && !dialogOpen()) render(); else drawSync();
  }
  function followText(f) {
    if (f.gone) return 'This invite has stopped. You keep your copy.';
    if (f.off || !T.online()) return 'Shared with you. It updates when you are back online.';
    return f.posts ? 'Shared with you. The group sees what you add. Other changes stay on this phone.' : 'Shared with you. New plans show up here. Your changes stay on this phone.';
  }
  // Tapping an invite link (or pasting it): show which trip it is, then add it.
  async function openInvite(inv, link) {
    const sheet = (title) => { $('sact-title').textContent = title; const b = $('sact-opts'); b.textContent = ''; return b; };
    let box = sheet('Your invite');
    box.append(mk('p', 'fine', 'Opening the trip\u2026'));
    if (!$('dlg-sact').open) $('dlg-sact').showModal();
    const token = {}; openInvite.now = token;
    let d = null, why = '';
    try { d = await fetchInvite(inv.id, inv); } catch (e) { why = e instanceof TypeError ? 'No connection. Try again when you are online.' : e.message; }
    if (openInvite.now !== token || !$('dlg-sact').open || $('sact-title').textContent !== 'Your invite') return;
    if (!d || d.gone) {
      box = sheet('Your invite');
      box.append(mk('p', 'fine', d ? 'This invite has stopped. Ask for a new link.' : why));
      if (!d) optRow(box, 'refresh-cw', 'Try again', '', () => openInvite(inv, link));
      return;
    }
    const have = tripById(inv.id), t = d.trip;
    const go = () => { $('dlg-sact').close(); location.hash = '#/trip/' + encodeURIComponent(t.id); };
    box = sheet(t.name);
    box.append(mk('p', 'fine', tripDates(t) + ', ' + plural(t.days.length, 'day') + '.'));
    if (navigator.standalone === false) { // iPhone: the browser and the app on the Home Screen do not share trips
      box.append(mk('p', 'fine', 'Is the app on your Home Screen? Copy the link. In that app, tap Trips, then Use an invite link.'));
      optRow(box, 'copy', 'Copy the link', 'For the app on your Home Screen', () => copyLink(link, 'Link copied. Now open the app.'));
    }
    if (have && (T.relayReady() && syncRecs[t.id])) { box.append(mk('p', 'fine', 'You already have this trip.')); optRow(box, 'check', 'Open the trip', '', go); return; }
    optRow(box, 'plus', 'Add this trip', 'You see the plan and any changes to it', () => {
      const f = follows[t.id], mine = tripById(t.id);
      // Followed before (here or in Recently deleted): keep what was changed here. Any other copy, say from a file, makes way.
      if (mine && f) replaceLocal(mergeTrips(baseWithOurs(f, mine, t), mine, t));
      else { if (mine) toBin(mine); replaceLocal(t); }
      follows[t.id] = { relay: inv.relay, key: inv.key, sha: d.sha, base: asText(t), at: Date.now(), posts: d.posts, mine: (f && f.mine) || [], old: f ? f.old : [], oldKept: !!(f && f.oldKept) }; saveFollows();
      showToast('Added "' + t.name + '".');
      go();
    });
  }
  async function copyLink(url, done) { try { await navigator.clipboard.writeText(url); showToast(done); } catch (e) { window.prompt('Copy this link:', url); } }
  function useInvite(text) {
    const inv = readInvite(text);
    if (!inv) { $('inv-err').textContent = 'That is not an invite link. Copy the whole link and try again.'; return; }
    $('dlg-invite').close(); openInvite(inv, text);
  }
  function openPasteInvite() { $('inv-link').value = ''; $('inv-err').textContent = ''; $('dlg-invite').showModal(); }
  // The other side: make, send and stop the link for one of your trips.
  async function openShare(trip) {
    $('sact-title').textContent = 'Invite someone';
    const box = $('sact-opts');
    const busy = (text) => { box.textContent = ''; box.append(mk('p', 'fine', text)); };
    const here = () => $('dlg-sact').open && $('sact-title').textContent === 'Invite someone';
    const ask = async (op, text) => {
      busy(text);
      try { const d = await call({ op, id: trip.id }); if (here()) draw(d.key || ''); }
      catch (e) { if (here()) { busy(e instanceof TypeError ? 'No connection. Try again when you are online.' : e.message); optRow(box, 'refresh-cw', 'Try again', '', () => ask(op, text)); } }
    };
    const draw = (key) => {
      box.textContent = '';
      box.append(mk('p', 'fine', 'Anyone with the link can see this trip, with its notes and addresses.'), mk('p', 'fine', 'They see ratings, and shared photos and memories. Private ones stay hidden.'), mk('p', 'fine', 'They can add stops, photos and memories. They cannot change your stops.'));
      if (!key) { optRow(box, 'link', 'Make an invite link', 'No code needed', () => ask('share.on', 'Making the link\u2026')); return; }
      const url = inviteLink(trip.id, key);
      if (navigator.share) optRow(box, 'send', 'Send the link', 'In a message or email', () => navigator.share({ title: trip.name, text: 'See our trip, ' + trip.name + ':', url }).catch(() => {}));
      optRow(box, 'copy', 'Copy the link', '', () => copyLink(url, 'Link copied. Paste it into a message.'));
      optRow(box, 'x', 'Stop sharing', 'The link stops. People keep the copy they have.', () => ask('share.off', 'Stopping the link\u2026'));
    };
    if (!$('dlg-sact').open) $('dlg-sact').showModal();
    ask('share.get', 'One moment\u2026');
  }

  /* ---------- the group: photos, memories and guests' ratings that everyone on a trip sees ----------
   * tp.posts keeps, for each trip, the list last received (items) and what this phone still has to send (out). Private
   * things are not here: a private memory is stop.memo, a private photo is only in photos.js. tp.me is this phone's name
   * and a secret key, so the relay knows what it added. hold: a draft in the open sheet, not sent until it closes. */
  const hex32 = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const me = Object.assign({ key: '', name: '' }, store.get('tp.me', {}) || {});
  if (!/^[a-f0-9]{32}$/.test(me.key)) { me.key = hex32(); store.set('tp.me', me); }
  let shared = store.get('tp.posts', {}) || {}, postMap = null;
  Object.values(shared).forEach((g) => (g.out || []).forEach((o) => { delete o.hold; })); // the app closed mid-sheet: keep the draft
  const saveShared = () => { postMap = null; store.set('tp.posts', shared); };
  const groupOf = (id) => (shared[id] = shared[id] || { items: [], out: [], got: [] });
  const postId = (kind) => ({ memo: 'm', rate: 'r', photo: 'p', act: 'a' }[kind]) + Date.now().toString(36) + hex32().slice(0, 8);
  function canPost(trip) {
    const f = follows[trip.id];
    return f ? !!f.posts && !f.gone : T.relayReady() && store.get('tp.posts.ok', false) === true && !!syncRecs[trip.id];
  }
  // What to show at a stop: the group's list with this phone's unsent changes on top, oldest first.
  function postsAt(stop, kind) {
    if (!postMap) {
      postMap = new Map();
      const alias = new Map(trips.flatMap((t) => t.days.flatMap((d) => d.stops.flatMap((s) => (s.aka || []).map((id) => [id, s.id])))));
      Object.values(shared).forEach((g) => {
        const all = new Map(g.items.map((p) => [p.id, p]));
        g.out.forEach((o) => { if (o.op === 'del') all.delete(o.id); else if (o.op === 'move') { if (all.has(o.id)) all.set(o.id, Object.assign({}, all.get(o.id), { stop: o.stop })); } else all.set(o.id, Object.assign({ name: me.name }, all.get(o.id), { id: o.id, stop: o.stop, kind: o.kind, text: o.text, at: o.at, time: o.time, what: o.what, video: o.video || (all.get(o.id) || {}).video, mine: true, anon: o.anon })); });
        [...all.values()].sort((a, b) => a.at - b.at).forEach((p) => { const id = alias.get(p.stop) || p.stop; postMap.set(id, (postMap.get(id) || []).concat(p)); });
      });
    }
    return (postMap.get(stop) || []).filter((p) => p.kind === kind);
  }
  window.addEventListener('tp-trips', () => { postMap = null; }); // stops may have been put together, or apart again
  const photosAt = async (s) => (await Promise.all([s.id, ...(s.aka || [])].map((id) => P.list(id)))).flat().sort((a, b) => a.at - b.at);

  /* Two stops for the same place, say one you planned and one a guest added: foldStop puts them together. The one that
   * stays remembers the other's id (aka), so its photos and memories are found there on every phone. */
  const nameKey = (s) => plain(s.name.replace(/['\u2019]/g, ''));
  function samePlace(a, b) {
    if (a.kind === 'travel' || b.kind === 'travel' || (hasLoc(a) && hasLoc(b) && metres(a, b) > 400)) return false;
    const x = nameKey(a), y = nameKey(b); if (x.length < 3 || y.length < 3) return x === y;
    return x === y || (x + ' ').startsWith(y + ' ') || (y + ' ').startsWith(x + ' ') || (Math.min(x.length, y.length) > 5 && editDist(x, y) <= 1);
  }
  const twins = (trip) => trip.days.flatMap((d, di) => d.stops.flatMap((s) => { const k = s.by && d.stops.find((x) => x !== s && !x.by && samePlace(x, s)); return k ? [{ di, keep: k, gone: s }] : []; }));
  function foldStop(trip, keepId, goneId) {
    const a = findStop(trip, keepId), b = findStop(trip, goneId); if (!a || !b || keepId === goneId) return;
    const k = a.s, g = b.s, memos = memosOf(k).concat(memosOf(g).filter((t) => !memosOf(k).includes(t)));
    if (memos.length) k.memo = joinMemos(memos);
    if (g.rate) k.rate = (k.rate || []).concat(g.rate.filter((e) => !(k.rate || []).includes(e))).slice(0, RATE_MAX);
    if (g.notes && !k.notes.includes(g.notes)) k.notes = (k.notes ? k.notes + '\n' : '') + g.notes;
    if (!hasLoc(k) && hasLoc(g)) { k.lat = g.lat; k.lon = g.lon; }
    ['where', 'url', 'time'].forEach((f) => { if (!k[f] && g[f] && !(f === 'time' && (k.part || a.d !== b.d))) k[f] = g[f]; });
    if (g.status === 'done' && k.status !== 'done') { k.status = 'done'; k.at = g.at; if (g.off != null) k.off = g.off; }
    k.aka = [...new Set([...(k.aka || []), g.id, ...(g.aka || [])])];
    trip.days[b.d].stops = trip.days[b.d].stops.filter((x) => x.id !== goneId);
  }
  function fold(trip, keep, gone) { cur.pick = null; commit(trip, gone.name + ' is one stop now.', () => foldStop(trip, keep.id, gone.id)); }
  function openTwins(trip) {
    $('sact-title').textContent = 'In the plan twice?';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', 'Tap one to make it a single stop. Photos, memories and ratings stay.'));
    twins(trip).forEach(({ di, keep, gone }) => optRow(box, 'layers', 'Put ' + keep.name + ' together', dayLabel(dayDate(trip, di)) + ', added by you and ' + gone.by, () => { $('dlg-sact').close(); fold(trip, keep, gone); }));
    showSact();
  }
  function openFold(trip, di, s) {
    $('sact-title').textContent = 'Put two stops together';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', 'Which stop is the same place as ' + s.name + '? That one stays in the plan.'));
    const all = trip.days.flatMap((d, i) => d.stops.filter((x) => x.id !== s.id && x.kind !== 'travel').map((x) => ({ x, i })));
    all.sort((a, b) => samePlace(b.x, s) - samePlace(a.x, s) || Math.abs(a.i - di) - Math.abs(b.i - di));
    all.slice(0, 30).forEach(({ x, i }) => optRow(box, KINDS[lookOf(x)].icon, x.name, KINDS[lookOf(x)].label + ', ' + dayLabel(dayDate(trip, i)), () => { $('dlg-sact').close(); fold(trip, x, s); }));
    showSact();
  }
  const allMemos = (s) => memosOf(s).concat(postsAt(s.id, 'memo').map((p) => p.text));
  const byline = (p) => (p.anon ? '' : p.mine ? 'Added by you' : p.name ? 'Added by ' + p.name : '');
  function queuePost(trip, o) {
    const g = groupOf(trip.id), was = g.out.find((x) => x.id === o.id);
    if (o.op === 'add' && was) { if (was.op === 'move' || was.moved) o.moved = true; if (was.done) o.done = was.done; }
    g.out = g.out.filter((x) => x.id !== o.id).concat(o); saveShared();
  }
  // To another stop. One that is still waiting to be sent goes straight to the right place.
  function movePost(trip, id, stop) {
    const g = groupOf(trip.id), was = g.out.find((x) => x.id === id);
    if (was && was.op === 'add') { g.out = g.out.map((x) => (x === was ? Object.assign({}, x, { stop, moved: true }) : x)); saveShared(); } else if (!was || was.op === 'move') queuePost(trip, { op: 'move', id, stop });
  }
  // What the relay needs to know about a video: how many parts to expect.
  const filmOf = (p) => (p.video ? { video: { parts: Math.ceil(p.video.size / P.PART), size: p.video.size, type: p.video.type || 'video/mp4' } } : {});
  function dropPost(trip, id) { const g = groupOf(trip.id); g.out = g.out.filter((x) => x.id !== id); saveShared(); }
  // A guest's rating stays on the stop, as before; the group gets a copy.
  function shareRate(trip, s) {
    if (!follows[trip.id]) return;
    const all = postsAt(s.id, 'rate').filter((p) => p.mine), was = all[0], text = (s.rate || []).join(' ');
    if (text === all.map((p) => p.text).join(' ')) return;
    all.slice(1).forEach((p) => queuePost(trip, { op: 'del', id: p.id })); // two, when one was moved here
    if (text) queuePost(trip, { op: 'add', id: was ? was.id : postId('rate'), stop: s.id, kind: 'rate', text, at: was ? was.at : Date.now() });
    else queuePost(trip, { op: 'del', id: was.id });
  }
  async function postCall(trip, data, b64) {
    const f = follows[trip.id], r = store.get('tp.relay', {}) || {};
    const head = Object.assign({ me: me.key, name: me.name, trip: trip.id }, data);
    return fetch(f ? f.relay + '/trip/' + trip.id + '/' + f.key : T.relayUrl(), {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'text/plain' }, f ? {} : { 'X-Family-Code': String(r.code || '').trim() }),
      body: b64 ? (data.op === 'posts.part' ? 'TPPART ' : 'TPPHOTO ') + JSON.stringify(head) + '\n' + b64 : JSON.stringify(head),
    });
  }
  const blobB64 = (blob) => new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(String(f.result).split(',')[1] || ''); f.onerror = () => rej(f.error); f.readAsDataURL(blob); });
  // The group's copy is smaller, so it sends quickly on mobile data.
  async function photoForGroup(blob) {
    for (const [side, q] of [[1600, 0.8], [1200, 0.75], [900, 0.6]]) {
      const small = await shrinkImage(new File([blob], 'photo.jpg', { type: blob.type }), side, q);
      if (small && small.blob.size < 900 * 1024) return blobB64(small.blob);
    }
    return '';
  }
  /* A video goes up in parts, one after the other, and then its post with the still picture. o.done is how many parts have
   * arrived, so a dropped connection or a closed app carries on from there. Gives null once every part is there, 'gone'
   * when it was removed meanwhile, or the relay's answer that stopped it. */
  let sendingFilm = false;
  async function sendFilm(trip, g, o) {
    const rec = await P.get(o.id); if (!rec || !rec.video) return 'gone';
    let lock = null; sendingFilm = true;
    try {
      try { lock = await navigator.wakeLock.request('screen'); } catch (e) { /* the phone may sleep; it carries on later */ }
      for (let n = o.done || 0; n < o.video.parts; n++) {
        drawSync();
        const b64 = await blobB64(rec.video.slice(n * P.PART, (n + 1) * P.PART));
        if (!g.out.includes(o)) return 'gone';
        const r = await postCall(trip, { op: 'posts.part', id: o.id, n, parts: o.video.parts, size: o.video.size }, b64);
        if (!r.ok) return r;
        if (!g.out.includes(o)) return 'gone';
        o.done = n + 1; saveShared();
      }
      return null;
    } finally { sendingFilm = false; if (lock) lock.release().catch(() => {}); drawSync(); }
  }
  // How a video of this trip that is not with the group yet is doing, or ''.
  function filmText(trip) {
    const g = trip && shared[trip.id], l = g && canPost(trip) ? g.out.filter((o) => o.op === 'add' && o.video && !o.hold) : [];
    if (!l.length) return '';
    if (g.v !== undefined && !(g.v >= POSTS_V)) return 'Your video is safe on this phone. It cannot be sent yet.';
    if (!T.online()) return 'Your video is safe on this phone. It is sent when you are online.';
    const o = l.find((x) => x.done) || l[0];
    return 'Sending ' + (l.length > 1 ? l.length + ' videos' : 'your video') + ': ' + Math.round(100 * (o.done || 0) / (o.video.parts + 1)) + '% done. Keep the app open.';
  }
  const waitWord = (trip, id) => { const o = shared[trip.id] && shared[trip.id].out.find((x) => x.id === id && x.op === 'add'); return o ? (o.hold ? '' : 'Not sent yet') : ''; };
  // Videos and moves need a relay that knows them (it answers with v). Until then they wait here.
  const POSTS_V = 2, needsNew = (o) => !!o.video || o.op === 'move' || !!o.moved;
  // What was on this phone before sharing began is only shared if you say so (openShareOld).
  async function noteOld(trip, g) {
    if (g.old) return;
    const stops = trip.days.flatMap((d) => d.stops), pics = await P.forStops(stops.map((s) => s.id));
    const guest = !!follows[trip.id];
    g.old = { photos: [...pics.values()].flat().filter((p) => !p.from && !g.out.some((o) => o.id === p.id)).map((p) => p.id),
      memos: guest ? stops.filter((s) => s.memo).map((s) => s.id) : [], rates: guest ? stops.filter((s) => s.rate).map((s) => s.id) : [] };
    saveShared();
  }
  let postBusy = false;
  async function runPosts() {
    if (postBusy || !T.online() || dialogOpen()) return;
    postBusy = true;
    let changed = false, more = false;
    try {
      for (const trip of trips.slice()) {
        if (!canPost(trip)) continue;
        const g = groupOf(trip.id), f = follows[trip.id], here = tripsVisible() && cur.page !== 'list' && cur.id === trip.id;
        const near = todayISO() >= addDays(trip.start, -7) && todayISO() <= addDays(trip.start, trip.days.length + 30);
        if (!g.old) { await noteOld(trip, g); changed = true; }
        if (!here && !g.out.some((o) => !o.hold) && g.at && Date.now() - g.at < (near ? 5 : 60) * 60000) continue;
        const was = asText(g.items); let list = null, stuck = false, later = false;
        for (const o of g.out.slice().sort((a, b) => !!a.video - !!b.video)) { // videos last: they take a while
          if (o.hold || !g.out.includes(o)) continue;
          if (needsNew(o) && !(g.v >= POSTS_V)) { later = true; continue; }
          let b64 = '';
          if (o.op === 'add' && o.kind === 'photo') {
            const rec = await P.get(o.id); b64 = rec ? await photoForGroup(rec.blob) : '';
            if (!b64) { dropPost(trip, o.id); continue; }
          }
          const stop = o.op === 'add' && o.video ? await sendFilm(trip, g, o) : null;
          if (stop === 'gone') { if (g.out.includes(o)) dropPost(trip, o.id); continue; }
          const { op, hold, done, ...rest } = o, r = stop || await postCall(trip, Object.assign({ op: 'posts.' + op }, rest), b64);
          let d = null; try { d = await r.json(); } catch (e) { /* not json */ }
          if (d && Number.isInteger(d.next)) { o.done = d.next; saveShared(); } // a part did not arrive: from there again
          if (d && d.gone && f) { f.gone = true; saveFollows(); stuck = true; break; }
          const sent = g.out.includes(o); // changed again while sending: the newer one goes next time
          if (r.ok && d && d.ok) { list = d.posts; g.v = d.v || 1; if (sent) { dropPost(trip, o.id); if (o.video && op === 'add') showToast('Video shared.'); } continue; }
          if ([400, 403, 413, 415].includes(r.status) && sent) { // never going to work: a memory goes back to being private
            dropPost(trip, o.id);
            const at = o.op === 'add' && o.kind === 'memo' && !g.items.some((p) => p.id === o.id) && findStop(tripById(trip.id) || trip, o.stop);
            if (at) { at.s.memo = joinMemos(memosOf(at.s).concat(o.text)); save(tripById(trip.id)); }
            showToast((d && d.error) || 'That could not be shared. It is still on this phone.'); continue;
          }
          stuck = true; break; // busy: try again with the next sync
        }
        if (stuck) continue;
        if (!list) {
          const r = await postCall(trip, { op: 'posts.list' }), d = await r.json();
          if (d.gone && f) { f.gone = true; saveFollows(); continue; }
          if (!r.ok || !d.ok) continue;
          list = d.posts; g.v = d.v || 1;
        }
        if (later && g.v >= POSTS_V) more = true; // it can go now
        if (canIdea(trip) && (g.ideas || []).some((x) => !x.done)) { try { if (await loadIdeas(trip)) changed = true; } catch (e) { /* next time */ } }
        const known = new Set(g.items.map((p) => p.id)), fresh = g.at ? list.filter((p) => !p.mine && !known.has(p.id)) : [];
        // Your family put this guest's rating at another stop: the copy on this phone follows.
        const wasAt = new Map(g.items.map((p) => [p.id, p.stop]));
        if (f) {
          list.forEach((p) => {
            if (!p.mine || p.kind !== 'rate' || !wasAt.has(p.id) || wasAt.get(p.id) === p.stop || g.out.some((o) => o.id === p.id)) return;
            const now = tripById(trip.id), a = now && findStop(now, wasAt.get(p.id)), b = now && findStop(now, p.stop);
            if (a && b && a.s.rate) { b.s.rate = normRate((b.s.rate || []).concat(a.s.rate)); delete a.s.rate; save(now); changed = true; }
          });
        }
        g.items = list; g.at = Date.now(); saveShared();
        if (asText(list) !== was) changed = true;
        if (fresh.length) showToast(postNews(fresh));
        // Photos the group removed leave this phone; new ones are kept here, so they show offline too.
        const live = new Set(list.filter((p) => p.kind === 'photo').map((p) => p.id));
        for (const id of (g.got || []).filter((x) => !live.has(x))) { await P.remove(id); g.got = g.got.filter((x) => x !== id); }
        const have = await P.where();
        for (const p of list) { // moved to another stop on another phone
          if (p.kind !== 'photo' || !have.has(p.id) || have.get(p.id) === p.stop || g.out.some((o) => o.id === p.id)) continue;
          const rec = await P.get(p.id); if (rec) { rec.stop = p.stop; await P.put(rec); changed = true; }
        }
        const want = list.filter((p) => p.kind === 'photo' && !have.has(p.id) && !g.out.some((o) => o.id === p.id));
        for (const p of want.slice(0, 12)) {
          const r = await postCall(trip, { op: 'posts.photo', id: p.id });
          if (!r.ok) continue;
          await P.put({ id: p.id, stop: p.stop, at: p.at, blob: await r.blob(), from: true, ...(p.video ? { film: true } : {}) });
          g.got = (g.got || []).concat(p.id); changed = true;
        }
        if (want.length > 12) more = true;
        saveShared();
      }
    } catch (e) { /* no signal, or no storage: tried again with the next sync */ }
    postBusy = false;
    if (changed && tripsVisible() && !dialogOpen()) render();
    if (more) syncSoon(3000);
  }
  function postNews(list) {
    const who = [...new Set(list.map((p) => p.name).filter(Boolean))], n = (k) => list.filter((p) => p.kind === k).length;
    const films = list.filter((p) => p.video).length, what = [n('photo') > films && plural(n('photo') - films, 'photo'), films && plural(films, 'video'), n('memo') && (n('memo') === 1 ? '1 memory' : n('memo') + ' memories'), n('rate') && plural(n('rate'), 'rating'), n('act') && (n('act') === 1 ? '1 activity' : n('act') + ' activities')].filter(Boolean);
    const name = who.length === 1 ? who[0] : 'Your group';
    return name.charAt(0).toUpperCase() + name.slice(1) + ' added ' + what.join(', ').replace(/, ([^,]*)$/, ' and $1') + '.';
  }
  // Asked once, before the first thing you add to a shared trip. Settings changes it.
  let nameAsked = false;
  const needName = (trip) => canPost(trip) && !me.name && !nameAsked;
  function askName(next) {
    nameAsked = true; $('me-name').value = '';
    const d = $('dlg-me'); d.returnValue = '';
    d.addEventListener('close', () => { if (d.returnValue === 'save') setName($('me-name').value); next(); }, { once: true });
    d.showModal();
  }
  function setName(v) { me.name = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 30); store.set('tp.me', me); Object.values(shared).forEach((g) => { g.at = g.at && 1; }); saveShared(); syncSoon(500); }
  // Everything the group added, by stop.
  function groupStops(trip) {
    return trip.days.flatMap((d, di) => d.stops.concat(actsOf(d)).map((s) => ({ s, di, photos: postsAt(s.id, 'photo'), memos: postsAt(s.id, 'memo') }))).filter((x) => x.photos.length || x.memos.length);
  }
  const countWords = (pics, m) => { const v = pics.filter((x) => x.video).length, p = pics.length - v; return [p && plural(p, 'photo'), v && plural(v, 'video'), m && (m === 1 ? '1 memory' : m + ' memories')].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1'); };
  function openGroup(trip) {
    $('sact-title').textContent = 'Photos and memories';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', 'Tap a stop to see them.'));
    groupStops(trip).forEach(({ s, di, photos, memos }) => {
      const who = [...new Set(photos.concat(memos).map((p) => (p.anon ? '' : p.mine ? 'you' : p.name)).filter(Boolean))];
      optRow(box, KINDS[lookOf(s)].icon, s.name, countWords(photos, memos.length) + (who.length ? ', by ' + who.join(' and ') : ''), () => (s.act ? openAct : openStopActs)(trip, di, s));
    });
    showSact();
  }
  // Things added before this trip was shared this way: nothing is sent until you tap.
  function oldLeft(trip) {
    const g = shared[trip.id]; if (!g || !g.old || !canPost(trip)) return null;
    const stops = new Map(trip.days.flatMap((d) => d.stops).map((s) => [s.id, s]));
    const o = { photos: g.old.photos, memos: g.old.memos.filter((id) => stops.get(id) && stops.get(id).memo), rates: g.old.rates.filter((id) => stops.get(id) && stops.get(id).rate && !postsAt(id, 'rate').some((p) => p.mine)), stops: oldStops(trip) };
    return o.photos.length || o.memos.length || o.rates.length || o.stops.length ? o : null;
  }
  const oldStops = (trip) => { const f = follows[trip.id]; return f && f.old && !f.oldKept ? f.old.filter((id) => findStop(trip, id)) : []; };
  const oldWords = (o) => [o.stops.length && plural(o.stops.length, 'stop'), o.photos.length && plural(o.photos.length, 'photo'), o.memos.length && (o.memos.length === 1 ? 'memories at 1 stop' : 'memories at ' + o.memos.length + ' stops'), o.rates.length && plural(o.rates.length, 'rating')].filter(Boolean).join(', ');
  function openShareOld(trip) {
    if (needName(trip)) return askName(() => openShareOld(trip));
    const o = oldLeft(trip); if (!o) return undefined;
    const g = groupOf(trip.id), f = follows[trip.id];
    $('sact-title').textContent = 'Share what you added?';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', 'Only this phone has these: ' + oldWords(o) + '.'), mk('p', 'fine', 'If you share them, everyone on the trip sees them.'));
    const twin = o.stops.map((id) => { const x = findStop(trip, id), k = x && trip.days[x.d].stops.find((y) => !o.stops.includes(y.id) && samePlace(y, x.s)); return k ? { gone: id, keep: k.id, name: k.name } : null; }).filter(Boolean);
    twin.forEach((t) => box.append(mk('p', 'fine', t.name + ' is already in the plan. Yours goes together with it.')));
    const end = (text) => { g.old = { photos: [], memos: [], rates: [] }; saveShared(); saveFollows(); $('dlg-sact').close(); showToast(text); render(); syncSoon(300); };
    optRow(box, 'share-2', 'Share them', 'With everyone on this trip', async () => {
      const recs = (await Promise.all(o.photos.map((id) => P.get(id).catch(() => null)))).filter(Boolean), now = tripById(trip.id) || trip;
      for (const t of twin) { // onto the stop everyone has, before anything is sent
        foldStop(now, t.keep, t.gone); const k = findStop(now, t.keep); if (!k) continue;
        delete k.s.aka; if (k.s.memo) o.memos.push(t.keep); if (k.s.rate) o.rates.push(t.keep);
        for (const p of await P.list(t.gone)) { p.stop = t.keep; await P.put(p); recs.filter((x) => x.id === p.id).forEach((x) => { x.stop = t.keep; }); }
      }
      o.memos = [...new Set(o.memos)]; o.rates = [...new Set(o.rates)];
      recs.forEach((p) => queuePost(trip, { op: 'add', id: p.id, stop: p.stop, kind: 'photo', at: p.at, ...filmOf(p) }));
      o.memos.forEach((id) => { const x = findStop(now, id); if (!x) return; memosOf(x.s).forEach((text, i) => queuePost(trip, { op: 'add', id: postId('memo'), stop: id, kind: 'memo', text, at: Date.now() + i })); delete x.s.memo; });
      o.rates.forEach((id) => { const x = findStop(now, id); if (x) shareRate(trip, x.s); });
      if (f) f.old = [];
      save(now); end('Sharing them now.');
    });
    optRow(box, 'x', 'Keep them private', 'You can still share each one later', () => { if (f) f.oldKept = true; end('Kept on this phone.'); });
    showSact();
    return undefined;
  }

  /* Something part of the group did instead of the plan: it belongs to a day, not to the plan, so it never changes the
   * times or the map. Shown like a stop (actsOf), with its own memories and photos. */
  const actsOf = (day) => postsAt(day.id, 'act').map((p) => ({ id: p.id, name: p.text, kind: KINDS[p.what] ? p.what : 'sight', time: p.time || '', status: 'done', act: p })).sort((a, b) => (a.time || '99').localeCompare(b.time || '99'));
  let actAt = null; // { trip, di }
  function openActForm(trip, di) {
    if (needName(trip)) { askName(() => openActForm(trip, di)); return; }
    actAt = { trip, di };
    $('act-name').value = ''; $('act-time').value = ''; $('act-err').hidden = true;
    const k = $('act-kind'); k.textContent = '';
    Object.entries(KINDS).filter(([v]) => v !== 'booking').forEach(([v, x]) => { const o = mk('option', '', x.label); o.value = v; k.append(o); });
    $('dlg-act').showModal();
  }
  function saveAct() {
    const { trip, di } = actAt, name = $('act-name').value.replace(/\s+/g, ' ').trim();
    if (!name) { $('act-err').textContent = 'Say what you did first.'; $('act-err').hidden = false; $('act-name').focus(); return; }
    const p = { op: 'add', id: postId('act'), stop: trip.days[di].id, kind: 'act', text: name, time: $('act-time').value, what: $('act-kind').value, at: Date.now() };
    queuePost(trip, p); $('dlg-act').close(); render(); syncSoon(1500);
    const s = actsOf(trip.days[di]).find((x) => x.id === p.id); if (s) openRate(trip, s); // straight on to the memory and photos
  }
  function openAct(trip, di, s) {
    $('sact-title').textContent = s.name;
    const box = $('sact-opts'); box.textContent = '';
    const head = mk('div', 'so-head'), words = mk('div', 'so-words');
    words.append(mk('p', 'dp-kind k-text-' + lookOf(s), KINDS[lookOf(s)].label), mk('p', 'dp-time', [s.time ? clock(hm(s.time)) : '', longDay(trip, di)].filter(Boolean).join(', ')));
    head.append(tileEl(s, 'large'), words); box.append(head);
    if (byline(s.act)) box.append(iconLine('stop-by', 'smile', byline(s.act)));
    saidEl(box, trip, s);
    if (canPost(trip)) {
      box.append(btn('primary wide', 'Add a memory', () => { $('dlg-sact').close(); openRate(trip, s, true); }));
      stuffRow(box, trip, di, s);
      if (s.act.mine || !follows[trip.id]) box.append(btn('ghost wide', 'Delete this activity', () => {
        if (!window.confirm('Delete "' + s.name + '" and what is in it?')) return;
        [s.act].concat(postsAt(s.id, 'memo'), postsAt(s.id, 'photo')).filter((p) => p.mine || !follows[trip.id]).forEach((p) => { queuePost(trip, { op: 'del', id: p.id }); if (p.kind === 'photo') P.remove(p.id).catch(() => {}); });
        $('dlg-sact').close(); showToast('Deleted.'); render(); syncSoon(300);
      }));
    }
    showSact();
  }

  /* A guest's ideas: they talk to Claude first, and send the answer to the trip planners (the family) when they like it.
   * The planners see it with Claude's other suggestions, and nothing changes until they approve. */
  const canIdea = (trip) => !!follows[trip.id] && canPost(trip);
  async function ideaCall(trip, data) {
    const r = await postCall(trip, data); let d = null; try { d = await r.json(); } catch (e) { /* not json */ }
    if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || 'Could not send that just now. Try again.');
    return d;
  }
  async function loadIdeas(trip) {
    const g = groupOf(trip.id), was = asText(g.ideas || []), had = new Map((g.ideas || []).map((x) => [x.n, x]));
    g.ideas = (await ideaCall(trip, { op: 'idea.list' })).ideas; saveShared();
    g.ideas.forEach((x) => { const o = had.get(x.n); if (o && !o.answer && x.answer) showToast('Claude answered your idea.'); if (o && !o.done && x.done) showToast(x.done === 'yes' ? 'Your idea was approved.' : 'Your idea has an answer.'); });
    return asText(g.ideas) !== was;
  }
  function ideaCards(trip) {
    const list = (shared[trip.id] && shared[trip.id].ideas) || []; if (!follows[trip.id] || !list.length) return null;
    const box = mk('div', 'claude-box');
    list.forEach((x) => {
      const short = x.text.length > 90 ? x.text.slice(0, 90) + '\u2026' : x.text;
      if (!x.done && (x.sent || !x.answer)) { box.append(mk('p', 'cl-wait', (x.sent ? 'With the trip planners: ' : 'Waiting for Claude: ') + short)); return; }
      const c = mk('button', 'cl-card'); c.type = 'button';
      c.append(mk('strong', '', x.done === 'yes' ? 'Your idea was approved' : x.done === 'no' ? 'Not this time' : x.done ? 'The planners asked Claude for something else' : 'Claude answered your idea'), mk('small', '', short));
      if (x.done) c.append(mk('small', '', 'Tap to clear this.'));
      c.addEventListener('click', () => { if (x.done) dropIdea(trip, x, ''); else openIdea(trip, x); });
      box.append(c);
    });
    return box;
  }
  async function dropIdea(trip, x, said) {
    try { await ideaCall(trip, { op: 'idea.drop', n: x.n }); } catch (e) { showToast(e instanceof TypeError ? 'No connection. Try again when you are online.' : e.message); return; }
    const g = groupOf(trip.id); g.ideas = (g.ideas || []).filter((y) => y.n !== x.n); saveShared(); if (said) showToast(said); render();
  }
  function openIdea(trip, x) {
    const a = x.answer, ops = a.ops.filter((op) => opOk(trip, op));
    $('sact-title').textContent = 'Your idea';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', 'You asked: ' + x.text), mk('p', 'cl-summary', a.summary));
    if (a.questions.length) { const q = mk('div', 'cl-questions'), ul = mk('ul'); a.questions.forEach((t) => ul.append(mk('li', '', t))); q.append(mk('strong', '', 'Claude asks'), ul); box.append(q); }
    if (ops.length) { const ul = mk('ul', 'memos'); ops.forEach((op) => { const li = mk('li', '', opText(trip, op)); if (op.why) li.append(mk('span', 'by', String(op.why))); ul.append(li); }); box.append(mk('strong', '', plural(ops.length, 'change')), ul); }
    if (ops.length) optRow(box, 'send', 'Send to the trip planners', 'They say yes or no', async () => {
      $('dlg-sact').close();
      try { await ideaCall(trip, { op: 'idea.send', n: x.n }); x.sent = true; saveShared(); showToast('Sent to the trip planners.'); render(); } catch (e) { showToast(e instanceof TypeError ? 'No connection. Try again when you are online.' : e.message); }
    });
    optRow(box, 'sparkles', a.questions.length ? 'Answer Claude' : 'Ask for something different', 'Claude tries again', () => { $('dlg-sact').close(); openAsk('idea', trip, x.n); });
    optRow(box, 'trash-2', 'Delete this idea', '', () => { $('dlg-sact').close(); dropIdea(trip, x, 'Idea deleted.'); });
    showSact();
  }

  /* Stops a guest adds go into the trip itself, through the invite link. Only the plan goes; ticks and ratings stay. */
  const PLAN = ['name', 'kind', 'time', 'part', 'dur', 'fixed', 'lat', 'lon', 'where', 'notes', 'url', 'book', 'go'];
  const planOf = (s) => Object.fromEntries(PLAN.map((k) => [k, s[k]]));
  const stopsOfTrip = (t) => new Map(t.days.flatMap((d) => d.stops.map((s, i) => [s.id, { s, day: d.id, after: i ? d.stops[i - 1].id : '' }])));
  // Our own stop came back from the relay: count it as known, so what changed here since (a tick, a rating) is kept.
  function baseWithOurs(f, now, theirs) {
    const base = JSON.parse(f.base), B = stopsOfTrip(base), R = stopsOfTrip(theirs);
    stopsOfTrip(now).forEach((x, id) => {
      if (B.has(id) || !R.has(id)) return;
      const d = base.days.find((y) => y.id === R.get(id).day) || base.days[0];
      d.stops.push(normStop(Object.assign({ id }, planOf(R.get(id).s))));
    });
    return base;
  }
  // Sends this phone's own stops that are new, changed or removed. True when something went.
  async function sendStops(id, f) {
    const now = tripById(id); if (!now) return false;
    const B = stopsOfTrip(JSON.parse(f.base)), L = stopsOfTrip(now), mine = new Set(f.mine || []), jobs = [];
    if (!f.old) f.old = [...L.keys()].filter((x) => !B.has(x) && !mine.has(x));
    L.forEach((x, sid) => {
      const was = B.get(sid);
      if (!was ? !f.old.includes(sid) : mine.has(sid) && (asText(planOf(x.s)) !== asText(planOf(was.s)) || x.day !== was.day)) jobs.push({ op: 'stop.put', stop: Object.assign({ id: sid }, planOf(x.s)), day: x.day, after: x.after, fresh: !was });
    });
    mine.forEach((sid) => { if (B.has(sid) && !L.has(sid)) jobs.push({ op: 'stop.del', stop: { id: sid } }); });
    let sent = false;
    for (const j of jobs) {
      if (j.fresh) { mine.add(j.stop.id); f.mine = [...mine]; saveFollows(); }
      const r = await postCall(now, j); let d = null; try { d = await r.json(); } catch (e) { /* not json */ }
      if (r.ok && d && d.ok) { sent = true; continue; }
      if ([400, 403, 413].includes(r.status)) { if (j.fresh) f.old = f.old.concat(j.stop.id); showToast((d && d.error) || 'That stop could not be shared.'); continue; }
      break;
    }
    return sent;
  }

  async function call(body) {
    const r = await T.relayPost(body);
    if (!r.ok && !(r.data && r.data.conflict)) { const e = new Error((r.data && r.data.error) || ('The relay answered ' + r.status + '.')); e.status = r.status; throw e; }
    return r.data;
  }
  // Can this phone share? Needs the relay set up, and a relay new enough to keep trips (it says so when pinged).
  async function canSync() {
    if (!T.relayReady()) return false;
    if (sync.can == null || Date.now() - (sync.canAt || 0) > 600000) { // asked again every 10 min, so a relay update shows without restarting the app
      try {
        const r = await T.relayPost({ ping: true });
        sync.can = !!(r.ok && r.data && r.data.trips); sync.canAt = Date.now();
        // Only a relay that knows "ask." requests may get them: an older one would file the text as a public episode request.
        store.set('tp.asks.ep', !!(r.ok && r.data && r.data.episodes));
        store.set('tp.heard.ok', !!(r.ok && r.data && r.data.heard));
        store.set('tp.maps.ok', !!(r.ok && r.data && r.data.maps));
        store.set('tp.asks.ck', !!(r.ok && r.data && r.data.check));
        store.set('tp.asks.sl', !!(r.ok && r.data && r.data.slides));
        store.set('tp.posts.ok', !!(r.ok && r.data && r.data.posts));
        store.set('tp.share.ok', !!(r.ok && r.data && r.data.share));
        store.set('tp.cal.ok', !!(r.ok && r.data && r.data.calendar));
        store.set('tp.gcal.ok', !!(r.ok && r.data && r.data.google));
        const a = !!(r.ok && r.data && r.data.asks);
        if (a !== canAsk()) { store.set('tp.asks.ok', a); if (tripsVisible() && !dialogOpen()) setTimeout(render, 0); }
      }
      catch (e) { return null; } // offline: unknown
    }
    return sync.can;
  }
  // Sends one trip; on a clash, merges with the newer copy and tries again.
  async function push(t) {
    let rec = syncRecs[t.id];
    for (let tries = 0; tries < 4; tries++) {
      const d = await call({ op: 'trips.put', id: t.id, trip: t, sha: rec ? rec.sha : undefined });
      if (d.ok) { syncRecs[t.id] = { sha: d.sha, base: asText(t) }; saveRecs(); return t; }
      if (d.gone) { rec = null; continue; } // the other phone deleted it while it changed here: keep it
      const merged = mergeTrips(rec ? JSON.parse(rec.base) : null, t, normTrip(d.trip));
      replaceLocal(merged);
      syncRecs[t.id] = rec = { sha: d.sha, base: asText(normTrip(d.trip)) };
      t = merged;
    }
    throw new Error('Could not save after several tries.');
  }
  function replaceLocal(t) {
    const i = trips.findIndex((x) => x.id === t.id);
    if (i >= 0) trips[i] = t; else trips.push(t);
    if (undoSnap && (undoSnap.all || undoSnap.id === t.id)) undoSnap = null; // undo would now undo the other phone's work too
    store.set('tp.trips', trips);
    sync.changed = true;
    window.dispatchEvent(new Event('tp-trips'));
  }
  async function runSync() {
    runFollows().then(runPosts);
    if (sync.busy) { sync.again = true; return; }
    const ok = await canSync();
    if (!ok) { sync.state = ok === null || !T.online() ? 'offline' : 'off'; drawSync(); return; }
    if (!T.online()) { sync.state = 'offline'; drawSync(); return; }
    if (dialogOpen()) { syncSoon(4000); return; } // never swap a trip out from under an open form
    sync.busy = true; sync.state = 'busy'; sync.changed = false; drawSync();
    try {
      const remote = new Map((await call({ op: 'trips.list' })).trips.map((x) => [x.id, x.sha]));
      // An empty list after trips were shared means the store was lost or swapped, not that every trip was deleted:
      // keep them all here and send them again.
      if (!remote.size && Object.keys(syncRecs).length) { syncRecs = {}; saveRecs(); }
      for (const t of trips.slice()) {
        if (follows[t.id]) { // came from an invite link
          if (!remote.has(t.id)) continue; // someone else's trip: it never goes to this family's store
          // This phone has the family code now: it becomes a normal shared trip, keeping only what changed here.
          const d = await call({ op: 'trips.get', id: t.id }), theirs = normTrip(d.trip);
          const merged = mergeTrips(JSON.parse(follows[t.id].base), tripById(t.id) || t, theirs);
          delete follows[t.id]; saveFollows();
          trips.forEach((x) => { if (x.id === t.id) x.days.forEach((y) => y.stops.forEach((s) => postsAt(s.id, 'rate').filter((p) => p.mine).forEach((p) => queuePost(t, { op: 'del', id: p.id })))); }); // the rating is on the stop itself now
          replaceLocal(merged); syncRecs[t.id] = { sha: d.sha, base: asText(theirs) };
          if (asText(merged) !== asText(theirs)) await push(merged);
          continue;
        }
        const rec = syncRecs[t.id], dirty = !rec || asText(t) !== rec.base, rsha = remote.get(t.id);
        if (rec && !rsha) { // deleted on the other phone
          if (!dirty) { trips = trips.filter((x) => x.id !== t.id); delete syncRecs[t.id]; store.set('tp.trips', trips); sync.changed = true; window.dispatchEvent(new Event('tp-trips')); continue; }
          delete syncRecs[t.id];
        }
        if (rec && rsha && rsha !== rec.sha) { // saved on the other phone
          const d = await call({ op: 'trips.get', id: t.id });
          const theirs = normTrip(d.trip);
          if (!dirty) { replaceLocal(theirs); syncRecs[t.id] = { sha: d.sha, base: asText(theirs) }; continue; }
          const merged = mergeTrips(JSON.parse(rec.base), t, theirs);
          replaceLocal(merged); syncRecs[t.id] = { sha: d.sha, base: asText(theirs) };
          await push(merged); continue;
        }
        if (dirty) await push(t);
      }
      for (const id of Object.keys(syncRecs)) { // deleted on this phone
        if (trips.some((t) => t.id === id)) continue;
        if (remote.has(id)) await call({ op: 'trips.delete', id });
        delete syncRecs[id];
      }
      for (const [id] of remote) { // new on the other phone
        if (trips.some((t) => t.id === id) || syncRecs[id]) continue;
        const d = await call({ op: 'trips.get', id });
        const theirs = normTrip(d.trip);
        replaceLocal(theirs); syncRecs[id] = { sha: d.sha, base: asText(theirs) };
      }
      saveRecs();
      sync.state = 'ok'; sync.at = Date.now(); sync.error = ''; store.set('tp.tripsync.at', sync.at);
    } catch (e) {
      saveRecs();
      // A TypeError is the network itself (no signal, or Wi-Fi that is not really online), not the relay saying no.
      sync.state = !T.online() || e instanceof TypeError ? 'offline' : 'error'; sync.error = e.message || 'Something went wrong.';
      if (e.status === 501) sync.can = false;
    } finally {
      sync.busy = false;
    }
    if (sync.changed && tripsVisible() && !dialogOpen()) render(); else drawSync();
    if (sync.state === 'ok') { runAsks(); calPush(); T.heardSync(); runPosts(); }
    if (sync.again) { sync.again = false; syncSoon(500); }
  }
  function syncText() {
    const film = cur.page !== 'list' && filmText(tripById(cur.id)); if (film) return film;
    const f = cur.page !== 'list' && follows[cur.id];
    if (f) return followText(f);
    if (sync.state === 'off' && !T.relayReady() && trips.some((t) => follows[t.id])) return 'Trips shared with you update by themselves.';
    if (sync.state === 'off') return T.relayReady() ? 'Kept on this phone. Your relay needs the trips update to share them (see relay/README.md).' : 'Kept on this phone only. To share trips between phones, set up the request relay in Settings.';
    if (sync.state === 'busy') return 'Syncing with your other phone…';
    if (sync.state === 'offline') return 'Can’t reach the internet just now. Changes are saved here and sync when you are back online.';
    if (sync.state === 'error') return 'Could not sync just now: ' + sync.error + ' Changes are saved here and will try again.';
    if (!sync.at) return 'Shared between your phones.';
    const m = Math.round((Date.now() - sync.at) / 60000);
    return 'Shared between your phones. Synced ' + (m < 1 ? 'just now' : m < 60 ? m + ' min ago' : 'at ' + new Date(sync.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) + '.';
  }
  function syncLine() {
    const p = mk('p', 'fine sync-note ' + sync.state, syncText()); p.id = 'trip-sync'; p.setAttribute('role', 'status');
    return p;
  }
  function drawSync() { const p = $('trip-sync'); if (p) { p.textContent = syncText(); p.className = 'fine sync-note ' + sync.state; } const n = $('film-note'); if (n) { n.textContent = filmText(tripById(cur.id)); n.hidden = !n.textContent; } }

  /* ---------- asking Claude: requests go to the private repository as issues, answers come back as suggestions ----------
   * tp.asks keeps what this phone last heard: requests still waiting, Claude's suggestions (each the parsed file), and
   * answers (approved / turned down) still to report when the relay was out of reach. Nothing Claude sends changes a
   * trip until you approve it here. */
  let asks = Object.assign({ pending: [], suggestions: {}, outbox: [] }, store.get('tp.asks', {}) || {});
  const saveAsks = () => store.set('tp.asks', asks);
  const canAsk = () => T.relayReady() && store.get('tp.asks.ok', false) === true;
  const canEpisodes = () => canAsk() && store.get('tp.asks.ep', false) === true;
  let askCtx = null, askFile = null, cl = null;
  const MAX_FILE = 4.4 * 1024 * 1024;
  const ago = (at) => { const m = Math.round((Date.now() - new Date(at).getTime()) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' }); };

  function openAsk(kind, trip, replyTo, day) {
    if (kind === 'idea' && needName(trip)) { askName(() => openAsk(kind, trip, replyTo, day)); return; }
    askCtx = { kind, trip, replyTo, day };
    const isNew = kind === 'new', isEp = kind === 'episodes';
    $('ask-title').textContent = kind === 'idea' ? 'Suggest a change' : isNew ? 'Bring in an itinerary' : kind === 'reply' ? 'Reply to Claude' : isEp ? 'Make episodes for ' + dayLabel(dayDate(trip, day), { weekday: 'long', day: 'numeric', month: 'long' }) : 'Ask Claude about this trip';
    ['ask-file-btn', 'ask-doc-wrap', 'ask-doc-hint'].forEach((id) => { $(id).hidden = isEp || kind === 'idea'; });
    $('ask-intro').textContent = kind === 'idea' ? 'Tell Claude your idea. You check the answer, then send it to the trip planners.' : isNew
      ? 'Paste it, snap a photo, or add a document. Claude makes a trip for you to check.'
      : kind === 'reply' ? 'Say what to change, or answer Claude\u2019s questions. Claude sends a new suggestion.'
        : isEp ? 'Claude writes walking tours for this day\u2019s stops. They are public, but never show dates, hotels, bookings or notes.'
        : 'Say what to change, or add a booking or a list. You approve each change.';
    $('ask-name-wrap').hidden = !isNew;
    $('ask-text-label').textContent = kind === 'idea' ? 'Your idea' : isNew ? 'Paste the itinerary, or tell Claude about the trip' : isEp ? 'Anything to focus on? (optional)' : 'Your message';
    $('ask-text').placeholder = kind === 'idea' ? 'Could we add a food tour on Friday?' : isEp ? 'More on the architecture; skip the restaurants; keep it short.' : isNew ? 'Dec 28 to Jan 2, Lisbon. Day 1: arrive 11 am, hotel in Chiado, dinner booked 8 pm at...' : kind === 'reply' ? 'Make day 2 lighter, we land late.' : 'Add the restaurants from this list where they fit. / The hotel changed, here is the booking.';
    ['ask-name', 'ask-text', 'ask-doc'].forEach((id) => { $(id).value = ''; });
    setAskFile(null);
    $('ask-err').hidden = true;
    $('ask-send').disabled = false; $('ask-send').textContent = 'Send to Claude';
    $('dlg-ask').showModal();
  }
  function setAskFile(f) {
    askFile = f;
    $('ask-file-chip').hidden = !f;
    $('ask-file-btn').hidden = !!f || (askCtx && ['episodes', 'idea'].includes(askCtx.kind));
    if (f) $('ask-file-name').textContent = f.name + ' (' + Math.max(1, Math.round(f.blob.size / 1024)) + ' KB)';
  }
  const askErr = (m) => { $('ask-err').textContent = m; $('ask-err').hidden = false; };
  // Phone photos are large: shrink them to at most 2000 px on the long side (still easy to read) as a JPEG.
  async function shrinkImage(file, side, quality) {
    try {
      const bmp = await createImageBitmap(file);
      const k = Math.min(1, (side || 2000) / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality || 0.85));
      return blob ? { blob, type: 'image/jpeg', name: file.name.replace(/\.[^.]*$/, '') + '.jpg' } : null;
    } catch (e) { return null; }
  }
  async function pickAskFile(file) {
    $('ask-err').hidden = true;
    let f = { blob: file, type: file.type || '', name: file.name || 'document' };
    if (!f.type) { const ext = (f.name.match(/\.(\w+)$/) || [])[1] || ''; f.type = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword', odt: 'application/vnd.oasis.opendocument.text', txt: 'text/plain', md: 'text/markdown', rtf: 'application/rtf', csv: 'text/csv' }[ext.toLowerCase()] || ''; }
    if (/^image\//.test(f.type) && (file.size > 900 * 1024 || /hei[cf]/.test(f.type))) f = (await shrinkImage(file)) || f;
    if (!f.type) return askErr('Add a PDF, a Word or text document, or a photo.');
    if (f.blob.size > MAX_FILE) return askErr('That file is too large to send (about 4 MB at most). Try a PDF, or paste the text.');
    setAskFile(f);
  }
  const toB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).replace(/^[^,]*,/, '')); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
  async function sendAsk() {
    const { kind, trip, replyTo, day } = askCtx;
    const isEp = kind === 'episodes';
    const text = $('ask-text').value.trim(), doc = isEp ? '' : $('ask-doc').value.trim(), name = $('ask-name').value.trim();
    if (!text && !doc && !askFile && !isEp) return askErr(kind === 'new' ? 'Paste the itinerary, add a document, or give a Google Doc link.' : 'Write your message first.');
    if (doc && !/^https:\/\/docs\.google\.com\/document\/d\//.test(doc)) return askErr('That does not look like a Google Doc link. It starts with https://docs.google.com/document/d/');
    if (kind === 'idea') {
      const b = $('ask-send'); b.disabled = true; $('ask-err').hidden = true;
      try {
        await ideaCall(trip, { op: 'idea.ask', text, replyTo: replyTo || undefined });
        try { await loadIdeas(trip); } catch (e) { /* it is sent; the list comes with the next sync */ }
        $('dlg-ask').close(); showToast('Sent to Claude. The answer shows up here, usually within a few minutes.'); render();
      } catch (e) { askErr(e instanceof TypeError ? 'No connection. Your text stays here. Try again when you are online.' : e.message); }
      b.disabled = false; return undefined;
    }
    if (!canAsk()) return askErr('The request relay needs its latest update before it can take this (see relay/README.md).');
    if (!T.online()) return askErr('You need a connection to send this. Your text stays here; try again when you are back online.');
    const b = $('ask-send'); b.disabled = true; $('ask-err').hidden = true;
    try {
      let file;
      if (askFile) {
        b.textContent = 'Sending the document\u2026';
        const r = await T.relayRaw('TPUPLOAD ' + JSON.stringify({ name: askFile.name, type: askFile.type }) + '\n' + await toB64(askFile.blob));
        if (!r.ok) throw new Error((r.data && r.data.error) || 'The relay did not take the document (' + r.status + ').');
        file = r.data.path;
      }
      b.textContent = 'Sending\u2026';
      const firstLine = (text.split('\n')[0] || '').slice(0, 60);
      const title = isEp ? trip.name + ': episodes for ' + dayLabel(dayDate(trip, day)) : kind === 'new' ? (name || firstLine || (askFile ? askFile.name : 'An itinerary')) : (trip ? trip.name + ': ' : '') + (firstLine || 'a change');
      const d = await call({ op: 'ask.send', kind, title, text, docUrl: doc || undefined, file, tripId: trip ? trip.id : undefined, tripName: kind === 'new' ? name || undefined : trip && trip.name, replyTo: replyTo || undefined, day: isEp ? day : undefined });
      if (!d.ok) throw new Error(d.error || 'Could not send.');
      asks.pending.push({ number: d.number, title, at: new Date().toISOString(), tripId: trip ? trip.id : null, local: true });
      if (replyTo) answered(replyTo, 'Asked for something different instead (request #' + d.number + ').');
      saveAsks();
      $('dlg-ask').close();
      showToast(isEp ? 'Sent to Claude. Writing episodes takes a while; they show up here when ready.' : 'Sent to Claude. The answer shows up here, usually within a few minutes.');
      render();
    } catch (e) {
      askErr(e instanceof TypeError ? 'Could not reach the relay. Check the connection and try again.' : e.message);
      b.disabled = false; b.textContent = 'Send to Claude';
    }
  }

  // Asks the relay what is waiting and what Claude has answered.
  async function runAsks() {
    if (!T.online() || (await canSync()) !== true || !canAsk()) return;
    try {
      for (const a of asks.outbox.slice()) { await call({ op: 'ask.done', id: a.id, note: a.note }); asks.outbox = asks.outbox.filter((x) => x !== a); saveAsks(); }
      const d = await call({ op: 'ask.list' });
      const before = asText([asks.pending, Object.keys(asks.suggestions)]);
      let fresh = 0;
      // GitHub's list of open requests can lag by a minute or so: a request just sent may be missing from it, and one
      // Claude just answered may still be on it. So keep one sent from here for a few minutes even when it is missing,
      // and never show one as waiting once its answer is here (an answer has the request's number).
      const live = new Set(d.suggestions.map((x) => x.id));
      const listed = new Set(d.pending.map((p) => p.number));
      const recent = asks.pending.filter((p) => p.local && !listed.has(p.number) && Date.now() - new Date(p.at).getTime() < 5 * 60000);
      asks.pending = d.pending.concat(recent).filter((p) => !live.has(String(p.number)) && !asks.outbox.some((a) => a.id === String(p.number)));
      Object.keys(asks.suggestions).forEach((id) => { if (!live.has(id)) delete asks.suggestions[id]; });
      for (const x of d.suggestions) {
        if (asks.outbox.some((a) => a.id === x.id)) continue; // already answered here
        if (asks.suggestions[x.id] && asks.suggestions[x.id].sha === x.sha) continue;
        const g = await call({ op: 'ask.get', id: x.id });
        if (g.ok) {
          if (!asks.suggestions[x.id]) fresh++;
          asks.suggestions[x.id] = { sha: g.sha, s: g.suggestion, at: Date.now(), by: x.by || '' };
          if (g.suggestion && Array.isArray(g.suggestion.episodes) && T.refreshLibrary) T.refreshLibrary();
        }
      }
      saveAsks();
      autoCheck();
      if (fresh) showToast(fresh === 1 ? 'Claude\u2019s suggestion is ready.' : fresh + ' suggestions from Claude are ready.');
      if (before !== asText([asks.pending, Object.keys(asks.suggestions)]) && tripsVisible() && !dialogOpen()) render();
    } catch (e) { /* tried again with the next sync */ }
  }
  // Tells Claude (through a comment on the request) what you did with a suggestion, and clears it.
  function answered(id, note) {
    delete asks.suggestions[id];
    asks.outbox.push({ id: String(id), note });
    saveAsks();
    setTimeout(runAsks, 300);
  }

  // What a suggestion is, in one place, so the card, the sheet and its buttons always agree. A whole trip comes first:
  // a new trip also carries the places Claude checked, and must still read as a new trip. A whole trip for a trip
  // already on this phone is a new plan for it; if that trip is gone, it can still be added as a new one.
  function sgKind(s) {
    if (s.brief) return 'brief';
    if (Array.isArray(s.episodes)) return 'episodes';
    if (s.trip && typeof s.trip === 'object') return s.tripId && tripById(s.tripId) ? 'plan' : 'trip';
    if (Array.isArray(s.checks) && s.checks.length) return 'checks';
    return 'ops';
  }

  // The "Claude" cards: on the list page everything, on a trip page what belongs to that trip.
  function claudeBox(trip) {
    const box = mk('div', 'claude-box');
    Object.keys(asks.suggestions).sort((a, b) => a - b).forEach((id) => {
      const s = asks.suggestions[id].s || {};
      if (trip ? s.tripId !== trip.id : false) return;
      const c = mk('button', 'cl-card'); c.type = 'button';
      const target = s.tripId && tripById(s.tripId);
      const nClosed = Array.isArray(s.checks) ? s.checks.filter((c) => c && c.status !== 'open').length : 0;
      const k = sgKind(s), forT = target && !trip ? ' for ' + target.name : '';
      const head = k === 'brief' ? 'Your storybook for the slides is ready' + (target && !trip ? ': ' + target.name : '')
        : k === 'episodes' ? (s.episodes.length === 1 ? 'A new episode is ready' : s.episodes.length + ' new episodes are ready') + forT
        : k === 'plan' ? 'A new plan from Claude' + forT
        : k === 'trip' ? 'A new trip from Claude: ' + (s.trip.name || 'untitled')
        : k === 'checks' ? 'Claude checked the places' + forT + (nClosed ? ': ' + nClosed + ' need a look' : ': all open')
        : (s.ops && s.ops.length ? 'Claude suggests ' + s.ops.length + (s.ops.length === 1 ? ' change' : ' changes') : 'Claude has a question') + (target && !trip ? ' to ' + target.name : '');
      c.append(mk('strong', '', asks.suggestions[id].by ? 'Idea from ' + asks.suggestions[id].by + ': ' + head.replace(/^Claude suggests /, '') : head), mk('small', '', (s.summary || '').slice(0, 140) || 'Tap to look it over.'));
      c.addEventListener('click', () => openReview(id));
      box.append(c);
    });
    asks.pending.forEach((p) => {
      if (trip ? p.tripId !== trip.id : false) return;
      if (asks.suggestions[String(p.number)]) return; // answered: the card above says so
      const w = mk('p', 'cl-wait'); const t = mk('span', '');
      t.append(document.createTextNode('Waiting for Claude: ' + p.title + ' '), mk('small', '', '\u00b7 sent ' + ago(p.at)));
      w.append(t); box.append(w);
    });
    return box.childNodes.length ? box : null;
  }

  // Ops Claude may send, on top of the app's own retime/move/place/skip.
  function opOk(trip, op) {
    if (!op || typeof op !== 'object') return false;
    if (op.type === 'trip' || op.type === 'days') return true;
    if (op.type === 'add') return !!op.stop && Number.isInteger(op.toDay) && op.toDay >= 0 && op.toDay < 60;
    if (op.type === 'stay') return Number.isInteger(op.day) && op.day >= 0 && op.day < 60 && Number.isInteger(op.nights) && op.nights > 0 && !!stayText(op.place);
    if (!findStop(trip, op.stopId)) return false;
    if (op.type === 'move' || op.type === 'place') return Number.isInteger(op.toDay) && op.toDay >= 0 && op.toDay < 60;
    if (op.type === 'retime') return /^\d{2}:\d{2}$/.test(op.to || '');
    return op.type === 'edit' || op.type === 'remove' || op.type === 'skip';
  }
  function opText(trip, op) {
    if (op.text) return op.text;
    const f = op.stopId && findStop(trip, op.stopId), n = f ? f.s.name : '';
    return { add: 'Add ' + ((op.stop && op.stop.name) || 'a stop') + ' on day ' + (op.toDay + 1), edit: 'Change ' + n, remove: 'Remove ' + n, retime: 'Move ' + n + ' to ' + op.to, skip: 'Skip ' + n, move: 'Move ' + n + ' to day ' + (op.toDay + 1), place: 'Move ' + n + ' to day ' + (op.toDay + 1), trip: 'Change the trip details', stay: 'Stay in ' + op.place + ' from day ' + (op.day + 1) + ', ' + plural(op.nights, 'night'), days: op.before ? 'Add ' + op.before + (op.before === 1 ? ' day' : ' days') + ' at the start' + (op.count ? ', making ' + op.count + ' days' : '') : 'Make the trip ' + op.count + ' days' }[op.type] || 'A change';
  }

  function openReview(id) {
    const rec = asks.suggestions[id]; if (!rec) return;
    const s = rec.s || {};
    cl = { id, s };
    const target = s.tripId ? tripById(s.tripId) : null;
    const kind = sgKind(s);
    $('cl-title').textContent = { brief: 'Storybook for the slides', episodes: 'New episodes' + (target ? ' for ' + target.name : ''), plan: 'A new plan for ' + (target ? target.name : 'your trip'), trip: 'A new trip from Claude', checks: 'Places checked' + (target ? ' for ' + target.name : '') }[kind] || 'Claude\u2019s suggestion' + (target ? ' for ' + target.name : '');
    $('cl-summary').textContent = (rec.by ? 'Idea from ' + rec.by + '. ' : '') + (s.summary || '');
    const q = $('cl-questions'); q.textContent = '';
    const qs = Array.isArray(s.questions) ? s.questions.filter(Boolean) : [];
    q.hidden = !qs.length;
    if (qs.length) { q.append(mk('strong', '', 'Claude asks')); const ul = mk('ul'); qs.forEach((x) => ul.append(mk('li', '', String(x)))); q.append(ul); }
    const bodyEl = $('cl-body'); bodyEl.textContent = '';
    const warn = (m) => { $('cl-warn').textContent = m; $('cl-warn').hidden = !m; };
    warn('');
    const apply = $('cl-apply');
    if (kind === 'brief') {
      const b = normBrief(s.brief);
      if (!b) warn('This storybook came back empty. Ask again.');
      else {
        const pre = mk('div', 'brief-peek');
        pre.textContent = b.text.slice(0, 1200) + (b.text.length > 1200 ? '\u2026' : '');
        bodyEl.append(mk('p', 'fine', 'Keep it. Then tap Slides to send it to NotebookLM.'), pre);
      }
      if (!target) warn('That trip is not on this phone any more.');
      apply.hidden = !b || !target; apply.textContent = 'Keep it';
    } else if (kind === 'episodes') {
      const ul = mk('div', 'trip-eps');
      s.episodes.forEach((e) => {
        const b = btn('trip-ep', '', () => { $('dlg-claude').close(); location.hash = '#/e/' + encodeURIComponent(e.id); });
        b.append(mk('strong', '', e.title || e.id), mk('small', '', (e.minutes ? e.minutes + ' min \u00b7 ' : '') + 'Open the episode'));
        ul.append(b);
      });
      bodyEl.append(ul, mk('p', 'fine', 'The text reads aloud now; the recorded voices follow in about half an hour. Listen buttons on the day link to them.'));
      apply.hidden = false; apply.textContent = 'Got it';
    } else if (kind === 'trip' || kind === 'plan') {
      const t = normTrip(s.trip);
      if (kind === 'plan') bodyEl.append(mk('p', 'fine', 'This replaces the whole plan for ' + target.name + '. You can undo it.'));
      bodyEl.append(mk('p', 'fine', t.name + ' \u00b7 ' + tripDates(t) + ' \u00b7 ' + t.days.length + (t.days.length === 1 ? ' day' : ' days')));
      t.days.forEach((d, di) => {
        bodyEl.append(mk('h3', 'cl-day', dayLabel(dayDate(t, di), { weekday: 'long', day: 'numeric', month: 'long' })));
        if (d.stay && di < t.days.length - 1) bodyEl.append(mk('p', 'fine', 'Staying in ' + d.stay));
        const ul = mk('ul', 'cl-stops');
        if (!d.stops.length) ul.append(mk('li', 'fine', 'Nothing planned yet.'));
        d.stops.forEach((x) => {
          const li = mk('li');
          li.append(mk('span', 't', x.time ? clock(hm(x.time)) : x.part ? PARTS[x.part] : ''));
          const n = mk('span', 'n'); n.append(mk('strong', '', x.name), mk('small', '', stopMeta(x) + (x.notes ? ' \u00b7 ' + x.notes.slice(0, 120) : '')));
          // A travel stop (a transfer, a flight) has no leg of its own, so legInfo gives nothing for it: show only real legs.
          const gi = x.go && (x.go.mode || x.go.how) ? legInfo({ kind: 'sight' }, Object.assign({}, x, { kind: 'sight' }), x.go.min) : null;
          if (gi) n.append(legText('Getting there: ' + gi.text, x.go.mode ? legIcon(x) : ''));
          const pn = notesEl(x); if (pn) n.append(pn);
          const lk = linkEl(x, 'cl-link'); if (lk) n.append(lk);
          li.append(n); ul.append(li);
        });
        bodyEl.append(ul);
      });
      apply.hidden = false; apply.textContent = kind === 'plan' ? 'Use the new plan' : 'Add this trip';
    } else if ((Array.isArray(s.ops) && s.ops.length) || (Array.isArray(s.checks) && s.checks.length)) {
      const checks = Array.isArray(s.checks) ? s.checks : [], ops = Array.isArray(s.ops) ? s.ops : [];
      if (checks.length) {
        // What Claude found about each place: shown as it will be saved on the stops.
        const cu = mk('ul', 'cl-stops');
        checks.forEach((c) => {
          const f = target && findStop(target, c.stopId); if (!f) return;
          const shown = normStop(Object.assign({}, f.s, { check: c, url: f.s.url || c.url, book: c.book || f.s.book }));
          const li = mk('li', shown.check && shown.check.status === 'closed' ? 'closed' : '');
          const n = mk('span', 'n'); n.append(mk('strong', '', f.s.name));
          const pn = notesEl(shown); if (pn) n.append(pn);
          const lk = linkEl(shown, 'cl-link'); if (lk) n.append(lk);
          li.append(n); cu.append(li);
        });
        bodyEl.append(mk('h3', 'cl-day', 'What Claude found'), cu);
        if (ops.length) bodyEl.append(mk('h3', 'cl-day', 'Suggested changes'));
      }
      if (!target) warn('That trip is not on this phone any more, so these changes cannot be applied.');
      const ul = mk('ul', 'sg-list');
      // Days added at the start renumber the days the other changes point at, so that one cannot be left out.
      const locked = (op) => op.type === 'days' && op.before > 0;
      if (target && ops.filter((op) => opOk(target, op)).length > 5) {
        const all = (on) => ul.querySelectorAll('input[type=checkbox]:not(:disabled)').forEach((c) => { c.checked = on; });
        const row = mk('div', 'sg-all');
        row.append(btn('btn-sm ghost', 'Tick all', () => all(true)), btn('btn-sm ghost', 'Untick all', () => all(false)));
        bodyEl.append(row);
      }
      ops.forEach((op, i) => {
        const ok = !!target && opOk(target, op);
        const li = mk('li', 'sg-item' + (ok ? '' : ' stale'));
        const lab = mk('label', '');
        const cb = mk('input'); cb.type = 'checkbox'; cb.checked = ok; cb.disabled = !ok || locked(op); cb.dataset.i = String(i);
        if (ok && locked(op)) cb.dataset.keep = '1';
        const t = mk('span', ''); t.append(mk('strong', '', target ? opText(target, op) : op.text || 'A change'), mk('small', '', !ok ? 'That stop has changed since Claude looked, so this one is left out.' : locked(op) ? 'The other changes need this one.' : op.why || ''));
        const st = op.type === 'add' ? normStop(op.stop) : op.type === 'edit' && op.set && (op.set.name || op.set.url) ? normStop(Object.assign({}, target && findStop(target, op.stopId) ? editBase(findStop(target, op.stopId).s, op.set) : {}, op.set)) : null;
        lab.append(cb, t); li.append(lab);
        if (st) { const pn = notesEl(st); const lk = linkEl(st, 'cl-link'); if (pn || lk) { const x = mk('div', 'sg-extra'); if (pn) x.append(pn); if (lk) x.append(lk); li.append(x); } }
        ul.append(li);
      });
      bodyEl.append(ul);
      apply.hidden = !target;
      apply.textContent = checks.length ? (ops.length ? 'Save what Claude found and apply the ticked changes' : 'Save what Claude found') : ops.length > 1 ? 'Apply the ticked changes' : 'Apply';
    } else apply.hidden = true;
    $('cl-reply').textContent = qs.length && apply.hidden ? 'Answer Claude' : 'Ask for something different';
    $('dlg-claude').showModal();
  }
  function applyReview() {
    if (!cl) return;
    const { id, s } = cl;
    const kind = sgKind(s);
    if (kind === 'episodes') { $('dlg-claude').close(); answered(id, 'Seen the new episodes.'); render(); return; }
    if (kind === 'brief') {
      const t = tripById(s.tripId), b = normBrief(s.brief);
      $('dlg-claude').close();
      if (!t || !b) { answered(id, 'Could not keep the storybook.'); render(); return; }
      commit(t, 'Storybook kept.', () => { t.brief = b; });
      store.set('tp.slides.src', 'claude');
      answered(id, 'Kept the storybook for slides.');
      return;
    }
    if (kind === 'plan') {
      const t = tripById(s.tripId), plan = normTrip(s.trip);
      // Stops Claude kept (same id) keep what happened to them here; every other stop gets a fresh id.
      const had = new Map(); t.days.forEach((d) => d.stops.forEach((x) => had.set(x.id, x)));
      plan.days.forEach((d) => d.stops.forEach((x) => {
        const old = had.get(x.id);
        if (old) { x.status = old.status; x.at = old.at; x.rate = old.rate; x.memo = old.memo; x.off = old.off; x.by = old.by; x.byId = old.byId; x.aka = old.aka; had.delete(x.id); } else x.id = uid('s');
      }));
      $('dlg-claude').close();
      commit(t, 'New plan in place.', () => {
        if (plan.name) t.name = plan.name;
        // A plan that says nothing about where you stay keeps the towns you chose, on their dates.
        if (!plan.days.some((d) => d.stay)) {
          const had = new Map(t.days.map((d, i) => [dayDate(t, i), d.stay]));
          plan.days.forEach((d, i) => setStay(d, had.get(dayDate(plan, i))));
        }
        t.start = plan.start; if (plan.tz) t.tz = plan.tz;
        t.days = plan.days;
        if (Array.isArray(s.checks) && s.checks.length) t.checked = Date.now();
      });
      locateLater(t, null, true);
      answered(id, 'Used the new plan for "' + t.name + '".');
      return;
    }
    if (kind === 'trip') {
      const t = normTrip(Object.assign({}, s.trip, { id: uid('t'), created: Date.now(), updated: Date.now(), sample: undefined, cal: undefined }));
      remember(null, 'Trip added.');
      trips.push(t); save(t);
      $('dlg-claude').close();
      answered(id, 'Added the trip "' + t.name + '" as suggested.');
      offerUndo('Trip added.');
      locateLater(t, null, true);
      location.hash = '#/trip/' + encodeURIComponent(t.id);
      return;
    }
    const trip = tripById(s.tripId); if (!trip) return;
    const checks = Array.isArray(s.checks) ? s.checks : [];
    const boxes = [...$('cl-body').querySelectorAll('input[type=checkbox]')];
    const keep = boxes.filter((c) => c.checked).map((c) => s.ops[+c.dataset.i]);
    const left = boxes.filter((c) => !c.checked && !c.disabled && !c.dataset.keep).map((c) => opText(trip, s.ops[+c.dataset.i]));
    $('dlg-claude').close();
    if (!keep.length && !checks.length) { answered(id, 'Applied none of the changes.'); render(); return; }
    const texts = keep.map((op) => opText(trip, op));
    const label = checks.length ? (keep.length ? 'Check saved and ' + keep.length + (keep.length === 1 ? ' change' : ' changes') + ' applied.' : 'Check saved.') : keep.length === 1 ? 'Claude\u2019s change applied.' : keep.length + ' of Claude\u2019s changes applied.';
    commit(trip, label, () => { applyChecks(trip, checks); applyOps(trip, keep); });
    locateLater(trip, null, true);
    answered(id, (checks.length ? 'Saved the check. ' : '') + (texts.length ? 'Applied: ' + texts.join('; ') : 'Applied no changes') + (left.length ? '. Not applied: ' + left.join('; ') : '') + '.');
  }
  // Saves what a check found on each stop (and a website or booking need it turned up), and when the trip was checked.
  function applyChecks(trip, checks) {
    if (!checks.length) return;
    checks.forEach((c) => {
      const f = findStop(trip, c.stopId); if (!f) return;
      f.s.check = normCheck(c);
      if (!f.s.url && goodUrl(c.url)) f.s.url = goodUrl(c.url);
      if (c.book === 'needed' || c.book === 'recommended') f.s.book = c.book;
    });
    trip.checked = Date.now();
  }
  // Check places: on request (More menu), and by itself once, a week or less before a trip starts.
  const canCheck = () => canAsk() && store.get('tp.asks.ck', false) === true;
  function checkWaiting(trip) { return asks.pending.some((p) => p.tripId === trip.id && /: check the places$/.test(p.title)); }
  async function askCheck(trip, auto) {
    if (!canCheck() || checkWaiting(trip)) return false;
    try {
      const d = await call({ op: 'ask.send', kind: 'check', auto: !!auto, tripId: trip.id, tripName: trip.name, title: trip.name + ': check the places' });
      if (!d.ok) throw new Error(d.error || 'Could not send.');
      asks.pending.push({ number: d.number, title: trip.name + ': check the places', at: new Date().toISOString(), tripId: trip.id, local: true });
      saveAsks();
      trip.checkAsked = Date.now(); save(trip);
      return true;
    } catch (e) { if (!auto) showToast(e instanceof TypeError ? 'Could not reach the relay. Try again when you are online.' : e.message); return false; }
  }
  async function autoCheck() {
    if (!canCheck()) return;
    const today = parseISO(todayISO());
    for (const t of trips) {
      const days = Math.round((parseISO(t.start) - today) / 864e5);
      if (days < 1 || days > 7 || t.sample) continue;
      if (t.checked && Date.now() - t.checked < 5 * 864e5) continue;      // checked recently enough
      if (t.checkAsked && Date.now() - t.checkAsked < 3 * 864e5) continue; // asked already (on either phone)
      if (!t.days.some((d) => d.stops.some((s) => s.kind !== 'travel'))) continue;
      if (await askCheck(t, true)) { showToast('Claude is checking the places for ' + t.name + ' before you go.'); return; }
    }
  }
  // Turning down asks why (one tap, or say more), so the "From the app" note tells Claude what to do differently.
  function rejectReview() {
    if (!cl) return;
    $('dlg-claude').close();
    document.querySelectorAll('input[name=rj-why]').forEach((r) => { r.checked = false; });
    $('rj-text').value = '';
    $('dlg-reject').showModal();
  }
  function sendReject() {
    if (!cl) return;
    const why = (document.querySelector('input[name=rj-why]:checked') || {}).value || '';
    const more = $('rj-text').value.replace(/\s+/g, ' ').trim().slice(0, 600);
    $('dlg-reject').close();
    answered(cl.id, 'Turned down.' + (why ? ' Why: ' + why + '.' : '') + (more ? ' They said: ' + more : ''));
    showToast('Turned down. Claude will see why.');
    render();
  }
  function replyReview() {
    if (!cl) return;
    const trip = cl.s.tripId ? tripById(cl.s.tripId) : null;
    $('dlg-claude').close();
    openAsk('reply', trip, cl.id);
  }

  /* ---------- episodes: walking-tour chapters at a trip's stops ----------
   * A stop gets a Listen button when a walking-tour episode has a stop within NEAR_M of it, or, for a stop with no
   * pin, one with the same name in the same area. Listen opens the player at that chapter. */
  const NEAR_M = 150;
  let epIndex = { src: null, list: [] };
  function episodeStops() {
    const eps = T.episodes ? T.episodes() : [];
    if (epIndex.src !== eps) {
      const list = [];
      eps.forEach((e) => { if (Array.isArray(e.chapters)) { try { T.stopsOf(e).forEach((st) => { if (isFinite(st.lat) && isFinite(st.lon)) list.push({ ep: e, st }); }); } catch (err) { /* odd episode */ } } });
      epIndex = { src: eps, list };
    }
    return epIndex.list;
  }
  const plain = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\b(the|de|la|le|het|of)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  function listenFor(trip, s) {
    if (s.kind === 'travel') return null;
    const all = episodeStops(); if (!all.length) return null;
    let best = null, bestD = Infinity;
    if (hasLoc(s)) all.forEach((x) => { const d = metres(s, x.st); if (d < NEAR_M && d < bestD) { best = x; bestD = d; } });
    if (best) return best;
    const n = plain(s.name);
    if (n.length < 6) return null;
    const anchor = hasLoc(s) ? s : trip.days.flatMap((d) => d.stops).find(hasLoc);
    const reach = hasLoc(s) ? 3000 : 30000;
    return all.find((x) => { const m = plain(x.st.name); return m.length >= 6 && (n.includes(m) || m.includes(n)) && (!anchor || metres(anchor, x.st) < reach); }) || null;
  }
  const listenHash = (x) => '#/e/' + encodeURIComponent(x.ep.id) + '?ch=' + x.st.ch + '&play=1';
  function listenBtn(x) {
    const b = btn('btn-sm ghost listen', '', () => { location.hash = listenHash(x); }, 'Listen to ' + x.st.name + ' in ' + x.ep.title);
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg><span>Listen</span>';
    return b;
  }
  // Every episode that covers at least one stop of the trip, with how many.
  function tripEpisodes(trip) {
    const by = new Map();
    trip.days.forEach((d) => d.stops.forEach((s) => { const x = listenFor(trip, s); if (x) { const e = by.get(x.ep.id) || { ep: x.ep, n: 0 }; e.n++; by.set(x.ep.id, e); } }));
    return [...by.values()].sort((a, b) => b.n - a.n)
      .concat(areaOverviews(trip.days.flatMap((d) => d.stops)).filter((ep) => !by.has(ep.id)).map((ep) => ({ ep, n: 0 })));
  }
  const BEFORE = 'Play before you go out';
  const NEAR_AREA = 25000; // metres: an episode about a place this close to a stop belongs with it
  function aroundStops(ep, stops) {
    const c = T.centreOf(ep);
    return !!c && stops.some((s) => hasLoc(s) && metres(s, { lat: c[0], lon: c[1] }) < NEAR_AREA);
  }
  // Overviews of the places these stops are in: to play before going out.
  const areaOverviews = (stops) => T.episodes().filter((e) => T.formatOf(e) === 'overview' && T.isPrimary(e) && aroundStops(e, stops));
  // What to play on a day: [{ ep, words }]. Tours that pass its stops first (those with stops still to come on top), then overviews.
  function dayEpisodes(trip, di) {
    const by = new Map(), stops = trip.days[di].stops;
    stops.forEach((s) => { const x = listenFor(trip, s); if (x) { if (!by.has(x.ep.id)) by.set(x.ep.id, { ep: x.ep, ss: [] }); by.get(x.ep.id).ss.push(s); } });
    const left = (x) => x.ss.some((s) => s.status === 'todo');
    return [...by.values()].sort((a, b) => left(b) - left(a))
      .map(({ ep, ss }) => ({ ep, words: ss[0].name + (ss.length > 1 ? ' and ' + (ss.length - 1) + ' more' : '') }))
      .concat(areaOverviews(stops).filter((e) => !by.has(e.id)).map((ep) => ({ ep, words: BEFORE })));
  }
  // For Home: the trip under way (or the next one), the way to its pages, and its episodes: today's, else the whole trip's.
  const tripsNow = () => trips.filter((t) => todayIndex(t) >= 0);
  const tripNext = () => trips.filter((t) => t.start > todayISO()).sort((a, b) => a.start.localeCompare(b.start))[0] || null;
  function listenNow() {
    const now = tripsNow(), t = now.find((x) => dayEpisodes(x, todayIndex(x)).length) || now[0] || tripNext();
    if (!t) return null;
    const di = todayIndex(t), hash = '#/trip/' + encodeURIComponent(t.id);
    const f = { name: t.name, when: di >= 0 ? longDay(t, di) : tripDates(t), hash, today: di >= 0 ? dayHash(t, di) : '', where: di >= 0 ? whereWords(t, di) : '' };
    f.eps = di >= 0 ? dayEpisodes(t, di) : [];
    f.title = 'Podcasts for today';
    if (!f.eps.length) {
      f.title = di >= 0 ? 'Podcasts for this trip' : 'Podcasts for your next trip';
      f.eps = tripEpisodes(t).map(({ ep, n }) => ({ ep, words: n ? coversWords(n) : BEFORE }));
    }
    return f;
  }
  const coversWords = (n) => 'covers ' + n + ' of your stops';
  // Tells whether an episode goes with the trip under way, or the next one when there is none.
  function onTrip() {
    const now = tripsNow(), next = tripNext(), list = now.length ? now : next ? [next] : [];
    const stops = list.flatMap((t) => t.days.flatMap((d) => d.stops)), ids = new Set(list.flatMap((t) => tripEpisodes(t).map((x) => x.ep.id)));
    return (e) => ids.has(e.id) || aroundStops(e, stops);
  }

  /* ---------- maps ---------- */
  const maps = {};
  function dropMap(key) { document.body.classList.remove('map-open'); if (maps[key]) { try { maps[key].remove(); } catch (e) { /* gone */ } delete maps[key]; } }
  // A stop's pin: the colour and icon of its kind, a tick once visited, and bigger with an amber ring when it is the one shown.
  function pinIcon(L, s, big) {
    const d = big ? 54 : 38;
    const el = mk('span', 'k-' + lookOf(s)); el.append(window.TPUI.ico(s.status === 'done' ? 'check' : KINDS[lookOf(s)].icon));
    return L.divIcon({ className: 'stop-pin ' + s.status + (big ? ' big' : ''), html: el.outerHTML, iconSize: [d, d], iconAnchor: [d / 2, d / 2] });
  }
  // extra: { stops, onTap }, skipped stops from other days that are close by. The map still opens on the day's own stops.
  async function drawDayMap(box, stops, key, shown, onPin, extra) {
    dropMap(key);
    const pts = stops.filter(hasLoc);
    if (!pts.length) { box.hidden = true; return; }
    box.hidden = false;
    try {
      const L = await T.loadLeaflet();
      if (!box.isConnected || maps[key]) return;
      box.textContent = '';
      const m = L.map(box, { zoomControl: true, attributionControl: true, zoomSnap: 0.25 });
      maps[key] = m;
      // On a phone the small map lets one finger scroll the page past it; "Full screen" gives it the whole screen to
      // pan and zoom freely.
      const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      const big = mk('button', 'map-big', 'Full screen'); big.type = 'button';
      const setBig = (on) => {
        box.classList.toggle('full', on); document.body.classList.toggle('map-open', on);
        big.textContent = on ? 'Close map' : 'Full screen';
        if (touch) { if (on) m.dragging.enable(); else m.dragging.disable(); }
        setTimeout(() => { if (maps[key] === m) fit(); }, 60); // keep the day's stops in view at the new size
      };
      big.addEventListener('click', (e) => { e.stopPropagation(); setBig(!box.classList.contains('full')); });
      L.DomEvent.disableClickPropagation(big);
      box.append(big);
      box.addEventListener('keydown', (e) => { if (e.key === 'Escape' && box.classList.contains('full')) setBig(false); });
      L.tileLayer(T.OSM_TILES, { maxZoom: 20, maxNativeZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(m);
      L.polyline(pts.map((s) => [s.lat, s.lon]), { color: '#15303d', weight: 5, opacity: 0.9, dashArray: '1 10', lineCap: 'round' }).addTo(m);
      const pins = [];
      stops.forEach((s, k) => {
        if (!hasLoc(s)) return;
        const pin = L.marker([s.lat, s.lon], { icon: pinIcon(L, s, false), title: 'Stop ' + (k + 1) + ': ' + s.name, keyboard: true }).addTo(m);
        pin.on('click', () => { if (box.classList.contains('full')) setBig(false); onPin(s); });
        pins.push({ s, pin });
      });
      (extra ? extra.stops : []).filter(hasLoc).forEach((s) => {
        L.marker([s.lat, s.lon], { icon: pinIcon(L, s, false), title: 'Skipped: ' + s.name, keyboard: true, zIndexOffset: -1000 }).addTo(m).on('click', () => extra.onTap(s));
      });
      // The page calls this when another stop is shown, so the map keeps its place instead of being drawn again.
      m.tpShow = (id) => { pins.forEach(({ s, pin }) => { pin.setIcon(pinIcon(L, s, s.id === id)); pin.setZIndexOffset(s.id === id ? 1000 : 0); }); const was = m.getSize(); m.invalidateSize(); if (!was.equals(m.getSize())) fit(); };
      const fit = () => { if (maps[key] !== m) return; m.invalidateSize(); m.fitBounds(L.latLngBounds(pts.map((s) => [s.lat, s.lon])), { paddingTopLeft: [44, 36], paddingBottomRight: [44, 76], maxZoom: 16 }); };
      fit(); m.tpShow(shown()); setTimeout(fit, 200);
      if (touch) m.dragging.disable();
    } catch (err) {
      box.classList.add('offline');
      box.textContent = 'The map needs a connection the first time. Everything else here works offline.';
    }
  }
  const dirUrl = (s) => 'https://www.google.com/maps/dir/?api=1&travelmode=' + ((s.go && MODES[s.go.mode]) ? MODES[s.go.mode].g : 'walking') + '&destination=' + encodeURIComponent(hasLoc(s) ? s.lat + ',' + s.lon : s.where || s.name);

  /* ---------- views ---------- */
  let cur = { page: 'list', id: null, day: 0 };
  const body = () => $('trips-body');
  function setHead(title, sub) {
    $('title').textContent = title;
    document.title = title + ' · The P&P Travels';
    T.setView(sub ? 'trip' : 'trips');
    if (sub) $('title').textContent = title;
  }

  function route(h) {
    let m = h.match(/^#\/trip\/([^/]+)\/day\/(\d+)(?:\?stop=(.+))?$/);
    if (m) {
      cur = { page: 'day', id: decodeURIComponent(m[1]), day: parseInt(m[2], 10) };
      if (m[3]) { // from the Search tab: show that stop, on the day it is on now
        const id = decodeURIComponent(m[3]), trip = tripById(cur.id), at = trip && findStop(trip, id);
        cur.found = true; if (at) { cur.day = at.d; cur.pick = id; }
      }
      render(true); return true;
    }
    m = h.match(/^#\/trip\/([^/]+)$/);
    if (m) { cur = { page: 'trip', id: decodeURIComponent(m[1]), day: 0 }; render(true); syncSoon(0); return true; }
    if (/^#\/join\//.test(h)) {
      const inv = readInvite(h), link = location.href;
      history.replaceState(null, '', '#/trips');
      cur = { page: 'list', id: null, day: 0 }; render(true);
      if (inv) openInvite(inv, link); else { openPasteInvite(); $('inv-err').textContent = 'Part of that link is missing. Copy the whole link and try again.'; }
      return true;
    }
    if (h === '#/trips') { cur = { page: 'list', id: null, day: 0 }; render(true); syncSoon(0); return true; }
    return false;
  }
  function backHash() {
    if (cur.page === 'day' && cur.found) return '#/search'; // back to the results
    if (cur.page === 'day') return '#/trip/' + encodeURIComponent(cur.id);
    return '#/trips';
  }
  function render(fresh) {
    Object.keys(maps).forEach((k) => { if (k !== 'edit') dropMap(k); });
    const y = fresh ? 0 : window.scrollY;
    body().classList.toggle('swipes', cur.page === 'day' && !cur.edit);
    if (cur.page === 'list') renderList();
    else {
      const trip = tripById(cur.id);
      if (!trip) { location.hash = '#/trips'; if (cur.page !== 'list' && sync.changed) showToast('That trip was deleted on the other phone.'); return; }
      if (cur.page === 'trip') renderTrip(trip); else renderDay(trip, Math.min(Math.max(cur.day, 0), trip.days.length - 1));
      checkPins(trip);
    }
    if (!fresh) window.scrollTo({ top: y });
  }

  function btn(cls, text, fn, label) {
    const b = mk('button', cls, text); b.type = 'button';
    if (label) b.setAttribute('aria-label', label);
    b.addEventListener('click', fn); return b;
  }

  function renderList() {
    setHead('Trips', false);
    const box = body(); box.textContent = '';
    box.append(mk('h2', 'view-h', 'Your trips'));
    box.append(mk('p', 'lede', 'Plan each day as a list of stops, then tick them off as you go.'));
    box.append(syncLine());
    const cb = claudeBox(null); if (cb) box.append(cb);
    const sorted = trips.slice().sort((a, b) => b.start.localeCompare(a.start));
    if (!sorted.length) {
      const e = mk('div', 'empty'); e.append(mk('h2', '', 'No trips yet'), mk('p', '', 'Start one. Were you sent an invite? Tap Use an invite link.'));
      box.append(e);
    }
    const ul = mk('ul', 'cards');
    sorted.forEach((t) => {
      const li = mk('li', 'card trip-card');
      const n = t.days.reduce((a, d) => a + d.stops.length, 0);
      const done = t.days.reduce((a, d) => a + d.stops.filter((s) => s.status === 'done').length, 0);
      const ti = todayIndex(t);
      const main = mk('button', 'trip-open');
      main.type = 'button';
      main.append(mk('h2', '', t.name), mk('span', 'place', tripDates(t) + ' · ' + t.days.length + (t.days.length === 1 ? ' day' : ' days') + ' · ' + n + (n === 1 ? ' stop' : ' stops') + (done ? ', ' + done + ' visited' : '')));
      main.addEventListener('click', () => { location.hash = '#/trip/' + encodeURIComponent(t.id); });
      li.append(main);
      if (ti >= 0) {
        const acts = mk('div', 'actions');
        acts.append(btn('btn-sm', 'Today: day ' + (ti + 1), () => { location.hash = '#/trip/' + encodeURIComponent(t.id) + '/day/' + ti; }));
        li.append(acts);
      }
      ul.append(li);
    });
    box.append(ul);
    box.append(btn('primary wide', '＋ New trip', () => openTripForm(null)));
    if (canAsk()) box.append(btn('ghost wide', 'Bring in an itinerary', () => openAsk('new', null)));
    box.append(btn('ghost wide', 'Use an invite link', openPasteInvite));
    const kept = savedStops().length;
    if (kept) box.append(btn('ghost wide', 'Saved stops (' + kept + ')', () => openSaved(null)));
    const imp = btn('ghost wide', 'Open a trip file', () => $('trip-file').click());
    box.append(imp);
    const binN = binList().length;
    if (binN) box.append(btn('ghost wide', 'Recently deleted (' + binN + ')', openBin));
    box.append(mk('p', 'fine', 'Save a copy on a trip page writes a file you can keep as a backup or open on any phone.'));
    if (!trips.some((t) => t.sample === 'chicago')) {
      box.append(btn('linkish', 'Load the Chicago trip (for testing)', loadChicago));
    }
  }

  // Google Maps directions from one stop to the next, in the leg's own mode.
  const placeRef = (s) => (hasLoc(s) ? s.lat + ',' + s.lon : s.where || s.name);
  const legUrl = (a, b) => 'https://www.google.com/maps/dir/?api=1&origin=' + encodeURIComponent(placeRef(a)) + '&destination=' + encodeURIComponent(placeRef(b)) + '&travelmode=' + ((b.go && MODES[b.go.mode]) ? MODES[b.go.mode].g : 'walking');
  const LONG_WALK = 30;
  // The icon for how you get to stop b: the mode you chose, or walking.
  const MODE_ICON = { walk: 'footprints', transit: 'bus', taxi: 'car-taxi-front', car: 'car', bike: 'bike' };
  const legIcon = (b) => MODE_ICON[(b && b.go && b.go.mode) || 'walk'] || 'footprints';
  // A line of words about a leg, with its mode icon in front.
  function legText(words, icon) {
    const t = mk('small', 'tr-leg-text');
    if (icon && window.TPUI) t.append(window.TPUI.ico(icon));
    t.append(mk('span', '', words));
    return t;
  }
  // { text, warn } for the way from a to b.
  function legInfo(a, b, minutes) {
    if (!a || !b || a.kind === 'travel' || b.kind === 'travel') return null;
    const g = b.go;
    if (g && (g.mode || g.min)) {
      const m = g.min || minutes;
      return { text: (m ? (g.min ? '' : 'About ') + m + ' min ' : '') + (g.mode ? MODES[g.mode].text : 'to get here') + (g.how ? ': ' + g.how : '') };
    }
    if (!hasLoc(a) || !hasLoc(b)) return { text: 'Walk time unknown: add a location', quiet: true };
    if (!minutes) return { text: 'Right next door' };
    if (minutes >= LONG_WALK) return { text: (minutes >= 90 ? durText(minutes) : minutes + ' min') + ' walk. That is far on foot: tap to choose a bus or taxi', warn: true };
    return { text: minutes + ' min walk' };
  }
  function legLine(row, prev, trip) {
    if (!prev) return null;
    const li = mk('li', 'leg');
    const info = legInfo(prev, row.s, row.travel);
    if (!info && !(row.late > 0)) return null;
    const b = mk('button', 'leg-btn'); b.type = 'button';
    if (info && !info.quiet) b.dataset.icon = legIcon(row.s);
    b.append(mk('span', '', row.late > 0 ? 'About ' + row.late + ' min late for this' + (info ? ' · ' + info.text : '') : info.text));
    if (info && !info.quiet) b.append(mk('span', 'leg-go', 'Route'));
    if (row.late > 0) li.classList.add('late');
    if (info && info.quiet) li.classList.add('quiet');
    if (info && info.warn) li.classList.add('warn');
    b.setAttribute('aria-label', 'How to get from ' + prev.name + ' to ' + row.s.name);
    b.addEventListener('click', () => openLeg(trip, prev, row.s));
    li.append(b);
    return li;
  }
  // The way from one stop to the next: pick walk, bus or train, taxi, car or bike (each with a rough time), open the
  // route in Google Maps (or a ride-share app), or type in the time Google Maps gave.
  function openLeg(trip, a, b) {
    $('sact-title').textContent = a.name + ' \u2192 ' + b.name;
    const box = $('sact-opts'); box.textContent = '';
    const both = hasLoc(a) && hasLoc(b);
    const cur = b.go && b.go.mode ? b.go.mode : '';
    const opt = (text, sub, fn, cls) => { const o = mk('button', 'opt' + (cls ? ' ' + cls : '')); o.type = 'button'; o.append(mk('span', '', text)); if (sub) o.append(mk('small', '', sub)); o.addEventListener('click', () => { $('dlg-sact').close(); fn(); }); box.append(o); return o; };
    if (!both) box.append(mk('p', 'fine', 'A stop has no map pin, so the time is unknown. Set it below.'));
    const NAMES = { walk: 'Walk', transit: 'Bus, tram or train', taxi: 'Taxi or ride share', car: 'Car', bike: 'Bike' };
    Object.keys(NAMES).forEach((m) => {
      const est = both ? modeMin(a, b, m) : 0;
      const on = (cur || 'walk') === m;
      const o = opt((on ? '\u2713 ' : '') + NAMES[m], est ? 'About ' + est + ' min' + (m === 'transit' ? ', with waiting; Google Maps has the timetable' : '') : '', () => {
        commit(trip, NAMES[m] + ' it is.', () => { b.go = normGo({ mode: m === 'walk' && !b.go ? '' : m, min: 0, how: b.go && b.go.mode === m ? b.go.how : '' }); });
      }, on ? 'on' : '');
      o.setAttribute('aria-pressed', on ? 'true' : 'false');
      o.dataset.icon = MODE_ICON[m];
    });
    const dir = mk('a', 'opt'); dir.href = legUrl(a, b); dir.target = '_blank'; dir.rel = 'noopener';
    dir.append(mk('span', '', 'Directions in Google Maps'), mk('small', '', 'The route and the real time for ' + (cur ? MODES[cur].text.replace(/^by /, '') : 'walking')));
    box.append(dir);
    if (cur === 'taxi' && hasLoc(b)) {
      const u = mk('a', 'opt'); u.target = '_blank'; u.rel = 'noopener';
      u.href = 'https://m.uber.com/ul/?action=setPickup&pickup=my_location&dropoff[latitude]=' + b.lat + '&dropoff[longitude]=' + b.lon + '&dropoff[nickname]=' + encodeURIComponent(b.name);
      u.append(mk('span', '', 'Book a ride in Uber'), mk('small', '', 'Opens Uber with ' + b.name + ' as the drop-off'));
      box.append(u);
    }
    const row = mk('div', 'leg-time');
    const inp = mk('input'); inp.type = 'number'; inp.min = '0'; inp.max = '600'; inp.inputMode = 'numeric'; inp.placeholder = 'minutes';
    inp.value = b.go && b.go.min ? String(b.go.min) : '';
    inp.setAttribute('aria-label', 'Minutes this leg takes');
    const set = mk('button', 'btn-sm', 'Set'); set.type = 'button';
    set.addEventListener('click', () => {
      const m = parseInt(inp.value, 10) || 0;
      $('dlg-sact').close();
      commit(trip, m ? 'Leg set to ' + m + ' min.' : 'Leg time back to the estimate.', () => { b.go = normGo(Object.assign({ mode: cur, how: '' }, b.go, { min: m })); });
    });
    row.append(mk('label', 'fine', 'Time from Google Maps:'), inp, set);
    box.append(row);
    $('dlg-sact').showModal();
  }
  // "Closed permanently", "Open 12:00 to 23:00", "Book ahead": short notes about a place, for any list.
  const shortDate = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
  function placeNotes(s) {
    const out = [];
    const c = s.check;
    if (c && c.status === 'closed') out.push({ text: 'Closed' + (c.note ? ': ' + c.note : ' permanently'), cls: 'bad' });
    else if (c && c.status === 'open') out.push({ text: (c.hours ? 'Open ' + c.hours : 'Open') + ' \u00b7 checked ' + shortDate(c.at), cls: 'good' });
    else if (c && c.status === 'unsure') out.push({ text: 'Could not confirm it is open' + (c.note ? ': ' + c.note : ''), cls: 'unsure' });
    if (s.book === 'needed') out.push({ text: 'Book ahead', cls: 'book' });
    else if (s.book === 'recommended') out.push({ text: 'Booking recommended', cls: 'book' });
    return out;
  }
  function notesEl(s, pinBadge) {
    const list = placeNotes(s);
    if (pinBadge && !hasLoc(s) && lookable(s)) list.unshift({ text: 'No map pin', cls: 'bad' });
    if (!list.length) return null;
    const p = mk('span', 'place-notes');
    list.forEach((n) => p.append(mk('span', 'pn ' + n.cls, n.text)));
    return p;
  }
  // A stop's own website; failing that, a web search for it, so there is always a way to read about a place.
  const lookable = (s) => s.kind !== 'travel' && s.name && s.name.trim().length > 2 && !/\b(tbd|tbc|somewhere|free time|rest)\b/i.test(s.name);
  // A stop as an edit starts from: when the edit names a different place, the old place's link, booking note,
  // check and rating do not carry over.
  function editBase(s, set) {
    const b = Object.assign({}, s);
    if (set && set.name && plain(set.name) !== plain(s.name)) { b.url = ''; b.book = ''; b.check = null; b.rate = null; }
    return b;
  }
  // The link says "Book" only while there is a booking to make: a stop already booked or visited says "Website".
  const toBook = (s) => !!s.book && s.status !== 'done' && !(s.fixed && s.kind !== 'travel');
  function linkEl(s, cls) {
    if (!s.url) {
      if (!lookable(s)) return null;
      const q = mk('a', (cls || 'btn-sm ghost place-link') + ' lookup', 'Look it up');
      q.href = 'https://www.google.com/search?q=' + encodeURIComponent(s.name + (s.where ? ' ' + s.where : ''));
      q.target = '_blank'; q.rel = 'noopener noreferrer';
      q.setAttribute('aria-label', 'Search the web for ' + s.name);
      return q;
    }
    const a = mk('a', cls || 'btn-sm ghost place-link', toBook(s) ? 'Book' : 'Website');
    a.href = s.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.setAttribute('aria-label', (toBook(s) ? 'Book ' : 'Website for ') + s.name);
    return a;
  }
  // A stop's notes, with any web address in them as a link. The link shows the site's name, not the whole address.
  function noteText(text) {
    const p = mk('p', 'tr-notes');
    String(text).split(/((?:https?:\/\/|www\.)[^\s"<>]+)/i).forEach((part, i) => {
      if (i % 2 === 0) { p.append(part); return; }
      // Punctuation after an address belongs to the sentence; a closing bracket does too, unless the address opened it.
      let raw = part.replace(/[.,;:!?'\u2019\u201d]+$/, '');
      while (/[)\]]$/.test(raw) && raw.split(/[)\]]/).length > raw.split(/[([]/).length) raw = raw.slice(0, -1).replace(/[.,;:!?]+$/, '');
      let u = null;
      try { u = new URL(/^www\./i.test(raw) ? 'https://' + raw : raw); } catch (e) { /* not an address after all */ }
      if (!u) { p.append(part); return; }
      const a = mk('a', 'note-link', u.hostname.replace(/^www\./, ''));
      a.href = u.href; a.target = '_blank'; a.rel = 'noopener noreferrer';
      p.append(a, part.slice(raw.length));
    });
    return p;
  }
  function stopMeta(s) {
    return kindWords(s).concat(durText(durOf(s))).join(' · ');
  }
  // The time on a stop row is a button: tap it to change the time right there, without opening the stop.
  // A strip opens under the row with the time picker and Morning / Afternoon / Evening / Any time to choose from.
  // Picking a time on a phone saves straight away; typing saves on Enter or on leaving the box. Every change can be undone.
  let closeTimeEdit = null;
  function timeCell(row, trip, li) {
    const s = row.s;
    if (!trip) return timeShow(row, mk('div', 'st-time'));
    const c = timeShow(row, mk('button', 'st-time st-time-btn'));
    c.type = 'button'; c.dataset.icon = 'none';
    c.setAttribute('aria-label', 'Change the time for ' + s.name);
    c.setAttribute('aria-expanded', 'false');
    c.addEventListener('click', () => {
      const wasOpen = c.getAttribute('aria-expanded') === 'true';
      if (closeTimeEdit) closeTimeEdit();
      if (!wasOpen) openTimeEdit(trip, row, li, c);
    });
    return c;
  }
  // Changes a stop's time and puts it in the matching spot of its day.
  function setTime(trip, s, time, part, text) {
    if (time === (s.time || '') && part === (s.part || '')) return;
    commit(trip, text, () => {
      const f = findStop(trip, s.id); if (!f) return;
      const x = trip.days[f.d].stops[f.i];
      Object.assign(x, { time, part });
      placeStop(trip, x, f.d, slotFor(trip, f.d, x, f.i));
    });
  }
  const partText = (s, v) => (v ? s.name + ' now in the ' + PARTS[v].toLowerCase() + '.' : s.name + ' has no set time now.');
  const PART_ICONS = [{ v: 'morning', icon: 'sunrise' }, { v: 'afternoon', icon: 'sun' }, { v: 'evening', icon: 'moon' }, { v: '', icon: 'clock-fading' }];
  function openTimeEdit(trip, row, li, c) {
    const s = row.s;
    const save = (time, part, text) => {
      close();
      setTime(trip, s, time, part, text);
    };
    const strip = mk('div', 'time-edit');
    const lab = mk('label', 'time-edit-at');
    if (window.TPUI) lab.append(window.TPUI.ico('clock'));
    lab.append('Time ');
    const inp = mk('input', 'st-time-in'); inp.type = 'time';
    inp.value = s.time || hhmm(row.start);
    inp.dataset.mic = 'off';
    lab.append(inp);
    let touched = false;
    const saveTime = () => { if (touched && inp.value) save(inp.value, '', s.name + ' now at ' + clock(hm(inp.value)) + '.'); };
    inp.addEventListener('input', () => { touched = true; });
    inp.addEventListener('change', () => { touched = true; if (matchMedia('(pointer: coarse)').matches) saveTime(); });
    inp.addEventListener('blur', () => { if (!matchMedia('(pointer: coarse)').matches) saveTime(); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); touched = true; saveTime(); } });
    const chips = mk('div', 'time-edit-parts');
    chips.append(mk('span', 'fine', 'Or roughly:'));
    PART_ICONS.forEach(({ v, icon }) => {
      const on = !s.time && (s.part || '') === v;
      const b = btn('btn-sm ghost part-btn' + (on ? ' on' : ''), PARTS[v], () => save('', v, partText(s, v)));
      b.dataset.icon = icon;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      chips.append(b);
    });
    const shut = btn('btn-sm ghost', 'Cancel', () => { close(); c.focus(); });
    strip.append(lab, chips, shut);
    li.append(strip);
    li.classList.add('editing-time');
    c.setAttribute('aria-expanded', 'true');
    const outside = (e) => { if (!li.contains(e.target)) close(); };
    const esc = (e) => { if (e.key === 'Escape') { close(); c.focus(); } };
    function close() {
      if (closeTimeEdit !== close) return;
      closeTimeEdit = null;
      strip.remove(); li.classList.remove('editing-time');
      c.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', esc, true);
    }
    closeTimeEdit = close;
    setTimeout(() => { if (closeTimeEdit === close) { document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', esc, true); } }, 0);
    inp.focus();
    try { if (inp.showPicker) inp.showPicker(); } catch (e) { /* the browser opens its own picker on focus, or the box takes typing */ }
  }
  function timeShow(row, c) {
    const s = row.s;
    if (s.time) {
      c.append(mk('strong', '', clock(hm(s.time))));
      const behind = s.fixed ? row.late : row.start - hm(s.time);
      if (behind > 0 && s.status === 'todo') c.append(mk('small', 'late', '~' + behind + ' min late'));
    }
    else c.append(mk('span', 'est', (s.part ? '' : '~') + clock(row.start)));
    if (!s.time && s.part) c.append(mk('small', '', PARTS[s.part]));
    return c;
  }

  const spokenDur = (m) => (m < 60 ? m + ' minutes' : Math.floor(m / 60) + (m < 120 ? ' hour' : ' hours') + (m % 60 ? ' and ' + (m % 60) + ' minutes' : ''));
  // A stop in words, for reading aloud: when, what, how to get there, and what to know.
  function stopWords(trip, s, start, prev) {
    const out = [];
    const when = s.time ? clock(hm(s.time)) : start != null ? 'about ' + clock(start) : s.part ? 'in the ' + PARTS[s.part].toLowerCase() : '';
    out.push((when ? when[0].toUpperCase() + when.slice(1) + ': ' : '') + s.name + '.');
    if (s.status === 'done') out.push('Visited.'); else if (s.status === 'skipped') out.push('Skipped.');
    if (s.rate) out.push('Rated: ' + s.rate.join(' ') + '.');
    out.push(kindWords(s).join(', ') + ', ' + spokenDur(durOf(s)) + '.');
    const leg = prev && legInfo(prev, s, travelMin(prev, s));
    if (leg && !leg.quiet) out.push('From ' + prev.name + ': ' + leg.text.replace(/ min walk\b/g, ' minute walk').replace(/ min\b/g, ' minutes').replace(/\. That is far on foot: tap to choose a bus or taxi/, ', which is far on foot') + '.');
    placeNotes(s).forEach((n) => out.push(n.text + '.'));
    if (s.by) out.push('Added by ' + s.by + '.');
    ratesOf(s).forEach((r) => { if (r.name) out.push(r.name + ' rated it: ' + r.text + '.'); });
    const dot = (t) => t + (/[.!?]$/.test(t) ? '' : '.');
    if (s.memo) out.push((memosOf(s).length > 1 ? 'Your memories: ' : 'Your memory: ') + memosOf(s).map(dot).join(' '));
    postsAt(s.id, 'memo').forEach((p) => out.push(dot((byline(p) ? 'Memory ' + byline(p).toLowerCase().replace(p.name.toLowerCase(), p.name) : 'Memory') + ': ' + p.text)));
    if (s.notes) out.push('Notes: ' + s.notes);
    return out.join(' ');
  }
  function dayWords(trip, di, rows) {
    const day = trip.days[di];
    if (!day.stops.length) return dayLabel(dayDate(trip, di), { weekday: 'long', day: 'numeric', month: 'long' }) + '. Nothing planned yet.';
    const at = new Map(rows.map((r) => [r.s.id, r.start]));
    return dayLabel(dayDate(trip, di), { weekday: 'long', day: 'numeric', month: 'long' }) + '. ' + day.stops.length + (day.stops.length === 1 ? ' stop. ' : ' stops. ') +
      day.stops.map((s, k) => stopWords(trip, s, at.has(s.id) ? at.get(s.id) : null, k ? day.stops[k - 1] : null)).join(' ');
  }

  // The square that shows a stop's kind at a glance: its colour and icon, a tick once visited, or its icon in a dashed edge if skipped.
  function tileEl(s, cls) {
    const t = mk('span', 'k-tile k-' + lookOf(s) + ' ' + s.status + (cls ? ' ' + cls : ''));
    t.append(window.TPUI.ico(s.status === 'done' ? 'check' : KINDS[lookOf(s)].icon));
    return t;
  }
  // Tapping a stop's icon changes its type: in the stop's sheet, in the day's list, and on the stop shown on the day page.
  function openKind(trip, s) {
    $('sact-title').textContent = 'Change type';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', s.name));
    Object.keys(KINDS).forEach((v) => {
      const b = mk('button', 'opt kind-opt'), on = lookOf(s) === v; b.type = 'button'; b.dataset.icon = 'none';
      b.append(tileEl({ kind: v, name: '', status: 'todo' }), mk('span', '', KINDS[v].label));
      if (on) { b.setAttribute('aria-current', 'true'); b.append(mk('small', '', 'Now')); }
      b.addEventListener('click', () => {
        $('dlg-sact').close();
        if (!on) commit(trip, s.name + ' is now: ' + kindWords(Object.assign({}, s, { kind: v })).join(', ') + '.', () => { s.kind = v; });
      });
      box.append(b);
    });
    showSact();
  }
  const kindTap = (trip, s, cls) => { const b = btn(cls, '', () => openKind(trip, s), 'Change type of ' + s.name + '. Now: ' + KINDS[lookOf(s)].label); b.dataset.icon = 'none'; return b; };
  // "Today", "Tomorrow", "Yesterday", or the date.
  function nearDay(trip, i) {
    const off = Math.round((parseISO(dayDate(trip, i)) - parseISO(todayISO())) / 864e5);
    return off === 0 ? 'Today' : off === 1 ? 'Tomorrow' : off === -1 ? 'Yesterday' : dayLabel(dayDate(trip, i));
  }
  /* Matching stops to what was typed or said, for Find a stop (one trip) and the Search tab (every trip).
   * Every word must start a word of the stop's name, address, notes, type or trip name. Only when nothing does are
   * names and addresses matched loosely, so spelling never has to be right and good matches stay free of guesses. */
  const SMALL = /^(the|de|la|le|het|of|a|an|at|in|and|to)$/;
  const wordsIn = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'\u2018\u2019]/g, '').split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
  function findWords(q) {
    const all = wordsIn(q).filter((w) => w.length > 1 || /[^a-z]/.test(w)), big = all.filter((w) => !SMALL.test(w));
    return big.length ? big : all;
  }
  const wordHit = (q, w) => w.startsWith(q) || ((q.length >= 4 || /[^\x00-\x7f]/.test(q)) && w.includes(q));
  const wordNear = (q, w) => q.length >= 4 && w.length >= 3 && /^[a-z]+$/.test(q) && /^[a-z]+$/.test(w) && (wordClose(q, w) || (q.length >= 5 && w.length > q.length && wordClose(q, w.slice(0, q.length))));
  // rows: { s, trip? }. Returns copies with rank 0 (found by name) or 1 (found some other way), names first.
  function matchStops(rows, qw) {
    const run = (hit, more) => rows.map((r) => {
      const name = wordsIn(r.s.name), words = name.concat(wordsIn(r.s.where), more ? wordsIn([r.s.notes, ...allMemos(r.s), ...kindWords(r.s), r.trip ? r.trip.name : ''].join(' ')) : []);
      const all = (list) => qw.every((w) => list.some((x) => hit(w, x)));
      return Object.assign({}, r, { rank: all(name) ? 0 : all(words) ? 1 : 9 });
    }).filter((r) => r.rank < 9).sort((a, b) => a.rank - b.rank);
    const good = run(wordHit, true);
    return good.length ? good : run((a, b) => wordHit(a, b) || wordNear(a, b), false);
  }
  // The Search tab's "On your trips" (app.js shows it above the episodes), or null when no stop matches.
  const FIND_MAX = 6;
  function searchBox(q) {
    const qw = findWords(q);
    if (!qw.length) return null;
    // Trips under way or still to come first, soonest first; then past trips, latest first.
    const past = (t) => dayDate(t, t.days.length - 1) < todayISO();
    const list = matchStops(trips.slice().sort((a, b) => past(a) - past(b) || (past(a) ? b.start.localeCompare(a.start) : a.start.localeCompare(b.start)))
      .flatMap((trip) => trip.days.flatMap((d, di) => d.stops.map((s) => ({ trip, di, s })))), qw);
    if (!list.length) return null;
    const year = (r) => (dayDate(r.trip, r.di).slice(0, 4) === todayISO().slice(0, 4) ? {} : { year: 'numeric' });
    const day = (r, opts) => dayLabel(dayDate(r.trip, r.di), Object.assign(opts, year(r)));
    const when = (s) => (s.status === 'done' ? 'Visited' : s.status === 'skipped' ? 'Skipped' : s.time ? clock(hm(s.time)) : s.part ? PARTS[s.part] : '');
    let shown = FIND_MAX;
    const box = mk('div', 'found-stops'), ul = mk('div', 'find-list'), head = mk('div', 'say-row');
    head.append(mk('h2', 'view-h', 'On your trips'), T.speakBtn(() => list.slice(0, shown).map((r) =>
      r.s.name + '. ' + [day(r, { weekday: 'long', day: 'numeric', month: 'long' }), when(r.s)].filter(Boolean).join(', ') + '. ' + r.trip.name + '.').join(' '), 'Read the stops aloud'));
    const row = (r) => {
      const s = r.s, b = btn('opt kind-opt', '', () => { location.hash = dayHash(r.trip, r.di) + '?stop=' + encodeURIComponent(s.id); }), w = mk('span', 'find-words');
      b.dataset.icon = 'none';
      const name = mk('span', 'st-name'); name.append(T.highlight(s.name, qw));
      w.append(name, mk('small', '', [day(r, { weekday: 'short', day: 'numeric', month: 'short' }), when(s), ...kindWords(s)].filter(Boolean).join(' \u00b7 ')), mk('small', '', r.trip.name));
      // Found by its address or notes: show the words that matched.
      if (r.rank) [s.where, s.notes, ...allMemos(s)].forEach((t) => {
        const low = t.toLowerCase(), at = Math.min(...qw.map((x) => { const i = low.indexOf(x); return i < 0 ? 1e9 : i; }));
        if (at === 1e9) return;
        const from = at > 40 ? low.indexOf(' ', at - 40) + 1 : 0, sm = mk('small', '');
        sm.append(from ? '\u2026' : '', T.highlight(t.slice(from, from + 110), qw), from + 110 < t.length ? '\u2026' : '');
        w.append(sm);
      });
      b.append(tileEl(s), w); return b;
    };
    ul.append(...list.slice(0, shown).map(row));
    box.append(head, ul);
    if (list.length > shown) {
      const more = btn('ghost wide', 'See all ' + list.length + ' stops', () => { shown = list.length; ul.append(...list.slice(FIND_MAX).map(row)); more.remove(); });
      box.append(more);
    }
    return box;
  }
  /* Find a stop anywhere in the trip: by name, type or place (spelling need not be right), or by what is closest to
   * the phone (worked out on the phone; nothing is sent). Before typing it lists what is still to come, soonest first. */
  function openFind(trip) {
    $('sact-title').textContent = 'Find a stop';
    const box = $('sact-opts'); box.textContent = '';
    const today = todayISO(), all = trip.days.flatMap((d, di) => {
      const at = new Map(schedule(d.stops, null).map((r) => [r.s.id, r]));
      return d.stops.map((s) => ({ s, di, past: dayDate(trip, di) < today || s.status !== 'todo', when: s.status === 'todo' ? whenOf(s, at.get(s.id)).text : s.status === 'done' ? 'Visited' : 'Skipped' }));
    });
    const lab = mk('label', 'field', 'Name or type of stop'), inp = mk('input'); inp.type = 'text'; inp.id = 'find-q'; inp.setAttribute('enterkeyhint', 'search'); inp.autocomplete = 'off'; inp.spellcheck = false;
    lab.append(inp);
    const near = btn('ghost wide', 'Show the closest stops', async () => {
      note.textContent = 'Finding where you are\u2026';
      let at; try { at = await whereAmI(); } catch (e) { note.textContent = e && e.code === 1 ? 'Location is off for this app.' : 'Could not find where you are.'; return; }
      inp.value = ''; draw(at);
    });
    near.dataset.icon = 'locate-fixed';
    const note = mk('p', 'fine find-note'); note.setAttribute('role', 'status');
    const list = mk('div', 'find-list');
    const draw = (at) => {
      const qw = findWords(inp.value);
      let hits;
      if (at) hits = all.filter((x) => hasLoc(x.s)).map((x) => Object.assign({}, x, { d: metres(at, x.s) })).sort((a, b) => a.d - b.d).slice(0, 8);
      else if (qw.length) hits = matchStops(all, qw).sort((a, b) => a.rank - b.rank || a.past - b.past);
      else hits = all.filter((x) => !x.past);
      note.textContent = at ? (hits.length ? 'Closest to you first:' : 'No stops have a map pin yet.') : qw.length ? (hits.length ? plural(hits.length, 'stop') + ' found' : 'No stop like that on this trip.') : hits.length ? 'Still to come:' : 'Nothing still to come.';
      list.textContent = '';
      hits.slice(0, 30).forEach(({ s, di, when, d }) => {
        const b = mk('button', 'opt kind-opt'), w = mk('span', 'find-words'); b.type = 'button'; b.dataset.icon = 'none';
        const far = d == null ? '' : farText(d) + ' away';
        w.append(mk('span', 'st-name', s.name), mk('small', '', [nearDay(trip, di) + ', ' + when, far, kindWords(s).join(' \u00b7 ')].filter(Boolean).join(' \u00b7 ')));
        b.append(tileEl(s), w);
        b.addEventListener('click', () => { $('dlg-sact').close(); openStopActs(trip, di, s); });
        list.append(b);
      });
    };
    inp.addEventListener('input', () => draw());
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } }); // not the sheet's Close
    box.append(lab, near, note, list);
    draw(); showSact(); setTimeout(() => inp.focus(), 60); // after ui.js has added the microphone
  }
  const farText = (d) => (d < 950 ? Math.max(10, Math.round(d / 10) * 10) + ' m' : (d / 1000).toFixed(d < 9950 ? 1 : 0) + ' km');

  /* ---------- skipped stops: seen again when you are close by, and easy to put back ---------- */
  // Every skipped place on the trip: [{ s, di }]. One that is in the plan again on another day is left out.
  function skippedOf(trip) {
    const all = trip.days.flatMap((d, di) => d.stops.map((s) => ({ s, di })));
    const same = (a, b) => nameKey(a) === nameKey(b) && !(hasLoc(a) && hasLoc(b) && metres(a, b) > 400);
    return all.filter(({ s }) => s.status === 'skipped' && s.kind !== 'travel' && !all.some((x) => x.s.status !== 'skipped' && same(x.s, s)));
  }
  const staysOf = (trip) => (guessed(trip) ? guessStays(trip) : trip.days.map((d) => d.stay || ''));
  // The skipped places around a day's stops, closest first: [{ s, di, d, by }], d metres from the stop `by`. With no map
  // pin to go by, those from days in the same town. None for a day that has passed.
  function skippedNear(trip, di) {
    if (dayDate(trip, di) < todayISO()) return [];
    const pins = trip.days[di].stops.filter((s) => hasLoc(s) && s.kind !== 'travel' && s.status !== 'skipped'), stays = staysOf(trip);
    return skippedOf(trip).map((x) => {
      if (!pins.length || !hasLoc(x.s)) return x.di === di || (stays[di] && stays[x.di] === stays[di]) ? x : null;
      const by = pins.reduce((a, b) => (metres(b, x.s) < metres(a, x.s) ? b : a)), d = metres(by, x.s);
      return d <= TOWN_M || x.di === di ? Object.assign({ d, by }, x) : null;
    }).filter(Boolean).sort((a, b) => (a.d == null ? 1e9 : a.d) - (b.d == null ? 1e9 : b.d));
  }
  // di: the day it was opened from, whose nearby places come first; null from the trip page, where they go by town.
  function openSkipped(trip, di) {
    $('sact-title').textContent = 'Skipped stops';
    const box = $('sact-opts'); box.textContent = '';
    const all = skippedOf(trip), list = mk('div', 'find-list'), note = mk('p', 'fine find-note'); note.setAttribute('role', 'status');
    const row = (x, far) => {
      const b = mk('button', 'opt kind-opt'), w = mk('span', 'find-words'); b.type = 'button'; b.dataset.icon = 'none';
      w.append(mk('span', 'st-name', x.s.name), mk('small', '', kindWords(x.s)[0] + ' \u00b7 Planned for ' + nearDay(trip, x.di).replace(/^(To|Yes)/, (w) => w.toLowerCase())));
      if (far) w.append(mk('small', '', far));
      b.append(tileEl(x.s), w);
      b.addEventListener('click', () => { $('dlg-sact').close(); openStopActs(trip, x.di, x.s); });
      list.append(b);
    };
    const group = (name, rows) => { if (!rows.length) return; if (name) list.append(mk('strong', '', name)); rows.forEach((x) => row(x, x.by ? farText(x.d) + ' from ' + x.by.name : '')); };
    if (di != null) {
      const near = skippedNear(trip, di), rest = all.filter((x) => !near.some((y) => y.s === x.s));
      group(dayDate(trip, di) === todayISO() ? 'Near today\u2019s stops' : 'Near this day\u2019s stops', near);
      group('Other places on this trip', rest);
    } else {
      const stays = staysOf(trip), town = (x) => stays[x.di] || (x.di ? stays[x.di - 1] : '') || '';
      const names = [...new Set(all.map(town))].sort((a, b) => !a - !b); // places with no town known go last
      names.forEach((n) => group(n || (names.length > 1 ? 'Other places' : ''), all.filter((x) => town(x) === n)));
    }
    box.append(mk('p', 'fine', 'Tap one to go there or add it back.'));
    if (all.some((x) => hasLoc(x.s))) {
      const b = btn('ghost wide', 'Show the closest to me', async () => {
        note.textContent = 'Finding where you are\u2026';
        let at; try { at = await whereAmI(); } catch (e) { note.textContent = e && e.code === 1 ? 'Location is off for this app.' : 'Could not find where you are.'; return; }
        note.textContent = 'Closest to you first:'; list.textContent = '';
        all.map((x) => ({ s: x.s, di: x.di, d: hasLoc(x.s) ? metres(at, x.s) : 1e9 })).sort((p, q) => p.d - q.d).forEach((x) => row(x, x.d < 1e9 ? farText(x.d) + ' away' : 'No map pin'));
      });
      b.dataset.icon = 'locate-fixed'; box.append(b);
    }
    box.append(note, list);
    showSact();
  }
  const dayHash = (trip, di) => '#/trip/' + encodeURIComponent(trip.id) + '/day/' + di;
  const longDay = (trip, di) => dayLabel(dayDate(trip, di), { weekday: 'long', day: 'numeric', month: 'long' });
  const plural = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');

  // The trip: one card a day, then the jobs that are not about today.
  function renderTrip(trip) {
    setHead(trip.name, true);
    const box = body(); box.textContent = '';
    const head = mk('div', 'trip-head');
    head.append(mk('p', 'lede', tripDates(trip)));
    const acts = mk('div', 'trip-acts');
    const ti = todayIndex(trip);
    if (ti >= 0) acts.append(btn('btn-sm', 'Today', () => { location.hash = dayHash(trip, ti); }));
    if (canAsk()) acts.append(btn('btn-sm ghost', 'Ask Claude', () => openAsk('change', trip)));
    if (trip.days.some((d) => d.stops.length)) acts.append(btn('btn-sm ghost', 'Find a stop', () => openFind(trip)));
    acts.append(btn('btn-sm ghost', 'Edit trip', () => openTripForm(trip)));
    if (canIdea(trip)) { const b = btn('btn-sm ghost', 'Suggest a change', () => openAsk('idea', trip)); b.dataset.icon = 'sparkles'; acts.append(b); }
    head.append(acts);
    box.append(head);
    const cb = claudeBox(trip); if (cb) box.append(cb);
    const ic = ideaCards(trip); if (ic) box.append(ic);

    const pg = progressCard(trip); if (pg) box.append(pg);

    const ol = mk('ol', 'day-cards');
    trip.days.forEach((day, di) => {
      const sch = schedule(day.stops, null), n = day.stops.length;
      const visited = day.stops.filter((x) => x.status === 'done').length;
      const li = mk('li');
      const b = mk('button', 'day-card' + (di === ti ? ' today' : '')); b.type = 'button'; b.dataset.icon = 'none';
      const top = mk('span', 'dc-top'), words = mk('span', 'dc-words');
      words.append(mk('strong', '', longDay(trip, di)), mk('small', '', !n ? 'Nothing planned yet' : visited === n ? plural(n, 'stop') + ', all visited' : visited ? visited + ' of ' + n + ' visited' : plural(n, 'stop') + ', from ' + clock(sch[0].start)));
      top.append(words);
      if (di === ti) top.append(mk('span', 'now-tag', 'Today'));
      top.append(window.TPUI.ico('chevron-right'));
      b.append(top);
      if (n) { const tiles = mk('span', 'dc-tiles'); day.stops.forEach((s) => tiles.append(tileEl(s, 'small'))); b.append(tiles); }
      b.addEventListener('click', () => { location.hash = dayHash(trip, di); });
      li.append(b); ol.append(li);
    });
    box.append(ol);

    const rows = mk('div', 'trip-rows');
    const row = (icon, text, sub, fn, cls) => { const b = mk('button', 'opt' + (cls ? ' ' + cls : '')); b.type = 'button'; b.dataset.icon = icon; b.append(mk('span', '', text)); if (sub) b.append(mk('small', '', sub)); b.addEventListener('click', fn); rows.append(b); };
    const closed = trip.days.flatMap((d, di) => d.stops.map((s) => ({ s, di }))).filter((x) => x.s.check && x.s.check.status === 'closed' && x.s.status === 'todo');
    if (closed.length) row('triangle-alert', closed.length === 1 ? '1 place is closed' : closed.length + ' places are closed', 'Tap to see which', () => openStopPicks(trip, 'Closed places', 'Tap one to change it.', closed), 'warn');
    const noPin = noPins(trip);
    if (noPin.length) row('map-pin', noPin.length === 1 ? '1 stop needs a map pin' : noPin.length + ' stops need a map pin', 'Tap to fix', () => openNoPins(trip), 'warn');
    const eps = tripEpisodes(trip);
    if (eps.length) row('headphones', plural(eps.length, 'episode') + ' for this trip', '', () => openTripEpisodes(trip));
    const tw = follows[trip.id] ? [] : twins(trip);
    if (tw.length) row('layers', tw.length === 1 ? tw[0].keep.name + ' is in the plan twice' : tw.length + ' places are in the plan twice', 'Tap to put them together', () => openTwins(trip));
    const sk = skippedOf(trip).length;
    if (sk) row('redo-dot', plural(sk, 'skipped stop'), tripOver(trip) ? '' : 'See them, or add them back', () => openSkipped(trip, null));
    const left = oldLeft(trip);
    if (left) row('share-2', 'Share what you added?', oldWords(left), () => openShareOld(trip));
    const gs = groupStops(trip);
    if (gs.length) row('images', 'Photos and memories', countWords(gs.flatMap((x) => x.photos), gs.reduce((n, x) => n + x.memos.length, 0)), () => openGroup(trip));
    row('ellipsis', 'Calendar, slides and more', '', () => openTripMore(trip));
    box.append(rows);
    if (canCheck() && (trip.checked || checkWaiting(trip))) box.append(mk('p', 'fine check-line', checkWaiting(trip) ? 'Claude is checking that the places are open.' : 'Places checked ' + shortDate(trip.checked) + '.'));
    box.append(syncLine());
  }

  /* ---------- how far along the trip is ----------
   * A journey through the places you stay, never a countdown to the end: it counts what you have done and looks ahead
   * only to the next move. day.stay is the town you sleep in that night, so the last day has none. */
  const nightsOf = (trip) => trip.days.length - 1;
  const guessed = (trip) => !trip.days.slice(0, nightsOf(trip)).some((d) => d.stay); // no town chosen yet: worked out from the plan
  // Nights in a row in the same town: [{ name, from, n }]. A run with no name is not chosen yet.
  function legsOf(trip) {
    const out = [], guess = guessed(trip) ? guessStays(trip) : [];
    trip.days.slice(0, nightsOf(trip)).forEach((d, i) => {
      const name = d.stay || guess[i] || '', last = out[out.length - 1];
      if (last && last.name.toLowerCase() === name.toLowerCase()) last.n++; else out.push({ name, from: i, n: 1 });
    });
    return out;
  }
  // The days you change towns, and the day you go home: { day, name, n (nights there), home }.
  function movesOf(trip) {
    const legs = legsOf(trip), out = legs.filter((l, i) => i && l.name && legs[i - 1].name).map((l) => ({ day: l.from, name: l.name, n: l.n }));
    if (nightsOf(trip)) out.push({ day: nightsOf(trip), name: 'home', n: 0, home: true });
    return out;
  }
  const nightWords = (l, di) => l.name + ', ' + (l.n === 1 ? 'one night' : 'night ' + (di - l.from + 1) + ' of ' + l.n);
  const atNow = (trip) => Math.round((parseISO(todayISO()) - parseISO(trip.start)) / 864e5);
  // One line for the day page and Home: where you are, or tomorrow's move.
  function whereWords(trip, di) {
    if (di === atNow(trip)) { const p = progressOf(trip, di); return p.move && !p.move.home || p.here && p.here.name ? p.title : ''; }
    const l = legsOf(trip).find((x) => di >= x.from && di < x.from + x.n);
    return l && l.name ? nightWords(l, di) : '';
  }
  const moveWords = (m) => (m.home ? 'Get ready to go home' : 'Get ready to move');
  // What the card says, as words (so it can be shown and read aloud). at: the day index now, below 0 before the trip.
  function progressOf(trip, at) {
    const legs = legsOf(trip), chosen = legs.some((l) => l.name), over = at >= trip.days.length;
    const here = at < 0 ? null : legs.find((l) => at >= l.from && at < l.from + l.n) || null;
    const p = { legs, here, at, over, title: '', next: '', sofar: '', day: at >= 0 && !over ? 'Day ' + (at + 1) : '', missing: !over && legs.some((l) => !l.name) };
    if (at < 0) p.title = at === -1 ? 'Your trip starts tomorrow' : -at + ' days until your trip';
    else if (here && here.name) p.title = nightWords(here, at);
    else p.title = here || !legs.length ? 'You are on your trip' : 'What a trip!';
    const to = at < 0 ? legs[0] : legs.find((l) => l.from > at);
    if (to && to.name) {
      const away = to.from - at;
      p.next = at < 0 ? 'First: ' + to.name + ', ' + plural(to.n, 'night')
        : 'Next move: ' + (away === 1 ? 'tomorrow' : dayLabel(dayDate(trip, to.from), away < 7 ? { weekday: 'long' } : { weekday: 'long', day: 'numeric', month: 'long' })) + ', to ' + to.name;
    }
    // The day before a move the card is about the move; so is the morning of one, until everything is ticked.
    const moves = movesOf(trip), today = moves.find((m) => m.day === at), soon = moves.find((m) => m.day === at + 1);
    p.move = at < 0 ? null : (today && nowMin() < (soon ? 12 : 15) * 60 && !allPacked(trip, at) && today) || soon || null;
    if (p.move) {
      const packed = allPacked(trip, p.move.day);
      if (!p.move.home) { p.title = (p.move === soon ? 'Tomorrow: ' : 'Today: ') + p.move.name; p.sub = p.move.n === 1 ? 'You have one night there' : 'You have ' + p.move.n + ' nights there'; }
      p.going = p.move === today; // still packing: not in the next town yet
      p.next = packed ? 'You are packed and ready.' : p.move === today ? (today.home ? 'You travel home today.' : 'You move to ' + today.name + ' today.') : 'Tonight is a good night to ' + (soon.home ? 'pack.' : 'repack.');
    }
    const done = trip.days.flatMap((d) => d.stops).filter((s) => s.status === 'done');
    const places = done.filter((s) => s.kind !== 'travel').length, memos = done.reduce((n, s) => n + allMemos(s).length, 0);
    if (places) p.sofar = (over ? 'You did all this: ' : 'So far: ') + plural(places, 'place') + ' visited' + (memos ? ', ' + memos + (memos === 1 ? ' memory' : ' memories') : '');
    // Before a trip the card is only worth its space once the towns are chosen; after it, once there is something to look back on.
    p.show = at < 0 ? chosen : over ? chosen || !!places : true;
    return p;
  }
  function progressWords(p) {
    const named = p.legs.filter((l) => l.name);
    return [p.title, p.sub, p.day, named.length > 1 ? 'You stay in ' + named.map((l) => l.name + ' for ' + plural(l.n, 'night')).join(', then ') : '', p.next, p.sofar].filter(Boolean).map((t) => t + (/[.!]$/.test(t) ? '' : '.')).join(' ');
  }
  // The part before the colon is the label, in bold.
  function labelLine(icon, text, cls) {
    const el = mk('p', 'pg-line' + (cls || '')), w = mk('span'), k = text.indexOf(':') + 1;
    w.append(mk('strong', '', text.slice(0, k)), text.slice(k)); el.append(icon, w); return el;
  }
  function progressCard(trip) {
    const p = progressOf(trip, atNow(trip));
    if (!p.show) return null;
    const box = mk('section', 'pg' + (p.move ? ' move' : '')); box.setAttribute('aria-label', 'How the trip is going');
    const top = mk('div', 'pg-top'), head = mk('div');
    head.append(mk('h2', '', p.title));
    if (p.sub) head.append(mk('p', '', p.sub));
    if (p.day) { // "of 10" only when asked for
      const d = btn('pg-day', p.day, () => { d.lastChild.textContent = d.lastChild.textContent === p.day ? p.day + ' of ' + trip.days.length : p.day; });
      d.textContent = ''; d.dataset.icon = 'calendar-days'; d.append(mk('span', '', p.day)); head.append(d);
    }
    top.append(head, T.speakBtn(() => progressWords(p), 'Read this aloud'));
    box.append(top);
    if (p.legs.length > 1 && p.legs.some((l) => l.name)) box.append(pathEl(p));
    if (p.next) box.append(labelLine(window.TPUI.ico('luggage'), p.next));
    // The packing sheet is always one tap away: the main button when it is time to pack, a quiet one before that.
    const mv = p.move || (p.over ? null : movesOf(trip).find((m) => m.day > p.at));
    if (mv) box.append(btn((p.move ? 'primary' : 'ghost') + ' wide', p.move ? moveWords(mv) : mv.home ? 'See what to pack for home' : 'See what to pack for ' + mv.name, () => openPack(trip, mv)));
    if (p.missing) box.append(btn('ghost wide', 'Choose where you stay', () => openStays(trip)));
    else if (!p.over && p.legs.length && guessed(trip)) { // until you save the towns yourself
      box.append(mk('p', 'fine', 'These towns come from your plan.'), btn('ghost wide', 'Check where you stay', () => openStays(trip)));
    }
    if (p.sofar) box.append(labelLine(window.TPUI.ico('star'), p.sofar, ' pg-sofar'));
    return box;
  }
  function pathEl(p) {
    const ol = mk('ol', 'pg-path'); ol.setAttribute('aria-label', 'The towns you stay in');
    p.legs.forEach((l) => {
      const was = p.at >= l.from + l.n, here = l === p.here;
      const li = mk('li', was ? 'was' : here ? 'here' : ''), w = mk('span'), b = mk('b');
      if (was) { const t = window.TPUI.ico('check'); b.append(t); }
      b.append(l.name || 'Not chosen');
      w.append(b);
      if (here) { w.append(mk('small', '', p.going ? 'Going today' : 'You are here')); li.setAttribute('aria-current', 'step'); }
      w.append(mk('small', 'nights', plural(l.n, 'night') + (was ? ', done' : '')));
      li.append(mk('i'), w); ol.append(li);
    });
    // Side by side when the names fit, otherwise as a list going down.
    let wide = 0;
    if (window.ResizeObserver) new ResizeObserver(() => {
      if (!ol.clientWidth || ol.clientWidth === wide) return;
      wide = ol.clientWidth;
      ol.classList.remove('list');
      ol.classList.toggle('list', ol.scrollWidth > ol.clientWidth + 1);
    }).observe(ol);
    else ol.classList.add('list');
    return ol;
  }

  /* ---------- getting ready to move: what to keep on top, worked out from the plan, and a list to tick ---------- */
  let pk = null; // { id, dayId, removed }
  // What the plan says you will need: [{ icon, text }].
  function packPlan(trip, m) {
    const out = [], when = (i, s) => dayLabel(dayDate(trip, i), m.n < 7 ? { weekday: 'long' } : { weekday: 'long', day: 'numeric', month: 'long' }) + (s && s.time ? ', ' + clock(hm(s.time)) : '');
    const ico = window.TPUI.ico, on = (a, b, ok) => trip.days.slice(a, b).flatMap((d, i) => d.stops.filter((s) => s.status === 'todo' && ok(s)).map((s) => ({ s, di: a + i }))).slice(0, 4);
    on(m.day, m.day + 1, (s) => s.kind === 'travel').forEach(({ s }) => out.push({ icon: ico('train-front'), text: 'Travel: ' + s.name + (s.time ? ', ' + clock(hm(s.time)) : '') }));
    if (m.home) return out;
    out.push({ icon: ico('shirt'), text: 'Clothes: ' + (m.n + 1) + ' days, ' + when(m.day) + ' to ' + when(m.day + m.n) });
    // The day you leave again is left out: its evening is in the next town.
    const evening = (s) => (s.time ? hm(s.time) >= 17 * 60 : s.part === 'evening');
    on(m.day, m.day + m.n, (s) => lookOf(s) === 'meal' && bookedWord(s) && evening(s)).forEach(({ s, di }) => out.push({ icon: ico('utensils'), text: 'Something nice: ' + s.name + ', ' + when(di, s) }));
    on(m.day, m.day + m.n, (s) => lookOf(s) === 'booking' && !/\bcheck(ing)?[ -]?(in|out)\b/i.test(s.name)).forEach(({ s, di }) => out.push({ icon: ico('ticket'), text: 'Tickets: ' + s.name + ', ' + when(di, s) }));
    return out;
  }
  function openPack(trip, m) {
    pk = { id: trip.id, dayId: trip.days[m.day].id, removed: [], edit: false };
    $('pack-title').textContent = moveWords(m);
    $('pack-sub').textContent = m.home ? '' : 'To ' + m.name + ', ' + dayLabel(dayDate(trip, m.day), { weekday: 'long', day: 'numeric', month: 'long' }) + '.';
    $('pack-sub').hidden = m.home;
    fillPack($('pack-top'), trip, m);
    $('pack-new').value = '';
    drawPack();
    const mine = pk;
    drawWeather($('pack-wx'), trip, m, () => pk === mine);
    $('dlg-pack').showModal();
  }
  function fillPack(top, trip, m) {
    const plan = packPlan(trip, m); top.textContent = '';
    if (m.n === 1) top.append(labelLine(window.TPUI.ico('backpack'), 'Just one night: pack a small bag. Leave the suitcase shut.'));
    if (plan.length) top.append(mk('h3', 'sec', m.home ? 'Your journey' : 'Keep on top'));
    plan.forEach((x) => top.append(labelLine(x.icon, x.text)));
  }
  // On the day you move, the same suggestions are on the day's own page, open until you are packed or hide them.
  function packOnDay(trip, di) {
    const m = movesOf(trip).find((x) => x.day === di), away = di - atNow(trip);
    if (!m || away < 0 || (!away && nowMin() >= 15 * 60)) return null;
    const id = trip.days[di].id, packed = allPacked(trip, di);
    const show = (on) => { store.set('tp.pack.hide', on ? '' : id); render(); };
    if (packed || store.get('tp.pack.hide', '') === id) {
      return packed ? btn('ghost wide day-pack-row', 'Packed. See the packing list', () => openPack(trip, m)) : btn('ghost wide day-pack-row', 'Show what to pack', () => show(true));
    }
    const box = mk('section', 'pg move day-pack'), top = mk('div', 'pg-top'), head = mk('div'), plan = mk('div', 'pack-lines'), wx = mk('div', 'pack-lines');
    box.setAttribute('aria-label', 'What to pack');
    head.append(mk('h2', '', m.home ? 'Pack for home' : 'Pack for ' + m.name));
    top.append(head, T.speakBtn(() => [...box.querySelectorAll('h2, h3, p')].map((x) => x.textContent + (/[.!]$/.test(x.textContent) ? '' : '.')).join(' '), 'Read this aloud'));
    fillPack(plan, trip, m);
    wx.setAttribute('aria-live', 'polite');
    const hide = btn('ghost wide', 'Hide what to pack', () => show(false)); hide.dataset.icon = 'x';
    box.append(top, wx, plan, btn('primary wide', 'Open the packing list', () => openPack(trip, m)), hide);
    drawWeather(wx, trip, m, () => box.isConnected);
    return box;
  }
  /* The forecast for the next town (Open-Meteo: free, no key). It is sent only a rounded place, never the trip or its
   * dates, and the last forecast for each place is kept on the phone for when there is no connection. */
  const WX_DAYS = 16, WX_FRESH = 3 * 36e5, WX_KEEP = 4 * 864e5;
  const degrees = (c) => Math.round(c * 9 / 5 + 32); // the family reads Fahrenheit, whatever the phone's language
  // Where the town is: a pinned stop with the town in its address, else the town looked up by name, else the middle of the pins.
  async function townAt(trip, m) {
    const pins = trip.days.slice(m.day, m.day + m.n).flatMap((d) => d.stops).filter(hasLoc), name = m.name.toLowerCase();
    const inTown = pins.find((s) => s.where.toLowerCase().split(',').some((x) => x.replace(/\S*\d\S*/g, '').trim() === name));
    if (inTown) return inTown;
    const mid = (k) => pins.map((s) => s[k]).sort((a, b) => a - b)[Math.floor(pins.length / 2)];
    const near = pins.length ? { lat: mid('lat'), lon: mid('lon') } : trip.days.flatMap((d) => d.stops).find(hasLoc) || null;
    try { const hit = (await photon(m.name, near)).find((x) => wordClose(plain(m.name), plain(x.name))); if (hit) return hit; } catch (e) { /* no search: use the pins */ }
    return pins.length ? near : null;
  }
  let wxFailed = 0;
  async function forecast(trip, m) {
    const saved = store.get('tp.weather', {}) || {}, key = m.name.toLowerCase() + '|' + trip.id, old = saved[key];
    if (old && (Date.now() - old.at < WX_FRESH || Date.now() - wxFailed < 6e4)) return old;
    if (Date.now() - wxFailed < 6e4) return null; // a page drawn again must not keep asking
    try {
      const at = await townAt(trip, m); if (!at) throw new Error('no place');
      const d = (await getJson('https://api.open-meteo.com/v1/forecast?latitude=' + at.lat.toFixed(1) + '&longitude=' + at.lon.toFixed(1) +
        '&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,snowfall_sum,wind_speed_10m_max,uv_index_max&timezone=auto&forecast_days=' + WX_DAYS)).daily;
      const days = d.time.map((date, i) => ({ date, hi: num(d.temperature_2m_max[i]), lo: num(d.temperature_2m_min[i]), mm: num(d.precipitation_sum[i]) || 0, rain: num(d.precipitation_probability_max[i]), snow: num(d.snowfall_sum[i]) || 0, wind: num(d.wind_speed_10m_max[i]) || 0, uv: num(d.uv_index_max[i]) || 0 })).filter((x) => x.hi != null && x.lo != null);
      const keep = Object.fromEntries(Object.entries(saved).filter(([, v]) => v && Date.now() - v.at < WX_KEEP));
      keep[key] = { at: Date.now(), days }; store.set('tp.weather', keep);
      return keep[key];
    } catch (e) { wxFailed = Date.now(); return old && Date.now() - old.at < WX_KEEP ? old : null; }
  }
  // What to pack for these days: [{ icon, text }], the weather itself first.
  function wearFor(days) {
    const ico = window.TPUI.ico, out = [], lo = Math.min(...days.map((d) => d.lo)), hi = Math.max(...days.map((d) => d.hi));
    const snow = days.filter((d) => d.snow >= 1), wet = days.filter((d) => d.mm >= 1 && (d.rain == null || d.rain >= 50) && !snow.includes(d));
    const which = (l) => { const n = l.map((d) => dayLabel(d.date, { weekday: 'long' })); return l.length === days.length && l.length > 1 ? 'every day' : l.length > 3 ? 'on ' + l.length + ' days' : n.length > 1 ? n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1] : n[0]; };
    out.push({ icon: ico('cloud-sun'), text: 'Weather: ' + degrees(lo) + ' to ' + degrees(hi) + '\u00b0F' + (snow.length ? ', with snow' : wet.length ? ', with some rain' : ', mostly dry') });
    if (snow.length) out.push({ icon: ico('snowflake'), text: 'Warm boots: snow is likely ' + which(snow) });
    if (wet.length) out.push({ icon: ico('umbrella'), text: 'Rain coat: rain is likely ' + which(wet) });
    if (hi <= 7) out.push({ icon: ico('thermometer'), text: 'Warm coat: bring a hat and gloves too' });
    else if (hi <= 15) out.push({ icon: ico('thermometer'), text: 'Warm layers: it stays cool all day' });
    else if (lo <= 12) out.push({ icon: ico('thermometer'), text: 'One warm layer: mornings and evenings are cool' });
    if (hi >= 24) out.push({ icon: ico('shirt'), text: 'Light clothes: it gets warm' });
    if (days.some((d) => d.uv >= 6)) out.push({ icon: ico('sun'), text: 'Sun cream: the sun is strong' });
    const windy = days.filter((d) => d.wind >= 50);
    if (windy.length) out.push({ icon: ico('wind'), text: 'Windproof coat: strong wind ' + which(windy) });
    return out;
  }
  async function drawWeather(box, trip, m, alive) { // alive: false once the box is no longer on screen
    box.textContent = ''; box.hidden = m.home;
    if (m.home) return;
    const say = (t) => box.append(mk('p', 'fine', t));
    box.append(mk('h3', 'sec', 'For the weather'));
    const last = dayDate(trip, m.day + m.n), first = [dayDate(trip, m.day), todayISO()].sort()[1];
    if (first > addDays(todayISO(), WX_DAYS - 1)) { say('The forecast comes about two weeks before.'); return; }
    say('Looking at the forecast\u2026');
    const f = await forecast(trip, m);
    if (!alive()) return;
    box.lastChild.remove();
    const days = f ? f.days.filter((d) => d.date >= first && d.date <= last) : [];
    if (!days.length) { say(T.online() ? 'No forecast just now. Try again later.' : 'You are offline. The forecast shows when you are back online.'); return; }
    wearFor(days).forEach((x) => box.append(labelLine(x.icon, x.text)));
    if (Date.now() - f.at > WX_FRESH) say('Saved ' + dayLabel(iso(new Date(f.at)), { weekday: 'long' }) + '. It updates when you are online.');
    else if (first > addDays(todayISO(), 6)) say('This may change. Look again the day before.');
    box.append(meteoLine());
  }
  function meteoLine() {
    const by = mk('p', 'fine'), a = mk('a', '', 'Open-Meteo'); a.href = 'https://open-meteo.com/'; a.target = '_blank'; a.rel = 'noopener';
    by.append('Forecast from ', a, '.'); return by;
  }
  /* What to wear today, on the Today page: the hours still to come, near today's stops (else the town you sleep in). */
  const WEAR_FRESH = 36e5, WEAR_FROM = 7, WEAR_TO = 22; // nobody dresses for 3 AM
  let wearFailed = 0, wearBusy = '';
  const wearHours = (w) => { const from = Math.max(WEAR_FROM, Math.floor(nowMin() / 60)); return w.hours.filter((x) => x.date === todayISO() && x.h >= from && x.h <= WEAR_TO); };
  function wearPlace(trip, di) { // a rounded place, or null when no stop today has a pin
    const pins = trip.days[di].stops.filter(hasLoc), out = pins.filter((s) => s.kind !== 'travel'), use = out.length ? out : pins;
    if (!use.length) return null;
    const mid = (k) => +use.map((s) => s[k]).sort((a, b) => a - b)[Math.floor(use.length / 2)].toFixed(1);
    return { lat: mid('lat'), lon: mid('lon') };
  }
  async function fetchWear(trip, di, key) {
    const stay = trip.days[di].stay, at = wearPlace(trip, di) || (stay ? await townAt(trip, { day: di, n: 1, name: stay }) : null);
    if (!at) throw new Error('no place');
    const d = (await getJson('https://api.open-meteo.com/v1/forecast?latitude=' + at.lat.toFixed(1) + '&longitude=' + at.lon.toFixed(1) +
      '&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,snowfall,wind_speed_10m,uv_index&timezone=auto&forecast_days=2')).hourly;
    const hours = d.time.map((t, i) => ({ date: t.slice(0, 10), h: +t.slice(11, 13), t: num(d.temperature_2m[i]), feel: num(d.apparent_temperature[i]), rain: num(d.precipitation_probability[i]), mm: num(d.precipitation[i]) || 0, snow: num(d.snowfall[i]) || 0, wind: num(d.wind_speed_10m[i]) || 0, uv: num(d.uv_index[i]) || 0 })).filter((x) => x.t != null);
    store.set('tp.wear', { key, at: Date.now(), hours });
  }
  // What to put on for these hours: [{ icon, text }], the weather first. It goes by how warm it feels, not the thermometer.
  function wearNow(hours) {
    const out = [], add = (icon, text) => out.push({ icon, text }), all = (k) => hours.map((x) => (x[k] == null ? x.t : x[k]));
    const lo = Math.min(...all('feel')), hi = Math.max(...all('feel')), cold = Math.min(...all('t')), warm = Math.max(...all('t'));
    const snow = hours.reduce((n, x) => n + x.snow, 0) >= 1;
    const wet = hours.filter((x) => x.mm >= 0.1 && (x.rain == null || x.rain >= 50)), maybe = !wet.length && hours.some((x) => x.rain >= 30);
    const range = degrees(cold) === degrees(warm) ? degrees(warm) : degrees(cold) + ' to ' + degrees(warm);
    add('cloud-sun', 'Weather: ' + range + '\u00b0F' + (snow ? ', with snow' : wet.length ? ', with rain' : maybe ? ', maybe some rain' : ', dry'));
    if (hi <= 7) add('thermometer', 'Warm coat: wear a hat and gloves too');
    else if (hi <= 15) add('thermometer', 'Warm layers: it stays cool');
    else if (hi < 24) add('shirt', lo <= 12 ? 'One warm layer: it is cool at times' : 'Light layers: it stays mild');
    else { add('shirt', 'Light clothes: it gets warm'); if (lo <= 14) add('thermometer', 'One warm layer: it is cool at times'); }
    if (snow) add('snowflake', 'Warm boots: snow is likely');
    else if (wet.length) {
      const a = wet[0].h, b = wet[wet.length - 1].h + 1;
      add('umbrella', 'Rain coat: rain is likely ' + (wet.length > 3 && wet.length >= hours.length * 0.7 ? 'most of the day' : a === hours[0].h ? 'until ' + clock(b * 60) : 'from ' + clock(a * 60) + ' to ' + clock(b * 60)));
    } else if (maybe) add('umbrella', 'Umbrella: it might rain');
    if (hours.some((x) => x.uv >= 6)) add('sun', 'Sun cream: the sun is strong');
    if (hours.some((x) => x.wind >= 50)) add('wind', 'Windproof coat: the wind is strong');
    return out;
  }
  // Fills box from the saved forecast at once, and asks for a new one when that is over an hour old. Called on every redraw.
  function drawWear(box, trip, di) {
    const day = trip.days[di], at = wearPlace(trip, di), key = at ? at.lat + ',' + at.lon : day.stay ? day.stay.toLowerCase() + '|' + trip.id : '';
    const saved = store.get('tp.wear', null), w = saved && saved.key === key ? saved : null, hours = w ? wearHours(w) : [];
    const old = !w || Date.now() - w.at > WEAR_FRESH, late = nowMin() >= (WEAR_TO + 1) * 60;
    box.hidden = !key || late;
    if (box.hidden) return;
    const ask = old && T.online() && Date.now() - wearFailed > 6e4;
    if (ask && wearBusy !== key) {
      wearBusy = key;
      fetchWear(trip, di, key).catch(() => { wearFailed = Date.now(); }).then(() => { if (wearBusy === key) wearBusy = ''; if (box.isConnected) drawWear(box, trip, di); });
    }
    const lines = hours.length ? wearNow(hours) : [];
    const note = lines.length ? (old && !ask ? 'Saved at ' + clock(new Date(w.at).getHours() * 60 + new Date(w.at).getMinutes()) + '. It updates when you are online.' : '')
      : ask ? 'Looking at the forecast\u2026' : T.online() ? 'No forecast just now. Try again later.' : 'You are offline. The forecast shows when you are back online.';
    const sig = asText([lines, note]);
    if (box.dataset.sig === sig) return; // nothing new: leave it alone, it may be being read
    box.dataset.sig = sig; box.textContent = '';
    const head = mk('div', 'say-row'); head.append(mk('h2', 'view-h', 'What to wear today'));
    if (lines.length) head.append(T.speakBtn(() => 'What to wear today. ' + lines.map((x) => x.text.replace('\u00b0F', ' degrees') + '.').join(' '), 'Read what to wear aloud'));
    box.append(head);
    lines.forEach((x) => box.append(labelLine(window.TPUI.ico(x.icon), x.text)));
    if (note) box.append(mk('p', 'fine', note));
    if (lines.length) box.append(meteoLine());
  }
  // Every tick is saved at once. The trip is looked up each time, as a sync may have replaced it.
  function setPack(change) {
    const trip = tripById(pk.id); if (!trip) return;
    const p = { items: packItems(trip).slice(), done: Object.assign({}, trip.pack && trip.pack.done) };
    change(p); trip.pack = normPack(p); save(trip);
  }
  function drawPack() {
    const trip = tripById(pk.id), di = trip ? trip.days.findIndex((d) => d.id === pk.dayId) : -1;
    if (di < 0) { $('dlg-pack').close(); return; }
    const ul = $('pack-list'), ticks = packTicks(trip, di); ul.textContent = '';
    const items = packItems(trip);
    items.concat(pk.edit ? pk.removed.filter((x) => !items.includes(x)) : []).forEach((x) => {
      const li = mk('li'), gone = !items.includes(x);
      if (pk.edit) { // a removed thing stays in sight, so it can be put back
        li.className = gone ? 'gone' : '';
        const b = btn('ghost small', gone ? 'Put back' : 'Remove', () => {
          if (gone) { pk.removed = pk.removed.filter((y) => y !== x); setPack((p) => p.items.push(x)); } else { pk.removed.push(x); setPack((p) => { p.items = p.items.filter((y) => y !== x); }); }
          drawPack();
        }, (gone ? 'Put back ' : 'Remove ') + x);
        b.dataset.icon = gone ? 'undo-2' : 'trash-2';
        li.append(mk('span', '', x), b);
      } else {
        const lab = mk('label'), c = mk('input'); c.type = 'checkbox'; c.checked = ticks.includes(x);
        c.addEventListener('change', () => { setPack((p) => { const was = (p.done[pk.dayId] || []).filter((y) => y !== x); p.done[pk.dayId] = c.checked ? was.concat(x) : was; }); packState(); });
        lab.append(c, mk('span', '', x)); li.append(lab);
      }
      ul.append(li);
    });
    $('pack-add').hidden = !pk.edit;
    $('pack-edit').hidden = pk.edit;
    packState();
  }
  function packState() {
    const trip = tripById(pk.id), di = trip ? trip.days.findIndex((d) => d.id === pk.dayId) : -1;
    $('pack-ok').textContent = di >= 0 && !pk.edit && packItems(trip).length && allPacked(trip, di) ? 'You are packed and ready.' : '';
  }
  function addPack() {
    const v = stayText($('pack-new').value); if (!v) return;
    setPack((p) => { if (!p.items.some((x) => x.toLowerCase() === v.toLowerCase())) p.items.push(v); });
    $('pack-new').value = ''; drawPack();
  }

  /* ---------- where you stay: a town and its nights, in order ---------- */
  let st = null; // { id, total, legs: [{ name, n, el }] }
  // Towns in the addresses of these days' stops, the most common first. Streets, postcodes and countries are left out.
  let countries = null;
  function townsIn(days) {
    if (!countries) {
      countries = new Set(['england', 'scotland', 'wales', 'northern ireland', 'usa', 'uk']);
      try { const dn = new Intl.DisplayNames(['en'], { type: 'region' }); for (let a = 65; a < 91; a++) for (let b = 65; b < 91; b++) { const c = String.fromCharCode(a, b), n = dn.of(c); if (n !== c) countries.add(n.toLowerCase()); } } catch (e) { /* older phone: countries may show */ }
    }
    const seen = new Map();
    days.forEach((d) => d.stops.forEach((s) => townsOf(s).forEach((x) => { const k = x.toLowerCase(), o = seen.get(k) || { x, n: 0 }; o.n++; seen.set(k, o); })));
    return [...seen.values()].sort((a, b) => b.n - a.n).map((o) => o.x);
  }
  // The names in one address that could be its town. Map search gives districts too: "Maynooth ED", "The Municipal District of Clane — Maynooth".
  const REGIONS = /^(leinster|munster|ulster|connacht|connaught|alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|west virginia|wisconsin|wyoming)$/i;
  const STREET = /\b(street|st|road|rd|avenue|av|ave|lane|ln|drive|dr|square|sq|place|quay|row|terrace|boulevard|blvd|rue|via|rua|calle|station|bridge|park|floor|district|ward)\b\.?/i;
  function townsOf(s) {
    const parts = s.where.split(',').slice(1).map((x) => x.replace(/^.*District of .* \u2014 /i, '').replace(/ Electoral Division$/i, '').replace(/\S*\d\S*/g, ' ').replace(/\b[A-Z]{2}\b/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(co\.?|county) .*/i, ''));
    return [...new Set(parts.filter((x) => x.length > 2 && x.length <= 40 && !countries.has(x.toLowerCase()) && !REGIONS.test(x) && !STREET.test(x)))];
  }
  // While no town has been chosen, where you seem to sleep each night: the town of the day's last stop with an address.
  // A single night away with the same town on both sides is an evening out, so it counts as that town.
  function guessStays(trip) {
    const common = townsIn(trip.days), rank = new Map(common.map((x, i) => [x.toLowerCase(), i]));
    const town = (s) => townsOf(s).sort((a, b) => rank.get(a.toLowerCase()) - rank.get(b.toLowerCase()))[0] || '';
    const out = trip.days.slice(0, nightsOf(trip)).map((d) => d.stops.filter((s) => s.status !== 'skipped').map(town).filter(Boolean).pop() || '');
    for (let i = 1; i < out.length; i++) if (!out[i]) out[i] = out[i - 1];
    for (let i = out.length - 2; i >= 0; i--) if (!out[i]) out[i] = out[i + 1];
    for (let i = 1; i < out.length - 1; i++) if (out[i - 1] === out[i + 1]) out[i] = out[i - 1];
    return out.map((x) => (x ? common[rank.get(x.toLowerCase())] : ''));
  }
  const townChoices = (trip, l, from) => [...new Map(st.legs.filter((x) => x !== l).map((x) => x.name).concat(townsIn(trip.days.slice(from, from + l.n + 1)), townsIn(trip.days)).filter(Boolean).map((x) => [x.toLowerCase(), x]).reverse()).values()].reverse();
  const stayUsed = () => st.legs.reduce((n, l) => n + l.n, 0);
  function openStays(trip) {
    const legs = legsOf(trip);
    if (legs.length > 1 && !legs[legs.length - 1].name) legs.pop(); // nights still to choose, not a town
    st = { id: trip.id, total: nightsOf(trip), legs: legs.map((l) => ({ name: l.name, n: l.n })) };
    $('stay-list').textContent = '';
    st.legs.forEach(drawStay);
    tuneStays();
    $('dlg-stay').showModal();
  }
  function drawStay(l) {
    const box = l.el = mk('div', 'stay'), f = mk('label', 'field', 'Town'), inp = mk('input');
    inp.type = 'text'; inp.maxLength = 40; inp.value = l.name; inp.placeholder = 'Galway';
    f.append(inp);
    l.chips = mk('div', 'stay-chips');
    inp.addEventListener('input', () => { l.name = stayText(inp.value); tuneStays(); });
    l.pick = (name) => { inp.value = l.name = name; tuneStays(); };
    const row = mk('div', 'stay-row');
    l.label = mk('span'); l.nights = mk('select');
    const nf = mk('label', 'field'); nf.append(l.label, l.nights);
    l.nights.addEventListener('change', () => { l.n = +l.nights.value; tuneStays(); });
    l.del = btn('ghost small', 'Remove', () => { st.legs = st.legs.filter((x) => x !== l); box.remove(); tuneStays(); });
    row.append(nf, l.del);
    box.append(f, l.chips, row);
    $('stay-list').append(box);
  }
  // Nights, dates and town suggestions follow every change; the boxes themselves stay put, so typing is never lost.
  function tuneStays() {
    const trip = tripById(st.id); if (!trip) return;
    const left = st.total - stayUsed();
    let from = 0;
    st.legs.forEach((l) => {
      const day = (i) => dayLabel(dayDate(trip, i), { weekday: 'short', day: 'numeric', month: 'short' });
      l.del.hidden = st.legs.length < 2;
      l.label.textContent = 'Nights, from ' + day(from);
      l.nights.textContent = '';
      for (let n = 1; n <= l.n + Math.max(0, left); n++) { const o = mk('option', '', plural(n, 'night') + ', to ' + dayLabel(dayDate(trip, from + n), { day: 'numeric', month: 'short' })); o.value = n; l.nights.append(o); }
      l.nights.value = l.n;
      // Towns to tap: likely ones for an empty box, or the one you probably meant for a word that is a little off.
      const typed = l.name.toLowerCase(), names = townChoices(trip, l, from);
      l.chips.textContent = '';
      (typed ? names.filter((n) => n.toLowerCase() !== typed && typed.length > 2 && wordClose(typed, n.toLowerCase())).slice(0, 2) : names.slice(0, 5))
        .forEach((n) => l.chips.append(btn('chip-btn', n, () => l.pick(n))));
      from += l.n;
    });
    $('stay-left').textContent = left > 0 ? plural(left, 'night') + ' still to choose.' : '';
    // With every night used, the next town takes one from the town before it.
    $('stay-add').hidden = !st.legs.some((l) => l.n > 1) && left <= 0;
  }
  function addStay() {
    let n = st.total - stayUsed();
    if (n <= 0) { const from = st.legs.filter((l) => l.n > 1).pop(); if (!from) return; from.n--; n = 1; }
    const l = { name: '', n }; st.legs.push(l);
    drawStay(l); tuneStays();
    l.el.scrollIntoView({ block: 'nearest' });
  }
  function saveStays() {
    const trip = tripById(st.id); $('dlg-stay').close();
    if (!trip) return;
    const known = new Map(townsIn(trip.days).map((x) => [x.toLowerCase(), x]));
    const tidy = (n) => known.get(n.toLowerCase()) || (n === n.toLowerCase() ? n.replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase()) : n); // "galway" is saved as "Galway"
    const nights = st.legs.flatMap((l) => Array(l.n).fill(tidy(l.name)));
    commit(trip, 'Where you stay is saved.', () => trip.days.forEach((d, i) => setStay(d, nights[i])));
  }

  // Which stops still have no map pin, so they are easy to find and fix.
  const noPins = (trip) => trip.days.flatMap((d, di) => d.stops.filter((s) => !hasLoc(s) && lookable(s)).map((s) => ({ s, di })));
  // A sheet of stops to choose from; tapping one opens it for editing.
  function openStopPicks(trip, title, hint, list) {
    $('sact-title').textContent = title;
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', hint));
    list.forEach(({ s, di }) => {
      const b = mk('button', 'opt'); b.type = 'button'; b.dataset.icon = 'map-pin';
      b.append(mk('span', '', s.name), mk('small', '', dayLabel(dayDate(trip, di))));
      b.addEventListener('click', () => { $('dlg-sact').close(); openStopForm(trip, di, s); });
      box.append(b);
    });
    showSact();
  }
  function openNoPins(trip) {
    openStopPicks(trip, 'Stops with no map pin', 'Tap one to find it on the map.', noPins(trip));
    $('sact-opts').append(btn('primary wide', 'Search for all of them', () => { $('dlg-sact').close(); showToast('Searching\u2026'); locateLater(trip, null, false); }));
  }
  function openTripEpisodes(trip) {
    $('sact-title').textContent = 'Episodes for this trip';
    const box = $('sact-opts'); box.textContent = '';
    tripEpisodes(trip).forEach(({ ep, n }) => {
      const b = mk('button', 'opt'); b.type = 'button'; const m = T.heardMark(ep); b.dataset.icon = m.icon;
      b.append(mk('span', '', ep.title), mk('small', '', m.words + (ep.minutes ? ep.minutes + ' min · ' : '') + (n ? coversWords(n) : BEFORE)));
      b.addEventListener('click', () => { $('dlg-sact').close(); location.hash = '#/e/' + encodeURIComponent(ep.id); });
      box.append(b);
    });
    showSact();
  }
  function showSact() {
    if (!$('dlg-sact').open) $('dlg-sact').showModal();
    [$('dlg-sact'), $('dlg-sact').querySelector('.sheet')].forEach((el) => { el.scrollTop = 0; });
  }

  // A day as a list to rearrange: change times in place, move stops up and down (day view > Edit this day).
  function planList(trip, di) {
    const day = trip.days[di];
    const ol = mk('ol', 'stop-list');
    schedule(day.stops, null).forEach((row, k) => {
      const leg = legLine(row, day.stops[k - 1], trip); if (leg) ol.append(leg);
      const s = row.s;
      const li = mk('li', 'stop-row' + (s.status !== 'todo' ? ' ' + s.status : ''));
      const main = mk('button', 'st-main'); main.type = 'button';
      main.append(tileEl(s, 'small'), mk('span', 'st-name', s.name));
      if (!hasLoc(s) && lookable(s)) main.append(mk('span', 'pn bad nopin', 'No map pin'));
      main.append(mk('small', '', (s.status === 'done' ? 'Visited · ' : s.status === 'skipped' ? 'Skipped · ' : '') + stopMeta(s) + (listenFor(trip, s) ? ' · Episode' : '') + placeNotes(s).map((n) => ' · ' + n.text).join('')));
      const fc = facesEl(s); if (fc) main.append(fc);
      if (s.check && s.check.status === 'closed') li.classList.add('closed');
      main.addEventListener('click', () => openStopForm(trip, di, s));
      const mv = mk('div', 'st-move');
      const up = btn('icon-btn', '', () => moveStop(trip, di, k, -1), 'Move ' + s.name + ' earlier');
      up.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
      const dn = btn('icon-btn', '', () => moveStop(trip, di, k, 1), 'Move ' + s.name + ' later');
      dn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
      up.disabled = k === 0 && di === 0; dn.disabled = k === day.stops.length - 1 && di === trip.days.length - 1;
      mv.append(up, dn);
      li.append(tickBtn(trip, s), timeCell(row, trip, li), main, mv);
      ol.append(li);
    });
    if (!day.stops.length) ol.append(mk('li', 'fine day-empty', 'Nothing planned yet.'));
    return ol;
  }
  // Moving past the first or last stop of a day carries the stop to the day before or after.
  function moveStop(trip, di, k, dir) {
    commit(trip, 'Stop moved.', () => {
      const list = trip.days[di].stops, s = list[k];
      if (k + dir >= 0 && k + dir < list.length) { list.splice(k, 1); list.splice(k + dir, 0, s); return; }
      const nd = di + dir; if (nd < 0 || nd >= trip.days.length) return;
      list.splice(k, 1);
      if (dir < 0) trip.days[nd].stops.push(s); else trip.days[nd].stops.unshift(s);
    });
  }

  // A day, made for walking around: the map, then the one stop that matters now with what to do about it, then the
  // whole day as a short list. cur.pick is a stop you tapped to look at; without it, the stop you are at (hereStop) or the next.
  function renderDay(trip, di) {
    cur.day = di;
    cur.redraw = null;
    const day = trip.days[di];
    const isToday = dayDate(trip, di) === todayISO();
    setHead(isToday ? 'Today' : dayLabel(dayDate(trip, di)), true);
    const box = body(); box.textContent = '';
    if (cur.edit) {
      box.append(mk('h2', 'view-h', longDay(trip, di)), mk('p', 'fine', 'Tap a time to change it. Use the arrows to move a stop.'), planList(trip, di));
      box.append(btn('ghost wide', '＋ Add a stop', () => openStopForm(trip, di, null)), btn('primary wide', 'Done', () => { cur.edit = false; render(true); }));
      return;
    }
    const top = mk('div', 'day-top');
    const line = mk('p', ''), lineRow = mk('div', 'day-line');
    lineRow.append(line, btn('ghost small', 'Find a stop', () => openFind(trip)));
    const mapBox = mk('div', 'day-map'); mapBox.setAttribute('role', 'application'); mapBox.setAttribute('aria-label', 'Map of the day');
    const panel = mk('section', 'day-panel'); panel.setAttribute('aria-label', 'The stop shown');
    const rest = mk('div', 'day-rest'), wear = isToday ? mk('section', 'day-wear') : null;
    if (wear) wear.setAttribute('aria-label', 'What to wear today');
    const at = whereWords(trip, di);
    if (at) { const b = btn('ghost small day-where', at, () => { location.hash = '#/trip/' + encodeURIComponent(trip.id); }, at + '. See the whole trip'); b.dataset.icon = 'route'; top.append(b); }
    top.append(lineRow, mapBox, panel);
    const film = mk('p', 'fine', filmText(trip)); film.id = 'film-note'; film.setAttribute('role', 'status'); film.hidden = !film.textContent;
    const pack = packOnDay(trip, di); if (pack) box.append(pack);
    const where = isToday && day.stops.some(hasLoc) ? mk('section', 'day-gps') : null;
    if (where) where.setAttribute('aria-label', 'Your location');
    box.append(film, top, ...(where ? [where] : []), ...(wear ? [wear] : []), rest);
    const shown = () => day.stops.find((s) => s.id === cur.pick) || gpsStop(trip, di) || (gpsAway(trip, di) ? null : hereStop(trip, di)) || todo(day)[0] || null;
    const draw = () => {
      const done = day.stops.filter((s) => s.status === 'done').length;
      line.textContent = dayLabel(dayDate(trip, di)) + (day.stops.length ? ' · ' + done + ' of ' + day.stops.length + ' visited' : '');
      // Times for what is still to do: from now when it is today, otherwise as planned.
      const plan = new Map(schedule(todo(day), restFrom(trip, di), lastDone(day)).map((r) => [r.s.id, r]));
      const pick = (s) => { cur.pick = s.id; draw(); const t = panel.querySelector('.strip [aria-pressed="true"]'); if (t) t.focus({ preventScroll: true }); window.scrollTo({ top: 0 }); };
      drawPanel(panel, trip, di, shown(), plan, pick, draw);
      if (wear) drawWear(wear, trip, di);
      drawRest(rest, trip, di, plan, draw);
      if (maps.day && maps.day.tpShow) maps.day.tpShow((shown() || {}).id);
      return pick;
    };
    const pick = draw();
    cur.redraw = draw;
    if (where) gpsRow(where, trip, di);
    gpsSync();
    const near = skippedNear(trip, di).filter((x) => x.di !== di);
    drawDayMap(mapBox, day.stops, 'day', () => (shown() || {}).id, pick,
      { stops: near.map((x) => x.s), onTap: (s) => openStopActs(trip, near.find((x) => x.s === s).di, s) });
  }
  // Swipe left for the next day, right for the day before. The page follows the finger, and pulls back at either end of
  // the trip. The Days buttons do the same without a swipe. Swipes replace the page in the phone's history, so Back
  // still leaves the day view in one go.
  function wireDaySwipe() {
    const box = body(), calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    let g = null; // the touch under way: { x, y, t, dx, on }
    const scrolls = (el) => { for (; el && el !== box; el = el.parentElement) if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true; return false; };
    const other = (dx) => { const t = tripById(cur.id), to = cur.day + (dx < 0 ? 1 : -1); return t && to >= 0 && to < t.days.length ? dayHash(t, to) : null; };
    const move = (x, ms) => {
      if (calm.matches) return;
      box.style.transition = ms ? 'transform ' + ms + 'ms ease-out' : ''; box.style.transform = x ? 'translateX(' + x + 'px)' : '';
    };
    const drop = () => { if (g && g.on) move(0, 160); g = null; };
    box.addEventListener('touchstart', (e) => {
      drop();
      if (e.touches.length > 1 || !box.classList.contains('swipes') || (window.visualViewport && window.visualViewport.scale > 1.05)) return;
      const p = e.touches[0];
      if (p.clientX < 24 || p.clientX > window.innerWidth - 24) return; // the phone's own back swipe
      if (document.body.classList.contains('map-open') || e.target.closest('input, textarea, select') || scrolls(e.target)) return;
      g = { x: p.clientX, y: p.clientY, t: e.timeStamp, dx: 0, on: false };
    }, { passive: true });
    box.addEventListener('touchmove', (e) => {
      if (!g) return;
      if (e.touches.length > 1) { drop(); return; }
      const dx = e.touches[0].clientX - g.x, dy = e.touches[0].clientY - g.y;
      if (!g.on) {
        if (Math.hypot(dx, dy) < 12) return;
        if (Math.abs(dx) < 1.5 * Math.abs(dy)) { g = null; return; } // scrolling up or down
        g.on = true;
      }
      g.dx = dx;
      move(other(dx) ? dx : dx / 5, 0);
    }, { passive: true });
    box.addEventListener('touchcancel', drop);
    box.addEventListener('touchend', (e) => {
      if (!g || !g.on) { g = null; return; }
      const dx = g.dx, far = Math.abs(dx) > 70 || (Math.abs(dx) > 30 && e.timeStamp - g.t < 250), to = far && other(dx);
      if (!to) { drop(); return; }
      g = null;
      // The new day comes in from the side it was pulled from.
      window.addEventListener('hashchange', () => { move(dx < 0 ? 90 : -90, 0); void box.offsetWidth; move(0, 180); }, { once: true });
      location.replace(to);
    });
  }
  // The stop you are at now: the last one ticked today, until you tap "Go to the next stop" or enough time has passed for
  // it. Tapping Visited while you are still there must not take you to the next place: photos would land on the wrong stop.
  function hereStop(trip, di) {
    if (dayDate(trip, di) !== todayISO()) return null;
    const s = trip.days[di].stops.filter((x) => x.status === 'done' && x.at).sort((a, b) => b.at - a.at)[0];
    if (!s || s.kind === 'travel' || store.get('tp.left', '') === s.id + ':' + s.at) return null;
    return Date.now() - s.at < Math.max(120, durOf(s) + 60) * 60000 ? s : null;
  }
  /* ---------- your location picks the stop shown (today only, and only once you turn it on: tp.gps) ----------
   * It runs while today's page is on screen and never leaves the phone. It only changes which stop is shown: ticking
   * Visited stays your tap, as being near a place is not the same as having been in. */
  const GPS_IN = 150, GPS_OUT = 250, GPS_GONE = 400, GPS_POOR = 200; // metres
  const gps = { watch: null, pos: null, err: '', stop: null, away: false };
  const gpsOn = () => store.get('tp.gps', false) === true;
  const gpsPos = () => (gpsOn() && gps.pos && Date.now() - gps.pos.at < (gps.pos.live ? 30 : 5) * 60000 && gps.pos.acc <= GPS_POOR ? gps.pos : null);
  // Runs only while it is of use.
  function gpsSync() {
    const trip = cur.page === 'day' && tripById(cur.id), g = navigator.geolocation;
    const want = !!(gpsOn() && g && trip && tripsVisible() && !document.hidden && dayDate(trip, cur.day) === todayISO());
    if (want === (gps.watch != null)) return;
    if (!want) { g.clearWatch(gps.watch); gps.watch = null; if (gps.pos) gps.pos.live = false; return; }
    gps.watch = g.watchPosition((p) => {
      gps.err = ''; gps.pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || 0, at: Date.now(), live: true }; gpsMoved();
    }, (e) => { gps.err = e.code === 1 ? 'blocked' : 'lost'; gpsMoved(); }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 30000 });
  }
  // The stop of the day you are standing at, or null. The stop you ticked last wins unless another is clearly closer.
  function gpsStop(trip, di) {
    const at = gpsPos(); if (!at || dayDate(trip, di) !== todayISO()) return null;
    const last = hereStop(trip, di), left = store.get('tp.left', '');
    const near = trip.days[di].stops.filter((s) => hasLoc(s) && s.status !== 'skipped' && !(s.status === 'done' && left === s.id + ':' + s.at))
      .map((s) => ({ s, m: metres(at, s) - (s === last ? 60 : s.status === 'todo' ? 20 : 0) })).filter((x) => x.m <= (x.s.id === gps.stop ? GPS_OUT : GPS_IN)).sort((a, b) => a.m - b.m);
    return near.length ? near[0].s : null;
  }
  // You have walked away from the stop you ticked, without saying so.
  function gpsAway(trip, di) {
    const at = gpsPos(), s = at && hereStop(trip, di);
    return !!s && hasLoc(s) && metres(at, s) > GPS_GONE + at.acc;
  }
  function gpsMoved() {
    const trip = cur.page === 'day' && tripById(cur.id);
    if (!gpsOn() || !trip || !cur.redraw || !tripsVisible() || dialogOpen() || document.body.classList.contains('map-open')) return; // not while you are busy
    const s = gpsStop(trip, cur.day), away = gpsAway(trip, cur.day), id = s ? s.id : null;
    if (id !== gps.stop || away !== gps.away) {
      if (id && id !== gps.stop) cur.pick = null; // you got somewhere: that beats a stop you were only looking at
      gps.stop = id; gps.away = away; cur.redraw();
    }
    gpsDraw(trip, cur.day);
  }
  function gpsWords(trip, di) {
    const s = gpsStop(trip, di);
    return !navigator.geolocation ? 'This phone cannot share its location.' : gps.err === 'blocked' ? 'Location is blocked. Allow it in your phone settings.'
      : s ? 'Your location: near ' + s.name + '.' : gps.err ? 'Your location cannot be found just now.' : !gps.pos ? 'Finding where you are\u2026'
        : gps.pos.acc > GPS_POOR ? 'Your location is not exact enough just now.' : 'You are not near a stop of today.';
  }
  function gpsDraw(trip, di) { const p = $('gps-text'), t = gpsOn() ? gpsWords(trip, di) : 'The app can show the stop you are at.'; if (p && p.textContent !== t) p.textContent = t; }
  function gpsRow(box, trip, di) {
    const draw = () => {
      box.textContent = '';
      const p = mk('p', 'fine'); p.id = 'gps-text'; p.setAttribute('role', 'status');
      const b = btn('ghost small', gpsOn() ? 'Turn off location' : 'Use my location', () => {
        store.set('tp.gps', !gpsOn()); gps.pos = null; gps.err = ''; gps.stop = null; gps.away = false;
        if (gps.watch != null) { navigator.geolocation.clearWatch(gps.watch); gps.watch = null; }
        gpsSync(); draw(); if (cur.redraw) cur.redraw(); box.querySelector('button').focus({ preventScroll: true });
      });
      box.append(p, b); gpsDraw(trip, di);
    };
    draw();
  }
  // Under the stop you are at: what comes next, and the one tap that says you have left.
  function onwardBtn(trip, di, s, plan, draw) {
    const day = trip.days[di], next = todo(day)[0], b = mk('button', 'opt dp-next'); b.type = 'button'; b.dataset.icon = next ? 'arrow-right' : 'check';
    b.append(mk('span', '', next ? 'Go to the next stop' : 'We are done here'));
    if (next) {
      const r = plan.get(next.id), leg = legShort(lastDone(day), next), leave = r && next.time ? r.start - r.travel : null;
      b.append(mk('small', '', next.name + (next.time ? ', ' + clock(hm(next.time)) : '') + (leg ? '. ' + leg.text.charAt(0).toUpperCase() + leg.text.slice(1) : '') + (leave == null ? '' : leave > nowMin() ? '. Leave by ' + clock(leave) + '.' : next.fixed ? '. Leave now.' : '')));
      if (r && r.late) b.append(mk('small', 'late', 'You may be about ' + r.late + ' min late.'));
    }
    b.addEventListener('click', () => { store.set('tp.left', s.id + ':' + s.at); cur.pick = null; draw(); window.scrollTo({ top: 0 }); });
    return b;
  }
  // Where you come from to reach a stop: for the next one, the last place you finished; else the stop before it.
  function cameFrom(day, s) {
    if (s === todo(day)[0]) return lastDone(day);
    return day.stops.slice(0, day.stops.indexOf(s)).filter((x) => x.status !== 'skipped').pop() || null;
  }
  // "10 min walk": the way there in a few words, or null when it is not known.
  function legShort(prev, s) {
    const i = prev && legInfo(prev, s, travelMin(prev, s));
    return i && !i.quiet ? { text: i.text.replace(/(\. That is far on foot|: ).*$/, ''), warn: !!i.warn } : null;
  }
  // When a stop happens, in words: { text, note }.
  function whenOf(s, r) {
    if (s.status === 'done') { const d = s.at ? new Date(s.at + (s.off != null ? s.off : -new Date(s.at).getTimezoneOffset()) * 60000) : null; return { text: 'Visited', note: d ? 'at ' + clock(d.getUTCHours() * 60 + d.getUTCMinutes()) : '' }; }
    if (s.status === 'skipped') return { text: 'Skipped', note: '' };
    const start = r ? r.start : wantOf(s);
    const moved = s.time && !s.fixed && start > hm(s.time);
    return { text: (s.time || s.part ? '' : 'About ') + clock(start), note: moved ? 'planned for ' + clock(hm(s.time)) : '' };
  }
  function iconLine(cls, icon, text) {
    const p = mk('p', 'icon-line ' + cls); p.append(window.TPUI.ico(icon), mk('span', '', text)); return p;
  }
  function dirLink(s, cls) {
    const a = mk('a', cls, 'Directions'); a.href = dirUrl(s); a.target = '_blank'; a.rel = 'noopener';
    a.setAttribute('aria-label', 'Directions to ' + s.name); return a;
  }
  function drawPanel(box, trip, di, s, plan, pick, draw) {
    const day = trip.days[di], next = todo(day)[0], n = day.stops.length;
    const isToday = dayDate(trip, di) === todayISO();
    box.textContent = '';
    if (n > 1) {
      const strip = mk('div', 'strip'); strip.setAttribute('role', 'group'); strip.setAttribute('aria-label', 'Stops of the day');
      day.stops.forEach((x, k) => {
        const b = btn('strip-btn', '', () => (x === s ? openKind(trip, x) : pick(x)), 'Stop ' + (k + 1) + ': ' + x.name + ', ' + kindWords(x).join(', ') + (x.status === 'done' ? ', visited' : x.status === 'skipped' ? ', skipped' : '') + (x === s ? '. Tap to change type' : ''));
        b.dataset.icon = 'none'; b.setAttribute('aria-pressed', String(x === s));
        b.append(tileEl(x)); strip.append(b);
      });
      box.append(strip);
    }
    if (!n) {
      box.append(mk('h2', 'dp-name', 'Nothing planned yet'), btn('primary wide', '＋ Add a stop', () => openStopForm(trip, di, null)));
      return;
    }
    if (!s) {
      const after = trip.days[di + 1], first = after && schedule(after.stops, null)[0];
      box.append(mk('h2', 'dp-name', isToday ? 'All done for today' : 'All done for this day'));
      if (first) box.append(mk('p', 'dp-text', (isToday ? 'Tomorrow' : dayLabel(dayDate(trip, di + 1), { weekday: 'long' })) + ' starts at ' + clock(first.start) + ': ' + first.s.name + '.'));
      if (after) { const b = btn('primary wide', isToday ? 'See tomorrow' : 'See the next day', () => { location.hash = dayHash(trip, di + 1); }); b.dataset.icon = 'calendar-days'; box.append(b); }
      return;
    }
    const k = day.stops.indexOf(s), r = plan.get(s.id), prev = cameFrom(day, s), leg = s.status === 'todo' ? legShort(prev, s) : null;
    const near = s === gpsStop(trip, di), here = s.status === 'done' && (near || (s === hereStop(trip, di) && !gpsAway(trip, di)));
    const kind = mk('p', 'dp-kind k-text-' + lookOf(s));
    kind.append(mk('strong', '', (here || near ? 'You are here: ' : isToday && s === next ? 'Next: ' : 'Stop ' + (k + 1) + ' of ' + n + ': ') + KINDS[lookOf(s)].label));
    if (bookedWord(s)) kind.append(mk('span', 'booked', bookedWord(s)));
    box.append(kind);
    const w = whenOf(s, r), when = mk('p', 'dp-time');
    when.append(mk('strong', '', w.text)); if (w.note) when.append(' ', mk('span', '', w.note));
    const row = mk('div', 'dp-head'), words = mk('div', 'dp-words');
    words.append(when, mk('h2', 'dp-name', s.name));
    row.append(words, T.speakBtn(() => (here || near ? 'You are here: ' : isToday && s === next ? 'Next: ' : '') + stopWords(trip, s, r ? r.start : null, prev), 'Read ' + s.name + ' aloud'));
    box.append(row);
    if (r && r.late) box.append(iconLine('late', 'alarm-clock', 'You may be about ' + r.late + ' min late.'));
    if (leg && !near) {
      const leave = isToday && s === next && r && r.travel ? r.start - r.travel : null;
      const text = leg.text + (leave == null || r.late ? '' : leave <= nowMin() ? '. Leave now.' : '. Leave by ' + clock(leave) + '.');
      const b = btn('dp-leg' + (leg.warn ? ' warn' : ''), '', () => openLeg(trip, prev, s), 'How to get there: ' + text + ' Tap to change.');
      b.dataset.icon = legIcon(s); b.append(mk('span', '', text), mk('span', 'dp-change', 'Change')); box.append(b);
    }
    if (s.status === 'todo' && !hasLoc(s) && lookable(s)) { const b = btn('dp-leg warn', '', () => openStopForm(trip, di, s)); b.dataset.icon = 'map-pin'; b.append(mk('span', '', 'No map pin'), mk('span', 'dp-change', 'Add it')); box.append(b); }
    const pn = notesEl(s, false); if (pn) box.append(pn);
    const fc = facesEl(s); if (fc) box.append(fc);

    const acts = mk('div', 'dp-acts');
    if (s.status === 'todo') acts.append(dirLink(s, 'btn-sm'), btn('btn-sm ghost', 'Visited', () => setStatus(trip, s, 'done'), 'Mark ' + s.name + ' as visited'));
    else {
      if (s.status === 'done' && s.kind !== 'travel') acts.append(btn('btn-sm', 'Rate it', () => openRate(trip, s), 'Rate ' + s.name));
      if (here) acts.append(btn('btn-sm ghost', 'Add a memory', () => openRate(trip, s, true), 'Add a memory of ' + s.name));
      if (canRefit(s)) acts.append(btn('btn-sm', 'Fit it back in', () => openFit(trip, di, s)));
      const b = btn('btn-sm ghost', s.status === 'done' ? 'Not visited' : 'Bring back', () => setStatus(trip, s, 'todo'), 'Put ' + s.name + ' back on the list');
      b.dataset.icon = 'undo-2'; if (canBring(trip, di, s)) acts.append(b);
    }
    const more = btn('btn-sm ghost dp-more', '', () => openStopActs(trip, di, s), 'More for ' + s.name); more.dataset.icon = 'ellipsis'; acts.append(more);
    box.append(acts);
    if (here) box.append(onwardBtn(trip, di, s, plan, draw));
    const lis = listenFor(trip, s), more2 = mk('div', 'dp-acts');
    if (s.url) more2.append(linkEl(s)); // only a real link here; "Look it up" stays in the sheet
    if (lis) more2.append(listenBtn(lis));
    if (next) { const b = btn('btn-sm ghost', 'Change plans', () => openChange(trip, di)); more2.append(b); }
    if (more2.children.length) box.append(more2);
  }
  // Below the map and the stop: the whole day, short, with visited stops folded away.
  function drawRest(box, trip, di, plan, redraw) {
    const day = trip.days[di], old = box.querySelector('.day-chips'), oldLeft = old && old.scrollLeft;
    box.textContent = '';
    const eps = dayEpisodes(trip, di);
    if (eps.length) {
      box.append(mk('h2', 'view-h', dayDate(trip, di) === todayISO() ? 'Podcasts for today' : 'Podcasts for this day'));
      const list = mk('div', 'day-eps'), { show, foot } = T.hideHeard(eps, box, () => drawRest(box, trip, di, plan, redraw));
      show.forEach(({ ep, words }) => {
        const m = T.heardMark(ep), b = mk('button', 'opt' + (m.icon === 'check' ? ' heard' : '')); b.type = 'button'; b.dataset.icon = m.icon;
        b.append(mk('span', '', ep.title), mk('small', '', m.words + ep.minutes + ' min · ' + words));
        b.addEventListener('click', () => { location.hash = '#/e/' + encodeURIComponent(ep.id); });
        list.append(b);
      });
      list.append(...foot);
      box.append(list);
    }
    if (day.stops.length) {
      const h = mk('div', 'say-row');
      h.append(mk('h2', 'view-h', 'The whole day'), T.speakBtn(() => {
        const next = todo(day)[0];
        return (next ? 'Next: ' + stopWords(trip, next, plan.get(next.id) && plan.get(next.id).start, cameFrom(day, next)) + ' Then: ' : '') + dayWords(trip, di, schedule(day.stops, null));
      }, 'Read the day aloud'));
      box.append(h);
      const ndone = day.stops.filter((s) => s.status === 'done').length;
      if (ndone) {
        const b = btn('visited-fold', (cur.unfold ? 'Hide ' : 'Show ') + ndone + ' visited', () => { cur.unfold = !cur.unfold; redraw(); const f = box.querySelector('.visited-fold'); if (f) f.focus({ preventScroll: true }); });
        b.dataset.icon = 'check'; b.setAttribute('aria-expanded', String(!!cur.unfold)); box.append(b);
      }
      const ol = mk('ol', 'day-rows');
      day.stops.forEach((s) => {
        if (s.status === 'done' && !cur.unfold) return;
        const li = mk('li'), b = mk('button', 'day-row ' + s.status + (s.check && s.check.status === 'closed' ? ' closed' : '')); b.type = 'button'; b.dataset.icon = 'none';
        const r = plan.get(s.id), w = whenOf(s, r), leg = s.status === 'todo' && legShort(cameFrom(day, s), s);
        const words = mk('span', 'dr-words');
        words.append(mk('span', 'dr-when', w.text + (w.note ? ', ' + w.note : '')), mk('span', 'st-name', s.name), mk('small', '', kindWords(s).concat(leg ? leg.text : [], s.check && s.check.status === 'closed' ? 'Closed' : [], s.by ? 'Added by ' + s.by : []).join(' · ')));
        if (r && r.late) words.append(mk('small', 'late', 'About ' + r.late + ' min late'));
        const fc = facesEl(s); if (fc) words.append(fc);
        b.append(tileEl(s), words, window.TPUI.ico('chevron-right'));
        b.addEventListener('click', () => openStopActs(trip, di, s));
        li.append(b, kindTap(trip, s, 'kind-tap'));
        // One tap from the list: Visited, and once visited, Rate it. Not for days still to come.
        const act = dayDate(trip, di) > todayISO() ? null
          : s.status === 'todo' ? btn('row-act to-tick', 'Visited', () => setStatus(trip, s, 'done'), 'Mark ' + s.name + ' as visited')
            : s.status === 'done' && s.kind !== 'travel' ? btn('row-act', 'Rate it', () => openRate(trip, s), 'Rate ' + s.name) : null;
        if (act) { b.lastElementChild.remove(); li.className = 'has-act'; li.append(act); }
        ol.append(li);
      });
      box.append(ol);
    }
    const near = skippedNear(trip, di);
    if (near.length) {
      const b = mk('button', 'opt skipped-near'); b.type = 'button'; b.dataset.icon = 'redo-dot';
      b.append(mk('span', '', plural(near.length, 'skipped stop') + ' near here'), mk('small', '', near.slice(0, 2).map((x) => x.s.name).join(', ') + (near.length > 2 ? ' and ' + (near.length - 2) + ' more' : '')));
      b.addEventListener('click', () => openSkipped(trip, di)); box.append(b);
    }
    const also = actsOf(day);
    if (also.length) {
      const ol = mk('ol', 'day-rows');
      also.forEach((s) => {
        const li = mk('li'), b = mk('button', 'day-row done'), words = mk('span', 'dr-words'); b.type = 'button'; b.dataset.icon = 'none';
        if (s.time) words.append(mk('span', 'dr-when', clock(hm(s.time))));
        words.append(mk('span', 'st-name', s.name), mk('small', '', [KINDS[lookOf(s)].label, byline(s.act), countWords(postsAt(s.id, 'photo'), postsAt(s.id, 'memo').length)].filter(Boolean).join(' \u00b7 ')));
        b.append(tileEl(s), words, window.TPUI.ico('chevron-right')); b.addEventListener('click', () => openAct(trip, di, s)); li.append(b); ol.append(li);
      });
      box.append(mk('h2', 'view-h', 'Also this day'), ol);
    }
    const acts = mk('div', 'trip-acts');
    if (canPost(trip) && dayDate(trip, di) <= todayISO()) { const b = btn('ghost small', 'We did something else', () => openActForm(trip, di)); b.dataset.icon = 'plus'; acts.append(b); }
    if (day.stops.length) acts.append(btn('ghost small', '＋ Add a stop', () => openStopForm(trip, di, null)), btn('ghost small', 'Edit this day', () => { cur.edit = true; render(true); }));
    box.append(acts);
    if (canEpisodes() && day.stops.some((s) => hasLoc(s) && s.kind !== 'travel')) {
      const waiting = asks.pending.some((p) => p.tripId === trip.id && /episodes for/.test(p.title) && p.title.endsWith(dayLabel(dayDate(trip, di))));
      const eb = btn('ghost wide', waiting ? 'Claude is writing episodes for this day\u2026' : 'Make episodes for this day', () => openAsk('episodes', trip, null, di));
      eb.disabled = waiting;
      box.append(eb);
    }
    if (trip.days.length > 1) {
      const ti = todayIndex(trip), head = mk('div', 'say-row');
      head.append(mk('h2', 'view-h', 'Days'));
      if (ti >= 0 && ti !== di) head.append(btn('btn-sm', 'Back to today', () => { location.hash = dayHash(trip, ti); }));
      const chips = mk('div', 'chips day-chips');
      trip.days.forEach((d, i) => { const b = btn('chip-btn', nearDay(trip, i), () => { if (i !== di) location.hash = dayHash(trip, i); }); b.setAttribute('aria-pressed', String(i === di)); chips.append(b); });
      box.append(head, chips);
      if (window.matchMedia('(pointer: coarse)').matches) box.append(mk('p', 'fine', 'Swipe left or right to change the day.'));
      // The day shown sits in the middle, so the days around it are in view; a redraw leaves the row where you moved it.
      const c = chips.getBoundingClientRect(), b = chips.children[di].getBoundingClientRect();
      chips.scrollLeft = old ? oldLeft : b.left - c.left - (c.width - b.width) / 2;
    }
  }
  // When the day does not go to plan: a few plain choices.
  function openChange(trip, di) {
    const left = todo(trip.days[di]), next = left[0];
    $('sact-title').textContent = 'Change plans';
    const box = $('sact-opts'); box.textContent = '';
    const opt = (icon, text, sub, fn) => { const b = mk('button', 'opt big'); b.type = 'button'; b.dataset.icon = icon; b.append(mk('span', '', text), mk('small', '', sub)); b.addEventListener('click', () => { $('dlg-sact').close(); fn(); }); box.append(b); };
    const isToday = dayDate(trip, di) === todayISO();
    if (next) {
      opt('alarm-clock', 'We are running late', isToday ? 'Move the rest of today' : 'Move the rest of the day', () => openRework(trip, di));
      opt('redo-dot', 'Skip the next stop', next.name, () => setStatus(trip, next, 'skipped'));
    }
    if (left.slice(1).some((s) => !s.fixed)) opt('arrow-left-right', 'Swap the order', 'Pick what to do next', () => openSwap(trip, di));
    opt('plus', 'Add a stop', 'Say it, or find it on the map', () => openStopForm(trip, di, null));
    box.append(mk('p', 'fine', 'You can undo any change.'));
    showSact();
  }
  // Do another stop next. It loses its old time, so it simply comes first; booked stops keep their times and are not offered.
  function openSwap(trip, di) {
    const [next, ...later] = todo(trip.days[di]);
    $('sact-title').textContent = 'What do you want to do next?';
    const box = $('sact-opts'); box.textContent = '';
    later.filter((s) => !s.fixed).forEach((s) => {
      const b = mk('button', 'opt'); b.type = 'button'; b.dataset.icon = KINDS[lookOf(s)].icon;
      const leg = legShort(lastDone(trip.days[di]), s);
      b.append(mk('span', '', s.name), mk('small', '', KINDS[lookOf(s)].label + (leg ? ' · ' + leg.text : '')));
      b.addEventListener('click', () => {
        $('dlg-sact').close(); cur.pick = null;
        commit(trip, s.name + ' is next.', () => {
          const f = findStop(trip, s.id), at = trip.days[di].stops.findIndex((x) => x.id === next.id); if (!f || at < 0) return;
          const x = trip.days[f.d].stops[f.i]; x.time = ''; x.part = '';
          placeStop(trip, x, di, at);
        });
      });
      box.append(b);
    });
    showSact();
  }

  // The round button that marks a stop visited (tap again to undo), on both the trip page and the day view.
  function tickBtn(trip, s) {
    const done = s.status === 'done';
    const b = btn('tick', '', () => setStatus(trip, s, done ? 'todo' : 'done'), done ? 'Mark ' + s.name + ' as not visited' : 'Mark ' + s.name + ' as visited');
    b.setAttribute('aria-pressed', String(done));
    b.title = done ? 'Visited. Tap to undo.' : 'Mark as visited';
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    return b;
  }
  function setStatus(trip, s, status) {
    const label = status === 'done' ? s.name + ' visited.' : status === 'skipped' ? s.name + ' skipped.' : s.name + ' back on the list.';
    if (cur.page === 'day') cur.pick = null; // the stop you are at now (hereStop), or whatever is next
    commit(trip, label, () => { s.status = status; s.at = status === 'todo' ? null : Date.now(); s.off = -new Date().getTimezoneOffset(); },
      status === 'done' && s.kind !== 'travel' ? { trip: trip.id, stop: s.id } : null);
  }

  /* ---------- rating and remembering a place: a memory, photos (photos.js) and any emojis ----------
   * The memory and emojis are saved in one go when the sheet closes; photos are kept as they are added. */
  function facesEl(s) {
    const list = ratesOf(s); if (!list.length) return null;
    const p = mk('span', 'faces');
    list.forEach((r, i) => { if (i) p.append(mk('br')); if (r.name) p.append(mk('span', 'who', r.name + ': ')); p.append(r.text); });
    p.setAttribute('role', 'img'); p.setAttribute('aria-label', 'Rated: ' + list.map((r) => (r.name ? r.name + ' ' : '') + r.text).join('. '));
    return p;
  }
  // Every rating of a stop: yours, then the others' with their names (on a guest's phone, the family's has none).
  function ratesOf(s) {
    const others = postsAt(s.id, 'rate').filter((p) => !p.mine).map((p) => ({ name: p.name || 'A guest', text: p.text }));
    const theirs = s.theirs ? [{ name: '', text: s.theirs.join(' ') }] : [];
    return theirs.concat(s.rate ? [{ name: !others.length && !theirs.length ? '' : trips.some((t) => follows[t.id] && findStop(t, s.id)) ? 'You' : 'Us', text: s.rate.join(' ') }] : [], others);
  }
  let rating = null; // { trip, s, picked, memos: [{ el, gone }], photos, gone: ids of photos to delete on closing }
  // more: start with an empty box after the memories already there.
  function openRate(trip, s, more) {
    if (needName(trip)) { askName(() => openRate(trip, s, more)); return; }
    rating = { act: !!s.act, share: canPost(trip), guest: !!follows[trip.id], priv: new Map(), trip, s, picked: (s.rate || []).slice(), memos: [], photos: [], gone: new Set() };
    const only = s.kind === 'travel' || !!s.act; // a train ride gets a memory, not a rating
    $('rate-title').textContent = (only ? 'Remember ' : 'Rate ') + s.name;
    $('rate-faces').hidden = only;
    $('rate-memos').textContent = '';
    memosOf(s).forEach((t) => addMemo(t, { priv: true, before: true }));
    postsAt(s.id, 'memo').forEach((p) => (p.mine && rating.share ? addMemo(p.text, { post: p }) : othersMemo(p)));
    if (!rating.memos.some((m) => m.el) || more) addMemo('');
    loadPhotos(rating);
    $('rate-any').value = '';
    const used = new Map(); // the ones your trips use most come first
    trips.forEach((t) => t.days.forEach((d) => d.stops.forEach((x) => (x.rate || []).forEach((e) => used.set(e, (used.get(e) || 0) + 1)))));
    const mine = [...used.keys()].sort((a, b) => used.get(b) - used.get(a)).slice(0, 24);
    const box = $('rate-quick'); box.textContent = '';
    [...new Set([...mine, ...QUICK])].forEach((e) => box.append(faceBtn(e, 'Add ' + e, () => addFaces([e]))));
    drawPicked();
    $('dlg-rate').showModal();
  }
  function faceBtn(e, label, fn) {
    const b = btn('rate-btn', e, fn, label);
    b.dataset.icon = 'none'; // the emoji is the icon
    return b;
  }
  function addFaces(list) {
    if (rating.picked.length + list.length > RATE_MAX) showToast('That is the most one place can hold.');
    rating.picked = rating.picked.concat(list).slice(0, RATE_MAX);
    drawPicked();
  }
  function drawPicked() {
    const box = $('rate-picked'); box.textContent = '';
    rating.picked.forEach((e, i) => box.append(faceBtn(e, 'Remove ' + e, () => {
      rating.picked.splice(i, 1); drawPicked();
      const next = box.children[Math.min(i, rating.picked.length - 1)]; if (next) next.focus();
    })));
    moveHint();
    $('rate-hint').textContent = rating.picked.length ? 'Tap one here to remove it.' : 'Tap emojis below to add them.';
  }
  // Emojis from the phone's own keyboard go straight into the rating.
  function typedFaces() {
    const list = emojisIn($('rate-any').value);
    if (list.length && rating) { $('rate-any').value = ''; addFaces(list); }
  }
  function saveRate() {
    if (!rating) return;
    const r = rating, { picked, gone } = r, memo = typedMemos(), now = liveRating(); rating = null;
    const news = now ? sharePosts(r, false) : false;
    gone.forEach((id) => P.remove(id).catch(() => {}));
    if (!now) return;
    if (news) { syncSoon(300); render(); }
    const { trip, s } = now, rate = normRate(picked);
    const newRate = asText(rate) !== asText(s.rate || []), newMemo = memo !== (s.memo || '');
    if (!newRate && !newMemo) { if (news) showToast('Saved. The group will see it.'); return; }
    commit(trip, newRate && newMemo ? 'Saved.' : newMemo ? (memo ? 'Memories saved.' : 'Memories removed.') : rate.length ? 'Rating saved.' : 'Rating removed.', () => {
      if (rate.length) s.rate = rate; else delete s.rate;
      if (memo) s.memo = memo; else delete s.memo;
    });
    if (newRate && r.share) shareRate(trip, s);
  }
  // The trip and stop being rated, looked up again: a sync may have replaced them.
  function liveRating() {
    if (rating && rating.act) return { trip: rating.trip, s: rating.s };
    const trip = rating && tripById(rating.trip.id), f = trip && findStop(trip, rating.s.id);
    return f ? { trip, s: f.s } : null;
  }
  // Each memory has its own box. Removing one greys it out, to undo until the sheet closes; empty boxes are not kept.
  // With a group: a ticked "Keep this private" keeps it in stop.memo; otherwise it goes to everyone when the sheet closes.
  function addMemo(text, o) {
    const r = rating; if (!r || r.memos.length >= MEMOS_MAX && !text) return null;
    const m = Object.assign({ gone: false, priv: !r.share }, o), box = mk('div'), n = r.memos.length + 1;
    m.el = mk('textarea'); m.el.rows = 2; m.el.maxLength = 1000; m.el.value = text;
    m.el.placeholder = 'A funny moment, a great dish'; m.el.setAttribute('aria-label', 'Memory ' + n);
    const b = btn('btn-sm ghost', 'Remove', () => {
      m.gone = !m.gone; box.classList.toggle('gone', m.gone); m.el.readOnly = m.gone;
      b.textContent = m.gone ? 'Undo' : 'Remove'; b.setAttribute('aria-label', (m.gone ? 'Undo: keep memory ' : 'Remove memory ') + n);
    }, 'Remove memory ' + n);
    b.hidden = !text; // nothing to remove yet
    m.el.addEventListener('input', () => { b.hidden = !m.el.value.trim() && !m.gone; });
    box.append(m.el); if (r.share && !r.act) box.append(privateBox(m.priv, 'Keep this private', (v) => { m.priv = v; })); box.append(b); r.memos.push(m); $('rate-memos').append(box);
    $('rate-memo-add').hidden = r.memos.length >= MEMOS_MAX;
    return m.el;
  }
  // Goes to the empty box if there is one already.
  function anotherMemo() {
    const free = rating && rating.memos.find((m) => m.el && !m.gone && !m.el.value.trim()), el = free ? free.el : addMemo('');
    if (el) el.focus();
  }
  const typedMemos = () => joinMemos(rating.memos.filter((m) => m.el && m.priv && !m.gone).map((m) => m.el.value));
  function privateBox(on, text, fn) {
    const l = mk('label', 'keep-own'), c = mk('input'); c.type = 'checkbox'; c.checked = on;
    c.addEventListener('change', () => fn(c.checked)); l.append(c, mk('span', '', text)); return l;
  }
  // Someone else's memory: to read. The family can remove it.
  function othersMemo(p) {
    const m = { gone: false, post: p, el: null }, box = mk('div'), text = mk('p', 'said', p.text);
    if (byline(p)) text.append(mk('span', 'by', byline(p)));
    box.append(text);
    if (rating.share && !rating.guest) {
      const b = btn('btn-sm ghost', 'Remove', () => { m.gone = !m.gone; box.classList.toggle('gone', m.gone); b.textContent = m.gone ? 'Undo' : 'Remove'; b.setAttribute('aria-label', m.gone ? 'Undo: keep this memory' : 'Remove this memory'); }, 'Remove this memory');
      box.append(b);
    }
    rating.memos.push(m); $('rate-memos').append(box);
  }
  // Queues what changed in the sheet for the group. hold: the sheet is still open, so it is only a draft. True if anything will go.
  function sharePosts(r, hold) {
    if (!r.share) return false;
    const { trip, s } = r, before = asText(groupOf(trip.id).out);
    const add = (id, kind, text, at, anon, film) => queuePost(trip, Object.assign({ op: 'add', id, stop: s.id, kind, at }, film || {}, text ? { text } : {}, anon ? { anon: true } : {}, hold ? { hold: true } : {}));
    r.memos.forEach((m) => {
      const text = !m.el ? m.post.text : m.el.value.trim(), on = !m.gone && !!text && !(m.el && m.priv);
      if (m.post) { if (!on) { if (!hold) queuePost(trip, { op: 'del', id: m.post.id }); } else if (text !== m.post.text) add(m.post.id, 'memo', text, m.post.at, m.post.anon); else if (m.held) dropPost(trip, m.post.id); }
      // On a family phone nobody can tell which of you wrote an older one, so it goes without a name.
      else if (on) { m.id = m.id || postId('memo'); m.at = m.at || Date.now(); add(m.id, 'memo', text, m.at, m.before && !r.guest); } else if (m.id) dropPost(trip, m.id);
      m.held = hold;
    });
    if (hold) return false; // photos are drafts already (addPhotos)
    const old = groupOf(trip.id).old;
    r.photos.forEach((p) => {
      const post = postsAt(s.id, 'photo').find((x) => x.id === p.id), on = !r.gone.has(p.id) && (p.from || !r.priv.get(p.id));
      if (on && !p.from) { const o = groupOf(trip.id).out.find((x) => x.id === p.id); if (!post || (o && o.hold)) add(p.id, 'photo', '', p.at, false, filmOf(p)); } else if (!on && post) queuePost(trip, { op: 'del', id: p.id });
      if (old && (on || r.gone.has(p.id))) old.photos = old.photos.filter((x) => x !== p.id);
    });
    saveShared();
    return asText(groupOf(trip.id).out) !== before || groupOf(trip.id).out.length > 0;
  }
  // The app left mid-sentence: keep the words, in case the phone closes it.
  function keepMemo() {
    const now = liveRating(), memo = typedMemos();
    if (now) sharePosts(rating, true);
    if (!now || memo === (now.s.memo || '')) return;
    if (memo) now.s.memo = memo; else delete now.s.memo;
    save(now.trip);
  }

  /* ---------- added to the wrong stop: move photos, videos, memories and ratings to another one ----------
   * Your own rating and private memories are in the trip; the rest are posts, which the relay moves (posts.move). A guest
   * moves only what they added, the family anything. */
  const moveHint = () => { $('rate-move').hidden = !rating || !(rating.photos.length || rating.picked.length || rating.memos.some((m) => m.post || m.before)); };
  async function stuffAt(trip, s) {
    const guest = !!follows[trip.id], may = (p) => canPost(trip) && (p.mine || !guest), list = [];
    const posts = (k) => postsAt(s.id, k), pics = await photosAt(s).catch(() => []);
    if (s.rate) list.push({ rate: true, text: 'Rating: ' + s.rate.join(' ') });
    posts('rate').filter((p) => !p.mine && may(p)).forEach((p) => list.push({ post: p, faces: true, text: 'Rating by ' + (p.name || 'a guest') + ': ' + p.text }));
    memosOf(s).forEach((t) => list.push({ memo: t, text: t }));
    posts('memo').filter(may).forEach((p) => list.push({ post: p, text: p.text, by: byline(p) }));
    const photos = posts('photo');
    pics.forEach((rec) => { const post = photos.find((p) => p.id === rec.id); if (post ? may(post) : !rec.from) list.push({ rec, post, text: rec.film ? 'Video' : 'Photo', by: post ? byline(post) : '' }); });
    photos.filter((p) => may(p) && !pics.some((r) => r.id === p.id)).forEach((p) => list.push({ post: p, text: p.video ? 'Video' : 'Photo', by: byline(p) }));
    return list;
  }
  async function openStuff(trip, di, s) {
    const list = await stuffAt(trip, s);
    if (!list.length) { showToast('There is nothing here you can move.'); return; }
    const on = new Set(list), box = $('sact-opts');
    $('sact-title').textContent = 'Move from ' + s.name;
    box.textContent = '';
    box.append(mk('p', 'fine', 'Tick what belongs to another stop.'));
    const go = btn('primary wide', 'Choose the right stop', () => openStuffTo(trip, di, s, list.filter((x) => on.has(x)))); go.dataset.icon = 'arrow-right';
    const rows = mk('div', 'mv-list');
    list.forEach((x) => {
      const l = privateBox(true, '', (v) => { if (v) on.add(x); else on.delete(x); go.disabled = !on.size; }), words = l.lastElementChild;
      l.className = 'mv-row'; if (x.rec) words.before(photoImg(x.rec, s.name));
      words.textContent = x.text; if (x.by) words.append(mk('span', 'by', x.by));
      rows.append(l);
    });
    box.append(rows, go);
    showSact();
  }
  function openStuffTo(trip, di, s, items) {
    const faces = items.some((x) => x.rate || x.faces), own = faces || items.some((x) => !x.post), box = $('sact-opts');
    $('sact-title').textContent = 'Which stop is right?';
    box.textContent = '';
    const at = (i) => trip.days[i].stops.filter((x) => x.id !== s.id && !(faces && x.kind === 'travel')).concat(own ? [] : actsOf(trip.days[i]).filter((x) => x.id !== s.id));
    const row = (into, i) => (x) => optRow(into, KINDS[lookOf(x)].icon, x.name, [i === di ? '' : nearDay(trip, i), x.status === 'done' ? 'Visited' : x.status === 'skipped' ? 'Skipped' : 'Not visited'].filter(Boolean).join(' \u00b7 '), () => { $('dlg-sact').close(); moveStuff(trip, s, x, items); });
    at(di).forEach(row(box, di));
    const days = trip.days.map((d, i) => i).filter((i) => i !== di && at(i).length).sort((a, b) => Math.abs(a - di) - Math.abs(b - di));
    if (days.length) {
      const more = mk('div', 'mv-days'); more.hidden = at(di).length > 0;
      days.forEach((i) => at(i).forEach(row(more, i)));
      const b = btn('ghost wide', 'Show other days', () => { more.hidden = false; b.hidden = true; more.querySelector('button').focus(); }); b.dataset.icon = 'calendar-days'; b.hidden = !more.hidden;
      box.append(b, more);
    }
    showSact();
  }
  async function moveStuff(trip, from, to, items) {
    trip = tripById(trip.id) || trip;
    const put = async (back) => { // the photos on this phone, and everything the group has
      for (const x of items) {
        if (x.rec) { const rec = await P.get(x.rec.id).catch(() => null); if (rec) { rec.stop = back ? x.rec.stop : to.id; await P.put(rec).catch(() => {}); } }
        if (x.post) movePost(trip, x.post.id, back ? x.post.stop : to.id);
      }
    };
    const rates = () => { const t = tripById(trip.id); if (t && canPost(t)) [from.id, to.id].forEach((id) => { const f = findStop(t, id); if (f && items.some((x) => x.rate)) shareRate(t, f.s); }); };
    await put(false);
    commit(trip, 'Moved to ' + to.name + '.', () => {
      const a = findStop(trip, from.id), b = findStop(trip, to.id); if (!a || !b) return;
      if (items.some((x) => x.rate) && a.s.rate) { b.s.rate = normRate((b.s.rate || []).concat(a.s.rate)); delete a.s.rate; }
      const memos = items.filter((x) => x.memo).map((x) => x.memo);
      if (memos.length) {
        b.s.memo = joinMemos(memosOf(b.s).concat(memos));
        const left = memosOf(a.s).filter((t) => !memos.includes(t)); if (left.length) a.s.memo = joinMemos(left); else delete a.s.memo;
      }
    });
    undoSnap.also = async () => { await put(true); rates(); render(); syncSoon(500); };
    rates(); render(); syncSoon(1000);
  }

  const P = window.TPPhotos;
  function photoImg(p, name) {
    const im = mk('img'); im.alt = 'Photo of ' + name;
    const u = URL.createObjectURL(p.blob); im.onload = im.onerror = () => URL.revokeObjectURL(u); im.src = u;
    return im;
  }
  // One photo or video with what is said under it. film: show a Watch button (the picture is only a still).
  function picEl(trip, s, p, post, by, cls) {
    const f = mk('figure', cls || ''), film = p.film || (post && post.video); f.append(photoImg(p, s.name));
    if (film) { const b = btn('btn-sm', 'Watch', () => watch(trip, p.id, post), 'Watch the video of ' + s.name); b.dataset.icon = 'video'; f.append(b); }
    [by, waitWord(trip, p.id)].filter(Boolean).forEach((t) => f.append(mk('figcaption', '', t)));
    return f;
  }
  // Someone else's video is fetched the first time you watch it, as it can be big, and then kept on this phone.
  async function watch(trip, id, post) {
    const d = $('dlg-video'), v = $('vid-play'), note = $('vid-note'), keep = $('vid-save'), turn = watch.turn = {}, here = () => watch.turn === turn && d.open;
    let url = '';
    v.hidden = keep.hidden = true; note.textContent = 'Getting the video…';
    d.addEventListener('close', () => { watch.turn = null; v.pause(); v.removeAttribute('src'); v.load(); if (url) URL.revokeObjectURL(url); }, { once: true });
    d.showModal();
    try {
      const rec = await P.get(id); let film = rec && rec.video;
      if (!film) {
        if (!post || !post.video) throw new Error('That video is not on this phone.');
        if (!T.online()) throw new Error('Go online to get this video.');
        const parts = [];
        for (let n = 0; n < post.video.parts; n++) {
          if (!here()) return;
          note.textContent = 'Getting the video: ' + Math.round(100 * n / post.video.parts) + '% done.';
          const r = await postCall(trip, { op: 'posts.video', id, n });
          if (!r.ok) { let e = null; try { e = await r.json(); } catch (x) { /* not json */ } throw new Error((e && e.error) || 'Could not get the video. Try again.'); }
          parts.push(await r.blob());
        }
        film = new Blob(parts, { type: post.video.type });
        const now = await P.get(id); if (now) { now.video = film; P.put(now).catch(() => {}); } // no room: fetched again next time
      }
      if (!here()) return;
      // Some browsers turn down the name "quicktime" though they play what is in it.
      url = URL.createObjectURL(new Blob([film], { type: /quicktime/.test(film.type) ? 'video/mp4' : film.type }));
      note.textContent = ''; v.hidden = keep.hidden = false;
      v.onerror = () => { if (here() && v.getAttribute('src')) { v.hidden = true; note.textContent = 'This phone cannot show this video. Save it to watch it.'; } };
      const ext = /quicktime/.test(film.type) ? 'mov' : /webm/.test(film.type) ? 'webm' : /3gp/.test(film.type) ? '3gp' : 'mp4';
      keep.onclick = () => giveFile(new File([film], 'Trip video.' + ext, { type: film.type }));
      v.src = url; v.play().catch(() => {});
    } catch (e) { if (here()) note.textContent = e instanceof TypeError ? 'The connection dropped. Try again.' : e.message; }
  }
  async function loadPhotos(r) {
    $('rate-photos').textContent = '';
    phNote();
    try { const list = await photosAt(r.s); r.photos = list.concat(r.photos.filter((p) => !list.some((x) => x.id === p.id))); } catch (e) { if (rating === r) phNote('This phone cannot keep photos here.'); return; }
    if (rating === r) drawPhotos();
  }
  const phNote = (t) => { $('rate-ph-note').textContent = t || (rating && rating.share ? (rating.act ? 'Everyone on this trip sees them.' : 'Everyone on this trip sees them, unless you tick Private.') : 'Photos and videos stay on this phone.'); };
  function drawPhotos() {
    const r = rating, box = $('rate-photos'); box.textContent = '';
    r.photos.forEach((p, i) => {
      const post = postsAt(r.s.id, 'photo').find((x) => x.id === p.id);
      if (!r.priv.has(p.id)) r.priv.set(p.id, r.share && !post && !r.act);
      const off = r.gone.has(p.id), what = p.film ? 'video ' : 'photo ', f = picEl(r.trip, r.s, p, post, p.from && post ? byline(post) : '', off ? 'gone' : '');
      const b = btn('btn-sm ghost', off ? 'Undo' : 'Remove', () => {
        if (off) r.gone.delete(p.id); else r.gone.add(p.id);
        drawPhotos(); { const again = box.children[i].querySelector('.ph-del'); if (again) again.focus(); }
      }, off ? 'Undo: keep ' + what + (i + 1) : 'Remove ' + what + (i + 1));
      b.classList.add('ph-del');
      if (!p.from && r.share && !r.act) f.append(privateBox(r.priv.get(p.id), 'Private', (v) => r.priv.set(p.id, v)));
      if (!p.from || !r.guest || (post && post.mine)) f.append(b); // a guest removes only their own
      box.append(f);
    });
    moveHint();
  }
  async function addPhotos(files) {
    const r = rating; if (!r || !files.length) return;
    const room = P.MAX - r.photos.filter((p) => !p.from && !r.gone.has(p.id)).length, use = files.slice(0, Math.max(0, room));
    let bad = 0, full = false, films = 0;
    const said = []; // what went wrong, in words
    $('rate-ph-add').disabled = true;
    if (use.length) phNote('Adding ' + (use.some(P.isVideo) ? 'them. A video can take a moment…' : plural(use.length, 'photo') + '…'));
    for (const file of use) {
      let small = null, film = null; // both without where it was taken
      if (P.isVideo(file)) {
        if (file.size > P.MAX_VIDEO) { said.push('That video is too big (' + Math.round(file.size / 1048576) + ' MB). Trim it to under a minute.'); continue; }
        try { film = await P.noPlace(file); small = { blob: await P.still(film) }; } catch (e) { said.push('That video could not be read.'); continue; }
      } else small = await shrinkImage(file);
      if (!small) { bad++; continue; }
      try {
        const p = await P.add(r.s.id, small.blob, film); if (film) films++; r.photos.push(p); r.priv.set(p.id, false);
        if (r.share) queuePost(r.trip, Object.assign({ op: 'add', id: p.id, stop: r.s.id, kind: 'photo', at: p.at }, filmOf(p), rating === r ? { hold: true } : {}));
      } catch (e) { full = true; break; }
      if (rating === r) drawPhotos();
    }
    $('rate-ph-add').disabled = false;
    if (full) said.unshift('This phone has no free storage for that.');
    if (bad) said.push(plural(bad, 'photo') + ' could not be read. Try a JPEG.');
    if (files.length > use.length) said.push('One stop can hold ' + P.MAX + ' photos and videos.');
    if (rating !== r) { // the sheet was closed meanwhile: say it where you are now
      showToast(said.join(' ') || 'Saved with ' + r.s.name + '.'); if (!dialogOpen()) render(); syncSoon(500); return;
    }
    phNote(said.join(' ') || (films && r.share ? 'Saved. Tap Done to send the video.' : ''));
  }

  /* ---------- the suggestion card (the same shape Claude's suggestions will use) ---------- */
  let sg = null; // { trip, ops, rerun }
  function showSuggestions(trip, title, intro, result, rerun) {
    sg = { trip, ops: result ? result.ops : [], rerun };
    $('sg-title').textContent = title;
    $('sg-intro').textContent = intro;
    $('sg-from-wrap').hidden = !rerun;
    drawSuggestions(result);
    if (!$('dlg-suggest').open) $('dlg-suggest').showModal();
  }
  function drawSuggestions(result) {
    const ul = $('sg-list'); ul.textContent = '';
    const ops = result ? result.ops : [];
    sg.ops = ops;
    ops.forEach((op, i) => {
      const li = mk('li', 'sg-item');
      const lab = mk('label', '');
      const cb = mk('input'); cb.type = 'checkbox'; cb.checked = true; cb.dataset.i = String(i);
      const t = mk('span', ''); t.append(mk('strong', '', op.text), mk('small', '', op.why));
      lab.append(cb, t); li.append(lab); ul.append(li);
    });
    const warn = (result && result.warnings) || [];
    $('sg-warn').textContent = warn.join(' ');
    $('sg-warn').hidden = !warn.length;
    $('sg-none').hidden = !!ops.length;
    $('sg-apply').hidden = !ops.length;
    $('sg-apply').textContent = ops.length > 1 ? 'Apply the ticked changes' : 'Apply';
  }
  function applySuggestions() {
    if (!sg) return;
    const keep = [...$('sg-list').querySelectorAll('input[type=checkbox]')].filter((c) => c.checked).map((c) => sg.ops[+c.dataset.i]);
    $('dlg-suggest').close();
    if (!keep.length) return;
    const trip = sg.trip;
    commit(trip, keep.length === 1 ? 'Change applied.' : keep.length + ' changes applied.', () => applyOps(trip, keep));
  }
  function openRework(trip, di) {
    const isToday = dayDate(trip, di) === todayISO();
    const first = schedule(todo(trip.days[di]), null)[0], rest = restFrom(trip, di);
    $('sg-from').value = hhmm(isToday ? nowMin() : rest != null ? rest : first ? first.start : DAY_START);
    const run = () => reworkDay(trip, di, hm($('sg-from').value || hhmm(nowMin())));
    showSuggestions(trip, 'Rework the rest of the day', 'New times from the time below. Bookings stay put. Untick what to keep.', run(), run);
  }
  // The days with room for a stop, to choose from: the easiest few first, the rest behind "More days".
  const FIT_FIRST = 4;
  function openFit(trip, di, s) {
    const all = fitDays(trip, s), title = s.status === 'skipped' ? 'Fit ' + s.name + ' back in' : 'A better time for ' + s.name;
    $('sact-title').textContent = title;
    const box = $('sact-opts'); box.textContent = '';
    if (!all.length) {
      box.append(mk('p', '', 'No day has room for it.'), mk('p', 'fine', 'Make another stop shorter, or choose a day yourself.'), btn('primary wide', 'Edit details', () => { $('dlg-sact').close(); openStopForm(trip, di, s); }));
      showSact(); return;
    }
    const easy = all.slice().sort((a, b) => a.cost - b.cost), first = easy.slice(0, FIT_FIRST);
    const draw = (list) => list.forEach((r) => {
      const b = mk('button', 'opt big'), moved = r.ops.length - 1; b.type = 'button'; b.dataset.icon = dayDate(trip, r.d) === todayISO() ? 'sun' : 'calendar-days';
      b.append(mk('span', '', nearDay(trip, r.d) + ', about ' + clock(r.start)));
      if (r === easy[0] && all.length > 1) b.append(mk('strong', '', 'Best fit'));
      if (r.where) b.append(mk('small', '', r.where[0].toUpperCase() + r.where.slice(1)));
      b.append(mk('small', '', detourWords(r.detour) + (moved ? ' · Moves ' + plural(moved, 'other stop') : '')));
      b.addEventListener('click', () => { $('dlg-sact').close(); showSuggestions(trip, title, 'Tap Apply to make the change.', r, null); });
      box.insertBefore(b, more);
    });
    const more = mk('div', 'fit-more');
    box.append(mk('p', 'fine', 'Pick a day. Check it is open then.'), more);
    draw(all.filter((r) => first.includes(r)));
    if (all.length > first.length) more.append(btn('ghost wide', 'More days', () => { [...box.querySelectorAll('.opt')].forEach((x) => x.remove()); draw(all); more.textContent = ''; box.querySelector('.opt').focus(); }));
    showSact();
  }

  /* ---------- stop options on the day ---------- */
  // One stop: what it is, the few things you do most, and the rest behind "More choices".
  // The memories and photos at a stop (or an activity), each with who added it.
  function saidEl(box, trip, s) {
    const said = postsAt(s.id, 'memo'), group = canPost(trip);
    if (s.memo || said.length) {
      const ul = mk('ul', 'memos');
      memosOf(s).forEach((t) => { const li = mk('li', '', t); if (group) li.append(mk('span', 'by', 'Private')); ul.append(li); });
      said.forEach((p) => { const li = mk('li', '', p.text); if (byline(p)) li.append(mk('span', 'by', byline(p))); ul.append(li); });
      box.append(mk('strong', '', ul.children.length > 1 ? 'Memories' : 'Memory'), ul);
    }
    const pics = mk('div', 'ph-grid'); box.append(pics);
    photosAt(s).then((list) => list.forEach((p) => {
      const post = postsAt(s.id, 'photo').find((x) => x.id === p.id), by = post ? byline(post) : group ? 'Private' : '';
      pics.append(picEl(trip, s, p, post, by));
    })).catch(() => {});
  }
  // "Move photos and memories", shown when there is something here this phone may move.
  function stuffRow(box, trip, di, s) {
    const at = mk('div'); at.hidden = true; box.append(at);
    optRow(at, 'corner-up-right', 'Move photos and memories', 'If they belong to another stop', () => openStuff(trip, di, s));
    stuffAt(trip, s).then((l) => { at.hidden = !l.length; });
  }
  function openStopActs(trip, di, s) {
    const day = trip.days[di], prev = cameFrom(day, s);
    const r = schedule(todo(day), restFrom(trip, di), lastDone(day)).find((x) => x.s === s);
    $('sact-title').textContent = s.name;
    const box = $('sact-opts'); box.textContent = '';
    const done = (fn) => () => { $('dlg-sact').close(); fn(); };
    const head = mk('div', 'so-head'), words = mk('div', 'so-words'), w = whenOf(s, r);
    words.append(mk('p', 'dp-kind k-text-' + lookOf(s), kindWords(s).join(' · ')));
    const when = mk('p', 'dp-time'); when.append(mk('strong', '', w.text), ' ', mk('span', '', s.status === 'todo' ? (w.note ? w.note + ', ' : '') + 'for ' + durText(durOf(s)) : w.note));
    words.append(when); const kt = kindTap(trip, s, 'kind-btn'); kt.append(tileEl(s, 'large'), mk('span', '', 'Change')); head.append(kt, words); box.append(head);
    if (r && r.late) box.append(iconLine('late', 'alarm-clock', 'You may be about ' + r.late + ' min late.'));
    else if (s.fixed && s.status === 'todo') box.append(iconLine('booked-note', 'ticket', s.kind === 'travel' ? 'The time is set. Be on time.' : 'This is booked. Be on time.'));
    const ti = todayIndex(trip);
    if (cur.page !== 'day' || cur.day !== di) box.append(iconLine('stop-day', 'calendar-days', (nearDay(trip, di) === dayLabel(dayDate(trip, di)) ? '' : nearDay(trip, di) + ', ') + longDay(trip, di)));
    const pn = notesEl(s, true); if (pn) box.append(pn);
    if (s.notes) box.append(noteText(s.notes));
    const fc = facesEl(s); if (fc) box.append(fc);
    if (s.by) box.append(iconLine('stop-by', 'smile', 'Added by ' + s.by));
    saidEl(box, trip, s);
    box.append(dirLink(s, 'btn-sm so-go'));
    const grid = mk('div', 'so-grid');
    if (s.status !== 'done') grid.append(btn('btn-sm ghost', 'Visited', done(() => setStatus(trip, s, 'done')), 'Mark as visited'));
    else if (s.kind !== 'travel') grid.append(btn('btn-sm ghost', 'Rate it', done(() => openRate(trip, s))));
    if (s.status === 'done') grid.append(btn('btn-sm ghost', 'Add a memory', done(() => openRate(trip, s, true))));
    if (s.status === 'todo') grid.append(btn('btn-sm ghost', 'Skip it', done(() => setStatus(trip, s, 'skipped'))));
    else if (canBring(trip, di, s)) { const b = btn('btn-sm ghost', s.status === 'done' ? 'Not visited' : 'Bring back', done(() => setStatus(trip, s, 'todo')), 'Put back on the list'); b.dataset.icon = 'undo-2'; grid.append(b); }
    if (canRefit(s)) grid.append(btn('btn-sm ghost', 'Fit it back in', done(() => openFit(trip, di, s))));
    if (s.status === 'todo') { const b = btn('btn-sm ghost', 'Change time', done(() => openTime(trip, s))); b.dataset.icon = 'clock'; grid.append(b); }
    const link = linkEl(s); if (link) { link.className = 'btn-sm ghost place-link'; grid.append(link); }
    const lis = listenFor(trip, s); if (lis) grid.append(listenBtn(lis));
    box.append(grid);
    const opt = (into, icon, text, sub, fn) => { const b = mk('button', 'opt'); b.type = 'button'; b.dataset.icon = icon; b.append(mk('span', '', text)); if (sub) b.append(mk('small', '', sub)); b.addEventListener('click', done(fn)); into.append(b); };
    if (ti >= 0 && ti !== di && canRefit(s)) opt(box, 'check', 'We went today', 'Puts it on today as visited', () => {
      cur.pick = null;
      commit(trip, s.name + ' visited today.', () => {
        const x = findStop(trip, s.id); if (!x) return;
        const list = trip.days[ti].stops;
        unbook(x.s); Object.assign(x.s, { time: '', part: '', status: 'done', at: Date.now(), off: -new Date().getTimezoneOffset() });
        placeStop(trip, x.s, ti, list.map((z) => z.status === 'done').lastIndexOf(true) + 1);
      }, { trip: trip.id, stop: s.id });
    });
    if (ti >= 0 && ti !== di && (canRefit(s) || (s.status === 'todo' && !s.fixed))) opt(box, 'sun', 'Do it today', 'Makes it your next stop', () => {
      cur.pick = null;
      commit(trip, s.name + ' is next today.', () => {
        const x = findStop(trip, s.id), y = x && trip.days[x.d].stops[x.i]; if (!y) return;
        unbook(y); y.time = ''; y.part = ''; y.status = 'todo'; y.at = null;
        const list = trip.days[ti].stops, at = list.findIndex((z) => z.status === 'todo');
        placeStop(trip, y, ti, at < 0 ? list.length : at);
      });
    });
    opt(box, 'pencil', 'Edit details', 'Notes, place, length', () => openStopForm(trip, di, s));
    stuffRow(box, trip, di, s);
    if (s.kind !== 'travel') opt(box, 'bookmark', s.keep ? 'Saved for another trip' : 'Save for another trip', s.keep ? 'Tap to take it off your saved stops' : 'Find it later in the Trips tab', () => setKeep(trip, s, !s.keep));
    const extra = mk('div', 'so-extra'); extra.hidden = true;
    if (prev) opt(extra, legIcon(s), 'How to get there', 'Walk, bus, taxi, car or bike', () => openLeg(trip, prev, s));
    if (s.status === 'todo' && !s.fixed) opt(extra, 'clock', 'Find a better time for it', 'See which days have room', () => openFit(trip, di, s));
    if (day.stops.length > 1) opt(extra, 'list-ordered', 'Move it', 'Choose where it goes in the day', () => openMove(trip, di, s));
    if (!follows[trip.id] && s.kind !== 'travel') opt(extra, 'layers', 'Same place as another stop', 'Put two stops together', () => openFold(trip, di, s));
    opt(extra, 'calendar-plus', 'Add to calendar', calStopSub(trip, s), () => openStopCal(trip, s));
    if (s.status !== 'done' && (s.rate || allMemos(s).length)) opt(extra, 'smile', 'Rate it', s.rate ? 'Rated: ' + s.rate.join(' ') : 'Has a memory', () => openRate(trip, s));
    const m = btn('ghost wide', 'More choices', () => { extra.hidden = false; m.hidden = true; const f = extra.querySelector('button'); if (f) f.focus(); });
    box.append(m, extra);
    showSact();
  }

  /* ---------- saved stops: places to keep for another trip, visited or not ----------
   * A saved stop stays in its own trip with keep: true, so it syncs like the rest of the trip. Adding it to another
   * trip makes a fresh copy: the place and its notes, without the old time, booking, rating or memories. */
  const savedStops = (not) => trips.slice().sort((a, b) => b.start.localeCompare(a.start)).filter((t) => t !== not)
    .flatMap((t) => t.days.flatMap((d) => d.stops.filter((s) => s.keep).map((s) => ({ trip: t, s }))));
  const tripOver = (t) => dayDate(t, t.days.length - 1) < todayISO();
  function setKeep(trip, s, on) {
    commit(trip, s.name + (on ? ' is saved for another trip.' : ' is off your saved stops.'), () => { const f = findStop(trip, s.id); if (!f) return; if (on) f.s.keep = true; else delete f.s.keep; });
  }
  function optRow(box, icon, text, sub, fn) {
    const b = mk('button', 'opt'); b.type = 'button'; b.dataset.icon = icon;
    b.append(mk('span', '', text)); if (sub) b.append(mk('small', '', sub));
    b.addEventListener('click', fn); box.append(b);
  }
  // The list: from the Trips tab (tap one to choose a trip), or for one day of a trip (tap one to add it there).
  function openSaved(trip, di) {
    $('sact-title').textContent = 'Saved stops';
    const box = $('sact-opts'); box.textContent = '';
    box.append(mk('p', 'fine', trip ? 'Tap one to add it to ' + dayLabel(dayDate(trip, di)) + '.' : 'Tap one to add it to a trip.'));
    savedStops(trip).forEach((x) => optRow(box, KINDS[lookOf(x.s)].icon, x.s.name,
      [KINDS[lookOf(x.s)].label, 'From ' + x.trip.name].concat(x.s.status === 'done' ? 'Visited' : 'Not visited').join(' · '),
      () => { if (trip) { $('dlg-sact').close(); addSaved(trip, di, x.s); } else openSavedOne(x); }));
    showSact();
  }
  function openSavedOne(x) {
    $('sact-title').textContent = x.s.name;
    const box = $('sact-opts'); box.textContent = '';
    if (x.s.where) box.append(mk('p', '', x.s.where));
    if (x.s.notes) box.append(noteText(x.s.notes));
    const link = linkEl(x.s, 'btn-sm ghost place-link so-go'); if (link) box.append(link);
    const to = trips.filter((t) => t !== x.trip && !tripOver(t)).sort((a, b) => a.start.localeCompare(b.start));
    box.append(mk('p', 'fine', to.length ? 'Pick a trip to add it to.' : 'Make a new trip first. Then add it from here.'));
    to.forEach((t) => optRow(box, 'calendar-days', t.name, tripDates(t), () => openSavedDay(x, t)));
    if (!to.length) box.append(btn('primary wide', 'New trip', () => { $('dlg-sact').close(); openTripForm(null); }));
    const off = btn('ghost wide', 'Take off this list', () => { $('dlg-sact').close(); setKeep(x.trip, x.s, false); }); off.dataset.icon = 'x';
    box.append(off);
    showSact();
  }
  function openSavedDay(x, trip) {
    if (trip.days.length === 1) { $('dlg-sact').close(); addSaved(trip, 0, x.s); return; }
    $('sact-title').textContent = 'Which day?';
    const box = $('sact-opts'); box.textContent = '';
    trip.days.forEach((d, i) => {
      if (dayDate(trip, i) < todayISO()) return;
      const n = d.stops.filter((s) => s.status !== 'skipped').length;
      optRow(box, 'calendar-days', dayLabel(dayDate(trip, i)), [d.stay, n ? plural(n, 'stop') : 'Nothing planned yet'].filter(Boolean).join(' · '), () => { $('dlg-sact').close(); addSaved(trip, i, x.s); });
    });
    showSact();
  }
  function addSaved(trip, di, s) {
    const { name, kind, dur, lat, lon, where, notes, url, book } = s;
    const copy = normStop({ name, kind, dur, lat, lon, where, notes, url, book });
    commit(trip, name + ' added to ' + (dayDate(trip, di) === todayISO() ? 'today' : dayLabel(dayDate(trip, di))) + '.', () => placeStop(trip, copy, di, slotFor(trip, di, copy)));
  }

  // Change a stop's time from its sheet: a clock time, or roughly when.
  function openTime(trip, s) {
    $('sact-title').textContent = 'Change time';
    const box = $('sact-opts'); box.textContent = '';
    const lab = mk('label', 'field', s.name), inp = mk('input'); inp.type = 'time'; inp.value = s.time || ''; inp.dataset.mic = 'off'; lab.append(inp);
    box.append(lab, btn('primary wide', 'Save the time', () => { if (!inp.value) { inp.focus(); return; } $('dlg-sact').close(); setTime(trip, s, inp.value, '', s.name + ' now at ' + clock(hm(inp.value)) + '.'); }), mk('p', 'fine', 'Or choose roughly:'));
    const grid = mk('div', 'so-grid');
    PART_ICONS.forEach(({ v, icon }) => { const on = !s.time && (s.part || '') === v; const b = btn('btn-sm ghost', PARTS[v], () => { $('dlg-sact').close(); setTime(trip, s, '', v, partText(s, v)); }); b.dataset.icon = icon; b.setAttribute('aria-pressed', String(on)); grid.append(b); });
    box.append(grid);
    showSact();
  }
  // Every spot in the day, one tap each.
  function openMove(trip, di, s) {
    $('sact-title').textContent = 'Move ' + s.name;
    const box = $('sact-opts'); box.textContent = '';
    const now = trip.days[di].stops.findIndex((x) => x.id === s.id);
    spots(trip, di, s).forEach((text, at) => {
      const b = mk('button', 'opt'); b.type = 'button'; b.dataset.icon = at === now ? 'check' : at < now ? 'arrow-up' : 'arrow-down';
      b.append(mk('span', '', text));
      if (at === now) { b.append(mk('small', '', 'It is here now')); b.setAttribute('aria-current', 'true'); }
      b.addEventListener('click', () => {
        $('dlg-sact').close();
        if (at !== now) commit(trip, 'Stop moved.', () => { const f = findStop(trip, s.id); if (f) placeStop(trip, trip.days[f.d].stops[f.i], di, at); });
      });
      box.append(b);
    });
    $('dlg-sact').showModal();
    [$('dlg-sact'), $('dlg-sact').querySelector('.sheet')].forEach((el) => { el.scrollTop = 0; }); // the options were just scrolled
  }
  // The spots a stop can take in a day, in words; each one's index is the index into the day's other stops.
  const spots = (trip, di, s) => ['First in the day'].concat(trip.days[di].stops.filter((x) => !s || x.id !== s.id).map((x) => 'After ' + x.name));

  /* ---------- trip form ---------- */
  let tfTrip = null, tfDaysTouched = false;
  const tfStops = () => !!tfTrip && tfTrip.days.some((d) => d.stops.length);
  const tfKeep = () => document.querySelector('input[name=tf-move]:checked').value === 'keep';
  const isoOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  // How many days the new first day is before the old one (negative when it is later).
  const tfEarlier = (start) => (tfTrip && isoOk(start) ? Math.round((parseISO(tfTrip.start) - parseISO(start)) / 864e5) : 0);
  // Moving the first day keeps each stop on its date unless you choose otherwise. The number of days follows, so the
  // last day stays put, until you change the number yourself.
  function tfUpdate(e) {
    const start = $('tf-start').value;
    const moved = tfStops() && isoOk(start) && start !== tfTrip.start;
    $('tf-shift').hidden = !moved;
    if (e && e.target && e.target.id === 'tf-days') tfDaysTouched = true;
    if (moved && !tfDaysTouched && (!e || e.target.id !== 'tf-days')) {
      $('tf-days').value = Math.min(60, Math.max(1, tfTrip.days.length + (tfKeep() ? tfEarlier(start) : 0)));
    }
    if (!moved && tfTrip && !tfDaysTouched) $('tf-days').value = tfTrip.days.length;
    const n = parseInt($('tf-days').value, 10);
    $('tf-end').textContent = isoOk(start) && n >= 1 && n <= 60 ? 'Last day: ' + dayLabel(addDays(start, n - 1), { weekday: 'long', day: 'numeric', month: 'long' }) + '.' : '';
    $('tf-err').hidden = true; delete $('tf-err').dataset.ok;
  }
  function openTripForm(trip) {
    tfTrip = trip;
    $('trip-form-title').textContent = trip ? 'Edit trip' : 'New trip';
    $('tf-name').value = trip ? trip.name : '';
    $('tf-start').value = trip ? trip.start : todayISO();
    $('tf-days').value = trip ? trip.days.length : 3;
    $('tf-err').hidden = true; delete $('tf-err').dataset.ok;
    tfDaysTouched = false;
    document.querySelector('input[name=tf-move][value=keep]').checked = true;
    tfUpdate();
    $('dlg-trip').showModal();
    if (!trip) setTimeout(() => $('tf-name').focus(), 50);
  }
  function saveTripForm() {
    const name = $('tf-name').value.trim(), start = $('tf-start').value, n = parseInt($('tf-days').value, 10);
    const err = (m) => { $('tf-err').textContent = m; $('tf-err').hidden = false; };
    if (!name) return err('Give the trip a name.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return err('Choose the first day.');
    if (!(n >= 1 && n <= 60)) return err('A trip has 1 to 60 days.');
    if (!tfTrip) {
      const t = normTrip({ name, start, days: Array.from({ length: n }, () => ({ stops: [] })) });
      remember(null, 'Trip added.');
      trips.push(t); save(t);
      $('dlg-trip').close();
      location.hash = '#/trip/' + encodeURIComponent(t.id);
      return;
    }
    const t = tfTrip;
    // Old day i becomes new day i + off: with "keep", off is how many days earlier the trip now starts.
    const off = tfStops() && tfKeep() ? tfEarlier(start) : 0;
    const lost = t.days.reduce((a, d, i) => a + (i + off < 0 || i + off >= n ? d.stops.length : 0), 0);
    if (lost && !$('tf-err').dataset.ok) {
      $('tf-err').dataset.ok = '1';
      return err(lost + (lost === 1 ? ' stop falls' : ' stops fall') + ' outside the new dates and will be removed. Tap Save again to go ahead. You can undo it.');
    }
    delete $('tf-err').dataset.ok;
    $('dlg-trip').close();
    commit(t, 'Trip updated.', () => {
      const old = t.days;
      t.name = name; t.start = start;
      t.days = Array.from({ length: n }, (_, i) => old[i - off] || { id: uid('d'), stops: [] });
    });
  }
  function openTripMore(trip) {
    $('sact-title').textContent = trip.name;
    const box = $('sact-opts'); box.textContent = '';
    const opt = (text, sub, fn, cls) => { const b = mk('button', 'opt' + (cls ? ' ' + cls : '')); b.type = 'button'; b.append(mk('span', '', text)); if (sub) b.append(mk('small', '', sub)); b.addEventListener('click', () => { $('dlg-sact').close(); fn(); }); box.append(b); };
    if (canCheck()) {
      const waiting = checkWaiting(trip);
      opt(waiting ? 'Checking places\u2026' : 'Check places', waiting ? 'It takes a few minutes' : 'Claude checks they are open', async () => { if (await askCheck(trip, false)) { showToast('Claude is checking the places. It takes a few minutes.'); render(); } });
      box.lastChild.disabled = waiting;
    }
    opt('Calendar', trip.cal && trip.cal.on ? 'On for this trip' : 'Put this trip in your calendar', () => openCal(trip));
    const mv = progressOf(trip, atNow(trip)).move || movesOf(trip).find((m) => dayDate(trip, m.day) > todayISO());
    if (mv) opt(moveWords(mv), (mv.home ? '' : 'To ' + mv.name + ', ') + dayLabel(dayDate(trip, mv.day), { weekday: 'long', day: 'numeric', month: 'long' }), () => openPack(trip, mv));
    if (nightsOf(trip)) opt('Where you stay', legsOf(trip).filter((l) => l.name).map((l) => l.name).join(', ') || 'Choose the town for each night', () => openStays(trip));
    opt('Slides', 'Before the trip, or what we did', () => openSlides(trip));
    if (canInvite() && !follows[trip.id] && !trip.sample) opt('Invite someone', 'A link to see this trip', () => openShare(trip));
    opt('Save a copy', 'A file you can keep or open on another phone', () => exportTrip(trip));
    if (trip.days.some((d) => d.stops.some((x) => !hasLoc(x) && x.kind !== 'travel'))) opt('Find missing map pins', 'Searches for stops without a pin; only clear matches are kept', () => { showToast('Searching\u2026'); locateLater(trip, null, false); });
    opt('Clear all check-offs', 'Puts every stop back to still to do', () => commit(trip, 'Check-offs cleared.', () => trip.days.forEach((d) => d.stops.forEach((s) => { s.status = 'todo'; s.at = null; }))));
    const kept = trip.days.reduce((a, d) => a + d.stops.filter((s) => s.keep).length, 0);
    opt('Delete this trip', 'You can bring it back for 30 days' + (kept ? '. ' + plural(kept, 'saved stop') + (kept === 1 ? ' goes' : ' go') + ' with it' : '') + (trip.cal && trip.cal.on ? '. Its calendar empties out.' : ''), () => {
      remember(null, 'Trip deleted.');
      toBin(trip);
      calForget(trip, true);
      trips = trips.filter((t) => t.id !== trip.id); save();
      offerUndo('Trip deleted.');
      location.hash = '#/trips';
    }, 'danger');
    $('dlg-sact').showModal();
  }
  // Deleted trips wait here on this phone for 30 days, under "Recently deleted" on the Trips page.
  const BIN_DAYS = 30;
  function binList() {
    const keep = (store.get('tp.trips.bin', []) || []).filter((x) => x && x.trip && Date.now() - x.at < BIN_DAYS * 864e5);
    return keep.slice(-10);
  }
  function toBin(trip) {
    if (trip.sample) return;
    store.set('tp.trips.bin', binList().filter((x) => x.trip.id !== trip.id).concat([{ at: Date.now(), trip: clone(trip) }]));
  }
  function openBin() {
    const list = binList();
    $('sact-title').textContent = 'Recently deleted';
    const box = $('sact-opts'); box.textContent = '';
    if (!list.length) box.append(mk('p', 'fine', 'Nothing here.'));
    list.slice().reverse().forEach((x) => {
      const t = normTrip(x.trip), n = t.days.reduce((a, d) => a + d.stops.length, 0);
      const b = mk('button', 'opt'); b.type = 'button';
      b.append(mk('span', '', 'Bring back ' + t.name), mk('small', '', tripDates(t) + ' \u00b7 ' + n + (n === 1 ? ' stop' : ' stops') + ' \u00b7 deleted ' + ago(new Date(x.at).toISOString())));
      b.dataset.icon = 'undo-2';
      b.addEventListener('click', () => {
        $('dlg-sact').close();
        store.set('tp.trips.bin', binList().filter((y) => y.at !== x.at));
        if (tripById(t.id)) t.id = uid('t'); // already back on this phone (or from the other one): keep both
        t.updated = Date.now();
        remember(null, 'Trip brought back.');
        trips.push(t); save(t);
        offerUndo('Trip brought back.');
        location.hash = '#/trip/' + encodeURIComponent(t.id);
      });
      box.append(b);
    });
    $('dlg-sact').showModal();
  }
  function exportTrip(trip) {
    const blob = new Blob([JSON.stringify({ kind: 'pp-travels-trip', version: 1, trip }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = trip.name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() + '-trip.json';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  async function importTrip(file) {
    try {
      const data = JSON.parse(await file.text());
      const raw = data && data.trip ? data.trip : data;
      if (!raw || !Array.isArray(raw.days)) throw new Error('shape');
      const t = normTrip(raw);
      const old = trips.findIndex((x) => x.id === t.id);
      remember(null, 'Trip opened.');
      if (old >= 0) trips[old] = t; else trips.push(t);
      save(t);
      showToast((old >= 0 ? 'Replaced "' : 'Added "') + t.name + '".');
      location.hash = '#/trip/' + encodeURIComponent(t.id);
    } catch (e) { showToast('That file is not a trip from this app.'); }
  }

  /* ---------- stop form ---------- */
  let sf = null; // { trip, di, stop|null, lat, lon, spot: the place in the day, once chosen by hand }
  function openStopForm(trip, di, s) {
    if (!s && follows[trip.id] && needName(trip)) { askName(() => openStopForm(trip, di, s)); return; }
    sf = { trip, di, stop: s, lat: s ? s.lat : null, lon: s ? s.lon : null, addr: s ? s.where : '' }; // addr: the address already on the stop, never replaced without asking
    $('sf-title').textContent = s ? 'Edit stop' : 'Add a stop';
    $('sf-name').value = s ? s.name : '';
    const daySel = $('sf-day'); daySel.textContent = '';
    trip.days.forEach((d, i) => { const o = mk('option', '', dayLabel(dayDate(trip, i))); o.value = String(i); daySel.append(o); });
    daySel.value = String(di);
    $('sf-kind').value = s ? s.kind : 'sight';
    $('sf-time').value = s ? s.time : '';
    $('sf-part').value = s ? s.part : '';
    fillSpots();
    fillDurs(s ? durOf(s) : KINDS.sight.dur);
    $('sf-fixed').checked = !!(s && s.fixed);
    $('sf-q').value = s ? s.where : '';
    $('sf-results').textContent = '';
    $('sf-notes').value = s ? s.notes : '';
    $('sf-url').value = s ? s.url : '';
    $('sf-go').value = s && s.go ? s.go.mode : '';
    $('sf-go-min').value = s && s.go && s.go.min ? s.go.min : '';
    $('sf-err').hidden = true;
    $('sf-del').hidden = !s;
    $('sf-saved').hidden = !!s || !savedStops(trip).length;
    syncWhere();
    const auto = !s && dayDate(trip, di) === todayISO() && store.get('tp.nearstop', false) === true; // on the trip, and it has been used before
    drawNear(auto ? 'looking' : 'ask');
    $('dlg-stop').showModal();
    drawEditMap();
    if (auto) lookAround(); else if (!s && dayDate(trip, di) !== todayISO()) setTimeout(() => $('sf-name').focus(), 50);
  }
  // "Place in the day" follows the day and time until you choose a spot yourself.
  function fillSpots() {
    const { trip, stop } = sf, di = parseInt($('sf-day').value, 10), sel = $('sf-spot');
    const f = stop && findStop(trip, stop.id), was = f && f.d === di ? f.i : null;
    const time = $('sf-time').value, part = $('sf-part').value;
    const same = was != null && time === (stop.time || '') && part === (stop.part || ''); // nothing changed: leave it be
    sel.textContent = '';
    spots(trip, di, stop).forEach((text, i) => { const o = mk('option', '', text); o.value = String(i); sel.append(o); });
    sel.value = String(sf.spot != null ? sf.spot : same ? was : slotFor(trip, di, { id: stop ? stop.id : '', time, part }, was));
  }
  /* "Are you there now?": the named places around the phone, nearest first; a tap fills in the name, type and pin.
   * The spot goes to the map search (Photon, then OpenStreetMap's Overpass), so it is only looked up after a tap on
   * "Find places near me"; from then on it runs by itself when a stop is added to today. */
  const NEAR_KEYS = ['amenity', 'tourism', 'shop', 'historic', 'leisure', 'railway:station', 'aeroway:aerodrome'];
  const NEAR_DULL = /^(parking.*|bench|toilets|atm|bank|waste.*|recycling|bicycle_.*|charging_station|fuel|vending_machine|post_box|telephone|shelter|drinking_water|car_.*|motorcycle_parking|taxi|dentist|doctors|clinic|school|kindergarten|childcare|information|swimming_pool|pitch|fitness_station|picnic_table|vacant)$/;
  const nearKind = (key, v) => (/^(bar|pub|biergarten|nightclub|winery|brewery|distillery|wine|alcohol)$/.test(v) ? 'drinks'
    : /^(restaurant|cafe|fast_food|food_court|ice_cream|bakery|coffee)$/.test(v) ? 'meal' : key === 'railway' || key === 'aeroway' ? 'travel' : 'sight');
  const getJson = async (url, opt) => {
    const c = new AbortController(), t = setTimeout(() => c.abort(), 10000);
    try { const r = await fetch(url, Object.assign({ signal: c.signal }, opt)); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); } finally { clearTimeout(t); }
  };
  async function photonAround(at, m) {
    const d = await getJson('https://photon.komoot.io/reverse?lang=en&limit=40&lat=' + at.lat.toFixed(5) + '&lon=' + at.lon.toFixed(5) + '&radius=' + m / 1000 + NEAR_KEYS.map((k) => '&osm_tag=' + k).join(''));
    return (d.features || []).map((f) => {
      const p = f.properties || {}, street = p.street ? [p.street, p.housenumber].filter(Boolean).join(' ') : '';
      return { name: p.name, key: p.osm_key, v: p.osm_value || '', street, where: [p.name, street, p.city || p.town || p.village, p.country].filter(Boolean).join(', '), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] };
    });
  }
  async function overpassAround(at, m) {
    const q = '[out:json][timeout:9];(' + NEAR_KEYS.map((k) => { const [a, b] = k.split(':'); return 'nwr(around:' + m + ',' + at.lat.toFixed(5) + ',' + at.lon.toFixed(5) + ')[name][' + a + (b ? '=' + b : '') + '];'; }).join('') + ');out center 60;';
    const d = await getJson('https://overpass-api.de/api/interpreter', { method: 'POST', body: new URLSearchParams({ data: q }) });
    return (d.elements || []).map((e) => {
      const t = e.tags || {}, c = e.center || e, key = NEAR_KEYS.map((k) => k.split(':')[0]).find((k) => t[k]), street = t['addr:street'] ? [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ') : '';
      return { name: t['name:en'] || t.name, key, v: t[key] || '', street, where: [t.name, street, t['addr:city']].filter(Boolean).join(', '), lat: c.lat, lon: c.lon };
    });
  }
  async function placesAround(at) {
    const tidy = (list) => {
      const seen = new Set();
      return list.filter((p) => p.name && isFinite(p.lat) && isFinite(p.lon) && !NEAR_DULL.test(p.v)).map((p) => Object.assign(p, { d: metres(at, p) })).sort((a, b) => a.d - b.d)
        .filter((p) => { const k = plain(p.name); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 18);
    };
    const reach = Math.min(400, Math.max(200, Math.round(at.acc || 0)));
    let failed = 0, best = [];
    for (const [look, m] of [[photonAround, reach], [overpassAround, reach], [photonAround, 800]]) {
      try { const l = tidy(await look(at, m)); if (l.length > best.length) best = l; } catch (e) { failed++; }
      if (best.length >= 3) break;
    }
    if (failed === 3) throw new Error('No answer from the map search.');
    return best;
  }
  const whereAmI = () => new Promise((ok, no) => {
    if (!navigator.geolocation) { no({ code: 2 }); return; }
    navigator.geolocation.getCurrentPosition((p) => ok({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }), no, { enableHighAccuracy: true, timeout: 15000, maximumAge: 20000 });
  });
  async function lookAround() {
    const my = sf, still = () => sf === my && $('dlg-stop').open;
    drawNear('looking');
    let at;
    try { at = await whereAmI(); } catch (e) { if (still()) drawNear(e && e.code === 1 ? 'blocked' : 'lost'); return; }
    store.set('tp.nearstop', true);
    if (!still()) return;
    my.here = at;
    if (my.lat == null && maps.edit) maps.edit.setView([at.lat, at.lon], 17, { animate: false });
    my.around = []; my.aroundNote = '';
    if (!T.online()) my.aroundNote = 'No connection, so no list of places.';
    else { try { my.around = await placesAround(at); if (!my.around.length) my.aroundNote = 'No places found close by.'; } catch (e) { my.aroundNote = 'The map search did not answer.'; } }
    if (still()) drawNear('list');
  }
  // A place was picked. The address already on the stop, or a street address just typed, stays word for word; the map's own
  // wording is only used when there is none, or after a tap on "Use the map's address".
  const isAddress = (q) => /\d/.test(q) && (STREET.test(q) || /\b[a-z]\d[\dw] ?[a-z0-9]{4}\b/i.test(q));
  function pickAddress(q, theirs) {
    const out = $('sf-results'), mine = isAddress(q) ? q : sf.addr;
    out.textContent = '';
    $('sf-q').value = mine || theirs || q;
    if (!mine || !theirs || plain(mine) === plain(theirs)) return;
    const li = mk('li', ''), b = btn('ghost small', 'Use the map\u2019s address', () => { sf.addr = ''; $('sf-q').value = theirs; out.textContent = ''; });
    b.dataset.icon = 'map-pin';
    li.append(mk('p', 'fine', 'Pin set. Your address is kept.'), mk('p', 'fine', 'The map says: ' + theirs), b); out.append(li);
  }
  function pickNear(p) {
    if (p.name) {
      const n = $('sf-name'), was = n.value.trim();
      if (!was || was === sf.nearName) { n.value = p.name.slice(0, 80); sf.nearName = n.value; }
      if (!sf.stop && !sf.kindSet) { $('sf-kind').value = nearKind(p.key, p.v); fillDurs(KINDS[$('sf-kind').value].dur); }
      pickAddress('', p.where);
    } else {
      if ($('sf-q').value === sf.nearWhere) $('sf-q').value = '';
      $('sf-results').textContent = '';
    }
    sf.nearWhere = p.name && !sf.addr ? p.where : '';
    setLoc(p.lat, p.lon, true);
    drawNear('picked', p.name || 'where you are now');
  }
  function drawNear(state, words) {
    const box = $('sf-near'), had = box.contains(document.activeElement); box.textContent = '';
    const say = (t) => { const p = mk('p', 'fine', t); p.setAttribute('role', 'status'); box.append(p); };
    const again = (t) => { const b = btn('ghost wide', t, lookAround); b.dataset.icon = 'locate-fixed'; box.append(b); };
    box.append(mk('h3', 'sec', state === 'picked' ? 'Where you are' : 'Are you there now?'));
    if (state === 'ask') { again('Find places near me'); say('Shares where you are with the map search.'); }
    else if (state === 'looking') say('Looking for places near you\u2026');
    else if (state === 'blocked') { say('Location is off for this app. Allow it in your browser\u2019s settings.'); again('Try again'); }
    else if (state === 'lost') { say('Could not find where you are.'); again('Try again'); }
    else if (state === 'picked') { say('Pinned: ' + words + '.'); const b = btn('ghost wide', 'Choose another place', () => drawNear('list')); b.dataset.icon = 'map-pin'; box.append(b); }
    else {
      if (sf.aroundNote) say(sf.aroundNote);
      const ul = mk('ul', 'sf-results');
      const row = (icon, name, sub, go) => { const li = mk('li'), b = btn('opt', '', go); b.dataset.icon = icon; b.append(mk('span', '', name), mk('small', '', sub)); li.append(b); ul.append(li); };
      const all = sf.around || [];
      (sf.nearAll ? all : all.slice(0, 5)).forEach((p) => {
        const what = p.v.replace(/_/g, ' ');
        row(KINDS[nearKind(p.key, p.v)].icon, p.name, [what === 'yes' ? '' : what.charAt(0).toUpperCase() + what.slice(1), Math.max(10, Math.round(p.d / 10) * 10) + ' m away', p.street].filter(Boolean).join(' \u00b7 '), () => pickNear(p));
      });
      row('map-pin', 'Pin where I am now', 'Then type the name', () => pickNear(sf.here));
      box.append(ul);
      if (!sf.nearAll && all.length > 5) { const b = btn('ghost wide', 'Show more places', () => { sf.nearAll = true; drawNear('list'); }); b.dataset.icon = 'chevron-down'; box.append(b); }
    }
    if (had) { const f = box.querySelector('button'); if (f) f.focus({ preventScroll: true }); }
  }
  function fillDurs(v) {
    const sel = $('sf-dur'); sel.textContent = '';
    const list = DURS.includes(v) ? DURS : DURS.concat([v]).sort((a, b) => a - b);
    list.forEach((m) => { const o = mk('option', '', durText(m)); o.value = String(m); sel.append(o); });
    sel.value = String(v);
  }
  function syncWhere() {
    $('sf-where').textContent = sf.lat != null ? 'Pinned at ' + sf.lat.toFixed(5) + ', ' + sf.lon.toFixed(5) + '.' : 'No location yet. Search above, paste a Google Maps link, or tap the map.';
    $('sf-clear-loc').hidden = sf.lat == null;
  }
  let editPin = null;
  async function drawEditMap() {
    const box = $('sf-map');
    dropMap('edit'); editPin = null;
    try {
      const L = await T.loadLeaflet();
      if (!$('dlg-stop').open) return;
      box.classList.remove('offline'); box.textContent = '';
      const m = L.map(box, { zoomControl: true, attributionControl: true, zoomSnap: 0.25 });
      maps.edit = m;
      L.tileLayer(T.OSM_TILES, { maxZoom: 20, maxNativeZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(m);
      const others = sf.trip.days[sf.di].stops.filter((x) => hasLoc(x) && (!sf.stop || x.id !== sf.stop.id));
      others.forEach((x) => L.circleMarker([x.lat, x.lon], { radius: 6, color: '#51646e', weight: 2, fillOpacity: 0.4 }).addTo(m).bindTooltip(x.name));
      m.on('click', (ev) => { setLoc(ev.latlng.lat, ev.latlng.lng); });
      const centre = sf.lat != null ? [sf.lat, sf.lon] : sf.here ? [sf.here.lat, sf.here.lon] : others.length ? [others[0].lat, others[0].lon] : allLocs()[0] || null;
      setTimeout(() => {
        if (maps.edit !== m) return;
        m.invalidateSize();
        if (centre) m.setView(centre, sf.lat != null ? 16 : sf.here ? 17 : 14); else m.setView([30, 0], 2);
        placePin();
      }, 120);
    } catch (e) {
      box.classList.add('offline'); box.textContent = 'The map needs a connection. You can still paste coordinates or a Google Maps link above.';
    }
  }
  const allLocs = () => trips.flatMap((t) => t.days.flatMap((d) => d.stops.filter(hasLoc).map((s) => [s.lat, s.lon])));
  function placePin() {
    const m = maps.edit; if (!m || !window.L) return;
    if (editPin) { m.removeLayer(editPin); editPin = null; }
    if (sf.lat == null) return;
    editPin = window.L.marker([sf.lat, sf.lon], { icon: window.L.divIcon({ className: 'walk-pin next', html: '<span>•</span>', iconSize: [34, 34], iconAnchor: [17, 17] }) }).addTo(m);
  }
  function setLoc(lat, lon, pan) {
    sf.lat = Math.round(lat * 1e5) / 1e5; sf.lon = Math.round(lon * 1e5) / 1e5;
    syncWhere(); placePin();
    if (pan && maps.edit) maps.edit.setView([sf.lat, sf.lon], 16, { animate: false });
  }
  // Coordinates or a Google Maps link are read straight away; anything else is a place search (OpenStreetMap's Nominatim).
  function parseCoords(q) {
    const m = q.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/) || q.match(/@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/) || q.match(/[?&](?:q|query|destination|ll)=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/) || q.match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*$/);
    if (!m) return null;
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  }
  // Place search: Photon first (OpenStreetMap data, good at shop and restaurant names, forgiving about spelling),
  // then Nominatim. Both lean towards where this trip is. Neither lists every small place, so a Google Maps search
  // is offered too: its address, or a long Maps link with "@lat,lon" in it, can be pasted back here.
  function searchNear() {
    if (sf.lat != null) return { lat: sf.lat, lon: sf.lon };
    if (sf.here) return { lat: sf.here.lat, lon: sf.here.lon };
    const near = sf.trip.days.flatMap((d) => d.stops.filter(hasLoc));
    if (near.length) return { lat: near.reduce((a, x) => a + x.lat, 0) / near.length, lon: near.reduce((a, x) => a + x.lon, 0) / near.length };
    const m = maps.edit;
    if (m && m.getZoom() >= 9) { const c = m.getCenter(); return { lat: c.lat, lon: c.lng }; }
    return null;
  }
  /* The door, not the kerb. A bus stop or car park often carries the name of the place beside it ("Glenroyal Hotel"), and
   * we walk or take a taxi, so those are left out of a search unless its words ask for one. */
  const KERB = ['highway:bus_stop', 'highway:platform', 'public_transport:platform', 'public_transport:stop_position', 'public_transport:stop_area', 'railway:tram_stop', 'railway:platform', 'railway:stop',
    'amenity:taxi', 'amenity:parking', 'amenity:parking_entrance', 'amenity:charging_station', 'amenity:bicycle_parking', 'amenity:bicycle_rental'];
  const isKerb = (key, v) => KERB.includes(key + ':' + v);
  const RIDE = /\b(bus|tram|luas|dart|platform|car park|parking|taxi rank)\b/, STATION = /\b(coach|train|rail|railway|metro|subway|station|terminal)\b/;
  const A_PLACE = /\b(hotel|inn|pub|bar|restaurant|cafe|house|museum|theatre|theater|hostel)\b/;
  const wantsKerb = (t) => { const x = plain(t); return RIDE.test(x) || (STATION.test(x) && !A_PLACE.test(x)); };
  async function photon(q, near, all) {
    let url = 'https://photon.komoot.io/api/?limit=6&lang=en&q=' + encodeURIComponent(q);
    const doors = !all && !wantsKerb(q);
    if (doors) url += KERB.map((k) => '&osm_tag=' + encodeURIComponent('!' + k)).join('');
    if (near) url += '&lat=' + near.lat.toFixed(4) + '&lon=' + near.lon.toFixed(4);
    let r = await fetch(url);
    if (!r.ok && doors) r = await fetch(url.replace(/&osm_tag=[^&]*/g, '')); // the filter was refused: the list is sorted out below
    if (!r.ok) return [];
    return ((await r.json()).features || []).map((f) => {
      const p = f.properties || {};
      const street = (/^(IE|GB|US|CA|AU|NZ|FR)$/i.test(p.countrycode || '') ? [p.housenumber, p.street] : [p.street, p.housenumber]).filter(Boolean).join(' ');
      const road = p.osm_key === 'highway' && !isKerb(p.osm_key, p.osm_value);
      const area = [p.district || p.locality, p.city || p.town || p.village].filter((x, i, l) => x && !/\b(ED|Electoral Division|Ward \d+|Municipal District)\b/.test(x) && l.indexOf(x) === i);
      const kind = road ? 'street' : p.osm_value && !/^(yes|house|residential|unclassified)$/.test(p.osm_value) ? p.osm_value.replace(/_/g, ' ') : '';
      const where = [street, ...area, p.postcode, p.country].filter(Boolean).join(', ');
      return { name: p.name || street || where.split(',')[0], sub: [kind, where].filter(Boolean).join(' · '), full: [p.name, where].filter(Boolean).join(', '), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], num: p.housenumber || '', key: p.osm_key || '', road, kerb: isKerb(p.osm_key, p.osm_value) };
    }).filter((x) => x.name && isFinite(x.lat) && isFinite(x.lon) && !(doors && x.kerb))
      .sort((a, b) => (STREET.test(q) ? 0 : a.road - b.road)); // a place before a street of the same name
  }
  async function nominatim(q, near) {
    let url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=' + encodeURIComponent(q);
    if (near) url += '&viewbox=' + [near.lon - 0.4, near.lat + 0.3, near.lon + 0.4, near.lat - 0.3].map((v) => v.toFixed(4)).join(',');
    const r = await fetch(url, { headers: { 'Accept': 'application/json' } });
    const list = r.ok ? await r.json() : [];
    return list.map((p) => ({ name: p.name || p.display_name.split(',')[0], sub: p.display_name, full: p.display_name, lat: parseFloat(p.lat), lon: parseFloat(p.lon), kerb: isKerb(p.category, p.type) }))
      .filter((p) => !p.kerb || wantsKerb(q));
  }
  // The place a full Google Maps link names: "q=Name, address" or ".../maps/place/Name+Address/...".
  function mapsLabel(url) {
    try {
      const u = new URL(url);
      const q = u.searchParams.get('q') || u.searchParams.get('query') || '';
      if (q && !/^-?\d+\.\d+,\s*-?\d+\.\d+$/.test(q)) return q.trim();
      const m = u.pathname.match(/\/maps\/place\/([^/]+)/);
      return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')).trim() : '';
    } catch (e) { return ''; }
  }
  // Pins for stops that came without one (from Claude, or typed in): search each by name (and address) near the
  // trip's other stops, and keep a result only when it clearly is that place. Anything unclear stays as it was.
  const FILLER = /^(lunch|dinner|breakfast|brunch|drinks?|coffee|tea|cocktails?|nightcap|snack|visit|tour|tickets?|walk)( at| to| in| of| on)?\s+/;
  const words = (t) => plain(t).replace(FILLER, '').split(' ').filter((w) => w.length > 2).map((w) => (w.length > 4 ? w.replace(/s$/, '') : w));
  function sameName(stopName, found) {
    const a = words(stopName), b = new Set(words(found));
    if (!a.length || !b.size) return false;
    return a.filter((w) => b.has(w)).length / a.length >= 0.6;
  }
  // The street part of an address, when it has a house number: "20-21 Temple Bar, Dublin 2" -> "Temple Bar".
  function streetOf(where) {
    const part = String(where || '').split(',').map((x) => x.trim()).find((x) => /\d/.test(x) && /[a-z]{3}/i.test(x));
    if (!part) return '';
    const st = part.replace(/\b\d+[a-z]?([\-\/]\d+[a-z]?)?\b/gi, ' ').replace(/\s+/g, ' ').trim();
    return words(st).length ? st : '';
  }
  // The house numbers in that same part: "20-21 Temple Bar, Dublin 2" -> 20, 21.
  function numbersOf(where) {
    const part = String(where || '').split(',').find((x) => /\d/.test(x) && /[a-z]{3}/i.test(x));
    return (part || '').toLowerCase().match(/\b\d+[a-z]?\b/g) || [];
  }
  async function locateStops(trip, ids) {
    const pinned = trip.days.flatMap((d) => d.stops).filter(hasLoc);
    if (!pinned.length || !T.online()) return 0;
    const near = { lat: pinned.reduce((a, x) => a + x.lat, 0) / pinned.length, lon: pinned.reduce((a, x) => a + x.lon, 0) / pinned.length };
    const want = trip.days.flatMap((d) => d.stops).filter((s) => !hasLoc(s) && lookable(s) && (!ids || ids.has(s.id))).slice(0, 40);
    const pause = () => new Promise((r) => setTimeout(r, 350)); // gentle on the free search service
    let found = 0;
    for (const s of want) {
      // 1. The place by name (and its area), kept only when the name clearly matches.
      let list = [];
      try { list = await photon(words(s.name).join(' ') + (s.where ? ', ' + s.where : ''), near); } catch (e) { /* skip */ }
      // A street only counts when the address names it too: "The Avenue" on Main Street is a restaurant, not a road.
      let hit = list.find((p) => metres(near, p) < 25000 && sameName(s.name, p.name) && (!p.road || !s.where || sameName(p.name, s.where)));
      // 2. Its street address, as Claude gives it ("20-21 Temple Bar, Dublin 2"): kept when the street matches.
      const street = streetOf(s.where);
      if (!hit && street) {
        await pause();
        try { list = await photon(s.where, near); } catch (e) { list = []; }
        const nums = numbersOf(s.where), on = list.filter((p) => metres(near, p) < 25000 && sameName(street, p.full));
        hit = on.find((p) => numbersOf(p.num + ' street').some((n) => nums.includes(n))) || on[0]; // that very house, before the street
      }
      if (hit) { s.lat = hit.lat; s.lon = hit.lon; if (!s.where) s.where = hit.full.slice(0, 200); found++; }
      await pause();
    }
    return found;
  }
  async function locateLater(trip, ids, quiet) {
    const n = await locateStops(trip, ids);
    if (n) { save(trip); if (tripsVisible() && !dialogOpen()) render(); }
    if (n || !quiet) showToast(n ? 'Found map pins for ' + n + (n === 1 ? ' stop.' : ' stops.') : 'No clear matches for the stops without pins.');
  }
  /* Pins already saved on a bus stop or car park instead of the place it is named after: each pin is checked once, when
   * its trip is open, and moved only when the place itself is found close by. Undo puts it back. */
  const KERB_AT = 5, KERB_NAMED = 25; // metres: on top of one, or near one that carries the stop's name
  let checkingPins = false;
  async function doorFor(s) {
    const names = [s.name, s.where.split(',')[0]].filter((n) => words(n).length);
    const like = (p) => names.some((n) => sameName(n, p.name));
    const d = await getJson('https://photon.komoot.io/reverse?lang=en&limit=10&lat=' + s.lat.toFixed(5) + '&lon=' + s.lon.toFixed(5) + '&radius=0.05' + KERB.map((k) => '&osm_tag=' + k).join(''));
    const kerb = (d.features || []).map((f) => ({ name: (f.properties || {}).name || '', lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }))
      .find((p) => { const m = metres(s, p); return m <= KERB_AT || (m <= KERB_NAMED && like(p)); });
    if (!kerb) return null;
    // Search for the name the bus stop shares. Big estates have theirs at the gate, so one that shares it may be far from the door.
    const shared = names.filter((n) => sameName(n, kerb.name)), reach = shared.length ? 3000 : 500;
    for (const n of shared.length ? shared : names) {
      const extra = (p) => words(p.name).length;
      const hit = (await photon(words(n).join(' '), s)).filter((p) => !p.kerb && !p.road && metres(s, p) < reach && sameName(n, p.name))
        .sort((x, y) => extra(x) - extra(y) || (x.key === 'shop') - (y.key === 'shop') || metres(s, x) - metres(s, y))[0];
      if (hit) return metres(s, hit) > metres(s, kerb) ? hit : null; // already nearer the door: leave it
    }
    return null;
  }
  async function checkPins(trip) {
    if (checkingPins || !T.online() || dayDate(trip, trip.days.length - 1) < todayISO()) return;
    const seen = store.get('tp.pins.checked', {}) || {}, at = (s) => s.lat + ',' + s.lon, key = (id, pin) => id + '@' + pin; // by stop and pin, so an undone move is not made again
    const isRide = (s) => wantsKerb(s.name) || (s.kind === 'travel' && (RIDE.test(plain(s.name)) || STATION.test(plain(s.name))));
    const want = trip.days.flatMap((d) => d.stops).filter((s) => hasLoc(s) && s.status !== 'skipped' && !isRide(s) && !seen[key(s.id, at(s))]).slice(0, 60);
    if (!want.length) return;
    checkingPins = true;
    const moves = [], done = {};
    try {
      for (const s of want) {
        const was = at(s), hit = await doorFor(s);
        done[key(s.id, was)] = 1;
        if (hit) { moves.push({ id: s.id, was, lat: hit.lat, lon: hit.lon }); done[key(s.id, at(hit))] = 1; }
        await new Promise((r) => setTimeout(r, 350)); // gentle on the free search service
      }
    } catch (e) { /* no answer: the rest are checked next time */ }
    const now = tripById(trip.id); // a sync may have replaced it meanwhile
    const go = now ? moves.map((m) => ({ m, f: findStop(now, m.id) })).filter((x) => x.f && at(x.f.s) === x.m.was) : [];
    // Never in the way of a sheet that is open or an Undo still on offer: those pins wait for the next look.
    const wait = go.length && (dialogOpen() || !$('trip-undo').hidden);
    if (wait) go.forEach((x) => { delete done[key(x.m.id, x.m.was)]; });
    store.set('tp.pins.checked', Object.fromEntries(Object.entries(Object.assign(seen, done)).slice(-1000)));
    checkingPins = false;
    if (!go.length || wait) return;
    const label = go.length === 1 ? 'Pin moved to the door of ' + go[0].f.s.name + '.' : go.length + ' pins moved to the right door.';
    remember(now, label);
    go.forEach(({ m, f }) => { f.s.lat = m.lat; f.s.lon = m.lon; });
    save(now); offerUndo(label);
    if (tripsVisible()) render();
  }
  /* Spelling that doesn't have to be right. Places already known (every trip's pinned stops, every walking-tour
   * stop) are matched loosely, word by word, allowing a letter or two wrong per word; and when the map search
   * finds nothing, it tries again with each unrecognised word left out. Google Maps (the link under the results)
   * is the most forgiving of all. */
  function editDist(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 9;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  const sounds = (t) => plain(t).replace(/ph/g, 'f').replace(/ck|q/g, 'k').replace(/(.)\1+/g, '$1').replace(/[aeiouy]+/g, 'a');
  function wordClose(a, b) {
    if (a === b || (a.length >= 4 && b.startsWith(a))) return true;
    const allow = a.length <= 4 ? 1 : 2;
    return editDist(a, b) <= allow || (a.length >= 4 && sounds(a) === sounds(b));
  }
  function knownPlaces() {
    const seen = new Set(), out = [];
    const add = (name, lat, lon, sub, where) => { const k = plain(name) + '|' + lat.toFixed(4); if (seen.has(k)) return; seen.add(k); out.push({ name, lat, lon, sub, where: where || '' }); };
    trips.forEach((t) => t.days.forEach((d) => d.stops.forEach((x) => { if (hasLoc(x)) add(x.name, x.lat, x.lon, 'In ' + t.name, x.where); })));
    (T.episodes() || []).forEach((e) => { try { T.stopsOf(e).forEach((x) => add(x.name, x.lat, x.lon, 'Walking tour: ' + e.title)); } catch (err) { /* no stops */ } });
    return out;
  }
  function fuzzyKnown(q) {
    const qw = plain(q).split(' ').filter((w) => w.length > 2);
    if (!qw.length) return [];
    return knownPlaces().filter((p) => !wantsKerb(p.name) || wantsKerb(q)).map((p) => {
      const pw = plain(p.name).split(' ').filter((w) => w.length > 2);
      const hits = qw.filter((w) => pw.some((x) => wordClose(w, x))).length;
      return { p, score: hits / qw.length };
    }).filter((x) => x.score >= 0.6).sort((a, b) => b.score - a.score).slice(0, 4).map((x) => x.p);
  }
  async function findPlace() {
    const q = $('sf-q').value.trim(), out = $('sf-results');
    out.textContent = '';
    if (!q) return;
    const c = parseCoords(q);
    if (c) { setLoc(c.lat, c.lon, true); $('sf-q').value = ''; pickAddress('', mapsLabel(q)); out.append(mk('li', 'fine', 'Location set from what you pasted.')); return; }
    if (/maps\.app\.goo\.gl|goo\.gl\/maps/.test(q)) {
      const short = (q.match(/https?:\/\/\S+/) || [q])[0];
      if (!T.relayReady() || !store.get('tp.maps.ok', false) || !T.online()) { out.append(mk('li', 'fine', 'That short link hides the place. Open it, copy the address, and paste that here.')); return; }
      out.append(mk('li', 'fine', 'Opening the Google Maps link\u2026'));
      let url = '';
      try { const r = await T.relayPost({ op: 'maps.resolve', url: short }); if (r.ok) url = r.data.url; } catch (e) { /* below */ }
      out.textContent = '';
      if (!url) { out.append(mk('li', 'fine', 'Could not open that link. Open it in Google Maps and copy the address instead.')); return; }
      const label = mapsLabel(url);
      if (label && !$('sf-name').value.trim()) $('sf-name').value = label.split(',')[0].slice(0, 80);
      const at = parseCoords(url);
      if (at) { setLoc(at.lat, at.lon, true); pickAddress('', label); out.append(mk('li', 'fine', 'Location set from the Google Maps link.')); return; }
      if (!label) { out.append(mk('li', 'fine', 'That link did not say where the place is. Copy its address instead.')); return; }
      $('sf-q').value = label; // name and address: search for them
      return findPlace();
    }
    const online = T.online();
    if (!online && !fuzzyKnown(q).length) { out.append(mk('li', 'fine', 'Searching needs a connection. Tap the map instead.')); return; }
    out.append(mk('li', 'fine', 'Searching…'));
    const near = searchNear();
    let list = [];
    if (online) {
      try { list = await photon(q, near); } catch (e) { /* try the other */ }
      if (!list.length) { try { list = await nominatim(q, near); } catch (e) { /* none */ } }
      if (!list.length) { try { list = await photon(q, near, true); } catch (e) { /* none */ } } // only a bus stop has that name: offer it, labelled
    }
    // Nothing: perhaps one word is misspelled. Try leaving each word out in turn (longest words kept longest).
    const qw = q.split(/\s+/).filter(Boolean);
    if (online && !list.length && qw.length > 1 && qw.length <= 5) {
      for (let i = 0; i < qw.length && !list.length; i++) {
        try { list = await photon(qw.filter((_, j) => j !== i).join(' '), near); } catch (e) { /* next */ }
      }
    }
    const known = fuzzyKnown(q).filter((k) => !list.some((p) => metres(p, k) < 60));
    list = known.concat(list);
    out.textContent = '';
    if (known.length) out.append(mk('li', 'fine', 'Places you already have, and search results:'));
    list.forEach((p) => {
      const li = mk('li', '');
      const b = btn('opt', '', () => {
        setLoc(p.lat, p.lon, true);
        if (!$('sf-name').value.trim()) $('sf-name').value = p.name.slice(0, 80);
        pickAddress(q, p.full || p.where || '');
      });
      b.dataset.icon = 'map-pin';
      b.append(mk('span', '', p.name), mk('small', '', p.sub));
      li.append(b); out.append(li);
    });
    const g = mk('a', 'linkish', list.length ? 'Not listed? Look it up on Google Maps' : 'Nothing found here. Look it up on Google Maps');
    g.href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q) + (near ? '&center=' + near.lat.toFixed(4) + ',' + near.lon.toFixed(4) : '');
    g.target = '_blank'; g.rel = 'noopener';
    const li = mk('li', 'fine sf-gmaps'); li.append(g, mk('span', '', ' then paste its street address here and tap Find, or tap the spot on the map.'));
    out.append(li);
  }
  function saveStopForm() {
    const name = $('sf-name').value.trim();
    if (!name) { $('sf-err').textContent = 'Give the stop a name.'; $('sf-err').hidden = false; $('sf-name').focus(); return; }
    const { trip, stop } = sf;
    const di = parseInt($('sf-day').value, 10), at = parseInt($('sf-spot').value, 10);
    const fields = {
      name, kind: $('sf-kind').value, time: $('sf-time').value || '', part: $('sf-time').value ? '' : $('sf-part').value,
      dur: parseInt($('sf-dur').value, 10), fixed: $('sf-fixed').checked, lat: sf.lat, lon: sf.lon,
      where: $('sf-q').value.trim(), notes: $('sf-notes').value.trim(),
      url: $('sf-url').value.trim(),
      go: Object.assign({}, stop && stop.go, { mode: $('sf-go').value, min: parseInt($('sf-go-min').value, 10) || 0 }),
    };
    if ($('sf-url').value.trim() && !goodUrl($('sf-url').value)) { $('sf-err').textContent = 'The link should start with https://'; $('sf-err').hidden = false; return; }
    $('dlg-stop').close();
    commit(trip, stop ? 'Stop saved.' : 'Stop added.', () => {
      if (!stop) { placeStop(trip, normStop(fields), di, at); return; }
      Object.assign(stop, normStop(Object.assign({}, stop, fields)));
      placeStop(trip, stop, di, at);
    });
  }
  function deleteStop() {
    const { trip, stop } = sf; if (!stop) return;
    $('dlg-stop').close();
    commit(trip, stop.name + ' deleted.', () => { const f = findStop(trip, stop.id); if (f) trip.days[f.d].stops.splice(f.i, 1); });
  }

  /* ---------- calendar: the trip's stops as calendar events ----------
   * Two ways in. Subscribing: the app writes the trip as an .ics file to the private trips repository (through the
   * relay), and the relay serves it at a long random address that the phone's calendar re-reads by itself, so
   * moved, changed and skipped stops follow in the calendar. Either phone sends it after syncing; the relay skips
   * a copy that has not changed. Or a one-off: an .ics file (Apple Calendar, Outlook) or a Google Calendar link,
   * for one stop or the whole trip, as the plan is at that moment.
   * Each event's UID is made from the stop's id, so a stop stays the same event however often it moves. */
  const phoneTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; } };
  const tzOf = (trip) => trip.tz || phoneTz();
  const calOf = (trip) => trip.cal || normCal({});
  const canCal = () => T.relayReady() && store.get('tp.cal.ok', false) === true && sync.can === true;
  const canGoogle = () => canCal() && store.get('tp.gcal.ok', false) === true; // the relay can write to Google Calendar
  // gsent/gat: what was last written to Google; drop: Google calendars to remove (Stop the calendar, a new link).
  let calRec = Object.assign({ sent: {}, at: {}, clear: [], files: {}, spare: [], gsent: {}, gat: {}, drop: [] }, store.get('tp.cal', {}) || {});
  const saveCal = () => store.set('tp.cal', calRec);
  // Minutes the zone is ahead of UTC at a moment.
  function tzOffset(ms, tz) {
    const p = {};
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
    return (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms) / 60000;
  }
  // The moment a clock time (minutes after midnight, may run past 24 h) on a date happens in a zone.
  function wallMs(date, min, tz) {
    const [y, m, d] = date.split('-').map(Number);
    const guess = Date.UTC(y, m - 1, d, 0, Math.round(min));
    return guess - tzOffset(guess - tzOffset(guess, tz) * 60000, tz) * 60000;
  }
  const utcStamp = (ms) => new Date(ms).toISOString().replace(/\.\d{3}/, '').replace(/[-:]/g, '');
  const icsEsc = (t) => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  // Lines longer than 75 bytes go on as continuation lines that start with a space.
  function icsFold(line) {
    const out = []; let cur = '', bytes = 0;
    for (const ch of line) {
      const c = ch.codePointAt(0), b = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
      if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
      cur += ch; bytes += b;
    }
    out.push(cur);
    return out.join('\r\n ');
  }
  // Which stops go in, each with its planned start and end. Skipped stops stay out; a stop can be put in or left out by hand.
  function inCal(s, only) {
    if (s.status === 'skipped') return false;
    if (s.cal) return s.cal === 'in';
    return only === 'all' || (only === 'fixed' ? s.fixed : !!(s.time || s.fixed));
  }
  function calEvents(trip, pick) {
    const only = calOf(trip).only, out = [];
    trip.days.forEach((day, di) => {
      const date = dayDate(trip, di);
      schedule(day.stops, null).forEach((row, k) => {
        if (pick ? pick(row.s) : inCal(row.s, only)) out.push({ s: row.s, date, start: row.start, end: row.end, prev: k ? day.stops[k - 1] : null });
      });
    });
    return out;
  }
  const evLocation = (s) => s.where || (hasLoc(s) ? s.name : '');
  function evDetails(trip, e, notes) {
    const s = e.s, out = [];
    if (!s.time) out.push(s.part ? PARTS[s.part] + '; the time is the plan\u2019s estimate.' : 'The time is the plan\u2019s estimate.');
    if (s.fixed) out.push('Fixed booking.');
    placeNotes(s).forEach((n) => out.push(n.text + '.'));
    if (e.prev && s.go && (s.go.how || s.go.mode)) out.push('Getting there: ' + (s.go.how || MODES[s.go.mode].text) + (s.go.min ? ' (' + durText(s.go.min) + ')' : '') + '.');
    if (notes && s.notes) out.push('', s.notes);
    if (s.url) out.push('', (toBook(s) ? 'Book: ' : 'Website: ') + s.url);
    out.push('Directions: ' + (e.prev ? legUrl(e.prev, s) : dirUrl(s)));
    out.push('', 'From the trip \u201c' + trip.name + '\u201d in The P&P Travels.');
    return out.join('\n').replace(/^\n+/, '');
  }
  // feed: true for the subscribed calendar. Its stamps come from the trip, so both phones write the same file.
  function tripIcs(trip, evs, feed) {
    const c = calOf(trip), tz = tzOf(trip), stamp = utcStamp(trip.updated || Date.now());
    const seq = Math.max(0, Math.floor(((trip.updated || Date.now()) - Date.UTC(2026, 0, 1)) / 60000));
    const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//The P&P Travels//Trips//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'X-WR-CALNAME:' + icsEsc(trip.name), 'X-WR-TIMEZONE:' + tz];
    if (feed) L.push('REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H');
    evs.forEach((e) => {
      const s = e.s;
      L.push('BEGIN:VEVENT', 'UID:' + String(s.id).replace(/[^\w.-]/g, '-') + '.' + trip.id + '@pp-travels', 'DTSTAMP:' + stamp, 'LAST-MODIFIED:' + stamp, 'SEQUENCE:' + seq,
        'DTSTART:' + utcStamp(wallMs(e.date, e.start, tz)), 'DTEND:' + utcStamp(wallMs(e.date, e.end, tz)), 'SUMMARY:' + icsEsc(s.name));
      if (evLocation(s)) L.push('LOCATION:' + icsEsc(evLocation(s)));
      if (hasLoc(s)) L.push('GEO:' + s.lat + ';' + s.lon);
      if (s.url) L.push('URL:' + s.url);
      L.push('DESCRIPTION:' + icsEsc(evDetails(trip, e, c.notes)));
      if (s.fixed) L.push('STATUS:CONFIRMED');
      if (c.alarm) L.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEsc(s.name), 'TRIGGER:-PT' + c.alarm + 'M', 'END:VALARM');
      L.push('END:VEVENT');
    });
    L.push('END:VCALENDAR');
    return L.map(icsFold).join('\r\n') + '\r\n';
  }
  // What a calendar would show, without the stamps that change with every edit (ticking a stop off, say).
  function icsSig(ics) {
    const t = ics.replace(/^(DTSTAMP|LAST-MODIFIED|SEQUENCE):.*\r\n/gm, '');
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return h.toString(36) + '.' + t.length;
  }
  const emptyIcs = (name) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//The P&P Travels//Trips//EN', 'METHOD:PUBLISH', 'X-WR-CALNAME:' + icsEsc(name || 'Trip (no longer shared)'), 'REFRESH-INTERVAL;VALUE=DURATION:PT12H', 'END:VCALENDAR'].join('\r\n') + '\r\n';
  const calKey = () => Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => (b % 36).toString(36)).join('') + Date.now().toString(36);
  const feedUrl = (trip) => T.relayUrl() + '/cal/' + trip.cal.key + '.ics';
  const webcal = (u) => u.replace(/^https?:/, 'webcal:');

  // Sends each subscribed trip's calendar when what it shows has changed, and empties feeds no longer in use.
  let calBusy = false, calAgain = false;
  async function calPush() {
    if (calBusy) { calAgain = true; return; }
    if (!canCal() || !T.online()) return;
    calBusy = true;
    try {
      const live = new Map(trips.filter((t) => t.cal && t.cal.on && t.cal.key).map((t) => [t.cal.key, t]));
      const google = canGoogle();
      for (const key of calRec.drop.slice()) {
        if (!live.has(key) && google) await call({ op: 'gcal.drop', key });
        calRec.drop = calRec.drop.filter((k) => k !== key); delete calRec.gsent[key]; delete calRec.gat[key]; saveCal();
      }
      // Links no trip uses now (a deleted trip, or a link the other phone replaced): their calendars are emptied.
      const gone = new Set(calRec.clear.concat(Object.keys(calRec.sent), Object.keys(calRec.gsent)).filter((k) => !live.has(k)));
      for (const key of gone) {
        await call({ op: 'cal.put', key, ics: emptyIcs() });
        if (google) await call({ op: 'gcal.sync', key, events: [] });
        calRec.clear = calRec.clear.filter((k) => k !== key);
        delete calRec.sent[key]; delete calRec.at[key]; delete calRec.gsent[key]; delete calRec.gat[key]; saveCal();
      }
      calRec.clear = calRec.clear.filter((k) => !live.has(k));
      for (const [key, t] of live) {
        const ics = tripIcs(t, calEvents(t), true), sig = icsSig(ics);
        if (calRec.sent[key] !== sig) {
          await call({ op: 'cal.put', key, ics });
          calRec.sent[key] = sig; calRec.at[key] = Date.now(); saveCal();
        }
        if (t.cal.google && google && calRec.gsent[key] !== sig + '|' + t.name) {
          const d = await call({ op: 'gcal.sync', key, name: t.name, tz: tzOf(t), events: googleEvents(t) });
          if (d && d.gone) { // removed in Google by hand: stop writing to it
            t.cal = Object.assign({}, t.cal, { google: false }); save(t);
            delete calRec.gsent[key]; delete calRec.gat[key];
          } else { calRec.gsent[key] = sig + '|' + t.name; calRec.gat[key] = Date.now(); }
          saveCal();
        }
      }
      calRec.err = ''; saveCal();
    } catch (e) { calRec.err = e.message || 'Something went wrong.'; saveCal(); }
    finally { calBusy = false; }
    if ($('dlg-cal').open && calTrip) drawCal();
    if (calAgain) { calAgain = false; calPush(); }
  }
  // A deleted trip, a subscription turned off, or a new link: the old feed is emptied so calendars drop its events.
  // spare: a deleted trip's link is kept for 60 days, so a new trip can take it over and calendars keep working.
  function calForget(trip, spare) {
    if (!trip.cal || !trip.cal.key) return;
    if (!calRec.clear.includes(trip.cal.key)) calRec.clear.push(trip.cal.key);
    if (!spare && trip.cal.google && !calRec.drop.includes(trip.cal.key)) calRec.drop.push(trip.cal.key);
    if (spare && trip.cal.on) calRec.spare = [{ key: trip.cal.key, name: trip.name, at: Date.now() }].concat(calRec.spare.filter((x) => x.key !== trip.cal.key)).slice(0, 5);
    saveCal();
  }
  // Links of deleted trips that no trip uses now, newest first.
  function calSpares() {
    const used = new Set(trips.map((t) => t.cal && t.cal.key).filter(Boolean));
    return calRec.spare.filter((x) => Date.now() - x.at < 60 * 86400000 && !used.has(x.key));
  }
  // The trip's stops for Google Calendar. An event's id is made from its stop, so a stop stays one event however it moves.
  const googleId = (t) => Array.from(new TextEncoder().encode(t), (b) => b.toString(16).padStart(2, '0')).join('');
  function googleEvents(trip) {
    const c = calOf(trip), tz = tzOf(trip);
    return calEvents(trip).map((e) => ({
      id: googleId(String(e.s.id) + '.' + trip.id),
      summary: e.s.name,
      location: evLocation(e.s),
      description: evDetails(trip, e, c.notes),
      start: new Date(wallMs(e.date, e.start, tz)).toISOString(),
      end: new Date(wallMs(e.date, e.end, tz)).toISOString(),
      alarm: c.alarm,
    }));
  }
  function saveIcs(name, ics) {
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    // iPhones open a calendar file straight in Calendar ("Add all") when it is not marked as a download.
    if (!/iPhone|iPad|iPod/.test(navigator.userAgent)) a.download = name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() + '.ics';
    else a.target = '_blank';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  function googleUrl(trip, e) {
    const tz = tzOf(trip);
    return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(e.s.name) +
      '&dates=' + utcStamp(wallMs(e.date, e.start, tz)) + '/' + utcStamp(wallMs(e.date, e.end, tz)) +
      '&details=' + encodeURIComponent(evDetails(trip, e, calOf(trip).notes)) + '&location=' + encodeURIComponent(evLocation(e.s)) + '&ctz=' + encodeURIComponent(tz);
  }
  const stopEvent = (trip, s) => (s.status === 'skipped' ? null : calEvents(trip, (x) => x === s)[0] || null);
  // The time an event shows, in the trip's zone, as words.
  function whenText(trip, e) {
    return dayLabel(e.date) + ', ' + clock(e.start) + (trip.tz && trip.tz !== phoneTz() ? ' (' + trip.tz.replace(/^.*\//, '').replace(/_/g, ' ') + ' time)' : '');
  }
  function calStopSub(trip, s) {
    if (trip.cal && trip.cal.on) return inCal(s, trip.cal.only) ? 'In the trip calendar' : 'Not in the trip calendar';
    return 'Apple, Google or Outlook calendar';
  }
  function openStopCal(trip, s) {
    const e = stopEvent(trip, s);
    $('sact-title').textContent = s.name;
    const box = $('sact-opts'); box.textContent = '';
    const opt = (text, sub, fn) => { const b = mk('button', 'opt'); b.type = 'button'; b.append(mk('span', '', text)); if (sub) b.append(mk('small', '', sub)); b.addEventListener('click', () => { $('dlg-sact').close(); fn(); }); box.append(b); };
    if (!e) { box.append(mk('p', 'fine', 'A skipped stop has no time in the plan. Put it back on the list first.')); $('dlg-sact').showModal(); return; }
    box.append(mk('p', 'fine', whenText(trip, e) + ' to ' + clock(e.end) + (s.time ? '.' : ', the plan\u2019s estimate.')));
    if (trip.cal && trip.cal.on) {
      const isIn = inCal(s, trip.cal.only);
      opt(isIn ? 'Leave it out of the trip calendar' : 'Put it in the trip calendar', 'Your subscribed calendar follows within the hour', () => commit(trip, isIn ? s.name + ' left out of the calendar.' : s.name + ' put in the calendar.', () => {
        // Back to following the trip's rule when that already gives what was asked; otherwise a mark on the stop.
        if (inCal(Object.assign({}, s, { cal: '' }), trip.cal.only) === !isIn) delete s.cal; else s.cal = isIn ? 'out' : 'in';
      }));
    }
    opt('Apple Calendar or Outlook', 'Adds this stop as it is planned now', () => saveIcs(s.name, tripIcs(trip, [e], false)));
    const g = mk('a', 'opt'); g.href = googleUrl(trip, e); g.target = '_blank'; g.rel = 'noopener';
    g.append(mk('span', '', 'Google Calendar'), mk('small', '', 'Opens Google Calendar with the stop filled in'));
    box.append(g);
    $('dlg-sact').showModal();
  }

  // The Calendar sheet for a trip.
  let calTrip = null;
  /* ---------- slides: the trip, written up for NotebookLM ----------
   * NotebookLM draws the illustrated decks; it has no way for an app to make them. So the app hands it the trip:
   * a source document (every day, time, address, booking and the way between stops) and a slide request in the
   * storybook style the family likes. Claude can write a richer source (a mood for each day, fun facts, the travel
   * moments), kept on the trip as trip.brief. */
  const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
  function bearing(a, b) {
    const r = Math.PI / 180, y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
    const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
    return COMPASS[Math.round(((Math.atan2(y, x) / r + 360) % 360) / 45) % 8];
  }
  // "12 min walk (0.6 miles northeast)" for the way from a to b.
  function legWords(a, b) {
    const info = legInfo(a, b, travelMin(a, b));
    if (!info || info.quiet) return '';
    let t = info.text.replace(/\. That is far on foot.*$/, '');
    if (hasLoc(a) && hasLoc(b) && metres(a, b) > 80) {
      const mi = metres(a, b) * DETOUR / 1609;
      t += ' (' + (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' miles ' + bearing(a, b) + ')';
    }
    return t;
  }
  // Notes without booking references, codes and phone numbers: those are for the trip, not for slides.
  function slideNotes(t) {
    return String(t || '').replace(/\s+/g, ' ').split(/(?<=[.;!?])\s+|\s*;\s*/)
      .filter((x) => x && !/\b(ref|reference|confirmation|conf|booking (no|number|code)|pin|code|ticket (no|number))\b|#\s*\w*\d|\+?\d[\d\s-]{7,}/i.test(x))
      .join(' ').trim();
  }
  // The trip as a plain document for NotebookLM. Only what is on the trip: no guesses.
  function tripBrief(trip) {
    const L = ['# ' + trip.name, tripDates(trip) + ' · ' + trip.days.length + (trip.days.length === 1 ? ' day' : ' days'), ''];
    trip.days.forEach((d, di) => {
      L.push('## Day ' + (di + 1) + ': ' + dayLabel(dayDate(trip, di), { weekday: 'long', day: 'numeric', month: 'long' }));
      if (!d.stops.length) { L.push('A free day: nothing planned.', ''); return; }
      const sch = schedule(d.stops, null);
      sch.forEach((row, k) => {
        const s = row.s, prev = k ? d.stops[k - 1] : null;
        const when = s.time ? clock(hm(s.time)) : s.part ? PARTS[s.part] : 'About ' + clock(row.start);
        L.push('- ' + when + ': ' + s.name + ' (' + KINDS[lookOf(s)].label.toLowerCase() + ', about ' + durText(durOf(s)) + ')');
        if (prev) { const lw = legWords(prev, s); if (lw) L.push('  - Getting there from ' + prev.name + ': ' + lw.replace(/^About /, 'about ')); }
        if (s.where) L.push('  - Address: ' + s.where);
        const bits = [];
        if (s.fixed) bits.push('booked for this time');
        if (s.book === 'needed') bits.push('book ahead');
        if (s.check && s.check.status === 'open' && s.check.hours) bits.push('open ' + s.check.hours);
        if (s.check && s.check.status === 'closed') bits.push('closed: ' + (s.check.note || 'for good'));
        if (bits.length) L.push('  - ' + bits.join('; '));
        const notes = slideNotes(s.notes);
        if (notes) L.push('  - Notes: ' + notes);
        if (s.url) L.push('  - Website: ' + s.url);
      });
      L.push('');
    });
    return L.join('\n');
  }
  // The request to paste into NotebookLM's Slide deck box: the style of the family's favourite decks.
  function slidePrompt(trip, cast) {
    const who = String(cast || '').trim();
    return [
      'Make an illustrated storybook slide deck of this trip: "' + trip.name + '", ' + tripDates(trip) + '.',
      'Style: bright, hand-painted storybook art with vintage travel-poster touches: old maps, compasses, luggage tags and postage stamps. Fun and playful, every slide a full illustration.',
      'Cover: ' + (who ? who + ' as cartoon characters' : 'the travellers as cartoon characters') + ' in front of the first place’s skyline, with the trip name and dates.',
      'Next: "The Trail Ahead", an illustrated route map of the whole trip.',
      'Then one or two slides for each day, titled like "Day 2 (Dec 28): …". Show the times, places and addresses, and the walk or ride between stops (minutes, distance and direction). Add a "Vibe Meter" dial with a two-word mood for the day.',
      'Draw a travel day as a three-panel comic strip: Departure, In Transit, Arrival.',
      'Add a fun comparison slide where the trip changes place or pace, and a "How to master …" tips slide for one special experience.',
      'Keep every time, address and booking exactly as in the source. Do not add stops.',
    ].join('\n');
  }
  /* The recap: the same, but what really happened. Only ticked stops count; memories and emojis are the family's own words. */
  // When a stop was visited, in minutes after midnight there, if its tick says so: ticked on its own day, and not
  // in one go with others (that is catching up later, not being there).
  function tickMin(trip, di, s) {
    if (!s.at || (s.off == null && !trip.tz)) return null;
    const d = new Date(s.at + (s.off != null ? s.off : tzOffset(s.at, trip.tz)) * 60000);
    if (d.toISOString().slice(0, 10) !== dayDate(trip, di)) return null;
    if (trip.days.some((x) => x.stops.some((o) => o !== s && o.at && o.status !== 'todo' && Math.abs(o.at - s.at) < 3 * 60000))) return null;
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  // A day's visited stops in the order they happened: the plan's order, with the stops whose time is known sorted by it.
  function visitedOn(trip, di) {
    const rows = trip.days[di].stops.filter((s) => s.status === 'done').map((s) => ({ s, min: tickMin(trip, di, s) }));
    const known = rows.filter((r) => r.min != null).sort((a, b) => a.min - b.min);
    return rows.map((r) => (r.min == null ? r : known.shift()));
  }
  const unticked = (trip) => trip.days.flatMap((d, di) => (dayDate(trip, di) <= todayISO() ? d.stops.filter((s) => s.status === 'todo').map((s) => ({ s, di })) : []));
  const countOf = (trip, st) => trip.days.reduce((n, d) => n + d.stops.filter((s) => s.status === st).length, 0);
  const photoTitle = (trip, di, s) => 'Day ' + (di + 1) + ' (' + dayLabel(dayDate(trip, di), { month: 'short', day: 'numeric' }) + '): ' + s.name;
  function recapBrief(trip, pics) {
    const longDate = (di) => dayLabel(dayDate(trip, di), { weekday: 'long', day: 'numeric', month: 'long' });
    const days = trip.days.map((d, di) => ({ di, rows: visitedOn(trip, di), skipped: d.stops.filter((s) => s.status === 'skipped') }));
    const L = ['# ' + trip.name + ': what we really did', tripDates(trip), '',
      'This trip is over. This is what happened, not the plan. The emojis are our own reviews. The memories are our own words.', ''];
    const mi = (m) => (m < 16093 ? (m / 1609).toFixed(1) : String(Math.round(m / 1609)));
    let far = null;
    days.forEach(({ di, rows, skipped }) => {
      if (!rows.length && !skipped.length) return;
      L.push('## Day ' + (di + 1) + ': ' + longDate(di));
      let sum = 0;
      rows.forEach(({ s, min }, k) => {
        L.push('- ' + (min != null ? 'Around ' + clock(min) + ': ' : '') + s.name + ' (' + KINDS[lookOf(s)].label.toLowerCase() + ')');
        const prev = k ? rows[k - 1].s : null;
        if (prev && hasLoc(prev) && hasLoc(s)) {
          const m = metres(prev, s); sum += m;
          if (m > 160) L.push('  - ' + mi(m) + ' miles ' + bearing(prev, s) + ' of ' + prev.name + ', in a straight line');
        }
        if (s.where) L.push('  - Address: ' + s.where);
        if (s.rate) L.push('  - Our review: ' + s.rate.join(' '));
        memosOf(s).forEach((t) => L.push('  - What we remember: ' + t.replace(/\s+/g, ' ')));
        postsAt(s.id, 'memo').forEach((p) => L.push('  - What ' + (p.anon || !p.name ? 'we remember' : p.name + ' remembers') + ': ' + p.text.replace(/\s+/g, ' ')));
        postsAt(s.id, 'rate').filter((p) => !p.mine).forEach((p) => L.push('  - ' + (p.name || 'A guest') + '\u2019s review: ' + p.text));
        const n = pics ? (pics.get(s.id) || []).length : 0;
        if (n) L.push('  - ' + plural(n, 'photo') + ' in the photo file, headed "' + photoTitle(trip, di, s) + '"');
      });
      actsOf(day).forEach((s) => { L.push('- ' + (s.act.name || 'Some of us') + ' did something different: ' + s.name); postsAt(s.id, 'memo').forEach((p) => L.push('  - What ' + (p.name || 'we') + (p.name ? ' remembers: ' : ' remember: ') + p.text.replace(/\s+/g, ' '))); });
      if (skipped.length) L.push('- Skipped: ' + skipped.map((s) => s.name).join('; '));
      if (sum && (!far || sum > far.sum)) far = { di, sum };
      L.push('');
    });
    const all = days.flatMap((d) => d.rows.map((r) => ({ s: r.s, di: d.di }))), gone = days.flatMap((d) => d.skipped);
    if (gone.length) L.push('## The ones that got away', ...gone.map((s) => '- ' + s.name + (s.where ? ' (' + s.where + ')' : '')), '');
    L.push('## The numbers', '- ' + plural(all.length, 'stop') + ' visited, ' + gone.length + ' skipped');
    Object.keys(KINDS).forEach((k) => { const n = all.filter((x) => lookOf(x.s) === k).length; if (n) L.push('- ' + KINDS[k].label + ': ' + n); });
    const top = (list, val) => { const best = Math.max(0, ...list.map(val)); return best ? list.filter((x) => val(x) === best) : []; };
    const busy = top(days, (d) => d.rows.length), faces = top(all, (x) => (x.s.rate || []).length);
    if (busy.length === 1) L.push('- Busiest day: Day ' + (busy[0].di + 1) + ', with ' + plural(busy[0].rows.length, 'stop'));
    if (far) L.push('- Most ground covered: Day ' + (far.di + 1) + ', about ' + mi(far.sum) + ' miles between stops in a straight line');
    if (faces.length && faces.length < 4) L.push('- Most emojis: ' + faces.map((x) => x.s.name + ' ' + x.s.rate.join('')).join('; '));
    return L.join('\n') + '\n';
  }
  function recapPrompt(trip, cast, photos) {
    const who = String(cast || '').trim(), memo = trip.days.some((d) => d.stops.some((s) => s.status === 'done' && allMemos(s).length));
    return [
      'Make an illustrated storybook slide deck that looks back on this trip: "' + trip.name + '", ' + tripDates(trip) + '. It already happened: tell it in the past tense.',
      'Style: bright, hand-painted storybook art with vintage travel-poster touches: old maps, compasses, luggage tags and postage stamps. Fun and playful, every slide a full illustration.',
      'Cover: ' + (who ? who + ' as cartoon characters' : 'the travellers as cartoon characters') + ', back home with luggage covered in stamps, with the trip name and dates.',
      'Next: "The Trail We Took", an illustrated map of the places we visited.',
      'Then one or two slides for each day, titled like "Day 2 (Dec 28): …". Show the places in the order we went, with our emojis as the review. Add a "Vibe Meter" dial with a two-word mood for the day.',
      ...(memo ? ['Make the things we remember the stars of the show: draw the best ones as comic panels, in our own words.'] : []),
      ...(photos ? ['One source is a file of our own photos, each with the day and place above it. Base the drawings of those places on them.'] : []),
      ...(countOf(trip, 'skipped') ? ['Add "The Ones That Got Away": the places we skipped, told kindly, as reasons to go back. Add a playful "The Plan vs. What Really Happened" slide.'] : []),
      'Add a "Trip Awards" slide with gold medals, using The numbers.',
      'End with a "The End" postcard.',
      'Use only the places, times, emojis and memories in the source. Do not add stops or make up things that happened.',
    ].join('\n');
  }
  let slTrip = null, slRecap = false, slAsk = null, slPics = new Map(), slPdf = null;
  const slWaiting = (trip) => asks.pending.some((p) => p.tripId === trip.id && /: storybook for slides$/.test(p.title));
  const canSlides = () => canAsk() && store.get('tp.asks.sl', false) === true;
  const useClaudeBrief = (trip) => !!trip.brief && store.get('tp.slides.src', 'claude') === 'claude';
  const slideSource = (trip) => (slRecap ? recapBrief(trip, slPics) : useClaudeBrief(trip) ? trip.brief.text : tripBrief(trip));
  function slidePromptFor(trip) {
    const cast = store.get('tp.slides.cast', '');
    if (slRecap) return recapPrompt(trip, cast, slPics.size > 0);
    if (useClaudeBrief(trip) && trip.brief.prompt) return trip.brief.prompt + (cast ? '\nThe travellers on the cover: ' + cast + '.' : '');
    return slidePrompt(trip, cast);
  }
  async function copyText(text, done) {
    $('sl-fallback').hidden = true;
    try { await navigator.clipboard.writeText(text); showToast(done); return true; } catch (e) { /* below */ }
    const ta = $('sl-fallback'); ta.hidden = false; ta.value = text; ta.focus(); ta.select();
    showToast('Copy did not work here. Copy the text from the box.');
    return false;
  }
  function openSlides(trip) {
    slTrip = trip;
    slRecap = dayDate(trip, trip.days.length - 1) <= todayISO(); // the trip is over (or on its last day)
    slAsk = { rows: unticked(trip).map(({ s, di }) => ({ id: s.id, name: s.name, di })), open: false, changed: false };
    slPics = new Map(); slPdf = null;
    const ids = trip.days.flatMap((d) => d.stops.filter((s) => s.status === 'done' || s.status === 'todo').map((s) => s.id));
    Promise.all(trip.days.flatMap((d) => d.stops).map(async (s) => [s.id, (await photosAt(s)).filter((p) => !p.film)])).then((l) => {
      const m = new Map(l.filter(([, x]) => x.length)); if (slTrip === trip) { slAsk.pics = m; if ($('dlg-slides').open) drawSlides(); } }).catch(() => {});
    $('sl-title').textContent = 'Slides: ' + trip.name;
    $('sl-cast').value = store.get('tp.slides.cast', '');
    $('sl-fallback').hidden = true;
    drawSlides();
    $('dlg-slides').showModal();
  }
  function drawSlides() {
    const trip = slTrip = tripById(slTrip.id) || slTrip, b = slRecap ? null : trip.brief;
    drawRecap(trip);
    const src = $('sl-src'); src.textContent = '';
    src.hidden = !b;
    if (b) {
      const cur = useClaudeBrief(trip) ? 'claude' : 'plain';
      [['claude', 'Claude’s storybook'], ['plain', 'Just the plan']].forEach(([v, text]) => {
        const c = btn('chip-btn' + (cur === v ? ' on' : ''), text, () => { store.set('tp.slides.src', v); drawSlides(); });
        c.setAttribute('aria-pressed', cur === v ? 'true' : 'false'); src.append(c);
      });
    }
    const stale = b && trip.updated > b.at + 60000;
    $('sl-src-note').textContent = useClaudeBrief(trip) ? 'Claude wrote it ' + shortDate(b.at) + '.' + (stale ? ' The trip changed after that.' : '') : 'It uses the plan as it is now.';
    const cl = $('sl-claude'); cl.textContent = '';
    if (slRecap) {
      const v = countOf(trip, 'done'), k = countOf(trip, 'skipped');
      $('sl-src-note').textContent = v ? 'It tells what you did: ' + v + ' visited, ' + k + ' skipped.' : 'Mark a stop as Visited first.';
      return;
    }
    if (canSlides()) {
      const waiting = slWaiting(trip);
      const a = btn('ghost wide', waiting ? 'Claude is writing the storybook…' : b ? 'Ask Claude for a new storybook' : 'Ask Claude for a storybook', askSlides);
      a.disabled = waiting; a.dataset.icon = 'sparkles';
      cl.append(a, mk('p', 'fine', waiting ? 'It takes a few minutes. A card shows when it is ready.' : 'Claude adds a mood for each day and fun facts.'));
    }
  }
  // The parts of the sheet that only the recap has: which slides, stops not ticked yet, and the photo file.
  function drawRecap(trip) {
    const when = $('sl-when'), begun = trip.start <= todayISO() || countOf(trip, 'done') > 0;
    when.textContent = ''; when.hidden = !begun;
    if (!begun) slRecap = false;
    [[false, 'Before the trip'], [true, 'What we did']].forEach(([v, text]) => {
      const c = btn('chip-btn', text, () => { slRecap = v; drawSlides(); when.children[v ? 1 : 0].focus(); });
      c.setAttribute('aria-pressed', String(slRecap === v)); when.append(c);
    });
    const box = $('sl-todo'), at = new Map(trip.days.flatMap((d) => d.stops).map((s) => [s.id, s]));
    const rows = slRecap ? slAsk.rows.filter((r) => at.has(r.id)) : [], left = rows.filter((r) => at.get(r.id).status === 'todo');
    box.textContent = '';
    if (rows.length) {
      const wrap = mk('div', 'sl-ask');
      wrap.append(mk('p', '', left.length ? plural(left.length, 'stop') + (left.length === 1 ? ' is' : ' are') + ' not ticked. Did you go?' : 'Every stop is ticked.'));
      // Ticked late, so no time is kept: the recap must not say when.
      const set = (list, st) => {
        if (!slAsk.changed) remember(trip, 'Check-offs saved.');
        slAsk.changed = true;
        list.forEach((r) => { const s = at.get(r.id); s.status = st; s.at = null; });
        save(trip); drawSlides();
      };
      if (!slAsk.open) { const o = btn('btn-sm', 'Choose Visited or Skipped', () => { slAsk.open = true; drawSlides(); $('sl-todo').querySelector('button').focus(); }); o.dataset.icon = 'list-checks'; wrap.append(o); }
      else {
        if (left.length > 1) wrap.append(btn('btn-sm', 'Visited all of these', () => { set(left, 'done'); $('sl-todo').querySelector('button').focus(); }));
        const ul = mk('ul');
        rows.forEach((r) => {
          const st = at.get(r.id).status, li = mk('li'), w = mk('span', '', r.name); w.append(mk('small', '', dayLabel(dayDate(trip, r.di)))); li.append(w);
          [['done', 'Visited'], ['skipped', 'Skipped']].forEach(([v, text]) => {
            const c = btn('chip-btn', text, () => { set([r], st === v ? 'todo' : v); const n = $('sl-todo').querySelector('[data-k="' + r.id + v + '"]'); if (n) n.focus(); }, text + ': ' + r.name);
            c.dataset.k = r.id + v; c.setAttribute('aria-pressed', String(st === v)); li.append(c);
          });
          ul.append(li);
        });
        wrap.append(ul);
      }
      box.append(wrap);
    }
    // Photos of visited stops only.
    const pics = new Map([...(slAsk.pics || new Map())].filter(([id]) => at.has(id) && at.get(id).status === 'done'));
    if ([...pics.keys()].join() !== [...slPics.keys()].join()) slPdf = null;
    slPics = pics;
    const n = [...pics.values()].reduce((a, l) => a + l.length, 0);
    $('sl-ph-step').hidden = !slRecap || !n;
    if (!slPdf) $('sl-ph-note').textContent = plural(n, 'photo') + ' from this phone. Add the file as a source too.';
    const none = slRecap && !countOf(trip, 'done');
    ['sl-copy-trip', 'sl-copy-ask', 'sl-file'].forEach((id) => { $(id).disabled = none; });
  }
  function closeSlides() {
    if (!slAsk || !slAsk.changed) return;
    slAsk.changed = false; offerUndo('Check-offs saved.'); render();
  }
  // Making the file can take longer than the phone lets a tap open its share sheet; then the next tap shares it at once.
  async function savePhotoFile() {
    const trip = slTrip, b = $('sl-photos'), note = $('sl-ph-note');
    b.disabled = true;
    try {
      if (!slPdf) {
        const items = trip.days.flatMap((d, di) => visitedOn(trip, di).flatMap(({ s }) => (slPics.get(s.id) || []).map((p) => { const q = postsAt(s.id, 'photo').find((x) => x.id === p.id); return { blob: p.blob, title: photoTitle(trip, di, s) + (q && q.name && !q.anon ? ', by ' + q.name : '') }; })));
        const blob = await P.pdf(items, (i, n) => { note.textContent = 'Getting photo ' + i + ' of ' + n + ' ready…'; });
        slPdf = new File([blob], trip.name.replace(/[\\/:*?"<>|]+/g, ' ').trim() + ' - our photos.pdf', { type: 'application/pdf' });
      }
      if (slTrip !== trip || !$('dlg-slides').open) return;
      note.textContent = 'The file is ready. Add it as a source too.';
      if (await giveFile(slPdf) === 'again') note.textContent = 'The file is ready. Tap once more to save it.';
    } catch (e) { slPdf = null; note.textContent = 'Could not make the photo file. Try again.'; } finally { b.disabled = false; }
  }
  // Through the phone's share sheet where there is one, otherwise as a download.
  async function giveFile(file) {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: file.name }); return 'shared'; }
      catch (e) { return e.name === 'NotAllowedError' ? 'again' : 'closed'; }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.append(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    return 'saved';
  }
  async function askSlides() {
    const trip = slTrip;
    if (!canSlides() || slWaiting(trip)) return;
    try {
      const title = trip.name + ': storybook for slides', cast = store.get('tp.slides.cast', '');
      const d = await call({ op: 'ask.send', kind: 'slides', tripId: trip.id, tripName: trip.name, title, text: cast ? 'The travellers on the cover: ' + cast : '' });
      if (!d.ok) throw new Error(d.error || 'Could not send.');
      asks.pending.push({ number: d.number, title, at: new Date().toISOString(), tripId: trip.id, local: true });
      saveAsks(); showToast('Claude is writing the storybook. It takes a few minutes.');
      drawSlides(); render();
    } catch (e) { showToast(e instanceof TypeError ? 'Could not reach the relay. Try again when you are online.' : e.message); }
  }
  function saveSlideFile() {
    const trip = slTrip, name = trip.name.replace(/[\\/:*?"<>|]+/g, ' ').trim() + (slRecap ? ' - what we did' : ' - trip for slides') + '.txt';
    const file = new File([slideSource(trip) + '\n\n---\nSlide request:\n' + slidePromptFor(trip) + '\n'], name, { type: 'text/plain' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { navigator.share({ files: [file], title: name }).catch(() => {}); return; }
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; document.body.append(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    showToast('Saved. Add the file to NotebookLM as a source.');
  }
  const keepCast = () => store.set('tp.slides.cast', $('sl-cast').value.trim().slice(0, 80));

  function openCal(trip) {
    calTrip = trip;
    const z = $('cal-tz');
    if (!z.options.length) {
      let zones = [];
      try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { /* older phones: the list below */ }
      if (!zones.length) zones = ['UTC', 'Europe/London', 'Europe/Amsterdam', 'Europe/Brussels', 'Europe/Paris', 'Europe/Rome', 'Europe/Lisbon', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Asia/Tokyo', 'Australia/Sydney'];
      zones.forEach((n) => { const o = mk('option', '', n.replace(/_/g, ' ')); o.value = n; z.append(o); });
    }
    if (![...z.options].some((o) => o.value === tzOf(trip))) { const o = mk('option', '', tzOf(trip)); o.value = tzOf(trip); z.prepend(o); }
    $('dlg-cal').showModal();
    drawCal();
  }
  function drawCal() {
    const trip = calTrip, c = calOf(trip);
    $('cal-title').textContent = 'Calendar: ' + trip.name;
    $('cal-only').value = c.only; $('cal-tz').value = tzOf(trip); $('cal-alarm').value = String(c.alarm); $('cal-notes').checked = c.notes;
    const n = calEvents(trip).length;
    $('cal-count').textContent = n ? n + (n === 1 ? ' stop goes' : ' stops go') + ' in the calendar. A stop\u2019s own options (\u22ef on the day) can put it in or leave it out.' : 'No stops match yet. Choose \u201cEvery stop\u201d, or give stops a time.';
    $('cal-tz-note').hidden = !!trip.tz || tzOf(trip) !== phoneTz();
    const sub = $('cal-sub'); sub.textContent = '';
    if (c.on && c.key) {
      const u = feedUrl(trip), sent = calRec.at[c.key], gsent = calRec.gat[c.key], inGoogle = c.google && canGoogle();
      sub.append(mk('p', 'fine cal-state ' + (calRec.err ? 'error' : 'ok'), calRec.err ? 'Could not update the calendar just now: ' + calRec.err + ' It will try again.'
        : inGoogle ? (gsent ? 'In Google Calendar as \u201c' + trip.name + '\u201d. Last updated ' + ago(new Date(gsent).toISOString()) + '.' : 'Putting it in Google Calendar\u2026')
          : sent ? 'Subscribed. Last sent ' + ago(new Date(sent).toISOString()) + '; calendars pick up changes within a few hours (Google can take up to a day).' : 'Subscribed. Sending the calendar\u2026'));
      if (inGoogle) sub.append(mk('p', 'fine', 'Changes show in Google Calendar within a minute.'));
      else if (canGoogle()) {
        const pg = mk('button', 'primary wide', 'Put it in Google Calendar'); pg.type = 'button';
        pg.addEventListener('click', () => { trip.cal = Object.assign({}, c, { google: true }); save(trip); drawCal(); calPush(); });
        sub.append(pg, mk('p', 'fine', 'Changes then show in Google within a minute.'));
      }
      const a = mk('a', 'opt'); a.href = webcal(u); a.append(mk('span', '', 'Add to Apple Calendar'), mk('small', '', 'iPhone, iPad or Mac'));
      const g = mk('a', 'opt'); g.href = 'https://calendar.google.com/calendar/r?cid=' + encodeURIComponent(webcal(u)); g.target = '_blank'; g.rel = 'noopener';
      g.append(mk('span', '', 'Add to Google Calendar'), mk('small', '', 'Android, or any phone signed in to Google'));
      const cp = mk('button', 'opt'); cp.type = 'button'; cp.append(mk('span', '', 'Copy the calendar link'), mk('small', '', 'For Outlook or another calendar: add a calendar \u201cfrom the internet\u201d'));
      cp.addEventListener('click', async () => { try { await navigator.clipboard.writeText(u); showToast('Link copied.'); } catch (e) { window.prompt('Copy this link:', u); } });
      sub.append(a);
      if (!canGoogle()) sub.append(g); // with the direct way, a subscribed copy in Google would show every stop twice
      sub.append(cp, mk('p', 'fine', 'Anyone with this link can see the trip\u2019s stops and times.'));
      const nl = mk('button', 'ghost wide', 'Make a new link'); nl.type = 'button';
      nl.addEventListener('click', () => { if (!confirm('Calendars added with the old link will empty out, and need the new link added again. Go ahead?')) return; calForget(trip); trip.cal = Object.assign({}, c, { key: calKey() }); save(trip); drawCal(); calPush(); });
      const off = mk('button', 'ghost wide danger-text', 'Stop the calendar'); off.type = 'button';
      off.addEventListener('click', () => { calForget(trip); trip.cal = Object.assign({}, c, { on: false, key: '', google: false }); save(trip); showToast(c.google ? 'Calendar stopped. It leaves Google Calendar.' : 'Calendar stopped. Subscribed calendars will empty out.'); drawCal(); calPush(); });
      sub.append(nl, off);
    } else if (canCal()) {
      const google = canGoogle();
      if (google) {
        const pg = mk('button', 'primary wide', 'Put it in Google Calendar'); pg.type = 'button';
        pg.addEventListener('click', () => { trip.tz = tzOf(trip); trip.cal = Object.assign({}, c, { on: true, key: calKey(), google: true }); save(trip); drawCal(); calPush(); });
        sub.append(mk('p', 'fine', 'Tap once. Google Calendar then follows every change.'), pg);
      } else sub.append(mk('p', 'fine', 'Subscribe once. Your calendar then updates itself.'));
      const b = mk('button', google ? 'ghost wide' : 'primary wide', google ? 'Subscribe in another calendar' : 'Subscribe in your calendar'); b.type = 'button';
      b.addEventListener('click', () => { trip.tz = tzOf(trip); trip.cal = Object.assign({}, c, { on: true, key: calKey() }); save(trip); drawCal(); calPush(); });
      // A deleted trip's calendar is still in Google or Apple: this trip can fill it, with nothing to add again.
      calSpares().forEach((x) => {
        const o = mk('button', 'opt'); o.type = 'button'; o.dataset.icon = 'calendar-sync';
        o.append(mk('span', '', 'Use the calendar of “' + x.name + '”'), mk('small', '', 'A deleted trip. Your calendar app then shows this trip instead.'));
        o.addEventListener('click', () => {
          calRec.spare = calRec.spare.filter((y) => y.key !== x.key); saveCal();
          trip.tz = tzOf(trip); trip.cal = Object.assign({}, c, { on: true, key: x.key, google: canGoogle() }); save(trip);
          showToast('This trip now fills that calendar.'); drawCal(); calPush();
        });
        sub.append(o);
      });
      sub.append(b);
    } else {
      sub.append(mk('p', 'fine', T.relayReady() ? 'Needs the newest relay (see relay/README.md).' : 'Needs the request relay with trip sharing (Settings).'));
    }
    const f = calRec.files[trip.id];
    const changed = f && f.sig !== icsSig(tripIcs(trip, calEvents(trip), false));
    $('cal-file-note').textContent = f ? (changed ? 'The plan has changed since you saved a calendar file on ' + shortDate(f.at) + '. Save a new one, or subscribe so it keeps up.' : 'You saved a calendar file on ' + shortDate(f.at) + '; it still matches the plan.') : 'A copy of the plan as it is now; it will not change when the plan does.';
    $('cal-file-note').classList.toggle('late', !!changed);
    $('cal-file').disabled = !n;
  }
  function calSetting(fn) {
    const trip = calTrip;
    trip.cal = normCal(Object.assign({}, calOf(trip), fn(calOf(trip)) || {}));
    save(trip); drawCal(); calPush();
  }
  function calFile() {
    const trip = calTrip, ics = tripIcs(trip, calEvents(trip), false);
    saveIcs(trip.name, ics);
    calRec.files[trip.id] = { at: Date.now(), sig: icsSig(ics) }; saveCal();
    drawCal();
  }

  /* ---------- the Chicago trip, as test data (3 to 5 December 2026) ---------- */
  function loadChicago() {
    const S = (name, kind, time, dur, lat, lon, extra) => Object.assign({ name, kind, time, dur, lat, lon }, extra || {});
    const t = normTrip({
      name: 'Chicago (test)', start: '2026-12-03',
      days: [
        { stops: [
          S('Pendry Chicago (the gold tower)', 'sight', '12:00', 15, 41.8858, -87.6242),
          S('DuSable Bridge', 'sight', '', 15, 41.8886, -87.6243),
          S("Lunch at Bongiorno's", 'meal', '12:45', 60, null, null, { where: "Bongiorno's, Wabash Avenue, Chicago" }),
          S('Dinner at Steak 48', 'meal', '19:00', 120, null, null, { fixed: true, where: 'Steak 48, Wabash Avenue, Chicago' }),
          S('Nightcap at The Kerryman', 'drinks', '', 60, 41.8928, -87.6314, { part: 'evening' }),
        ] },
        { stops: [
          S('Wabash Avenue elevated tracks', 'sight', '12:00', 15, 41.8826, -87.6260),
          S("Lunch at Miller's Pub", 'meal', '12:20', 60, 41.8796, -87.6259),
          S('Wacker Drive at State Street', 'sight', '', 15, 41.8870, -87.6282, { part: 'evening' }),
          S('LaSalle Street Bridge', 'sight', '', 15, 41.8886, -87.6320),
        ] },
        { stops: [
          S('Tribune Tower', 'sight', '10:30', 30, 41.8904, -87.6240),
          S('Lunch at Mr. Beef', 'meal', '', 60, 41.8937, -87.6374),
          S('Cab to Old Town', 'travel', '', 10, null, null),
          S('Menomonee Street, Old Town', 'sight', '', 30, 41.9115, -87.6349),
          S("Twin Anchors (Sinatra's booth)", 'meal', '', 60, 41.9110, -87.6386),
        ] },
      ],
    });
    t.sample = 'chicago';
    remember(null, 'Chicago trip added.');
    trips.push(t); save(t);
    location.hash = '#/trip/' + encodeURIComponent(t.id);
  }

  /* ---------- wiring ---------- */
  function wire() {
    $('trip-undo-btn').addEventListener('click', undo);
    $('trip-undo-rate').addEventListener('click', () => {
      const trip = undoRate && tripById(undoRate.trip), at = trip && findStop(trip, undoRate.stop); // looked up again: a sync may have replaced it
      $('trip-undo').hidden = true;
      if (at) openRate(trip, at.s);
    });
    $('tf-save').addEventListener('click', saveTripForm);
    $('pack-edit').addEventListener('click', () => { pk.edit = true; drawPack(); });
    $('pack-put').addEventListener('click', addPack);
    $('pack-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addPack(); } });
    // Done leaves the list as ticks first when it was being changed; a typed word is never lost.
    $('pack-done').addEventListener('click', () => { if (!pk.edit) { $('dlg-pack').close(); return; } addPack(); pk.edit = false; pk.removed = []; drawPack(); });
    $('dlg-pack').addEventListener('close', () => { if (pk && pk.edit) addPack(); render(); });
    $('stay-add').addEventListener('click', addStay);
    $('stay-save').addEventListener('click', saveStays);
    $('rj-send').addEventListener('click', sendReject);
    ['tf-start', 'tf-days'].forEach((id) => { $(id).addEventListener('input', tfUpdate); $(id).addEventListener('change', tfUpdate); });
    document.querySelectorAll('input[name=tf-move]').forEach((r) => r.addEventListener('change', tfUpdate));
    $('tf-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveTripForm(); } });
    $('dlg-trip').addEventListener('close', () => { delete $('tf-err').dataset.ok; });
    $('sf-save').addEventListener('click', saveStopForm);
    $('sf-del').addEventListener('click', deleteStop);
    $('sf-saved').addEventListener('click', () => { const { trip } = sf, di = parseInt($('sf-day').value, 10); $('dlg-stop').close(); openSaved(trip, di); });
    $('sf-find').addEventListener('click', findPlace);
    $('sf-q-clear').addEventListener('click', () => { $('sf-q').value = ''; $('sf-results').textContent = ''; $('sf-q').focus(); });
    $('sf-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); findPlace(); } });
    $('sf-clear-loc').addEventListener('click', () => { sf.lat = null; sf.lon = null; syncWhere(); placePin(); });
    $('sf-time').addEventListener('input', () => { if ($('sf-time').value) $('sf-part').value = ''; fillSpots(); });
    $('sf-part').addEventListener('change', () => { if ($('sf-part').value) $('sf-time').value = ''; fillSpots(); });
    $('sf-day').addEventListener('change', () => { sf.spot = null; fillSpots(); });
    $('sf-spot').addEventListener('change', () => { sf.spot = parseInt($('sf-spot').value, 10); });
    $('sf-kind').addEventListener('change', () => { sf.kindSet = true; if (!sf.stop) fillDurs(KINDS[$('sf-kind').value].dur); if ($('sf-kind').value === 'booking') $('sf-fixed').checked = true; });
    $('dlg-rate').addEventListener('close', saveRate);
    $('rate-memo-add').addEventListener('click', anotherMemo);
    $('rate-move').addEventListener('click', () => {
      const r = rating; if (!r) return;
      $('dlg-rate').addEventListener('close', () => { // saved by now (saveRate)
        const t = tripById(r.trip.id), di = t ? t.days.findIndex((d) => d.stops.concat(actsOf(d)).some((x) => x.id === r.s.id)) : -1;
        if (di >= 0) openStuff(t, di, t.days[di].stops.concat(actsOf(t.days[di])).find((x) => x.id === r.s.id));
      }, { once: true });
      $('dlg-rate').close();
    });
    $('rate-ph-add').addEventListener('click', () => $('rate-ph-file').click());
    $('rate-ph-file').addEventListener('change', () => { const list = [...$('rate-ph-file').files]; $('rate-ph-file').value = ''; addPhotos(list); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && rating) keepMemo(); });
    $('dlg-slides').addEventListener('close', closeSlides);
    $('sl-photos').addEventListener('click', savePhotoFile);
    $('rate-any').addEventListener('input', typedFaces);
    $('rate-any').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('rate-any').blur(); } });
    $('dlg-stop').addEventListener('close', () => dropMap('edit'));
    $('sg-apply').addEventListener('click', applySuggestions);
    $('sg-from').addEventListener('change', () => { if (sg && sg.rerun && $('sg-from').value) drawSuggestions(sg.rerun()); });
    $('ask-send').addEventListener('click', sendAsk);
    $('ask-file-btn').addEventListener('click', () => $('ask-file').click());
    $('ask-file').addEventListener('change', () => { const f = $('ask-file').files[0]; $('ask-file').value = ''; if (f) pickAskFile(f); });
    $('ask-file-clear').addEventListener('click', () => setAskFile(null));
    $('cl-apply').addEventListener('click', applyReview);
    $('cl-reject').addEventListener('click', rejectReview);
    $('cl-reply').addEventListener('click', replyReview);
    $('cal-only').addEventListener('change', () => calSetting(() => ({ only: $('cal-only').value })));
    $('cal-alarm').addEventListener('change', () => calSetting(() => ({ alarm: +$('cal-alarm').value })));
    $('cal-notes').addEventListener('change', () => calSetting(() => ({ notes: $('cal-notes').checked })));
    $('cal-tz').addEventListener('change', () => { calTrip.tz = goodTz($('cal-tz').value) || undefined; save(calTrip); drawCal(); calPush(); });
    $('cal-file').addEventListener('click', calFile);
    $('sl-cast').addEventListener('change', keepCast);
    $('sl-copy-trip').addEventListener('click', () => { keepCast(); copyText(slideSource(slTrip), 'Trip copied. Paste it into NotebookLM.'); });
    $('sl-copy-ask').addEventListener('click', () => { keepCast(); copyText(slidePromptFor(slTrip), 'Slide request copied.'); });
    $('sl-file').addEventListener('click', () => { keepCast(); saveSlideFile(); });
    $('dlg-cal').addEventListener('close', () => { if (cur.page !== 'list') render(); });
    $('act-save').addEventListener('click', saveAct);
    $('act-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveAct(); } });
    $('set-name').value = me.name;
    $('set-name').addEventListener('change', () => setName($('set-name').value));
    $('dlg-me').addEventListener('close', () => setTimeout(() => { $('set-name').value = me.name; }, 0));
    $('inv-paste').addEventListener('click', async () => {
      let text = '';
      try { text = await navigator.clipboard.readText(); } catch (e) { /* not allowed: use the box */ }
      if (!text) { $('inv-err').textContent = 'Press and hold in the box, then tap Paste.'; return; }
      $('inv-link').value = text; useInvite(text);
    });
    $('inv-open').addEventListener('click', () => useInvite($('inv-link').value));
    $('inv-link').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); useInvite($('inv-link').value); } });
    $('trip-file').addEventListener('change', () => { const f = $('trip-file').files[0]; $('trip-file').value = ''; if (f) importTrip(f); });
    wireDaySwipe();
    ['hashchange', 'visibilitychange'].forEach((ev) => (ev === 'hashchange' ? window : document).addEventListener(ev, () => setTimeout(gpsSync, 0)));
    setInterval(() => { gpsSync(); gpsMoved(); }, 10000); // and what waited for a closed sheet
    // A day view left open re-times itself as the clock moves on.
    setInterval(() => { if (cur.page === 'day' && cur.redraw && tripsVisible() && !document.hidden && !$('main').querySelector(':focus') && !document.querySelector('dialog[open]')) { const t = tripById(cur.id); if (t && dayDate(t, cur.day) === todayISO()) cur.redraw(); } }, 60000);
  }
  wire();
  // Keep in step: soon after opening, when the connection comes back, when the app comes to the front, and every
  // minute while a Trips page is on screen.
  window.addEventListener('online', () => syncSoon(500));
  window.addEventListener('tp-library', () => { if (tripsVisible() && !dialogOpen() && cur.page !== 'list') render(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncSoon(500); });
  setInterval(() => { if (tripsVisible() && !document.hidden) runSync(); else drawSync(); }, 60000);
  syncSoon(3000);
  // Photos whose stop is gone from every trip (and from Recently deleted) are cleared after a while.
  setTimeout(() => P.sweep([...trips, ...binList().map((x) => x.trip)].flatMap((t) => (t.days || []).flatMap((d) => (d.stops || []).flatMap((s) => [s.id, ...(s.aka || [])]))).concat(Object.values(shared).flatMap((g) => g.items.concat(g.out.filter((o) => o.op === 'add')).map((p) => p.stop)))).catch(() => {}), 15000);

  window.TPTrips = { route, backHash, searchBox, listenNow, onTrip, syncSoon, _test: { tripBrief, slidePrompt, recapBrief, recapPrompt, visitedOn, legWords, openSlides, tripIcs, calEvents, icsSig, wallMs, calPush, streetOf, locateStops, checkPins, sameName, mapsLabel, parseCoords, listenFor, tripEpisodes, schedule, reworkDay, fitDays, travelMin, normTrip, mergeTrips, runSync, runAsks, sync, asks: () => asks, applyOps, openReview, legsOf, progressOf, townsIn, movesOf, packPlan, wearFor, wearNow, guessStays } };
})();
