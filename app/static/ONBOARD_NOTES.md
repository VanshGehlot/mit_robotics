# Add a recording page (/onboard): notes for whoever edits it next

Files: `onboard.html` (shell), `onboard.css` (look), `onboard.js` (all logic, no libraries).
Server side lives in `app/recordings.py`; this page only calls `/api/rec...`.

## Hard rules (keep them)
- Frames leave the laptop only through `POST /api/rec/<id>/draft {"confirm": true}`, and the
  button stays disabled until `draft.allowed` is true and the "He agreed in writing..." box is ticked.
- His name is asked for and shown only when `consent.face` is "yes". Otherwise the page sends
  `worker.display = "hands_only"` and an empty name (the server also clears it).
- Thai and English only. Burmese (`my`, `my_status`) is never shown but is kept untouched in steps.
- No confirm()/alert() dialogs (they block the CDP tests). Deletes use a two-click button.

## Page structure
- Top bar (same as /lab): brand, `.screens` nav (1 to 5 POST /api/screen then open "/", 6 opens /lab),
  `#conn` ("The app is not answering", shown when polling fails), "Back to the demo".
- Left `aside.side`: `#btn-new`, `#rec-list` (one `button.rec-card[data-id]` per recording,
  original first), `#free` (free disk space).
- Middle `section.detail`: `#rail` (stepper: 7 `button[data-step]`, `.on` = current, `.done`, `.busy`
  while a job for that step runs; `.dot.mark.done/.needs`; a status line under each from `railSub()`),
  `#step-card` (the current step, with an `.eyebrow` "Step n of 7" added by `renderStep()`),
  `#btn-back`, `#nav-note`, `#btn-next` (the nav row is sticky at the bottom).
- Right `aside#passport` (`renderPassport()`): the selected recording at a glance. Ready for the demo
  (6 segments), "Where it may go" (his 4 answers as routes: people, AI, robots, name and face),
  who asked him, his share (mockup), the two checks, the last consent change, and what the data holds.
  With no recording selected it shows "How it works". Under 1700 px wide it moves below the list.
- Hidden file inputs: `#file-video` (new upload), `#file-reaction` (his reaction).
- URL hash keeps the place: `#new` or `#rec=<id>&step=<n>`. Esc goes back to `/`
  (not while typing or in full screen).

## Main JS pieces (onboard.js)
- `S`: page state. `S.list` = last `GET /api/rec`, `S.rec` = selected recording, `S.step` 1..7.
- `api(method, path, body)`: fetch wrapper, throws `Error(data.error)`. `sendFile(url, file, type, onProgress)`:
  XHR upload with real progress. Both bump `S.seq` so an older poll never overwrites newer state.
- `pollLoop()` / `refreshNow()` / `applyList()` / `mergeRec()`: poll every 1 s while any job runs
  (or an upload is going), else every 4 s.
- `renderAll()` = `renderList()` + `renderRail()` + `renderStep()`. Each view is built once per
  "shape" (`view.shape(rec)`) and then only `update(rec)`d, so typing is never lost.
  `setIfIdle()` and `S.pending` stop polls from overwriting a field being edited.
- `player(url, {overlay, extra})`: video + speed buttons (0.25x/0.5x/1x, shared, saved in
  localStorage `muekru.onboardRate`) + "Full screen" on the `.stage` (video plus overlay canvas).
- `drawHands()` / `nearestFrame()`: 2D skeleton overlay on step 4. Left `#c98a12`, right `#3f8f7c`.
  Draws only frames the tracker really saw (within 1.5 frames), never in between.
- `progress()`, `showJob()`: progress bars and job failure messages.
- `twoClick()`: "Delete for good?" style confirm (4 s window).

## Steps and API calls
| Step | View | Done when | Calls |
|---|---|---|---|
| 1 Video | `viewUpload` (no rec) / `viewVideo` | `ready.clip` | `POST /api/rec/upload?name=` (raw body), `POST /api/rec/<id>/clip {start,end,stereo_left}`. Original: shows the clip only. Stereo box pre-ticked when width/height >= 2.4. |
| 2 Skill | `viewSkill` (`#title`) | title set | `PUT /api/rec/<id> {title}` on change |
| 3 Consent | `viewConsent` (`#c-by #c-on #c-signed`, `.tri[data-q]`, `#c-name`, `#c-share`, `#c-owned #c-private`, `#c-status`, `#c-log`) | `consent_confirmed` + both checks | `PUT /api/rec/<id> {worker / consent / checks}` per field |
| 4 Hands | `viewHands` (`#btn-hands`, `#hands-result`) | `ready.hands` | `POST /api/rec/<id>/hands`, `GET /api/rec/<id>/hands` for the overlay |
| 5 Steps | `viewSteps` (`#draft-agree #btn-draft`, `#srows`, `#btn-add-step #btn-save-steps`, `#steps-err`) | every step approved | `POST /api/rec/<id>/draft {confirm:true}`, `PUT /api/rec/<id>/steps {steps}` |
| 6 Ready | `viewReady` (`#ready-list`, `#btn-activate`, `#btn-switch-back`, `#btn-delete`) | `active` | `POST /api/rec/<id>/activate`, `POST /api/rec/original/activate`, `POST /api/rec/<id>/delete` |
| 7 Reaction | `viewReaction` (`#thanks-ok #btn-cam-on #btn-rec #btn-stop #btn-save-thanks`, `#thanks-list`, `#reaction-noface`, `#drop-reaction`, `#btn-reaction-remove`) | reaction or a thanks clip | `POST /api/rec/<id>/thanks?name=thanks.webm&learner_ok=1` (webm), `POST .../thanks/delete {n}`, `POST /api/rec/<id>/reaction?name=&face=yes|no_face`, `POST .../reaction/delete` |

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
  MUEKRU_LABEL_SCRIPT=$PWD/tests/fake_label.py .venv/bin/python app/server.py --port 8794 --rehearsal &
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
