# Add a recording page (/onboard): notes for whoever edits it next

Files: `onboard.html` (shell), `onboard.css` (look), `onboard.js` (all logic, no libraries).
Server side lives in `app/recordings.py`; this page only calls `/api/rec...`.

## Hard rules (keep them)
- Step drafting runs on this laptop by default (`scripts/draft_local.py`). Cloud AI (`scripts/label.py`
  via `MUEKRU_DRAFT_SCRIPT`) still needs `{"confirm": true}` and his AI consent before frames leave.
- The Steps step auto-starts local draft when there are no step instructions yet.
- His name is asked for and shown only when `consent.face` is "yes". Otherwise the page sends
  `worker.display = "hands_only"` and an empty name (the server also clears it).
- Thai and English only. Burmese (`my`, `my_status`) is never shown but is kept untouched in steps.
- No confirm()/alert() dialogs (they block the CDP tests). Deletes use a two-click button.

## Page structure
- Top bar (same as /lab): brand, `.screens` nav (1 to 5 POST /api/screen then open "/", 6 opens /lab),
  `#conn` ("The app is not answering", shown when polling fails), "Back to the demo".
- `section.detail`: `#rail` (stepper: 6 `button[data-step]`, `.on` = current, `.done`, `.busy`
  while a job for that step runs; `.dot.mark.done/.needs`; a status line under each from `railSub()`),
  `#step-card` (the current step, with an `.eyebrow` "Step n of 6" added by `renderStep()`),
  `#btn-back`, `#nav-note`, `#btn-next` (the nav row is sticky at the bottom).
- Open a recording with the URL hash: `#rec=<id>&step=<n>`, or `#new` for a new upload. There is no
  recordings list or passport column on the page anymore.
- Hidden file input: `#file-video` (new upload).
- URL hash keeps the place: `#new` or `#rec=<id>&step=<n>`. Esc goes back to `/lesson`
  (not while typing or in full screen).

## Main JS pieces (onboard.js)
- `S`: page state. `S.list` = last `GET /api/rec`, `S.rec` = selected recording, `S.step` 1..6.
- `api(method, path, body)`: fetch wrapper, throws `Error(data.error)`. `sendFile(url, file, type, onProgress)`:
  XHR upload with real progress. Both bump `S.seq` so an older poll never overwrites newer state.
- `pollLoop()` / `refreshNow()` / `applyList()` / `mergeRec()`: poll every 1 s while any job runs
  (or an upload is going), else every 4 s.
- `renderAll()` = `renderList()` + `renderRail()` + `renderStep()`. Each view is built once per
  "shape" (`view.shape(rec)`) and then only `update(rec)`d, so typing is never lost.
  `setIfIdle()` and `S.pending` stop polls from overwriting a field being edited.
- `player(url, {overlay, extra})`: video + speed buttons (0.25x/0.5x/1x, shared, saved in
  localStorage `muekru.onboardRate`) + "Full screen" on the `.stage` (video plus overlay canvas).
- `drawHandsOverlay()` / `hands/preview`: skeleton on the clip canvas after `ready.hands`. Left `#c98a12`,
  right `#3f8f7c`. `GET /api/rec/<id>/hands/preview` is trainer-only (not counted as a learner leak).
  `track2d.mp4` is also built in the hands job (or `POST .../track2d`) for a burned-in copy.
- `progress()`, `showJob()`: progress bars and job failure messages.
- `twoClick()`: "Delete for good?" style confirm (4 s window).

