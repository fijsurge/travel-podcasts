# Request relay (optional, free)

This lets the **Create** tab send a request straight to Claude instead of copying text into a chat.
The app posts the request to a small Cloudflare Worker, which files it as a GitHub issue
labelled `episode-request` in the **private** repository `fijsurge/travel-podcasts-trips`. Trips are kept there too.
Nothing here costs money: Cloudflare Workers' free plan allows 100,000 requests a day, and no card is needed.

## One-time setup (about 15 minutes)

### 1. A GitHub key for the private repository
1. GitHub > your profile picture > **Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**.
2. Name: `travel-podcasts relay`. Expiration: the longest offered.
3. Repository access: **Only select repositories** > `fijsurge/travel-podcasts-trips`, and nothing else.
4. Permissions > Repository permissions > **Contents: Read and write** and **Issues: Read and write**. Leave everything else as it is.
5. Generate, and copy the token (starts with `github_pat_`). You see it only once.

### 2. The Worker
1. Make a free account at <https://dash.cloudflare.com/sign-up>.
2. **Workers & Pages** > **Create** > **Create Worker**. Name it `travel-podcasts-relay` > **Deploy**.
3. **Edit code**. Delete what is there, paste in all of `relay/worker.js`, then **Deploy**.
4. Back on the Worker page: **Settings** > **Variables and Secrets** > **Add**, type **Secret**:
   - `TRIPS_TOKEN` = the token from step 1
   - `FAMILY_CODE` = any phrase you like (at least 12 characters). Everyone who may send requests needs it.
5. Deploy again if Cloudflare asks. Copy the Worker address, like `https://travel-podcasts-relay.yourname.workers.dev`.

### 3. The app
On each phone: **Settings** > **Request relay**. Paste the address and the family code, then tap **Test**.
It should say *Connected. The GitHub key works too.* The Create tab then shows **Send to Claude**.

## When the GitHub key stops working
The app says *The GitHub key has stopped working (401)*. The key has usually expired.
1. GitHub > **Settings** > **Developer settings** > **Fine-grained tokens** > the relay's token > **Regenerate token**.
2. Cloudflare > the Worker > **Settings** > **Variables and Secrets** > replace `TRIPS_TOKEN` > **Deploy**.
3. The app > **Settings** > **Request relay** > **Save and test**.

This one key runs requests, reports, trips and calendars, so they all stop together. Put its expiry date in a calendar.

## Moving from the older relay (two keys)
The older relay filed requests in the public repository with a second key, `GITHUB_TOKEN`.
1. First update the scheduled Claude task, so it reads requests in the private repository (`tools/EPISODE_REQUESTS.md`).
   Otherwise new requests wait there unread.
2. Update the Worker code (see "Updating the Worker"), then tap **Save and test** in the app.
3. Delete the `GITHUB_TOKEN` secret in Cloudflare, and that token on GitHub.

Requests sent before the move stay in the public repository, where anyone can read them.

## How requests get answered
A scheduled Claude task reads the open `episode-request` issues (see `tools/EPISODE_REQUESTS.md`), writes each episode in the house style
(`tools/STYLE.md`), pushes it to `main`, and closes the issue with a comment. The audio is then built by the usual workflow.
The Create tab lists your recent requests and whether they are done.

## Problem reports
The **Report a problem** button (player and walk screen) sends a note through the same Worker, filed as an issue labelled
`episode-feedback` (title starts "Problem report:"). The same scheduled task fixes name pronunciations
(`tools/pronunciations.json`), stop pins (`stops:` in the episode), or script facts, rebuilds only the changed parts,
and closes the issue with a comment.

## Importing an itinerary
**Create** > **Import an itinerary** sends a pasted itinerary, or a Google Doc link, the same way as a regular request
(same `episode-request` label). When a doc link is given, the Worker fetches that doc's plain-text export itself and
embeds it in the issue, so Claude does not need its own access to the doc. This is the only time the Worker fetches a
URL on your behalf, and only ever from `docs.google.com` -- share the doc as "anyone with the link can view" first.
One itinerary can turn into several episodes (the request asks Claude to split a day that is not walkable end to end,
such as a ferry between towns, into one walking tour per walkable stretch).

