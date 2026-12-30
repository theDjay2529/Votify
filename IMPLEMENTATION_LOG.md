# Votify implementation log

Working record for this project. Update it after every change: what changed, why, which files, how it was checked, and what is left. Newest entry first.

> This file is in a public repo. Don't write down a new security hole here until its fix is live.

## Current status

- The redesign and the code for all 11 fixes are live at https://votify-delta.vercel.app since 2026-12-29 (commit `eb0a9b9`).
- Djay ran `supabase-patch-v3.sql` on the live database on 2026-12-29. Outside access to emails, votes and PINs was then refused in a live check.
- Checked live in Chrome on 2026-12-29: sign-in, dashboard, resuming a room, real YouTube playback, the turning record, and pausing. Still to check there: a guest voting from a phone, Google sign-in as a guest, a room with a PIN, Safari and Android TV.
- 2026-12-31: Djay tried the first Listen Together fix (`eefa77f`) on a phone and rejected it. The old resync is back, with only the auto-resync stutter and the reconnect fixed.

## Project in short

- Votify is a crowd-controlled YouTube queue: hosts create rooms, guests join by code or QR and vote.
- Six HTML pages in plain JavaScript, built with Vite. Supabase does the database, login and live updates. The README says it is hosted on Vercel.
- Two modes: Queue (one big screen) and Listen Together (each phone plays the song in time with the host).
- Song search uses public Piped servers, with Invidious as a fallback on the guest page.

## Decisions from Djay

- 2026-12-29: Fix all the issues listed below.
- 2026-12-29: Replace the current look completely. Choose from 10 image mock-ups first, then build everything together.
- 2026-12-29: Keep this log up to date after every change.

- 2026-12-29: Design 7, Listening bar. Host screen: bigger player, record turning behind blurred glass, queue full height on the right, wide join banner that stops short of the queue, blur and skip under the player on the right, now playing card, host search above the player, history and people buttons.
- 2026-12-29: The phone screen stays as in the mock-up. No function may be lost.
- 2026-12-29: Light, smooth animations across the site. No hard cuts between pages.

- 2026-12-29: Comments on the host screen: QR, code and link move to the right under Up next, and the player fills the width up to that panel. This replaces the wide join banner and the record beside the player.

- 2026-12-29: Use the home page look everywhere: cream and dark cards on the walnut background. This also changes the phone screen's colours, not its layout.

- 2026-12-29: Join card: no written link, a Copy link button instead. Room name on top, moving if it is too long, bigger QR, and a Show PIN pill. Room name leaves the top bar so search gets the space.
- 2026-12-29: Up next, History and delete stay inside the queue panel, at the height and size of Leave session. The QR gets a subtle raised frame.
- 2026-12-29: Push to `main` on GitHub. Vercel deploys from there.

## To fix

| # | Issue | Where | Status |
|---|---|---|---|
| 1 | PIN rooms can't be created: the column allows 4 to 8 characters, but the stored hash is longer | SQL | Live, not re-tested there |
| 2 | README setup skips `supabase-patch-v2.sql`, so a new install can't create rooms | README, SQL | Live, not re-tested there |
| 3 | Next song is picked by upvotes, not upvotes minus downvotes | `js/host.js` `playNextSong` | Live, not re-tested there |
| 4 | Guest Google sign-in loses the room code | `js/join.js`, `js/participant.js` | Live, not re-tested there |
| 5 | Anyone can read host email addresses | SQL, `js/auth.js` | Live, not re-tested there |
| 6 | A crafted song entry can run code on other screens | `js/host.js`, `js/participant.js` | Live, not re-tested there |
| 7 | Opening `participant.html?room=CODE` skips the PIN | `js/participant.js`, SQL | Live, not re-tested there |
| 8 | Votes can be faked and bans bypassed | SQL | Live, not re-tested there |
| 9 | Guests can call the history reload and remove other participants | SQL | Live, not re-tested there |
| 10 | Any signed-in user can open another host's screen and send a takeover | `js/host.js` | Live, not re-tested there |
| 11 | One Piped search server is down, and the host page has only two | `js/host.js`, `js/participant.js` | Live, not re-tested there |

## Rules for this work

- Never run `supabase-schema-v2.sql` on the live project. It deletes every Votify table.
- Database fixes go in a new patch file, tested on a local copy before they go live.

## Known limits

- A banned guest can clear their browser storage and come back as a new guest. Guests have no accounts, so this can't be fully closed.
- One person can join several times and vote more than once, for the same reason.
- Queue contents and room codes can be read by anyone with the public key.
- A guest who knows how could send a false "now playing" message to other guests. It doesn't change the queue.
- `pipedapi.kavin.rocks` was down on 2026-12-29. Search tries the other servers.
- A SQL comment mentions a Flutter app. If it exists, it needs updating before patch v3, because direct inserts and vote reads are now refused.

## Log

### 2026-12-31: Old resync back, only the stutter fixed

**Why:** Djay found the new sync worse than the old one, and a song started from the beginning after stopping and starting. Djay wants the old sync and its 0.25 s delay, with only the stutter fixed.

