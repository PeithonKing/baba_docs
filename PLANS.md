# Planned changes

Collected here, then built and deployed in one go. Batches 1–3 below are done and deployed.

Guiding rules (decided Dec 2026): keep it simple; use what the SDK / standards already give (less
code of our own = fewer unnoticed bugs). He gets overwhelmed by busy screens and then stops reading,
so every change should put LESS in front of him. He is fine with English and with deciding; the
trouble is where to tap. The app must teach itself, because nobody will be around to teach him
after 5 Feb 2027.

# Batch 5 (items 1-6 deployed 12 Dec with item 7; items 8-10 not committed yet)
9. [done] Word help stays on screen with numbered steps; downloaded names keep Bengali vowel signs.
10. [done] Home: recent documents as page-picture tiles (`/api/jobs/{id}/thumb`), not a list.

Target: his Samsung Galaxy Tab (S9 / S10), installed Chrome PWA. Optimise for exactly that.
Status: built, app text and tracking tried in the local preview; the agent side (prompt) is untested.

1. [done] Saving: an already saved document is saved into the same file; never "replace / keep both".
   (12 Dec: the question confused him.) Saving with a fact question open: save, say what is unconfirmed.
2. [done] Signature and stamp are one question; no new cards on top of open ones unless needed.
3. [done] Draft checks by text, page pictures only when layout / first draft / Bengali, at 70 dpi.
4. [done] Bugs: `open_questions` was never registered; "**APP**" lines from the note-taker went into the
   notes about him instead of the problems log.
5. [done] Bigger text: base 18px → 20px (as a percentage), small sizes up.
6. [done] Usage tracking (`web/track.js` → `app/track.py` → `data/track/`, on the server only): taps,
   screens, Back, pen, share, download, zoom, mic, errors. No typed words, document text or file names.
   His devices only (`GCMV_TRACK_DEVICES`), 90 days. Read with `manage.py track --days 7`; counts in the
   weekly digest. No screen replay (only Claude reads it, and video-like data costs too much).
   Share cannot tell where the file was sent. Share logging is untested on a real tablet.
7. [done, not committed yet] Bold / italic / underline in chat and question cards (`**`, `*`, `__`), to draw
   his eye only; built as elements, never as HTML.
