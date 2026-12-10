// Travel Podcasts relay: a Cloudflare Worker (free plan) that turns a request from the app into a GitHub issue.
// Claude reads the open issues labelled "episode-request", writes each episode, and closes the issue when it is published.
// An imported itinerary (kind: "itinerary") is the same "episode-request" issue, just with a Google Doc's plain-text
// export fetched and embedded server-side when a doc link is given -- the only URL this Worker will ever fetch for
// someone else's content, and only from docs.google.com.
//
// Trips (ops "trips.list", "trips.get", "trips.put", "trips.delete") are kept as trips/<id>.json in a separate
// PRIVATE repository, so itineraries never become public. Saving sends the version the phone last saw; if the
// other phone saved in between, the Worker answers with the newer copy instead, and the phone merges the two.
//
// Secrets on the Worker (Settings > Variables and Secrets):
//   GITHUB_TOKEN  fine-grained GitHub token for this one repository, permission "Issues: Read and write" only
//   FAMILY_CODE   any phrase you choose; the app sends it with every request so strangers cannot use the relay
//   TRIPS_TOKEN   (optional) fine-grained token for the private trips repository only: Contents and Issues, Read and write
const REPO = 'fijsurge/travel-podcasts';
const SITE = 'https://fijsurge.github.io';
const LABEL = 'episode-request';
const FEEDBACK_LABEL = 'episode-feedback';
const MAX_OPEN = 15;         // refuse new requests while this many are still waiting
const MAX_TEXT = 6000;       // characters
const MAX_ITINERARY_TEXT = 20000; // an imported itinerary can run much longer than a quick request
const TRIPS_REPO = 'fijsurge/travel-podcasts-trips'; // private
const MAX_TRIP = 400000;     // bytes of one trip file
const TRIP_ID = /^[a-z0-9]{6,40}$/i;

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

async function gh(env, path, init, token) {
  return fetch('https://api.github.com' + path, Object.assign({}, init, {
    headers: Object.assign({
      'Authorization': 'Bearer ' + (token || env.GITHUB_TOKEN),
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'travel-podcasts-relay',
    }, init && init.body ? { 'Content-Type': 'application/json' } : {}),
  }));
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
  const r = await gh(env, tripPath(id) + '?ref=main', null, env.TRIPS_TOKEN);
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
    const r = await gh(env, '/repos/' + TRIPS_REPO + '/contents/trips?ref=main', null, env.TRIPS_TOKEN);
    if (r.status === 404) { // no trips yet, or an empty repository -- but only if the repository itself is reachable
      const repo = await gh(env, '/repos/' + TRIPS_REPO, null, env.TRIPS_TOKEN);
      if (!repo.ok) return reply({ ok: false, error: 'The trips key cannot reach the private repository (' + repo.status + ').' }, 502);
      return reply({ ok: true, trips: [] }, 200);
    }
    if (!r.ok) return reply({ ok: false, error: 'GitHub did not accept the trips key (' + r.status + ').' }, 502);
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
    const r = await gh(env, tripPath(id), { method: 'PUT', body: JSON.stringify(body) }, env.TRIPS_TOKEN);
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
    const r = await gh(env, tripPath(id), { method: 'DELETE', body: JSON.stringify({ message: 'Delete trip ' + id, sha: g.sha, branch: 'main' }) }, env.TRIPS_TOKEN);
    return r.ok ? reply({ ok: true }, 200) : reply({ ok: false, error: 'GitHub refused to delete the trip (' + r.status + ').' }, 502);
  }
  return reply({ ok: false, error: 'Unknown trips request.' }, 400);
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return reply(null, 204);
    if (req.method !== 'POST') return reply({ ok: true, service: 'travel-podcasts relay' }, 200);

    const origin = req.headers.get('Origin');
    if (origin && origin !== SITE) return reply({ ok: false, error: 'This address only accepts requests from the Travel Podcasts app.' }, 403);
    if (!env.GITHUB_TOKEN || !env.FAMILY_CODE) return reply({ ok: false, error: 'The relay is not finished: GITHUB_TOKEN and FAMILY_CODE must both be set as secrets.' }, 500);
    if (!same(req.headers.get('X-Family-Code'), env.FAMILY_CODE)) return reply({ ok: false, error: 'The family code is wrong.' }, 401);

    let data;
    try { data = await req.json(); } catch (e) { return reply({ ok: false, error: 'The request was not readable.' }, 400); }
    if (data && data.ping) return reply({ ok: true, message: 'Connected.', feedback: true, trips: !!env.TRIPS_TOKEN }, 200);
    if (data && typeof data.op === 'string' && data.op.startsWith('trips.')) return trips(env, data);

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

    const open = await gh(env, '/repos/' + REPO + '/issues?labels=' + label + '&state=open&per_page=' + (MAX_OPEN + 1));
    if (!open.ok) return reply({ ok: false, error: 'GitHub did not accept the relay key (' + open.status + ').' }, 502);
    if ((await open.json()).length >= MAX_OPEN) return reply({ ok: false, error: 'There are already ' + MAX_OPEN + (feedback ? ' reports' : ' requests') + ' waiting. Try again once some are done.' }, 429);

    const made = await gh(env, '/repos/' + REPO + '/issues', {
      method: 'POST',
      body: JSON.stringify({ title: (feedback ? 'Problem report: ' : 'Episode request: ') + title, body: text, labels: [label] }),
    });
    if (!made.ok) return reply({ ok: false, error: 'GitHub refused the request (' + made.status + '). The key needs Issues: Read and write.' }, 502);
    const issue = await made.json();
    return reply({ ok: true, number: issue.number, url: issue.html_url }, 200);
  },
};