**What went wrong:** The jump to the host's position was sent while YouTube was still loading, so it was lost, and the next one had to wait 15 s.

**Change**

- Removed `js/listen-sync.js` and all speed changes. The old timing, the 0.25 s delay, Resync and the offset buttons are as they were.
- Auto-resync (`autoResync` in `js/participant.js`) now jumps for a small difference only when the middle value of the last 5 messages is over 0.4 s. It aims ahead by the time a jump costs on that device, waits 10 s, then 20 s and so on before the next one, and after two in a song it accepts up to 1 s.
- Differences over 2 s are still corrected straight away, or on the second message if already playing in step.
- Starting again loads the song at the host's position instead of from the beginning.
- Kept from the entry below: the "Connecting..." fix, and a buffering host no longer pauses guests.

**Checked**

- Reproduced the restart from the beginning on `eefa77f` in a browser test. It passes now.
- Simulated 10 minutes on 7 kinds of connection: 2 to 4 jumps in total.
- 115 browser checks pass. YouTube, search and Realtime were stand-ins. Real phones are still to be tried.

### 2026-12-31: Listen Together without gaps

**Why:** Djay heard the music break every 5 to 10 seconds on guests' devices in Listen Together.

**Cause:** Every second the guest compared its position with one message from the host, and seeked if they differed by more than 0.4 s. A seek makes YouTube buffer, which is a gap, and the time lost buffering could cause the next seek. One late message was enough to start it. A short buffering pause on the host also paused every guest.

**Change**

- New `js/listen-sync.js` holds the sync. Small differences (0.15 to 2.5 s) are closed by playing 5 or 10% faster or slower for a few seconds. If the player refuses those speeds, it uses 25% for a shorter time.
- It seeks only when starting, when the host skips within the song, or when more than 2.5 s behind, at most every 15 s unless the host skipped. It learns how long the device takes to start after a seek and aims ahead by that much.
- The host's position comes from several messages and the host's own clock, so a late message no longer looks like drift.
- A host buffering for under 2.5 s no longer pauses guests (`buffering` in the `sync_playback` message, `js/host.js`).
- A guest who finishes a song just before the host no longer restarts it.
- `js/participant.js` uses the new file. Resync and the offset buttons still work. An offset change is now also picked up without pressing Resync.
- No database change.

**Also fixed: stuck on "Connecting..."**

- Djay found that Stop Listening followed by Start Listening never connected again. It made a second YouTube player on an element that already held one, and that player never reported ready.
- The guest page now keeps its one player and reuses it (`onListenConnected` in `js/participant.js`). It loads whatever song is playing at that moment.
- If YouTube doesn't answer within 12 s, the button comes back with a message, and the next try starts clean.

**Checked**

- Simulated 10 minutes of listening in 8 situations (slow phone, bad mobile data, host skipping, and so on). No seeks in normal play, usually within about 0.1 s of the target.
- 113 browser checks pass, 15 of them new for these fixes. The reconnect check failed on the old code and passes now. YouTube, search and Realtime were stand-ins.
- Not checked: real YouTube on real phones, including whether YouTube accepts 5% speed steps.

### 2026-12-29: Live check and small fixes

- Checked on the live site with room 001, then paused it again. YouTube playback works, and the record turns with it.
- Found there: with a long song title, "Now playing" sat on top of the orange record label and was hard to read. It is now under the title, next to "Added by", and the title stops before the label. It also shows on phones now.
- The letters in the big Votify title on the landing page touched, so they have a little more space.
- Files: `css/host.css`, `css/index.css`.
- Checked: 101 browser checks pass, including new ones for a very long title at three widths.

### 2026-12-29: Pushed and deployed

- Djay ran `supabase-patch-v3.sql` on the live database, then asked for the push.
- Pushed commit `eb0a9b9` to `main` on `theDjay2529/Votify`: 27 files, with everything in the entries below. `.env` files are git-ignored and not in it.
- Checked: `npx vite build` passes. Vercel reports the deployment as completed, and the live home and host pages serve the new version. Nothing was tested on the live site beyond loading those two pages.
- This log was updated afterwards: status, decisions and the issue table.

### 2026-12-29: Queue panel and QR frame, from Djay's third comments

- Up next, History and delete are inside the queue panel again. The panel starts 10 px higher than the top bar, so the buttons keep the same height and size as Leave session.
- The QR has a rounded frame one shade darker than the card, lit from above, so it looks slightly raised.
- File: `css/host.css` only.
- Checked: 98 browser checks pass, and the QR reads correctly from screenshots at four window sizes.

### 2026-12-29: Join card and top row, from Djay's second comments