8. [done, not committed yet] Print button between Download and Share (page pictures at 200 dpi, then the
   system print box). Sharing a Word file: Chrome does not allow .docx in a web page's share sheet
   (checked in Chromium's list), so the app offers the PDF instead, or downloads the Word file and says
   how to attach it. Printing on the real tablet is untested.

# Batch 4 (built, not deployed yet)
Status: done = built and tried in the local preview (the real agent cannot run locally, so the agent
side — prompt, close_questions, show_where, Haiku notes — is untested until it runs on pi5).

## Reliability
1. [done] Live updates: standard SSE resume (`id:` on each event, the browser sends `Last-Event-ID` when
   it reconnects) via `sse-starlette` (already installed through `mcp`); the app reopens the stream
   when it comes back to the screen (camera, sleep, network back). Middlewares → plain ASGI, so a
   closed connection is noticed (BaseHTTPMiddleware breaks `is_disconnected`).
2b. [done] Context size (11 Dec: one job reached ~420k tokens with 122 images, ~15% of the 5-hour quota
   in 15 min). When a turn ends and the context is over 100k (`GCMV_COMPACT_AT`), the server sends
   `/compact` (keeps document state, decisions, open questions; drops images). Silent; anything he sends
   meanwhile goes in right after. Small edits after that don't compact again (context is small).
   Claude Code's own auto-compact stays as a safety net inside long turns (window 200k → triggers ~167k).
   Tested: `/compact` via the SDK in the pi5 container; the flow with a fake client.
2. (Parked, needs a live agent to test) messages sent while the agent works → SDK `client.query()`
   mid-turn instead of our inbox. The inbox stays as is for now.

## Questions
3. [done] All open questions, from every card, shown together as ONE stack at the bottom of the chat (above
   the message box). Answered cards stay in the chat as a record. Answers are stored per question on
   the server, so a half-answered card survives a reload.
4. [done] "Skip for now" under every question, added by the app (never by the agent). The agent is told it
   exists, gets "(skipped for now)" back, and does not ask again straight away.
5. [done] `close_questions(ids, why)`: the agent closes questions already answered some other way or no
   longer needed. The open list is NOT added to every message any more (wasted tokens): the agent keeps
   track itself (ask_user returns the ids of unanswered questions) and can call `open_questions` to check.
6. [done] Shorter cards: 2–4 options; the `why` line only when it truly helps.

## Behaviour (prompt)
7. [done] Saving: once a document is saved, later saves always update the same file without asking; a copy /
   another place only when he asks. When he types "save", save (usual place if he never chose one).
8. [done] Repeated decisions (signature, date, folder…): once he has answered the same way consistently,
   apply it and mention it ("with your signature, as usual") instead of asking.
9. [done] Pen marks and photos: apply what he marked/wrote, report in one line naming important facts
   (numbers, names, dates). Ask only when something is truly unreadable or a mark could mean two
   very different things. No check card after later rounds.
10. (Dropped) undo snapshots.

## Learning and reflection
11. [done, simpler] Skills list (where to tap / what to do: answer a card, Other, pen, photos, save, reopen, speak,
    skip). Reflection reports "alone" / "needed help"; code counts. Counting starts 5 Feb 2027.
    Hand-set skills in `data/memory/skills.json` (pen = learned). Each chat gets "He can already… /
    Still learning…", with one short tip only for skills not yet learned.
    Built: plain code counts uses from the chats (from 5 Feb 2027; learned = 6 uses on 3 days;
    "force": true/false in skills.json overrides). Pen, typing, answering, photos marked learned now.
    Not built: the reflection judging "alone / needed help" (counts only).
12. [done] Reflection reads the whole job incl. errors and waiting times; free code checks flag possible bugs
    (long gaps, repeats, "?" / "what now", agent "I can't", failed turns, empty jobs) into a separate
    problems file for the developer; reflection calls use Haiku.
13. [done] Weekly digest for the developer (possible bugs, wanted-but-missing features, learning, usage),
    built mostly by code. Delivery: TBD (written to `data/memory/digest/` for now).

## Screen and attention
14. [done] Attention colours, one at a time: yellow glow = tap here next; red = problem / waiting on you;
    brief green = done. `show_where(target)` tool lets the agent make a button glow.
    Built: yellow for show_where and the first pen hint; red for the "question waiting" pill; green
    flash on "Saved".
15. [done] Layout switch hidden behind `?layouts`; tablet/computer always side by side (saved choice ignored).
16. [parked] Document tabs only when a chat has 2+ documents (`show_document(file, label)`). No compare view.
    Parked: the app has one "current document" per chat everywhere (save state, download, share,
    pen marks, nc_save, builds). Tabs need per-document versions and save states: its own step.

## Voice typing
17. [done] Browser speech recognition in continuous mode: live words, keeps listening until he taps stop
    (restarted if Android ends it early). Spoken parts are marked for the agent; a spoken part he
    edited counts as typed.

## Parked / open
- Eraser button: hidden behind `?eraser` until tested.
- Local Whisper/VAD: parked; revisit if browser voice is not good enough.
- Open: how the digest reaches the developer; Nextcloud share-link tool.
- One-time cleanup on first start: question cards left open on documents untouched for 3+ days are
  closed (kept in job.closed_cards), so the new combined stack does not start with old questions.

# Batch 1 (done)

## 1. Faster loading (cache fingerprinted files)
- Files requested with `?v=<hash>` (app.js, style.css, icons, logos) → `Cache-Control: public,
  max-age=31536000, immutable`, so the browser loads them from its own cache with no round trip.
  A deploy changes the hash, hence the address, so a stale copy can't be used.
- `/`, `/api/*`, `/sw.js`, `/manifest.webmanifest` stay `no-cache` / `no-store` (the page is what
  brings in new versions).
- Where: the `no_edge_cache` middleware + `busted_asset` route in `app/main.py`.
- No offline cache in the service worker (decided: not worth it).

## 2. Home tiles: order and names
- Order: **Letterhead**, **Edit existing file**, **Question paper**, **New document**.
- "Other document" → **New document**; description → "Other kinds of documents"
  (wording to settle when building).
- Where: `order` / `name` / `description` in `templates/*/meta.json`.

## 3. Nextcloud picker: Back goes up a folder
- Now: the phone's Back (gesture/button) leaves the picker and lands on the home page, because the
  picker is an overlay that isn't part of the browser history.
- Want: Back goes to the parent folder; at the top level it closes the picker (back to where he was).
- How: push a history entry each time the picker opens or enters a folder (e.g. `history.pushState`
  with the folder path), and handle `popstate` to go up / close, instead of re-routing.

## 5. Layout modes, like Overleaf (tablet / computer)
- Top-bar switch: **Chat · Side by side · Document**. Phone keeps its two tabs.
- **Document** = full-screen reading on the tab, with pinch-zoom (shared with #6).
- Remember the choice per device (localStorage).
- In Document mode nothing may get lost: a small bottom pill "1 question waiting" (gentle pulse; tap →
  Side by side), and "Making your draft…" while the agent works.

## 6. Pen marking: full screen + zoom
- "Mark with pen" opens the document-only full-screen view (= Document mode + pen layer).
- Two-finger pinch zooms / pans; the pen draws (touch and pen are separate pointer types).
- Ink stored in page coordinates, so it stays put at any zoom; pages re-rendered sharper when zoomed in.
- Bar: Undo · Cancel · Send marks.

## 4. Nextcloud picker always starts at the top
- Every time the Nextcloud button is tapped, open at his Nextcloud root, not the last folder used.
- Where: `openPicker` in `web/app.js` (stop reusing `picker.path`).

# Batch 2 (built and tested locally, not deployed)

## 7. Send button stays usable while a question card is open
- It was disabled whenever the agent was busy, and the agent counts as busy while waiting for answers.
  Now it is disabled only when busy *and* no card is open (the message goes with his answers).

## 8. Date / time questions + Indian time everywhere
- `ask_user` question `type: "date" | "time"`: a calendar / clock instead of options (quick picks
  optional). Answers come back like "Thursday, 19 November 2026" and "3:00 PM".
- Server, agent shell and file times forced to Asia/Kolkata; prompt says all times are IST and to
  never mention time zones; "today" in the first message includes the weekday.

## 9. Pen marking: pen only writes, fingers only move/zoom; pen-button eraser
- While marking, fingers are handled with pointer events (pointerType "touch") so the pen can
  never pan or zoom; the pen never reaches that code.
- Holding the pen's side button (or using its eraser end) erases any line it touches.

# Batch 3 (built and tested locally, not deployed)

## 10. No input blocks another; open questions stay open
- Three kinds of input — a message (text, photos, files), pen marks, answers to a card — are accepted
  at any time. The server never answers "busy" any more.
  - agent waiting on a card → the input reaches it now; the card stays open if not answered
  - agent working → kept and handed over at its next question or when it finishes
  - agent idle → starts a new turn
- Each card has an id and stays open (on screen and in job.json `open_cards`) until he answers it,
  even several turns later; late answers reach the agent as "answers to your earlier questions".
- The prompt tells the agent not to re-ask open questions.
- A failed send puts the text/photos back (or keeps the pen marks on the page) instead of losing them.
