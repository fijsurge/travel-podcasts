// Travel Podcasts relay: a Cloudflare Worker (free plan) that turns a request from the app into a GitHub issue.
// Claude reads the open issues labelled "episode-request", writes each episode, and closes the issue when it is published.
// Problem reports are issues labelled "episode-feedback". Both go to the PRIVATE repository (never the public one), and
// the app reads the list of requests back through op "requests.list". See tools/EPISODE_REQUESTS.md.
// An imported itinerary (kind: "itinerary") is the same "episode-request" issue, just with a Google Doc's plain-text
// export fetched and embedded server-side when a doc link is given -- the only URL this Worker will ever fetch for
// someone else's content, and only from docs.google.com.
//
// Trips (ops "trips.list", "trips.get", "trips.put", "trips.delete") are kept as trips/<id>.json in a separate
// PRIVATE repository, so itineraries never become public. Saving sends the version the phone last saw; if the
// other phone saved in between, the Worker answers with the newer copy instead, and the phone merges the two.
//
// Listened episodes (op "heard.sync") are one file, heard.json, in the same private repository. A phone sends its
// marks; the Worker keeps the newest for each episode and answers with all of them.
//
// Asking Claude about trips (ops "ask.send", "ask.list", "ask.get", "ask.done", and an "upload" for a document)
// uses the same private repository: a request becomes an issue labelled "trip-request" (with any document stored
// under inbox/), Claude answers with suggestions/<issue number>.json, and the app shows that for you to approve.
// Claude never changes a trip itself.
//
// Calendars (op "cal.put", and GET /cal/<key>.ics): the app writes a trip's stops as an .ics file to
// calendars/<key>.ics in the private repository, and this Worker serves it to calendar apps that subscribed. The key is
// a long random string the app makes; the address is the only thing that grants access, and "Stop the calendar" or
// "Make a new link" in the app empties the old file. GET only ever serves files under calendars/.
//
// Invites (ops "share.get", "share.on", "share.off", and GET /trip/<id>/<key>): a link that lets someone without the
// family code read one trip. shares/<id>.json holds the trip's long random key; the address is the only thing that grants
// access, and "Stop sharing" deletes the file. It serves that one trip, and leaves out private things (guestCopy):
// private memories, saved stops, the calendar key, the slides brief and the packing list.
//
// Shared photos, memories and guests' ratings ("posts.*" ops, and "TPPHOTO {json}\n<base64>" for a photo): posts/<trip id>.json lists them,
// photos/<trip id>/<photo id>.jpg holds each photo. The family sends them with the family code, a guest by POST to the
// invite address. Each phone has a secret of its own ("me"); only its hash is stored. A guest can remove or change only
// what that phone added. Guests can also add stops to the trip (ops "stop.put", "stop.del"), and change only those.
// An activity (an id starting with "a") is something part of the group did: it belongs to a day and is never in the plan.
//
// Guests' ideas (ops "idea.*"): a guest's message to Claude is a "trip-request" issue like the family's, noted in ideas.json.
// Only that guest sees Claude's answer until they send it on; then the family sees it as a suggestion to approve.
//
// Secrets on the Worker (Settings > Variables and Secrets):
//   FAMILY_CODE   any phrase you choose; the app sends it with every request so strangers cannot use the relay
//   TRIPS_TOKEN   fine-grained GitHub token for the private trips repository only: Contents and Issues, Read and write.
//                 The only GitHub key: requests, reports, trips and calendars all use it.
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN  (optional) let the relay write trips straight into
//                 Google Calendar (ops "gcal.sync" and "gcal.drop"). The key's only scope is calendar.app.created, so it
//                 can only touch calendars this relay made itself. See relay/README.md.
const SITE = 'https://fijsurge.github.io';
const LABEL = 'episode-request';
const FEEDBACK_LABEL = 'episode-feedback';
const MAX_OPEN = 15;         // refuse new requests while this many are still waiting
const MAX_TEXT = 6000;       // characters
const MAX_ITINERARY_TEXT = 20000; // an imported itinerary can run much longer than a quick request
const TRIPS_REPO = 'fijsurge/travel-podcasts-trips'; // private
const MAX_TRIP = 400000;     // bytes of one trip file
const TRIP_ID = /^[a-z0-9]{6,40}$/i;
const ASK_LABEL = 'trip-request';
const MAX_ASKS_OPEN = 10;
const MAX_UPLOAD_B64 = 6 * 1024 * 1024; // about 4.5 MB of file; photos are shrunk on the phone first
const CAL_KEY = /^[a-z0-9]{24,48}$/;
const UPLOAD_TYPES = /^(application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/vnd\.oasis\.opendocument\.text|application\/rtf|text\/(plain|markdown|rtf|html|csv)|image\/(jpeg|png|webp|gif|heic|heif))$/;

// Only ever fetches a Google Doc's own plain-text export -- never an arbitrary URL the app happens to send.
function docExportUrl(link) {
  let u;
  try { u = new URL(String(link || '')); } catch (e) { return null; }
  if (u.hostname !== 'docs.google.com') return null;
  const m = u.pathname.match(/\/document\/d\/([^/]+)/);
  return m ? 'https://docs.google.com/document/d/' + m[1] + '/export?format=txt' : null;
}
async function fetchDoc(link) {
  const url = docExportUrl(link);
  if (!url) return { ok: false, error: 'That does not look like a Google Doc link.' };
  let res;
  try { res = await fetch(url, { redirect: 'follow' }); } catch (e) { return { ok: false, error: 'Could not reach that doc.' }; }
  const notShared = 'Could not read that doc. Share it so "anyone with the link can view", then try again.';
  if (!res.ok) return { ok: false, error: notShared };
  const text = (await res.text()).trim();
  if (!text || /^<!doctype html/i.test(text)) return { ok: false, error: notShared }; // an unshared doc redirects to a sign-in page, not the text
  return { ok: true, text: text.slice(0, MAX_ITINERARY_TEXT) };
}