## Steps and API calls
| Step | View | Done when | Calls |
|---|---|---|---|
| 1 Video | `viewUpload` (no rec) / `viewVideo` (`#title`, one player, no speed) | `ready.clip` and a title | `POST /api/rec/upload?name=` (raw body), `PUT /api/rec/<id> {title}` on change. The whole upload is prepared as the clip (`POST /api/rec/<id>/clip` from 0 to its length, no stereo crop). A title typed before the file is saved with the upload. Original: shows the clip and the title. |
| 2 Hands | `viewHands` (player switches to `track2d_url` when ready) | `ready.hands` | `POST /api/rec/<id>/hands` runs `hands.py`, `hands_cutout.py`, `track2d.py`; `GET /api/rec/<id>/hands` is the coverage strip only |
| 3 Steps | `viewSteps` (`#draft-hint`, auto `POST .../draft` when steps empty, `#srows`, auto-save) | every step approved | `scripts/draft_local.py` via `POST /api/rec/<id>/draft`, `PUT .../steps` on each edit |
| 4 Consent | `viewConsent` (`#c-on`, `.tri[data-q]`, `#c-owned #c-private`, `#c-status`) | `consent_confirmed` + both checks | `PUT /api/rec/<id> {worker / consent / checks}` per field |
| 5 Review | `viewReview` (lesson-style `.ob-s2`, `#review-list` step cards, `#review-ready` checklist, consent summary) | `ready.can_activate` or `active` | read-only preview |
| 6 Ready | `viewReady` (`#btn-activate`, `#btn-switch-back`, `#btn-delete`) | `active` | `POST /api/rec/<id>/activate`, `POST /api/rec/original/activate`, `POST /api/rec/<id>/delete` |

Step editor: rows stay sorted by start time, because the server sorts by start on save (so there is
no move up/down). Unknown step fields are kept. Changing Thai text sets `th_status` back to "draft".
While step edits are unsaved you cannot switch recordings (a note says so).

## Testing
`tests/e2e_onboard.mjs` drives the whole flow in headless Chrome behind a dead proxy (44 checks).
Run it only against a test server with temp data and the fake label script, never 8790 or 8791:

```sh
T=$(mktemp -d); mkdir -p $T/data $T/media $T/vids
cp data/labels.json data/hands.json $T/data/; cp -c media/clip.mp4 $T/media/; cp media/poster.jpg $T/media/
ffmpeg -v error -f lavfi -i testsrc=duration=20:size=1280x720:rate=30 -pix_fmt yuv420p $T/vids/t.mp4
ffmpeg -v error -f lavfi -i testsrc=duration=20:size=2560x720:rate=30 -pix_fmt yuv420p $T/vids/st.mp4
ffmpeg -v error -f lavfi -i testsrc=duration=5:size=640x360:rate=30 -f lavfi -i sine=frequency=440:duration=5 \
  -pix_fmt yuv420p -c:a aac -shortest $T/vids/r.mp4
MUEKRU_DATA_DIR=$T/data MUEKRU_MEDIA_DIR=$T/media MUEKRU_TTS=off MUEKRU_FREE_MARGIN=0 \
  MUEKRU_DRAFT_SCRIPT=$PWD/tests/fake_draft.py .venv/bin/python app/server.py --port 8794 --rehearsal &
MUEKRU_ONBOARD_URL=http://127.0.0.1:8794 MUEKRU_MEDIA_DIR=$T/media MUEKRU_TEST_VIDEOS=$T/vids node tests/e2e_onboard.mjs
```
Then stop that server and delete `$T`. Screenshots go to `/tmp/muekru_clips/onboard_*.png`.

## Known gaps
- The thank you camera: since 2026-12-16 21:40 headless Chrome's test camera answers, so the test
  records a real take through the page (turn on, record, stop, save). Earlier it never answered and
  the test posted a canvas-made webm instead; that fallback is still there. A real webcam is still
  untested: try it once in real Chrome, which asks for camera permission the first time.
- `ready.hands` is true only when at least one frame had hands (fixed on the server 2026-12-16).
- Not tested in the browser yet: the draft failure message (start the test server with
  FAKE_LABEL_FAIL=1), the preview job for non-h264 uploads, drag and drop, the size limit message.
- Design pass 2026-12-16 (stepper, passport, top bar, segmented consent answers). 44 of 44 still pass.
  One run showed a 404 on the old reaction.mp4 right after "Remove", and one run hung.
  Fixed 2026-12-16 21:45: the 404 was not a poll race. When a video element is removed, Chrome
  cancels its open request and asks for the rest of the file again, which is gone after Remove.
  `releaseMedia()` now lets go of the video before Remove and whenever the step view or the reaction
  box is rebuilt. The hang: every page call in the test now has a 30 s limit, the whole run 8 minutes,
  and any dialog (a leave warning) is closed and reported, so a stuck step fails with its name.
  After the fix: 3 of 3 runs passed.