**Updating the Worker from GitHub (no pasting; best on a phone):** connect it once, and every change to `main` then
deploys by itself, using `relay/wrangler.toml`. Secrets stay as they are.
1. Cloudflare > **Workers & Pages** > the Worker > **Settings** > **Builds** > **Connect**.
2. Choose GitHub, allow only `fijsurge/travel-podcasts`, and pick it. Branch: `main`.
3. Root directory: `relay`. Build command: empty. Deploy command: `npx wrangler deploy`.
   Build watch paths, if offered: `relay/*`, so new episodes do not start a deploy.
4. The Worker must be called `travel-podcasts-relay`, or the build stops with an error and nothing changes.

**Updating the Worker by hand:** when `relay/worker.js` changes, open the Worker in Cloudflare, **Edit code**, replace everything
with the new file, and **Deploy**. Secrets stay as they are. This is optional: with the older Worker, the app still sends reports (as requests titled "Problem report:") and the scheduled task handles them the same way.

## Sharing trips between phones
The **Trips** tab keeps each trip as `trips/<id>.json` in the **private** repository `fijsurge/travel-podcasts-trips`,
through this Worker, so both phones see the same trip and every change is in that repository's history.
It uses the same key, `TRIPS_TOKEN`. On each phone the Trips page says *Shared between your phones*.

Each phone remembers the version it last synced. When both phones changed a trip, the app merges the two stop by stop
(where both changed the same detail of the same stop, the phone that syncs second wins), and a stop deleted on either phone stays deleted.

**Inviting someone without the family code:** a trip's **Calendar, slides and more > Invite someone** makes a link to that one trip
(`shares/<trip id>.json` holds its random key; ops `share.get`, `share.on`, `share.off`). The Worker serves it at
`<Worker address>/trip/<trip id>/<key>`. That address is the only access check, so treat the link as private. It leaves out
private memories, saved stops, the calendar key, the slides brief and the packing list; notes and addresses are included. **Stop sharing**
deletes the key. Needs the Worker update (the ping reports `share: true`); until then the app does not offer it.

**What guests send** goes by POST to that same address (never past it to the rest of the Worker). Each phone has a secret key; only its hash is
stored, and a guest can change only what that phone added.
- `posts/<trip id>.json` lists shared photos, memories, ratings and activities; `photos/<trip id>/` holds the photos (about 300 KB each, at most
  400 a trip). A removed photo is deleted, but stays in the repository's history.
- A video is a photo post with a still picture. The film is in `videos/<trip id>/<photo id>/`, in parts of about 3 MB (at most 34 parts a video,
  1.5 GB a trip), sent one by one with op `posts.part` before the post, and read back with `posts.video`. Like photos, removed ones stay in
  the history, so the repository only grows: keep an eye on its size (GitHub advises under 5 GB).
- `posts.move` puts a photo, video, memory or rating at another stop: a guest's own, or anything with the family code. Replies carry `v: 2` so the
  app knows both work; with an older Worker, videos and moves wait on the phone.
- A guest's stop goes into the trip file with `by` (the name) and `byId` (that phone).
- `ideas.json` lists guests' ideas. Each is a `trip-request` issue; the family sees Claude's answer only once the guest sends it on.
  At most 4 waiting for each guest.

**Listened episodes** are shared the same way, in one file, `heard.json` (op `heard.sync`, after each trip sync). For each
episode the newest mark wins. Needs the Worker update; with an older Worker each phone keeps its own (the ping reports `heard: true`).

## When the app does not update after a change
The app is published by the **pages build and deployment** run, on GitHub under **Actions**. It normally takes about a minute.
If it stays *queued*, check <https://www.githubstatus.com>, then open the run and tap **Cancel workflow** and **Re-run all jobs**.
Still queued? The next change pushed to `main` starts a new run. If that one waits too, ask GitHub Support, with the run's number.
The Worker is published separately by Cloudflare, so it can be up to date while the app is not.

## Safety
- The key only reaches the private repository. It cannot change the app or its episodes.
- Requests without the family code are refused. The Worker also refuses other websites and stops at 15 waiting requests (and 15 waiting reports).
- To shut it off, delete the Worker in Cloudflare or revoke the GitHub token.

## Asking Claude about trips
**Trips > Bring in an itinerary** (and **Ask Claude** on a trip page) send pasted text, a document or photo (PDF,
Word, a screenshot; up to about 4 MB, and photos are shrunk on the phone), or a Google Doc link. They go through the
same Worker and `TRIPS_TOKEN` to the private trips repository:
- the request becomes an issue labelled `trip-request`
- a document is stored under `inbox/`
- a shared Google Doc's text is fetched by the Worker and added to the issue