// A Google Maps share link (maps.app.goo.gl/...) only says where the place is after its redirect, which a web page
// cannot follow. The Worker follows it -- fetching only Google's own short-link hosts -- and hands back the full
// Maps link, which has the coordinates or the place's name and address in it.
const SHORT_MAPS = /^(maps\.app\.goo\.gl|goo\.gl|g\.co)$/;
const GOOGLE = /(^|\.)google\.[a-z.]+$/;
async function resolveMaps(link) {
  let u;
  try { u = new URL(String(link || '').trim()); } catch (e) { return null; }
  if (!SHORT_MAPS.test(u.hostname)) return null;
  for (let hop = 0; hop < 5; hop++) {
    let r;
    try { r = await fetch(u.toString(), { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36' } }); } catch (e) { return null; }
    const loc = r.headers.get('Location');
    if (loc) {
      let next = new URL(loc, u);
      if (next.hostname === 'consent.google.com' && next.searchParams.get('continue')) next = new URL(next.searchParams.get('continue'));
      if (GOOGLE.test(next.hostname)) return next.toString();
      if (!SHORT_MAPS.test(next.hostname)) return null;
      u = next; continue;
    }
    if (!r.ok) return null;
    const t = (await r.text()).slice(0, 300000); // some short links answer with a page that names the full link
    const m = t.match(/https:\/\/(?:www\.|maps\.)google\.[a-z.]+\/maps[^"'\s<>\\]*/);
    return m ? m[0].replace(/&amp;/g, '&') : null;
  }
  return null;
}

function reply(body, status, extra) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: Object.assign({
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': SITE,
      'Access-Control-Allow-Headers': 'Content-Type, X-Family-Code',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Vary': 'Origin',
    }, extra || {}),
  });
}

// Compare without stopping at the first different character.
function same(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function gh(env, path, init) {
  const accept = (init && init.accept) || 'application/vnd.github+json';
  return fetch('https://api.github.com' + path, Object.assign({}, init, {
    headers: Object.assign({
      'Authorization': 'Bearer ' + env.TRIPS_TOKEN,
      'Accept': accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'travel-podcasts-relay',
    }, init && init.body ? { 'Content-Type': 'application/json' } : {}),
  }));
}

// Why GitHub turned the key down, in words the app can show as they are.
function keyProblem(status) {
  if (status === 401) return 'The GitHub key has stopped working (401). It may have expired. Make a new one.';
  if (status === 403 || status === 404) return 'The GitHub key cannot open the private repository (' + status + ').';
  return 'GitHub has a problem (' + status + '). Try again later.';
}

/* ---------- trips: JSON files in the private repository ---------- */
function toB64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromB64(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
const tripPath = (id) => '/repos/' + TRIPS_REPO + '/contents/trips/' + id + '.json';
async function tripGet(env, id) {
  const r = await gh(env, tripPath(id) + '?ref=main');
  if (r.status === 404) return { missing: true };
  if (!r.ok) return { error: r.status };
  const f = await r.json();
  let trip;
  try { trip = JSON.parse(fromB64(f.content)); } catch (e) { return { error: 'unreadable' }; }
  return { trip, sha: f.sha };
}
async function trips(env, data) {
  if (!env.TRIPS_TOKEN) return reply({ ok: false, error: 'The relay has no TRIPS_TOKEN secret yet.' }, 501);
  const id = String(data.id || '');
  if (data.op !== 'trips.list' && !TRIP_ID.test(id)) return reply({ ok: false, error: 'That is not a trip id.' }, 400);

  if (data.op === 'trips.list') {
    const r = await gh(env, '/repos/' + TRIPS_REPO + '/contents/trips?ref=main');
    if (r.status === 404) { // no trips yet, or an empty repository -- but only if the repository itself is reachable
      const repo = await gh(env, '/repos/' + TRIPS_REPO);
      if (!repo.ok) return reply({ ok: false, error: keyProblem(repo.status) }, 502);
      return reply({ ok: true, trips: [] }, 200);
    }
    if (!r.ok) return reply({ ok: false, error: keyProblem(r.status) }, 502);
    const list = (await r.json()).filter((f) => f.type === 'file' && /\.json$/.test(f.name))
      .map((f) => ({ id: f.name.replace(/\.json$/, ''), sha: f.sha }));
    return reply({ ok: true, trips: list }, 200);
  }
  if (data.op === 'trips.get') {
    const g = await tripGet(env, id);
    if (g.missing) return reply({ ok: false, missing: true, error: 'No such trip.' }, 404);
    if (g.error) return reply({ ok: false, error: 'GitHub answered ' + g.error + '.' }, 502);
    return reply({ ok: true, trip: g.trip, sha: g.sha }, 200);
  }
  if (data.op === 'trips.put') {
    const trip = data.trip;
    if (!trip || typeof trip !== 'object' || String(trip.id) !== id || !Array.isArray(trip.days)) return reply({ ok: false, error: 'That is not a trip.' }, 400);
    const text = JSON.stringify(trip, null, 1);
    if (text.length > MAX_TRIP) return reply({ ok: false, error: 'This trip is too large to save.' }, 413);
    const name = String(trip.name || 'trip').replace(/[\r\n]+/g, ' ').slice(0, 60);
    const body = { message: 'Trip: ' + name + (data.device ? ' (' + String(data.device).slice(0, 30) + ')' : ''), content: toB64(text), branch: 'main' };
    if (data.sha) body.sha = String(data.sha);
    const r = await gh(env, tripPath(id), { method: 'PUT', body: JSON.stringify(body) });
    if (r.ok) { const j = await r.json(); return reply({ ok: true, sha: j.content && j.content.sha }, 200); }
    if (r.status === 409 || r.status === 422) { // saved by someone else since: hand back the newer copy to merge
      const g = await tripGet(env, id);
      if (g.trip) return reply({ ok: false, conflict: true, trip: g.trip, sha: g.sha }, 409);
      if (g.missing && data.sha) return reply({ ok: false, conflict: true, gone: true }, 409);
    }
    return reply({ ok: false, error: 'GitHub refused to save the trip (' + r.status + ').' }, 502);
  }
  if (data.op === 'trips.delete') {
    const g = await tripGet(env, id);
    if (g.missing) return reply({ ok: true }, 200);
    if (!g.sha) return reply({ ok: false, error: 'GitHub answered ' + g.error + '.' }, 502);
    const r = await gh(env, tripPath(id), { method: 'DELETE', body: JSON.stringify({ message: 'Delete trip ' + id, sha: g.sha, branch: 'main' }) });
    return r.ok ? reply({ ok: true }, 200) : reply({ ok: false, error: 'GitHub refused to delete the trip (' + r.status + ').' }, 502);
  }
  return reply({ ok: false, error: 'Unknown trips request.' }, 400);
}

/* ---------- asking Claude: issues and suggestion files in the private repository ---------- */
const filePath = (p) => '/repos/' + TRIPS_REPO + '/contents/' + p;
// A document arrives as "TPUPLOAD {json}\n<base64>": the file is passed on to GitHub without being parsed here,
// which keeps a large upload inside the free plan's time limit.
async function upload(env, raw) {
  if (!env.TRIPS_TOKEN) return reply({ ok: false, error: 'The relay has no TRIPS_TOKEN secret yet.' }, 501);
  const nl = raw.indexOf('\n');
  let meta;
  try { meta = JSON.parse(raw.slice(9, nl)); } catch (e) { return reply({ ok: false, error: 'The upload was not readable.' }, 400); }
  const b64 = raw.slice(nl + 1);
  if (!b64 || b64.length > MAX_UPLOAD_B64) return reply({ ok: false, error: 'That file is too large (about 4 MB at most).' }, 413);
  const type = String(meta.type || '');
  if (!UPLOAD_TYPES.test(type)) return reply({ ok: false, error: 'Send a PDF, a Word or text document, or a photo.' }, 415);
  const safe = String(meta.name || 'document').normalize('NFKD').replace(/[^\w.\-]+/g, '-').replace(/^-+|-+$/g, '').slice(-60) || 'document';
  const path = 'inbox/' + new Date().toISOString().slice(0, 10) + '-' + Math.random().toString(36).slice(2, 8) + '-' + safe;
  const r = await gh(env, filePath(path), { method: 'PUT', body: '{"message":' + JSON.stringify('Document for a trip request: ' + safe) + ',"branch":"main","content":"' + b64.replace(/[^A-Za-z0-9+/=]/g, '') + '"}' });
  if (!r.ok) return reply({ ok: false, error: 'GitHub refused the document (' + r.status + ').' }, 502);
  return reply({ ok: true, path }, 200);
}
async function asks(env, data) {
  if (!env.TRIPS_TOKEN) return reply({ ok: false, error: 'The relay has no TRIPS_TOKEN secret yet.' }, 501);
  if (data.op === 'ask.list') {
    const [iss, dir, idea] = await Promise.all([
      gh(env, '/repos/' + TRIPS_REPO + '/issues?labels=' + ASK_LABEL + '&state=open&per_page=30'),
      gh(env, filePath('suggestions') + '?ref=main'),
      ideasGet(env),
    ]);
    if (idea.error) return reply({ ok: false, error: 'Could not read the ideas from guests just now.' }, 502);
    const from = new Map(idea.list.map((x) => [x.n, x])), hidden = (n) => from.has(n) && !from.get(n).sent; // still between the guest and Claude
    if (!iss.ok) return reply({ ok: false, error: keyProblem(iss.status) }, 502);
    const pending = (await iss.json()).filter((i) => !i.pull_request && !hidden(i.number)).map((i) => {
      const m = String(i.body || '').match(/^Trip id: (\S+)/m);
      return { number: i.number, title: String(i.title).replace(/^Trip request:\s*/, ''), at: i.created_at, tripId: m ? m[1] : null };
    });
    const suggestions = dir.ok ? (await dir.json()).filter((f) => f.type === 'file' && /^\d+\.json$/.test(f.name)).map((f) => ({ id: f.name.replace(/\.json$/, ''), sha: f.sha })).filter((x) => !hidden(Number(x.id))).map((x) => (from.has(Number(x.id)) ? Object.assign(x, { by: from.get(Number(x.id)).name }) : x)) : [];
    return reply({ ok: true, pending, suggestions }, 200);
  }
  const id = String(data.id || '');
  if (data.op === 'ask.get') {
    if (!/^\d{1,9}$/.test(id)) return reply({ ok: false, error: 'That is not a suggestion.' }, 400);
    const r = await gh(env, filePath('suggestions/' + id + '.json') + '?ref=main');
    if (r.status === 404) return reply({ ok: false, missing: true, error: 'That suggestion is gone.' }, 404);
    if (!r.ok) return reply({ ok: false, error: 'GitHub answered ' + r.status + '.' }, 502);
    const f = await r.json();
    let suggestion;
    try { suggestion = JSON.parse(fromB64(f.content)); } catch (e) { return reply({ ok: false, error: 'Claude\u2019s suggestion could not be read.' }, 502); }
    return reply({ ok: true, suggestion, sha: f.sha }, 200);
  }
  if (data.op === 'ask.done') { // approved, turned down or replaced: note it on the request (Claude learns from these), then clear the file
    if (!/^\d{1,9}$/.test(id)) return reply({ ok: false, error: 'That is not a suggestion.' }, 400);
    const note = String(data.note || '').replace(/\r/g, '').slice(0, 1500);
    const r = await gh(env, filePath('suggestions/' + id + '.json') + '?ref=main');
    if (r.ok) {
      const f = await r.json();
      await gh(env, filePath('suggestions/' + id + '.json'), { method: 'DELETE', body: JSON.stringify({ message: 'Suggestion ' + id + ' answered', sha: f.sha, branch: 'main' }) });
    }
    // A guest's idea: they hear yes, no, or that you asked Claude for something else -- never your reasons.
    await ideasChange(env, (l) => (l.some((x) => x.n === Number(id) && !x.done) ? l.map((x) => (x.n === Number(id) ? Object.assign({}, x, { done: /something different/.test(note) ? 'other' : /^(Saved the check\. )?Applied: |^Used the new plan|^Added the trip/.test(note) ? 'yes' : 'no' }) : x)) : null));
    if (note) await gh(env, '/repos/' + TRIPS_REPO + '/issues/' + id + '/comments', { method: 'POST', body: JSON.stringify({ body: 'From the app: ' + note }) });
    return reply({ ok: true }, 200);
  }
  if (data.op === 'ask.send') {
    const kind = ['new', 'change', 'reply', 'episodes', 'check', 'slides'].includes(data.kind) ? data.kind : 'new';
    const day = Number.isInteger(data.day) && data.day >= 0 && data.day < 60 ? data.day : -1;
    let text = String(data.text || '').replace(/\r/g, '').trim();
    if (text.length > MAX_ITINERARY_TEXT) return reply({ ok: false, error: 'That is too long to send (about 20,000 characters at most).' }, 413);
    const tripId = data.tripId && TRIP_ID.test(String(data.tripId)) ? String(data.tripId) : '';
    if ((kind === 'check' || kind === 'slides') && !tripId) return reply({ ok: false, error: 'Say which trip this is for.' }, 400);
    if (kind === 'episodes' && (!tripId || day < 0)) return reply({ ok: false, error: 'Say which trip and day the episodes are for.' }, 400);
    const file = data.file && /^inbox\/[\w.\-]+$/.test(String(data.file)) ? String(data.file) : '';
    let docText = '';
    if (data.docUrl) {
      const doc = await fetchDoc(data.docUrl);
      if (!doc.ok) return reply({ ok: false, error: doc.error }, 400);
      docText = doc.text;
    }
    if (!text && !file && !docText && kind !== 'episodes' && kind !== 'check' && kind !== 'slides') return reply({ ok: false, error: 'Paste some text, add a document, or give a Google Doc link.' }, 400);
    const open = await gh(env, '/repos/' + TRIPS_REPO + '/issues?labels=' + ASK_LABEL + '&state=open&per_page=' + (MAX_ASKS_OPEN + 1));
    if (!open.ok) return reply({ ok: false, error: keyProblem(open.status) }, 502);
    if ((await open.json()).length >= MAX_ASKS_OPEN) return reply({ ok: false, error: 'There are already ' + MAX_ASKS_OPEN + ' requests waiting for Claude. Try again once some are answered.' }, 429);
    const one = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
    const lines = [
      'Kind: ' + (kind === 'new' ? 'new trip' : kind === 'change' ? 'change to a trip' : kind === 'episodes' ? 'episodes for a day' : kind === 'check' ? 'check the places' : kind === 'slides' ? 'storybook for slides' : 'reply'),
      kind === 'check' && data.auto ? 'Asked by: the automatic check a week before the trip' : null,
      tripId ? 'Trip id: ' + tripId : null,
      kind === 'episodes' ? 'Day: ' + (day + 1) + ' (index ' + day + ' in the trip file)' : null,
      data.tripName ? 'Trip name: ' + one(data.tripName, 60) : null,
      data.replyTo && /^\d{1,9}$/.test(String(data.replyTo)) ? 'Reply to: #' + data.replyTo : null,
      data.from ? 'Sent from: ' + one(data.from, 30) : null,
      file ? 'Document: ' + file : null,
      data.docUrl ? 'Google Doc: ' + one(data.docUrl, 300) : null,
      '',
      text ? 'Message:\n\n' + text : null,
      docText ? '\nGoogle Doc text (fetched by the relay):\n\n' + docText : null,
    ].filter((x) => x != null);
    const title = 'Trip request: ' + (one(data.title, 80) || (kind === 'new' ? 'a new trip' : 'a change'));
    const made = await gh(env, '/repos/' + TRIPS_REPO + '/issues', { method: 'POST', body: JSON.stringify({ title, body: lines.join('\n'), labels: [ASK_LABEL] }) });
    if (!made.ok) return reply({ ok: false, error: 'GitHub refused the request (' + made.status + '). The trips key needs Issues: Read and write.' }, 502);
    const issue = await made.json();
    return reply({ ok: true, number: issue.number }, 200);
  }
  return reply({ ok: false, error: 'Unknown request.' }, 400);
}

/* ---------- what has been listened to: heard.json, { "<episode id>": [1 or 0, when in ms] } ---------- */
const MAX_HEARD = 2000;
function heardItems(o) { // only well-formed marks; a time far ahead (a wrong clock) would win for ever, so it is dropped
  const ok = (v) => Array.isArray(v) && (v[0] === 0 || v[0] === 1) && Number.isFinite(v[1]) && v[1] > 0 && v[1] < Date.now() + 86400000;
  return Object.entries(o && typeof o === 'object' ? o : {}).filter(([id, v]) => /^[a-z0-9][\w.-]{0,119}$/i.test(id) && ok(v)).map(([id, v]) => [id, [v[0], v[1]]]);
}
async function heardSync(env, data) {
  const path = '/repos/' + TRIPS_REPO + '/contents/heard.json';
  for (let tries = 0; tries < 3; tries++) {
    const cur = await gh(env, path + '?ref=main');
    let sha, all = new Map();
    if (cur.ok) {
      const f = await cur.json(); sha = f.sha;
      try { all = new Map(heardItems(JSON.parse(fromB64(f.content)))); } catch (e) { return reply({ ok: false, error: 'The listened list is unreadable.' }, 502); }
    } else if (cur.status !== 404) return reply({ ok: false, error: keyProblem(cur.status) }, 502);
    let changed = false;
    heardItems(data.items).forEach(([id, v]) => {
      const was = all.get(id);
      if (was ? v[1] > was[1] || (v[1] === was[1] && v[0] > was[0]) : all.size < MAX_HEARD) { all.set(id, v); changed = true; }
    });
    const items = Object.fromEntries([...all].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    if (!changed) return reply({ ok: true, items }, 200);
    const body = { message: 'Episodes listened to', content: toB64(JSON.stringify(items, null, 1)), branch: 'main' };
    if (sha) body.sha = sha;
    const r = await gh(env, path, { method: 'PUT', body: JSON.stringify(body) });
    if (r.ok) return reply({ ok: true, items }, 200);
    if (r.status !== 409 && r.status !== 422) return reply({ ok: false, error: 'GitHub refused the listened list (' + r.status + ').' }, 502); // else the other phone saved first: read again
  }
  return reply({ ok: false, error: 'The listened list changed while saving; it will try again.' }, 502);
}

/* ---------- invites: one trip, read-only, for someone without the family code ---------- */
const SHARE_KEY = /^[a-f0-9]{32}$/;
const sharePath = (id) => '/repos/' + TRIPS_REPO + '/contents/shares/' + id + '.json';
async function shareGet(env, id) { // { key, sha }, { missing } or { error }
  const r = await gh(env, sharePath(id) + '?ref=main');
  if (r.status === 404) return { missing: true };
  if (!r.ok) return { error: r.status };
  const f = await r.json();
  let key = '';
  try { key = String(JSON.parse(fromB64(f.content)).key || ''); } catch (e) { /* unreadable: no key */ }
  return { key: SHARE_KEY.test(key) ? key : '', sha: f.sha };
}
async function shares(env, data) {
  const id = String(data.id || '');
  if (!TRIP_ID.test(id)) return reply({ ok: false, error: 'That is not a trip id.' }, 400);
  const cur = await shareGet(env, id);
  if (cur.error) return reply({ ok: false, error: keyProblem(cur.error) }, 502);
  if (data.op === 'share.get') return reply({ ok: true, key: cur.key || '' }, 200);
  if (data.op === 'share.on') {
    if (cur.key) return reply({ ok: true, key: cur.key }, 200); // already on: everyone keeps the same link
    const trip = await tripGet(env, id);
    if (trip.missing) return reply({ ok: false, error: 'This trip is not synced yet. Try again in a minute.' }, 404);
    if (trip.error) return reply({ ok: false, error: 'GitHub answered ' + trip.error + '.' }, 502);
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    const body = { message: 'Invite link for trip ' + id, content: toB64(JSON.stringify({ key })), branch: 'main' };
    if (cur.sha) body.sha = cur.sha;
    const r = await gh(env, sharePath(id), { method: 'PUT', body: JSON.stringify(body) });
    if (r.ok) return reply({ ok: true, key }, 200);
    if (r.status === 409 || r.status === 422) { // the other phone made one at the same moment
      const again = await shareGet(env, id);
      if (again.key) return reply({ ok: true, key: again.key }, 200);
    }
    return reply({ ok: false, error: 'GitHub refused the invite (' + r.status + ').' }, 502);
  }
  if (data.op === 'share.off') {
    if (cur.missing) return reply({ ok: true }, 200);
    const r = await gh(env, sharePath(id), { method: 'DELETE', body: JSON.stringify({ message: 'Stop the invite link for trip ' + id, sha: cur.sha, branch: 'main' }) });
    return r.ok ? reply({ ok: true }, 200) : reply({ ok: false, error: 'GitHub refused to stop the invite (' + r.status + ').' }, 502);
  }
  return reply({ ok: false, error: 'Unknown invite request.' }, 400);
}
// Only the plan itself, field by field, so anything private added to trips later stays out until it is listed here.
const GUEST_STOP = ['id', 'name', 'kind', 'time', 'part', 'dur', 'fixed', 'lat', 'lon', 'where', 'notes', 'status', 'at', 'off', 'url', 'book', 'go', 'check', 'by', 'aka'];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));
function guestCopy(t) {
  return Object.assign(pick(t, ['id', 'name', 'start', 'tz', 'created', 'updated', 'checked']), {
    days: (Array.isArray(t.days) ? t.days : []).map((d) => Object.assign(pick(d, ['id', 'stay']), { stops: ((d && d.stops) || []).map((s) => Object.assign(pick(s, GUEST_STOP), s && Array.isArray(s.rate) && s.rate.length ? { theirs: s.rate } : {})) })), // theirs: the family's rating, kept apart from the guest's own
  });
}
async function guestTrip(env, id, key) {
  const noStore = { 'Cache-Control': 'no-store' };
  const gone = () => reply({ ok: false, gone: true, error: 'This invite link has stopped working.' }, 404, noStore);
  if (!env.TRIPS_TOKEN) return reply({ ok: false, error: 'The relay has no TRIPS_TOKEN secret yet.' }, 501, noStore);
  const share = await shareGet(env, id);
  if (share.error) return reply({ ok: false, error: 'Could not read the trip just now.' }, 502, noStore);
  if (!share.key || !same(share.key, key)) return gone();
  const g = await tripGet(env, id);
  if (g.missing) return gone();
  if (g.error) return reply({ ok: false, error: 'Could not read the trip just now.' }, 502, noStore);
  return reply({ ok: true, trip: guestCopy(g.trip), sha: g.sha, posts: true }, 200, noStore);
}

/* ---------- shared photos and memories, and stops added by guests ---------- */
const POST_ID = /^[pmra][a-z0-9]{8,40}$/, STOP_ID = /^[a-z0-9]{2,40}$/i, ME = /^[a-f0-9]{32}$/;
const MAX_POSTS = 800, MAX_PHOTOS = 400, MAX_PHOTO_B64 = 1400000, MAX_STOPS = 400;
const postsPath = (id) => '/repos/' + TRIPS_REPO + '/contents/posts/' + id + '.json';
// A video is a photo post with a still picture, plus { parts, size, type }: the film itself is in pieces of about 3 MB,
// videos/<trip id>/<photo id>/<piece>, sent before the post ("TPPART {json}\n<base64>"). GitHub takes at most 100 MB a file.
const MAX_PART_B64 = 4200000, MAX_PARTS = 34, MAX_VIDEOS = 1.5e9; // the last is bytes of video for one trip
const VIDEO_TYPE = /^video\/[a-z0-9.+-]{2,40}$/;
const videoDir = (id, pid) => '/repos/' + TRIPS_REPO + '/contents/videos/' + id + '/' + pid;
const partName = (n) => String(n).padStart(2, '0');
const POSTS_V = 2; // tells the app this relay knows videos and posts.move
const photoPath = (id, pid) => '/repos/' + TRIPS_REPO + '/contents/photos/' + id + '/' + pid + '.jpg';
const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n).trim();
async function whoIs(me) { // the phone's secret never leaves here, only this
  if (!ME.test(String(me || ''))) return '';
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(me))));
  return Array.from(h.slice(0, 10), (b) => b.toString(16).padStart(2, '0')).join('');
}
async function postsGet(env, id) {
  const r = await gh(env, postsPath(id) + '?ref=main');
  if (r.status === 404) return { names: {}, posts: [] };
  if (!r.ok) return { error: r.status };
  const f = await r.json();
  try { const j = JSON.parse(fromB64(f.content)); return { names: j.names || {}, posts: Array.isArray(j.posts) ? j.posts : [], sha: f.sha }; } catch (e) { return { error: 'unreadable' }; }
}
// change(list) edits { names, posts } and returns an error reply, false for "nothing to save", or nothing.
async function postsChange(env, id, change) {
  for (let tries = 0; tries < 5; tries++) {
    const cur = await postsGet(env, id);
    if (cur.error) return { res: reply({ ok: false, error: 'Could not read the photos and memories just now.' }, 502) };
    const stop = change(cur);
    if (stop === false) return { cur };
    if (stop) return { res: stop };
    const body = { message: 'Photos and memories for trip ' + id, content: toB64(JSON.stringify({ names: cur.names, posts: cur.posts }, null, 1)), branch: 'main' };
    if (cur.sha) body.sha = cur.sha;
    const r = await gh(env, postsPath(id), { method: 'PUT', body: JSON.stringify(body) });
    if (r.ok) return { cur };
    if (r.status !== 409 && r.status !== 422) return { res: reply({ ok: false, error: 'GitHub refused to save that (' + r.status + ').' }, 502) };
  }
  return { res: reply({ ok: false, error: 'Someone else was saving. It will try again.' }, 503) };
}
const videoBytes = (cur) => cur.posts.reduce((a, p) => a + ((p.video && p.video.size) || 0), 0);
async function videoParts(env, id, pid) { // [{ name, size, sha }], [] when there are none, or null when GitHub is busy
  const r = await gh(env, videoDir(id, pid) + '?ref=main');
  if (r.status === 404) return [];
  if (!r.ok) return null;
  const l = await r.json(); return Array.isArray(l) ? l : null;
}
const postsOut = (cur, by) => cur.posts.map((p) => ({ id: p.id, stop: p.stop, kind: p.kind, text: p.text, at: p.at, time: p.time, what: p.what, video: p.video, name: p.anon ? '' : cur.names[p.by] || (p.guest ? 'a guest' : ''), mine: !!by && p.by === by }));
// data: { op, me, name, ... }; family: true when it came with the family code.
async function posts(env, id, data, family, b64) {
  const by = await whoIs(data.me), name = oneLine(data.name, 30);
  if (!by) return reply({ ok: false, error: 'This phone has no name key. Update the app.' }, 400);
  if (data.op === 'posts.list') {
    // A new name shows on everything this phone added before, too.
    const done = await postsChange(env, id, (cur) => { if (!name || !cur.names[by] || cur.names[by] === name) return false; cur.names[by] = name; });
    return done.res || reply({ ok: true, v: POSTS_V, posts: postsOut(done.cur, by) }, 200);
  }
  const pid = String(data.id || '');
  if (data.op === 'stop.put' || data.op === 'stop.del') return family ? reply({ ok: false, error: 'Stops are saved with the trip.' }, 400) : guestStop(env, id, data, by, name);
  if (/^idea\./.test(data.op || '')) return family ? reply({ ok: false, error: 'Ask Claude directly.' }, 400) : ideas(env, id, data, by, name);
  if (!POST_ID.test(pid)) return reply({ ok: false, error: 'That is not a photo or a memory.' }, 400);
  if (data.op === 'posts.photo') {
    const cur = await postsGet(env, id);
    if (cur.error) return reply({ ok: false, error: 'Could not read that photo just now.' }, 502);
    if (!cur.posts.some((p) => p.id === pid && p.kind === 'photo')) return reply({ ok: false, missing: true, error: 'That photo was removed.' }, 404);
    const r = await gh(env, photoPath(id, pid) + '?ref=main', { accept: 'application/vnd.github.raw+json' });
    if (!r.ok) return reply({ ok: false, missing: r.status === 404, error: 'Could not read that photo just now.' }, r.status === 404 ? 404 : 502);
    return new Response(r.body, { status: 200, headers: { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': SITE, 'Vary': 'Origin' } });
  }
  if (data.op === 'posts.part') { // one piece of a video, before its post
    const n = data.n, parts = data.parts;
    if (pid[0] !== 'p' || !Number.isInteger(n) || !Number.isInteger(parts) || n < 0 || n >= parts) return reply({ ok: false, error: 'That is not a video.' }, 400);
    if (parts > MAX_PARTS || !b64 || b64.length > MAX_PART_B64) return reply({ ok: false, error: 'That video is too big.' }, 413);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return reply({ ok: false, error: 'That is not a video.' }, 415);
    if (n === 0) {
      const cur = await postsGet(env, id);
      if (cur.error) return reply({ ok: false, error: 'Could not save that video just now.' }, 502);
      if (videoBytes(cur) + (Number(data.size) || 0) > MAX_VIDEOS) return reply({ ok: false, full: true, error: 'This trip has no room for more videos.' }, 413);
    }
    let r;
    for (let tries = 0; tries < 3; tries++) {
      r = await gh(env, videoDir(id, pid) + '/' + partName(n), { method: 'PUT', body: '{"message":"Video for trip ' + id + '","branch":"main","content":"' + b64 + '"}' });
      if (r.status !== 409) break;
    }
    if (!r.ok && r.status !== 422) return reply({ ok: false, error: 'GitHub refused the video (' + r.status + ').' }, 502); // 422: already there
    return reply({ ok: true }, 200);
  }
  if (data.op === 'posts.video') { // one piece back
    const cur = await postsGet(env, id);
    if (cur.error) return reply({ ok: false, error: 'Could not read that video just now.' }, 502);
    const p = cur.posts.find((x) => x.id === pid && x.video);
    if (!p || !Number.isInteger(data.n) || data.n < 0 || data.n >= p.video.parts) return reply({ ok: false, missing: true, error: 'That video was removed.' }, 404);
    const r = await gh(env, videoDir(id, pid) + '/' + partName(data.n) + '?ref=main', { accept: 'application/vnd.github.raw+json' });
    if (!r.ok) return reply({ ok: false, missing: r.status === 404, error: 'Could not read that video just now.' }, r.status === 404 ? 404 : 502);
    return new Response(r.body, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': SITE, 'Vary': 'Origin' } });
  }
  if (data.op === 'posts.add') { // also saves a change to a memory this phone added
    const photo = pid[0] === 'p', stop = String(data.stop || ''), text = photo ? '' : String(data.text || '').trim().slice(0, 1000);
    if (!STOP_ID.test(stop) || (!photo && !text)) return reply({ ok: false, error: 'There is nothing to save.' }, 400);
    const check = (cur) => {
      const was = cur.posts.find((p) => p.id === pid);
      if (was) return was.by === by ? null : reply({ ok: false, error: 'Someone else added that.' }, 403);
      if (cur.posts.length >= MAX_POSTS || (photo && cur.posts.filter((p) => p.kind === 'photo').length >= MAX_PHOTOS)) return reply({ ok: false, full: true, error: 'This trip is full. Remove some photos first.' }, 413);
      return null;
    };
    let video = null;
    if (photo) {
      const cur = await postsGet(env, id);
      if (cur.error) return reply({ ok: false, error: 'Could not save that photo just now.' }, 502);
      const no = check(cur); if (no) return no;
      if (cur.posts.some((p) => p.id === pid)) return data.moved === true ? posts(env, id, Object.assign({}, data, { op: 'posts.move' }), family) : reply({ ok: true, v: POSTS_V, posts: postsOut(cur, by) }, 200); // sent before; the answer got lost
      if (data.video) { // every piece must be here first; "next" says which one is not
        const want = Number(data.video.parts), type = String(data.video.type || '');
        if (!Number.isInteger(want) || want < 1 || want > MAX_PARTS || !VIDEO_TYPE.test(type)) return reply({ ok: false, error: 'That is not a video.' }, 415);
        const have = await videoParts(env, id, pid);
        if (!have) return reply({ ok: false, error: 'Could not save that video just now.' }, 502);
        for (let n = 0; n < want; n++) if (!have.some((f) => f.name === partName(n))) return reply({ ok: false, next: n, error: 'Part of the video is missing.' }, 409);
        video = { parts: want, size: have.reduce((a, f) => a + (f.size || 0), 0), type };
        if (videoBytes(cur) + video.size > MAX_VIDEOS) return reply({ ok: false, full: true, error: 'This trip has no room for more videos.' }, 413);
      }
      if (!b64 || b64.length > MAX_PHOTO_B64) return reply({ ok: false, error: 'That photo is too large.' }, 413);
      if (!b64.startsWith('/9j/') || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return reply({ ok: false, error: 'That is not a JPEG photo.' }, 415);
      let r;
      for (let tries = 0; tries < 3; tries++) {
        r = await gh(env, photoPath(id, pid), { method: 'PUT', body: '{"message":"Photo for trip ' + id + '","branch":"main","content":"' + b64 + '"}' });
        if (r.status !== 409) break;
      }
      if (!r.ok && r.status !== 422) return reply({ ok: false, error: 'GitHub refused the photo (' + r.status + ').' }, 502); // 422: already there
    }
    const done = await postsChange(env, id, (cur) => {
      const no = check(cur); if (no) return no;
      const was = cur.posts.find((p) => p.id === pid);
      if (name) cur.names[by] = name;
      if (was) { was.text = text; if (data.moved === true) was.stop = stop; return undefined; }
      const at = Number.isFinite(data.at) && data.at > 0 && data.at < Date.now() + 86400000 ? data.at : Date.now();
      cur.posts.push(Object.assign({ id: pid, stop, kind: photo ? 'photo' : pid[0] === 'r' ? 'rate' : pid[0] === 'a' ? 'act' : 'memo', text, at, by }, pid[0] === 'a' ? { time: /^\d{2}:\d{2}$/.test(data.time || '') ? data.time : '', what: /^[a-z]{3,12}$/.test(data.what || '') ? data.what : 'sight' } : {}, video ? { video } : {}, family ? {} : { guest: true }, data.anon === true ? { anon: true } : {}));
      return undefined;
    });
    return done.res || reply({ ok: true, v: POSTS_V, posts: postsOut(done.cur, by) }, 200);
  }
  if (data.op === 'posts.del') {
    let photo = false;
    const done = await postsChange(env, id, (cur) => {
      const p = cur.posts.find((x) => x.id === pid);
      if (!p) { photo = pid[0] === 'p'; return false; } // perhaps a video that was only partly sent
      if (!family && p.by !== by) return reply({ ok: false, error: 'Only the person who added it can remove it.' }, 403);
      photo = p.kind === 'photo'; cur.posts = cur.posts.filter((x) => x !== p);
      return undefined;
    });
    if (done.res) return done.res;
    if (photo) { // it is off the list already, so nobody can open it; the file goes too
      const f = await gh(env, photoPath(id, pid) + '?ref=main');
      if (f.ok) { const { sha } = await f.json(); await gh(env, photoPath(id, pid), { method: 'DELETE', body: JSON.stringify({ message: 'Remove a photo from trip ' + id, sha, branch: 'main' }) }); }
      for (const x of (await videoParts(env, id, pid)) || []) await gh(env, videoDir(id, pid) + '/' + x.name, { method: 'DELETE', body: JSON.stringify({ message: 'Remove a video from trip ' + id, sha: x.sha, branch: 'main' }) });
    }
    return reply({ ok: true, v: POSTS_V, posts: postsOut(done.cur, by) }, 200);
  }
  if (data.op === 'posts.move') { // added to the wrong stop: it goes to another one. The family can move anything.
    const stop = String(data.stop || '');
    if (!STOP_ID.test(stop) || pid[0] === 'a') return reply({ ok: false, error: 'That cannot be moved.' }, 400);
    const done = await postsChange(env, id, (cur) => {
      const p = cur.posts.find((x) => x.id === pid);
      if (!p || p.stop === stop) return false;
      if (!family && p.by !== by) return reply({ ok: false, error: 'Only the person who added it can move it.' }, 403);
      p.stop = stop; return undefined;
    });
    return done.res || reply({ ok: true, v: POSTS_V, posts: postsOut(done.cur, by) }, 200);
  }
  return reply({ ok: false, error: 'Unknown request.' }, 400);
}
// Guests' ideas: ideas.json lists { n: the request's number, trip, by, name, text, at, sent, done }.
const ideasPath = '/repos/' + TRIPS_REPO + '/contents/ideas.json', MAX_IDEAS = 4;
async function ideasGet(env) {
  const r = await gh(env, ideasPath + '?ref=main');
  if (r.status === 404) return { list: [] };
  if (!r.ok) return { error: r.status };
  const f = await r.json();
  try { const j = JSON.parse(fromB64(f.content)); return { list: Array.isArray(j.ideas) ? j.ideas : [], sha: f.sha }; } catch (e) { return { error: 'unreadable' }; }
}
async function ideasChange(env, change) { // change(list) gives the new list, or null for "nothing to save". True when it is saved.
  for (let tries = 0; tries < 5; tries++) {
    const cur = await ideasGet(env); if (cur.error) return false;
    const next = change(cur.list); if (!next) return true;
    const r = await gh(env, ideasPath, { method: 'PUT', body: JSON.stringify(Object.assign({ message: 'Ideas from guests', content: toB64(JSON.stringify({ ideas: next.slice(-200) }, null, 1)), branch: 'main' }, cur.sha ? { sha: cur.sha } : {})) });
    if (r.ok) return true;
    if (r.status !== 409 && r.status !== 422) return false;
  }
  return false;
}
async function dropSuggestion(env, n) {
  const r = await gh(env, filePath('suggestions/' + n + '.json') + '?ref=main');
  if (r.ok) { const { sha } = await r.json(); await gh(env, filePath('suggestions/' + n + '.json'), { method: 'DELETE', body: JSON.stringify({ message: 'Suggestion ' + n + ' answered', sha, branch: 'main' }) }); }
}
async function ideas(env, id, data, by, name) {
  const cur = await ideasGet(env), busy = () => reply({ ok: false, error: 'Could not reach the ideas just now. Try again.' }, 502);
  if (cur.error) return busy();
  const mine = cur.list.filter((x) => x.trip === id && x.by === by), n = Number(data.n), one = mine.find((x) => x.n === n);
  if (data.op === 'idea.list') {
    const out = await Promise.all(mine.map(async (x) => {
      const o = { n: x.n, text: x.text, at: x.at, sent: !!x.sent, done: x.done || '' };
      if (x.done || x.sent) return o;
      const r = await gh(env, filePath('suggestions/' + x.n + '.json') + '?ref=main');
      if (r.ok) try {
        const s = JSON.parse(fromB64((await r.json()).content));
        o.answer = { summary: String(s.summary || '').slice(0, 1500), questions: (Array.isArray(s.questions) ? s.questions : []).slice(0, 10).map((q) => String(q).slice(0, 400)), ops: (Array.isArray(s.ops) ? s.ops : []).slice(0, 60) };
      } catch (e) { /* not ready */ }
      return o;
    }));
    return reply({ ok: true, ideas: out }, 200);
  }
  if (data.op === 'idea.ask') {
    const text = String(data.text || '').replace(/\r/g, '').trim();
    if (!text) return reply({ ok: false, error: 'Write your idea first.' }, 400);
    if (text.length > 3000) return reply({ ok: false, error: 'That is too long. Make it shorter.' }, 413);
    const old = mine.find((x) => x.n === Number(data.replyTo) && !x.sent && !x.done);
    if (mine.filter((x) => !x.done && x !== old).length >= MAX_IDEAS || cur.list.filter((x) => x.trip === id && !x.done && x !== old).length >= 12) return reply({ ok: false, error: 'There are enough ideas waiting. Try again once some are answered.' }, 429);
    const open = await gh(env, '/repos/' + TRIPS_REPO + '/issues?labels=' + ASK_LABEL + '&state=open&per_page=' + (MAX_ASKS_OPEN + 1));
    if (!open.ok) return busy();
    if ((await open.json()).length >= MAX_ASKS_OPEN) return reply({ ok: false, error: 'Claude is busy. Try again in a while.' }, 429);
    const made = await gh(env, '/repos/' + TRIPS_REPO + '/issues', { method: 'POST', body: JSON.stringify({
      title: 'Trip request: idea from ' + (name || 'a guest'), labels: [ASK_LABEL],
      body: ['Kind: ' + (old ? 'reply' : 'change to a trip'), 'Asked by: a guest' + (name ? ', ' + name : ''), 'Trip id: ' + id, old ? 'Reply to: #' + old.n : null, '', 'Message:\n\n' + text].filter((x) => x != null).join('\n'),
    }) });
    if (!made.ok) return reply({ ok: false, error: 'Could not send that just now. Try again.' }, 502);
    const { number } = await made.json();
    const saved = await ideasChange(env, (l) => l.filter((x) => !old || x.n !== old.n).concat({ n: number, trip: id, by, name: name || 'a guest', text: text.slice(0, 300), at: Date.now() }));
    if (!saved) return busy();
    if (old) await dropSuggestion(env, old.n);
    return reply({ ok: true, n: number }, 200);
  }
  if (!one) return reply({ ok: false, missing: true, error: 'That idea is gone.' }, 404);
  if (data.op === 'idea.send') {
    const r = await gh(env, filePath('suggestions/' + n + '.json') + '?ref=main');
    if (!r.ok) return reply({ ok: false, error: 'Claude has not answered yet.' }, 409);
    return (await ideasChange(env, (l) => l.map((x) => (x.n === n ? Object.assign({}, x, { sent: true }) : x)))) ? reply({ ok: true }, 200) : busy();
  }
  if (data.op === 'idea.drop') {
    if (one.sent && !one.done) return reply({ ok: false, error: 'It is already with the trip planners.' }, 409);
    if (!(await ideasChange(env, (l) => l.filter((x) => x.n !== n)))) return busy();
    if (!one.done) await dropSuggestion(env, n);
    return reply({ ok: true }, 200);
  }
  return reply({ ok: false, error: 'Unknown request.' }, 400);
}
// A guest's stop goes into the trip, marked with who added it (by: the name, byId: that phone). Only plain plan fields
// are taken, and a stop that phone did not add is never touched.
function plainStop(s) {
  const n = (v) => (Number.isFinite(v) ? v : null), o = (v) => (v && typeof v === 'object' ? v : null), go = o(s.go);
  return {
    name: oneLine(s.name, 80) || 'Untitled stop', kind: /^[a-z]{3,12}$/.test(s.kind || '') ? s.kind : 'sight',
    time: /^\d{2}:\d{2}$/.test(s.time || '') ? s.time : '', part: /^[a-z]{0,12}$/.test(s.part || '') ? s.part || '' : '',
    dur: Math.max(0, Math.min(1440, Math.round(n(s.dur) || 0))), fixed: s.fixed === true, lat: n(s.lat), lon: n(s.lon),
    where: oneLine(s.where, 200), notes: String(s.notes || '').slice(0, 1000), url: /^https?:\/\/[^\s"<>]+$/i.test(s.url || '') ? String(s.url).slice(0, 500) : '',
    book: s.book === 'needed' || s.book === 'recommended' ? s.book : '',
    go: go ? { mode: oneLine(go.mode, 12), min: n(go.min) || 0, how: oneLine(go.how, 200) } : null,
  };
}
async function guestStop(env, id, data, by, name) {
  const s = data.stop && typeof data.stop === 'object' ? data.stop : {}, sid = String(s.id || '');
  if (!STOP_ID.test(sid)) return reply({ ok: false, error: 'That is not a stop.' }, 400);
  for (let tries = 0; tries < 5; tries++) {
    const g = await tripGet(env, id);
    if (g.missing) return reply({ ok: false, gone: true, error: 'This invite link has stopped working.' }, 404);
    if (g.error || !Array.isArray(g.trip.days)) return reply({ ok: false, error: 'Could not read the trip just now.' }, 502);
    const trip = g.trip, before = JSON.stringify(trip.days), days = trip.days, at = days.findIndex((d) => (d.stops || []).some((x) => x.id === sid));
    const was = at >= 0 ? days[at].stops.find((x) => x.id === sid) : null;
    if (was && was.byId !== by) return reply({ ok: false, error: 'Only the person who added it can change it.' }, 403);
    if (!was && (data.op === 'stop.del' || !data.fresh)) return reply({ ok: true, missing: true }, 200); // the family took it out: it stays out
    if (data.op === 'stop.del') days[at].stops = days[at].stops.filter((x) => x !== was);
    else {
      if (!was && days.reduce((a, d) => a + (d.stops || []).length, 0) >= MAX_STOPS) return reply({ ok: false, error: 'This trip has no room for more stops.' }, 413);
      const to = days.find((d) => d.id === data.day) || (was ? days[at] : days[days.length - 1]);
      const item = was ? Object.assign(was, plainStop(s)) : Object.assign({ id: sid }, plainStop(s), { status: 'todo', at: null, check: null, by: name || 'a guest', byId: by });
      if (was && name) item.by = name;
      if (!was || days[at] !== to) {
        if (was) days[at].stops = days[at].stops.filter((x) => x !== was);
        const k = (to.stops = to.stops || []).findIndex((x) => x.id === data.after);
        to.stops.splice(k >= 0 ? k + 1 : data.after ? to.stops.length : 0, 0, item);
      }
    }
    if (JSON.stringify(days) === before) return reply({ ok: true }, 200);
    trip.updated = Date.now();
    const text = JSON.stringify(trip, null, 1);
    if (text.length > MAX_TRIP) return reply({ ok: false, error: 'This trip is too large to save.' }, 413);
    const r = await gh(env, tripPath(id), { method: 'PUT', body: JSON.stringify({ message: 'Trip: a guest ' + (data.op === 'stop.del' ? 'removed a stop' : 'saved a stop') + ' (' + (name || 'no name') + ')', content: toB64(text), sha: g.sha, branch: 'main' }) });
    if (r.ok) return reply({ ok: true }, 200);
    if (r.status !== 409 && r.status !== 422) return reply({ ok: false, error: 'GitHub refused to save the stop (' + r.status + ').' }, 502);
  }
  return reply({ ok: false, error: 'Someone else was saving. It will try again.' }, 503);
}
// The words of a request, or a photo: its details on the first line and the picture after it, passed on without being parsed.
function readPost(raw) {
  try {
    const part = raw.startsWith('TPPART ');
    if (!part && !raw.startsWith('TPPHOTO ')) return { data: JSON.parse(raw) };
    const nl = raw.indexOf('\n');
    if (part) return { data: Object.assign(JSON.parse(raw.slice(7, nl)), { op: 'posts.part' }), b64: raw.slice(nl + 1) };
    return { data: Object.assign(JSON.parse(raw.slice(8, nl)), { op: 'posts.add' }), b64: raw.slice(nl + 1) };
  } catch (e) { return null; }
}
async function guestPost(env, id, key, req) {
  if (!env.TRIPS_TOKEN) return reply({ ok: false, error: 'The relay has no TRIPS_TOKEN secret yet.' }, 501);
  const share = await shareGet(env, id);
  if (share.error) return reply({ ok: false, error: 'Could not reach the trip just now.' }, 502);
  if (!share.key || !same(share.key, key)) return reply({ ok: false, gone: true, error: 'This invite link has stopped working.' }, 404);
  if (Number(req.headers.get('Content-Length')) > MAX_PART_B64 + 4000) return reply({ ok: false, error: 'That is too large.' }, 413);
  const got = readPost(await req.text());
  if (!got || !got.data || typeof got.data !== 'object') return reply({ ok: false, error: 'The request was not readable.' }, 400);
  return posts(env, id, got.data, false, got.b64);
}

/* ---------- calendars: .ics files in the private repository, served to subscribed calendar apps ---------- */
const calPath = (key) => '/repos/' + TRIPS_REPO + '/contents/calendars/' + key + '.ics';
async function calPut(env, data) {
  if (!env.TRIPS_TOKEN) return reply({ ok: false, error: 'The relay has no TRIPS_TOKEN secret yet.' }, 501);
  const key = String(data.key || ''), ics = String(data.ics || '');
  if (!CAL_KEY.test(key)) return reply({ ok: false, error: 'That is not a calendar key.' }, 400);
  if (!/^BEGIN:VCALENDAR\r?\n/.test(ics) || !/END:VCALENDAR\s*$/.test(ics)) return reply({ ok: false, error: 'That is not a calendar.' }, 400);
  if (ics.length > MAX_TRIP) return reply({ ok: false, error: 'This calendar is too large.' }, 413);
  for (let tries = 0; tries < 2; tries++) {
    const cur = await gh(env, calPath(key) + '?ref=main');
    let sha;
    if (cur.ok) {
      const f = await cur.json();
      if (fromB64(f.content) === ics) return reply({ ok: true, same: true }, 200); // the other phone already sent it
      sha = f.sha;
    } else if (cur.status !== 404) return reply({ ok: false, error: 'GitHub answered ' + cur.status + '.' }, 502);
    const body = { message: 'Calendar for a trip', content: toB64(ics), branch: 'main' };
    if (sha) body.sha = sha;
    const r = await gh(env, calPath(key), { method: 'PUT', body: JSON.stringify(body) });
    if (r.ok) return reply({ ok: true }, 200);
    if (r.status !== 409 && r.status !== 422) return reply({ ok: false, error: 'GitHub refused the calendar (' + r.status + ').' }, 502);
  }
  return reply({ ok: false, error: 'The calendar changed while saving; it will try again.' }, 502);
}
async function calFeed(env, key) {
  const text = (body, status) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (!env.TRIPS_TOKEN) return text('Calendars are not set up on this relay.', 501);
  const r = await gh(env, calPath(key) + '?ref=main');
  if (r.status === 404) return text('No such calendar.', 404);
  if (!r.ok) return text('Could not read the calendar just now.', 502);
  const f = await r.json();
  return new Response(fromB64(f.content), {
    status: 200,
    headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, max-age=300', 'Content-Disposition': 'inline; filename="trip.ics"' },
  });
}

/* ---------- Google Calendar: each trip gets a calendar of its own in the family's Google account ----------
 * The app sends the stops as events; the relay makes the calendar the first time (remembered in
 * calendars/<key>.google.json in the private repository), then adds, changes and removes events so the calendar
 * matches. Google shows the change at once, with no subscription link and no waiting for Google to re-read a feed.
 * Each event's id comes from its stop, and carries a signature, so only what changed is sent. Events someone adds to
 * the calendar by hand are left alone. All the writes go in Google's batch request (50 to a request). */
const G_API = 'https://www.googleapis.com/calendar/v3';
const gReady = (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN && env.TRIPS_TOKEN);
const gErr = (message, status) => Object.assign(new Error(message), { status: status || 502 });
let gTok = null; // the access token, kept while this Worker instance lives
async function gToken(env) {
  if (gTok && gTok.until > Date.now() + 60000) return gTok.token;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' }).toString(),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw gErr(j.error === 'invalid_grant' ? 'Google no longer accepts the relay\u2019s key. Make a new GOOGLE_REFRESH_TOKEN (see relay/README.md).' : 'Google refused the relay\u2019s key (' + r.status + ').');
  }
  gTok = { token: j.access_token, until: Date.now() + (j.expires_in || 3600) * 1000 };
  return gTok.token;
}
async function gFetch(env, url, init) {
  const token = await gToken(env);
  const headers = Object.assign({ 'Authorization': 'Bearer ' + token }, init && init.json ? { 'Content-Type': 'application/json' } : {}, (init && init.headers) || {});
  return fetch(url.startsWith('https:') ? url : G_API + url, { method: (init && init.method) || 'GET', headers, body: init && init.json ? JSON.stringify(init.json) : init && init.body });
}
const gMapPath = (key) => '/repos/' + TRIPS_REPO + '/contents/calendars/' + key + '.google.json';
async function gMapGet(env, key) {
  const r = await gh(env, gMapPath(key) + '?ref=main');
  if (r.status === 404) return { map: null };
  if (!r.ok) throw gErr('GitHub answered ' + r.status + '.');
  const f = await r.json();
  try { return { map: JSON.parse(fromB64(f.content)), sha: f.sha }; } catch (e) { return { map: null, sha: f.sha }; }
}
async function gMapPut(env, key, map, sha) {
  const body = { message: 'Google calendar for a trip', content: toB64(JSON.stringify(map)), branch: 'main' };
  if (sha) body.sha = sha;
  return gh(env, gMapPath(key), { method: 'PUT', body: JSON.stringify(body) });
}
async function gMapDrop(env, key, sha) {
  if (sha) await gh(env, gMapPath(key), { method: 'DELETE', body: JSON.stringify({ message: 'Google calendar removed', sha, branch: 'main' }) });
}
function gHash(t) {
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
  return h.toString(36) + '.' + t.length;
}
const gWhen = (t) => { const ms = Date.parse(String(t || '')); return isNaN(ms) ? null : new Date(ms).toISOString(); };
// One event from the app, checked and turned into what Google takes.
function gEvent(e, tz) {
  if (!e || typeof e !== 'object' || !/^[a-v0-9]{5,1000}$/.test(String(e.id || ''))) return null;
  const start = gWhen(e.start), end = gWhen(e.end);
  if (!start || !end) return null;
  const alarm = [10, 30, 60].includes(e.alarm) ? e.alarm : 0;
  const body = {
    id: String(e.id),
    summary: String(e.summary || 'Stop').slice(0, 300),
    location: String(e.location || '').slice(0, 500),
    description: String(e.description || '').slice(0, 6000),
    start: { dateTime: start, timeZone: tz },
    end: { dateTime: end < start ? start : end, timeZone: tz },
    reminders: alarm ? { useDefault: false, overrides: [{ method: 'popup', minutes: alarm }] } : { useDefault: false },
    status: 'confirmed',
  };
  body.extendedProperties = { private: { pp: '1', sig: gHash(JSON.stringify(body)) } };
  return body;
}
// Sends writes in Google batch requests; answers how many did not go through.
async function gBatch(env, calls) {
  let failed = 0;
  for (let i = 0; i < calls.length; i += 50) {
    const part = calls.slice(i, i + 50), b = 'pp_batch_' + Date.now().toString(36) + '_' + i;
    const body = part.map(([method, path, json], k) => '--' + b + '\r\nContent-Type: application/http\r\nContent-ID: <c' + k + '>\r\n\r\n'
      + method + ' /calendar/v3' + path + ' HTTP/1.1\r\n'
      + (json ? 'Content-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(json) + '\r\n' : '\r\n')).join('') + '--' + b + '--\r\n';
    const r = await gFetch(env, 'https://www.googleapis.com/batch/calendar/v3', { method: 'POST', headers: { 'Content-Type': 'multipart/mixed; boundary=' + b }, body });
    if (!r.ok) { failed += part.length; continue; }
    const codes = Array.from((await r.text()).matchAll(/^HTTP\/1\.1 (\d{3})/gm), (m) => +m[1]);
    failed += part.length - codes.filter((c) => c < 300 || c === 404 || c === 410).length; // 404/410: already gone
  }
  return failed;
}
async function gcalSync(env, data) {
  if (!gReady(env)) return reply({ ok: false, error: 'Google Calendar is not set up on this relay.' }, 501);
  const key = String(data.key || '');
  if (!CAL_KEY.test(key)) return reply({ ok: false, error: 'That is not a calendar key.' }, 400);
  if (!Array.isArray(data.events) || data.events.length > 400) return reply({ ok: false, error: 'That is not a list of stops.' }, 400);
  let tz = String(data.tz || 'UTC');
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch (e) { tz = 'UTC'; }
  const name = String(data.name || 'Trip').replace(/[\r\n]+/g, ' ').slice(0, 100);
  const evs = data.events.map((e) => gEvent(e, tz)).filter(Boolean);
  try {
    let { map, sha } = await gMapGet(env, key);
    if (!map || !map.id) {
      if (!evs.length) return reply({ ok: true, none: true }, 200); // nothing in Google to empty
      const made = await gFetch(env, '/calendars', { method: 'POST', json: { summary: name, timeZone: tz, description: 'From The P&P Travels. The app keeps this calendar up to date, so changes made here are replaced.' } });
      if (!made.ok) throw gErr('Google would not make the calendar (' + made.status + ').');
      const cal = await made.json();
      const put = await gMapPut(env, key, { id: cal.id, name }, sha);
      if (put.ok) { map = { id: cal.id, name }; sha = ((await put.json()).content || {}).sha; } else {
        // The other phone made one at the same moment: keep theirs.
        await gFetch(env, '/calendars/' + encodeURIComponent(cal.id), { method: 'DELETE' });
        ({ map, sha } = await gMapGet(env, key));
        if (!map || !map.id) throw gErr('The calendar changed while saving; it will try again.');
      }
    } else if (data.name && map.name !== name) {
      const r = await gFetch(env, '/calendars/' + encodeURIComponent(map.id), { method: 'PATCH', json: { summary: name, timeZone: tz } });
      if (r.status === 404 || r.status === 410) { await gMapDrop(env, key, sha); return reply({ ok: true, gone: true }, 200); }
      if (r.ok) { map.name = name; const put = await gMapPut(env, key, map, sha); if (put.ok) sha = ((await put.json()).content || {}).sha; }
    }
    const base = '/calendars/' + encodeURIComponent(map.id) + '/events';
    const have = new Map();
    let page = '';
    do {
      const r = await gFetch(env, base + '?showDeleted=true&maxResults=2500' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
      if (r.status === 404 || r.status === 410) { await gMapDrop(env, key, sha); return reply({ ok: true, gone: true }, 200); } // removed in Google
      if (!r.ok) throw gErr('Google would not list the calendar (' + r.status + ').');
      const j = await r.json();
      (j.items || []).forEach((x) => have.set(x.id, x));
      page = j.nextPageToken || '';
    } while (page);
    const calls = [];
    evs.forEach((e) => {
      const cur = have.get(e.id);
      have.delete(e.id);
      if (!cur) calls.push(['POST', base, e]);
      else if (cur.status === 'cancelled' || ((cur.extendedProperties || {}).private || {}).sig !== e.extendedProperties.private.sig) calls.push(['PUT', base + '/' + e.id, e]);
    });
    have.forEach((x) => { if (x.status !== 'cancelled' && ((x.extendedProperties || {}).private || {}).pp === '1') calls.push(['DELETE', base + '/' + x.id]); });
    const failed = await gBatch(env, calls);
    if (failed) return reply({ ok: false, error: 'Google did not take ' + failed + ' of ' + calls.length + ' changes. It will try again.' }, 502);
    return reply({ ok: true, changed: calls.length }, 200);
  } catch (e) {
    return reply({ ok: false, error: e.message || 'Google Calendar did not answer.' }, e.status || 502);
  }
}
// "Stop the calendar": the trip's Google calendar is removed.
async function gcalDrop(env, data) {
  if (!gReady(env)) return reply({ ok: false, error: 'Google Calendar is not set up on this relay.' }, 501);
  const key = String(data.key || '');
  if (!CAL_KEY.test(key)) return reply({ ok: false, error: 'That is not a calendar key.' }, 400);
  try {
    const { map, sha } = await gMapGet(env, key);
    if (map && map.id) {
      const r = await gFetch(env, '/calendars/' + encodeURIComponent(map.id), { method: 'DELETE' });
      if (!r.ok && r.status !== 404 && r.status !== 410) throw gErr('Google would not remove the calendar (' + r.status + ').');
    }
    await gMapDrop(env, key, sha);
    return reply({ ok: true }, 200);
  } catch (e) {
    return reply({ ok: false, error: e.message || 'Google Calendar did not answer.' }, e.status || 502);
  }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return reply(null, 204);
    if (req.method === 'GET' || req.method === 'HEAD') {
      const m = new URL(req.url).pathname.match(/^\/cal\/([a-z0-9]{24,48})\.ics$/);
      if (m) return calFeed(env, m[1]);
      const g = new URL(req.url).pathname.match(/^\/trip\/([a-z0-9]{6,40})\/([a-f0-9]{32})$/i);
      if (g) return guestTrip(env, g[1], g[2]);
    }
    if (req.method !== 'POST') return reply({ ok: true, service: 'travel-podcasts relay' }, 200);

    const origin = req.headers.get('Origin');
    if (origin && origin !== SITE) return reply({ ok: false, error: 'This address only accepts requests from the Travel Podcasts app.' }, 403);
    const guest = new URL(req.url).pathname.match(/^\/trip\/([a-z0-9]{6,40})\/([a-f0-9]{32})$/i);
    if (guest) return guestPost(env, guest[1], guest[2], req); // an invite link: this trip only, never anything below
    if (!env.TRIPS_TOKEN || !env.FAMILY_CODE) return reply({ ok: false, error: 'The relay is not finished: TRIPS_TOKEN and FAMILY_CODE must both be set as secrets.' }, 500);
    if (!same(req.headers.get('X-Family-Code'), env.FAMILY_CODE)) return reply({ ok: false, error: 'The family code is wrong.' }, 401);

    let data, raw;
    try { raw = await req.text(); } catch (e) { return reply({ ok: false, error: 'The request was not readable.' }, 400); }
    if (raw.startsWith('TPUPLOAD ')) return upload(env, raw);
    const got = readPost(raw);
    if (!got) return reply({ ok: false, error: 'The request was not readable.' }, 400);
    data = got.data;
    if (data && typeof data.op === 'string' && data.op.startsWith('posts.')) {
      return TRIP_ID.test(String(data.trip || '')) ? posts(env, String(data.trip), data, true, got.b64) : reply({ ok: false, error: 'That is not a trip id.' }, 400);
    }
    // The Test button also asks for "test": try the GitHub key for real. Plain pings are frequent, so they skip it.
    if (data && data.ping && data.test) {
      const r = await gh(env, '/repos/' + TRIPS_REPO + '/issues?per_page=1');
      if (!r.ok) return reply({ ok: false, error: keyProblem(r.status) }, 502);
    }
    if (data && data.ping) return reply({ ok: true, message: 'Connected.', keyTested: !!data.test, feedback: true, trips: !!env.TRIPS_TOKEN, asks: !!env.TRIPS_TOKEN, episodes: !!env.TRIPS_TOKEN, check: !!env.TRIPS_TOKEN, slides: !!env.TRIPS_TOKEN, calendar: !!env.TRIPS_TOKEN, google: gReady(env), maps: true, heard: true, share: true, posts: true }, 200);
    if (data && data.op === 'maps.resolve') {
      const url = await resolveMaps(data.url);
      return url ? reply({ ok: true, url }, 200) : reply({ ok: false, error: 'Could not open that Google Maps link.' }, 400);
    }
    if (data && typeof data.op === 'string' && data.op.startsWith('trips.')) return trips(env, data);
    if (data && typeof data.op === 'string' && data.op.startsWith('ask.')) return asks(env, data);
    if (data && typeof data.op === 'string' && data.op.startsWith('share.')) return shares(env, data);
    if (data && data.op === 'heard.sync') return heardSync(env, data);
    if (data && data.op === 'cal.put') return calPut(env, data);
    if (data && data.op === 'gcal.sync') return gcalSync(env, data);
    if (data && data.op === 'gcal.drop') return gcalDrop(env, data);

    if (data && data.op === 'requests.list') { // the newest episode requests, for the Create tab
      const r = await gh(env, '/repos/' + TRIPS_REPO + '/issues?labels=' + LABEL + '&state=all&per_page=8');
      if (!r.ok) return reply({ ok: false, error: keyProblem(r.status) }, 502);
      return reply({ ok: true, items: (await r.json()).filter((i) => !i.pull_request).map((i) => ({ title: i.title, state: i.state })) }, 200);
    }

    const feedback = !!(data && data.kind === 'feedback');
    const itinerary = !!(data && data.kind === 'itinerary');
    const label = feedback ? FEEDBACK_LABEL : LABEL;
    let text = String((data && data.text) || '').trim();
    const title = String((data && data.title) || (feedback ? 'Problem report' : 'New episode')).replace(/\s+/g, ' ').trim().slice(0, 120);

    if (itinerary && data.docUrl) {
      const doc = await fetchDoc(data.docUrl);
      if (doc.ok) text = (text ? text + '\n\n' : '') + 'Itinerary (fetched from the Google Doc):\n\n' + doc.text;
      else if (!text) return reply({ ok: false, error: doc.error }, 400); // no pasted text to fall back on
    }
    if (text.length < (feedback ? 10 : 20)) return reply({ ok: false, error: 'The request is too short.' }, 400);
    if (text.length > (itinerary ? MAX_ITINERARY_TEXT : MAX_TEXT)) return reply({ ok: false, error: 'The request is too long.' }, 413);

    const open = await gh(env, '/repos/' + TRIPS_REPO + '/issues?labels=' + label + '&state=open&per_page=' + (MAX_OPEN + 1));
    if (!open.ok) return reply({ ok: false, error: keyProblem(open.status) }, 502);
    if ((await open.json()).length >= MAX_OPEN) return reply({ ok: false, error: 'There are already ' + MAX_OPEN + (feedback ? ' reports' : ' requests') + ' waiting. Try again once some are done.' }, 429);

    const made = await gh(env, '/repos/' + TRIPS_REPO + '/issues', {
      method: 'POST',
      body: JSON.stringify({ title: (feedback ? 'Problem report: ' : 'Episode request: ') + title, body: text, labels: [label] }),
    });
    if (!made.ok) return reply({ ok: false, error: 'GitHub refused the request (' + made.status + '). TRIPS_TOKEN needs Issues: Read and write.' }, 502);
    const issue = await made.json();
    return reply({ ok: true, number: issue.number }, 200);
  },
};
