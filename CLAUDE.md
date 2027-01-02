# The P&P Travels (travel-podcasts)

A phone web app (PWA on GitHub Pages, no build step): narrated travel episodes plus a trip planner. Plain HTML,
CSS and JavaScript; works offline through `sw.js`.

- `index.html`: every screen and sheet (dialog). `style.css`: all styling.
- `ui.js`: icons, Reading settings, microphone buttons, read-aloud on sheets (loads first).
- `app.js`: episodes, player, library, Create tab, settings. Exposes `window.TP` to the other scripts.
- `photos.js`: photos and videos on stops, kept on the phone, and the photo PDF for slides. Exposes `window.TPPhotos`. trips.js sends shared ones to the group.
- `trips.js`: the Trips tab (planning, sync, Claude's suggestions, calendars).
- `relay/worker.js`: the optional Cloudflare Worker (requests, trip sharing, calendar feeds). See relay/README.md.
- `tools/`: episode build and audio scripts, `STYLE.md` (episode writing), `TRIP_REQUESTS.md`, `EPISODE_REQUESTS.md`, `icons.py`.

When a shipped file is added or renamed, add it to `SHELL` in `sw.js`. Bump `CACHE` in `sw.js` with every change
to a shipped file, so phones pick up the new version.

## Writing episodes

- **`tools/STYLE.md` is the rule for every script.** It overrules the `travel-podcast-episode` skill, whose style notes may be
  out of date: no bets, tallies, "We'll get there" or "Not quite" as catchphrases, and no joke quota.
- Copy how the hosts talk from `episodes/celbridge-walk-main-street-castletown.md` (interruptions, small tangents). Use older
  episodes for structure only.

## Trips: how a stop looks

- **One colour and one icon for each kind of stop, everywhere:** Sight blue `landmark`, Meal rust `utensils`, Drinks berry `martini`, Booking purple
  `ticket`, Travel grey `train-front` (`KINDS`, `lookOf()` and `tileEl()` in trips.js; `--k-*` in style.css). Never use
  these colours for anything else, and always show the kind in words nearby. Visited is a green tick; skipped keeps its own icon, in
  grey with a dashed edge, on the map and in the squares.
- A reserved meal is a Meal labelled "Booked" (`fixed`), not a Booking. Bookings are shows, tours and tickets.
- **Marking a stop visited never leaves it.** The day view stays on it ("You are here", `hereStop()`) until a tap on "Go to the next
  stop" (`tp.left`), another tick, or a couple of hours. People tick on arrival, then add photos and ratings.
- **Location** (`tp.gps`, off until asked for) only chooses which stop the day view shows (`gpsStop()`). It never ticks a stop, and never leaves the phone.
- **The day view shows one stop at a time:** map, then the stop you are at or the next stop, with Directions and Visited (and Website when it has a link, or Book if it still needs booking), then (today only)
  what to wear, the podcasts, and the whole day as short rows.
  In the list each row has one button: Visited, then Rate it (up to today). Any other
  new action on a stop goes in its sheet (`openStopActs`), a new trip job in "Calendar, slides and more", not on the page.
- **Swiping left or right on the day view changes the day** (`wireDaySwipe()`). Rows that scroll sideways, the full-screen map
  and "Edit this day" keep their own touches. The Days buttons stay, for anyone who does not swipe.
- **Skipped stops stay findable** (`skippedNear()`, `openSkipped()`): one row on the day, one on the trip page, and dashed pins on the map.
  They never count as part of the day, and the map does not zoom out for them.
- Tapping a stop's icon changes its type (`openKind`).
- **The trip card (`progressCard()`) never counts down to the end.** It counts what you have done, and looks ahead only to the
  next move. No "days left", "last day" or percentages; "Day 5 of 10" shows only after a tap. Each day's `stay` is the town you sleep in.
- Reordering and time changes live behind "Edit this day".

## Trips: guests and the group
- **Guests** joined by an invite link (`follows`), with no family code. They can add stops, photos, memories, ratings, activities and ideas, and
  change only what they added. The family can remove anything. The relay checks this; the app only hides the buttons.
- **Shared by default, private by choice.** Shared photos and memories live in `posts/<trip>.json` (`tp.posts`, `runPosts()`). A private memory is
  `stop.memo`; a private photo never leaves the phone. Never send a guest `stop.memo`, and never send older things without a tap (`openShareOld()`).
- **Everything shared says who added it** (`byline()`). An older family memory has no name, as nobody can tell which of you wrote it.
- **A new private field on a trip or stop stays out of `guestCopy()`** in relay/worker.js, which lists what guests may see.
- **Added to the wrong stop:** "Move photos and memories" (`openStuff()`, relay op `posts.move`), with Undo. Anything new that can be added
  to a stop must be movable there too.
- **A video** is a photo post with a still picture plus `video: { parts, size, type }`. It is sent in parts (`sendFilm()`), carries on after a
  dropped connection, and is fetched on another phone only when someone taps Watch. Its button says "Watch" with the `video` icon, never play.
- **Something different from the plan** is an activity ("Also this day", `actsOf()`), never a stop, so it cannot change the day's times.
- **The same place twice** is put together with `foldStop()`; the stop that stays keeps the other's id in `aka`.

## Accessibility: reading and writing ease (applies to every change)

People who use this app have dyslexia and dysgraphia. Every screen, button and message must be easy to read and
must not require much typing. Treat these as requirements, not polish.

### Words on screen
- **Short.** One short sentence per hint, about 12 words or fewer. Put the action word first ("Tap Find to search").
  Leave background and edge cases out of the UI: they go in a README, or behind "More about this".
- **Plain.** Everyday words, no jargon, no abbreviations that need decoding. Say the same thing the same way every
  time (one name for one action, e.g. always "Stop", never sometimes "Place").
- **No italics, no ALL CAPS, no justified text, no underlined words that are not links.** Use `<strong>` for emphasis.
- **Numbers the same way everywhere:** times through `clock()` ("7:00 PM"), lengths through `durText()` ("1 h 30 min").
- **Hint text (`.fine`) stays readable:** `--muted` is a dark grey, `.fine` is .95rem. Nothing below .85rem.
  Never lighten `--muted` or shrink `.fine`.
- Never rely on colour alone: a red badge also says what is wrong in words.

### Sizes, fonts and spacing
- **All font sizes in `rem`,** so the Reading settings (Settings > Reading, `tp.reading`) scale the whole app.
  No `px` font sizes. Layouts must hold at the largest size (125%) and with wider spacing: let rows wrap, never
  fix heights around text, and check a 360px-wide phone.
- **Sans serif only, headings too:** serif letters are harder to read here. Every font comes from `--sans` (Atkinson
  Hyperlegible Next by default; Lexend or the phone's own via settings); headings are the same font in bold. Don't
  hard-code a font family elsewhere.
- Background colours come from `--bg`, `--surface`, `--raised` and `--line`, so the background tints work. Don't
  hard-code light backgrounds.

### Icons on every button
- **Every button has an icon beside its words.** `ui.js` adds it automatically from the button's words
  (`ICON_RULES`), including buttons the scripts create later. When you add a button:
  1. Check its words match a rule (the console logs `ui.js: no icon rule for "..."` if not), or add a rule, or set
     `data-icon="lucide-name"` on it.
  2. If the icon is new, run `python3 tools/icons.py <lucide-static>/icons` to rebuild `icons/sprite.svg`
     (instructions at the top of that script). Icons are Lucide (https://lucide.dev/icons), nothing else.
- **Play, pause and next-track symbols are only for audio.** Skipping a stop is `redo-dot` (an arrow hopping over a dot),
  never `skip-forward`: that looks like it plays an episode.
- **In the podcast lists (Home, the day view, "Episodes for this trip"), play means not finished, `check` with the word
  "Listened" means finished** (`heardMark()` in app.js). They get this from `TP.heardMark`, never their own icon.
- Buttons that are values to choose from (stop numbers, speeds, dates) show the value, not an icon.
- Same action, same icon, everywhere (Delete is always `trash-2`, Edit always `pencil`, Close/Cancel always `x`).
- Icon-only buttons (`✕`, `⋯`, arrows) must have an `aria-label`. Content rows and cards that open something
  (episode tiles, stop rows) carry no action icon; they are listed in `SKIP` in `ui.js` or use `data-icon="none"`.
- Keep buttons in the same place from screen to screen; people learn where things are, not what they say.

### Read aloud
- Every sheet (dialog) has a read-aloud button beside its title (added by `ui.js`); keep sheets as `.sheet > h2`.
- Text that matters on a page outside a sheet gets its own button: `TP.speakBtn(() => text, 'Read ... aloud')`
  (see the day view and trip page). Write the spoken text for the ear: full words ("15 minutes", not "15 min").
- Reading aloud uses the phone voice and speed from Settings and pauses an episode that is playing.

### Typing as little as possible
- **Prefer choosing to typing:** selects, chips, suggestions from places already known, taps on the map.
- **Every text field can be spoken into.** `ui.js` adds a microphone button to text inputs and textareas where the
  browser can listen; elsewhere the hint says to use the keyboard's microphone. Don't block it: only use
  `data-mic="off"` for codes, keys and addresses that must be exact.
- **Spelling never has to be right.** Search matches loosely (see `fuzzyKnown()` and the retry in `findPlace()` in
  trips.js). New searches should do the same. Claude (Ask Claude) is the forgiving path for free text.
- **Photo or paste instead of typing** wherever a document exists (bookings, itineraries).
- **Mistakes cost nothing:** every change can be undone, drafts are kept, nothing times out while typing, and
  long forms show the essentials first.

### Checking a change
Look at it on a 390px-wide screen at the Standard and the Largest text size, with wider spacing and a tint on,
in light and dark mode. Make sure every new button has an icon, and read every new sentence aloud once. If it is
long or awkward spoken, it is too long on screen.