The scheduled Claude task, which a new `trip-request` issue starts within a minute or two, answers with
`suggestions/<issue number>.json` (see `tools/TRIP_REQUESTS.md`). The app shows it as a card to look over:
- **Add this trip**, or **Apply** the ticked changes
- **Turn it down**
- **Ask for something different**

What you chose goes back to the request as a comment, so Claude learns what you like (`profile.md` in that repository).
Claude never changes a trip itself. The app shows these buttons only once the Worker has this update.

**Episodes for a day** (a day's **Make episodes for this day**) use the same route: the request stays private, and
Claude adds the finished walking-tour episodes to the public repository without dates, hotels, bookings or notes.

**Calendars:** a trip's **Calendar > Subscribe** makes the app write the trip's stops as `calendars/<key>.ics` in the
private trips repository (op `cal.put`, after each sync, only when what the calendar shows has changed), and the Worker
serves it to calendar apps at `<Worker address>/cal/<key>.ics`. The key is long and random; that address is the only
access check, because calendar apps cannot send the family code. **Stop the calendar** and **Make a new link** replace
the old file with an empty calendar, so subscribed calendars drop the events. Needs the Worker update; the app offers
only one-off calendar files with an older Worker.

**Google Maps share links:** `maps.resolve` follows a `maps.app.goo.gl` short link (fetching only Google's short-link
hosts) and returns the full Maps link, so the app can read the place from it.

**Storybook for slides** (`ask.send` with `kind: "slides"` and a trip id) asks Claude for a NotebookLM source
document for the trip. It stays in the private repository; the ping reports `slides: true`.

## Google Calendar, written directly (optional)
With this, a trip's **Calendar > Put it in Google Calendar** makes a calendar for the trip in your Google account, and
every change to the plan shows there within a minute. Nothing to subscribe to, and no waiting for Google to re-read a link.

The relay gets a Google key whose only permission is **calendar.app.created**: it can make calendars and change
their events, but it **cannot see or change any of your other calendars**. Each trip's Google calendar is remembered as
`calendars/<key>.google.json` in the private trips repository. Events you add to it by hand are left alone.
**Stop the calendar** removes the Google calendar. Deleting a trip empties its calendar, and another trip can take it
over (**Use the calendar of ...**) for 60 days.

### Setup (about 15 minutes, once)
1. Go to <https://console.cloud.google.com>, signed in with the Google account the calendars should go in.
   Make a new project (top bar > project list > **New project**), named `PP Travels`.
2. **APIs & Services > Library**: search **Google Calendar API** > **Enable**.
3. **Google Auth Platform** (or **OAuth consent screen**) > **Get started**:
   - App name `P&P Travels relay`, your email as support and contact email.
   - Audience **External**. Create.
4. **Audience** > **Publish app** > Confirm. (While it says "Testing", Google stops the key after 7 days.)
5. **Data access** > **Add or remove scopes** > under "Manually add scopes" paste
   `https://www.googleapis.com/auth/calendar.app.created` > **Add to table** > **Update** > **Save**.
6. **Clients** > **Create client** > type **Web application**. Under **Authorized redirect URIs** add
   `https://developers.google.com/oauthplayground`. Create, and copy the **Client ID** and **Client secret**.
7. Open <https://developers.google.com/oauthplayground>:
   - The gear (top right) > tick **Use your own OAuth credentials** > paste the Client ID and secret.
   - On the left, in "Input your own scopes", paste `https://www.googleapis.com/auth/calendar.app.created` >
     **Authorize APIs**.
   - Sign in. Google says it has not verified the app (it is your own): **Advanced** > **Go to P&P Travels relay** >
     **Continue**.
   - **Exchange authorization code for tokens**. Copy the **Refresh token**.
8. Cloudflare > the Worker > **Settings** > **Variables and Secrets** > add three **Secrets**:
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`. Then update the Worker code (above).
9. On each phone: **Settings > Request relay > Test**. A trip's Calendar sheet then shows **Put it in Google Calendar**.

To share a trip calendar with someone, open it in Google Calendar on a computer > **Settings and sharing** >
**Share with specific people**. To turn the whole thing off, delete the three secrets, or remove the relay's access at
<https://myaccount.google.com/connections>.