- Join card: room name on the first line, bigger QR at the left, room code at the right with two pills under it, Show PIN and Copy link. The written link and "Scan to join" are gone.
- A room name that is too long for the card moves right to left in a loop (`setupRoomName`). Short names stay still.
- Show PIN shows the PIN in the pill, and a second click hides it. The button is left out when a room has no PIN.
- `supabase-patch-v3.sql` has a new table, `room_pins`, with the PIN as typed. Only the host of that room can read it, and only `create_room` writes to it. The scrambled copy in `rooms` is still what guests are checked against.
- Up next and History match the Leave session button in size and height, and the song list starts level with the player.
- Room name removed from the top bar, so the search bar is wider.
- The record in the now playing strip turns while a song plays and stops when it is paused. This was already in place. A test now checks it.
- Files: `host.html`, `home.html` (PIN hint), `css/host.css`, `css/global.css`, `js/host.js`, `js/rooms.js`, `supabase-patch-v3.sql`, `README.md`.
- Checked: 98 browser checks and 68 database checks pass.
- The patch had not been run on the live database as of 18:07 IST. It has been since, see the top entry.

### 2026-12-29: Home page look on every page

- Main cards that were copper are now cream: join card, "Your room is live", Join a room, now playing on phones. Copper stays on the record label only.
- Selected things are cream with dark text: Up next and History tabs, votes, blur button, Resync, sliders, field outlines. A selected down vote is cream too, instead of red.
- Every page has the walnut background. The phone uses one flat tone, so its sticky header blends in.
- Files: all six HTML pages (browser bar colour), `css/global.css`, `host.css`, `participant.css`, `index.css`, `auth.css`, `home.css`.
- Checked: 93 browser checks pass, including a new one that the tabs fit in the narrowest panel.

### 2026-12-29: Host screen layout, from Djay's comments

- The player fills the whole left side, 1089 px wide instead of 690 on a 1536x776 window. On short windows YouTube adds thin black bars at the sides, because the area is wider than 16:9.
- QR code, link, PIN and room code are one card under Up next (`.join-card`). The bottom banner is gone. The queue shows about 5 songs at 1536x776 and scrolls for more.
- Host search moved into the top bar, directly above the player, so the player gets that height.
- The record now turns behind glass in the now playing strip. It fills the player area while nothing is playing.
- The room code shrinks to fit if it has wide letters (`fitRoomCode` in `js/host.js`).
- Messages appear over the bottom of the player, so they never cover the code or search.
- Files: `host.html`, `css/host.css`, `js/host.js`.
- Checked: the same 92 browser checks pass, with new layout rules for the full-width player and the widest possible code, from 1024x768 to 3840x2160 and on a phone.

### 2026-12-29: Redesign and all fixes

**Look**

- Rewrote all six HTML pages and all CSS. New files: `css/index.css`, `img/vinyl.webp`. Fonts are Newsreader and Figtree from Google Fonts.
- The blur on the record is part of the image, so the browser only rotates a flat picture.

**Motion**

- Pages cross-fade (`@view-transition` in a small `<style>` at the top of each page). It must stay there: from `global.css` the browser refused it and showed a blank frame.
- Songs glide to their new place when votes change (`updateList` in `js/ui.js`). Titles fade when the song changes (`swapText`).
- Votes show on tap, before the server answers, and go back if the vote fails.
- Dialogs, drawers and messages fade in and out. Devices set to reduced motion get none of this.

**Database: `supabase-patch-v3.sql` (new)**

- PINs are stored as hashes and allowed to be. Wrong PINs and passwords are slowed down.
- Host emails, votes, participants and bans are no longer public.
- Guests join, add songs, vote and vote to skip only through functions that check the PIN, bans and membership.
- Only the host can reload history. A host takeover is checked against `rooms.host_instance`.

**Code**

- `js/ui.js` (new) holds escaping, icons, search, messages and animations, shared by the host and guest pages.
- Next song uses upvotes minus downvotes. Google sign-in returns guests to their room. Another host's screen can't be opened.
- Found while testing and fixed: the host screen could mistake itself for "another device" and ask to take over, the Banned tab could close by itself, one skip could consume two songs, join links had a double slash, and the empty queue message never showed.

**Checked**

- 63 database checks on a local copy (PGlite), with the patch applied twice.
- 92 browser checks in Chrome against that database, with a host and several guests: sign-in, PIN, search, voting, skipping, history, kick, ban, unban, pause, takeover, Listen Together, and screen sizes from 1024x768 to 3840x2160 plus phones. YouTube, search and Realtime were stand-ins.
- Smooth at 60 frames a second in Chrome on the test machine while the queue reordered.
- `npx vite build` passes.

### 2026-12-29: Live check and designs

- Supabase is back up. All seven tables respond. Read-only check, no data changed.
- `create_room` and the `played_at` column exist on the live database.
- Issue 5 is confirmed live. Only the row count was read, not the addresses.
- No live room has a PIN. Issue 1 was reproduced locally and is not yet confirmed live.
- `api.piped.private.coffee` returned search results. `pipedapi.kavin.rocks` returned error 521.
- Made 10 design mock-ups: Gallery, Swiss programme, Diner jukebox, Mixtape, Gig poster, Departures, Listening bar, Hi-fi receiver, Teletext, Block party.

### 2026-12-29: Code review

- Read all the JavaScript, HTML and SQL. A copy of the project builds cleanly with Vite. There are no automated tests.
- Reproduced issues 1, 2, 5, 8 and 9 in a local test database, and 6 in a simulated browser. The other code issues come from reading the code.
