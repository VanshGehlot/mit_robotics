# MueKru demo

One recording. Two students. A worker's first person clip becomes a lesson for
a person. The robot side stays locked until a learner has passed and the
worker agrees.

Everything runs on this laptop. Nothing is sent to the internet.

## What is in this repository

Code only: the app (`app/`), the data scripts (`scripts/`), the tests (`tests/`)
and the script that builds the pitch deck (`pitch/`). The recordings, the hand
data and the worker's consent records stay on the demo laptop and are not
published here. To run it, add your own recording at `/onboard`, or put a clip
at `media/clip.mp4` and its steps at `data/labels.json`.

## Start

```
cd ~/muekru
./run.sh
```

This starts the server at http://127.0.0.1:8790 and opens it in the browser.
Press Ctrl-C in the terminal to stop.

- `./run.sh --rehearsal` for practice runs. Passes are saved as rehearsal and
  are not counted, and a REHEARSAL tag shows on screen.
- `./run.sh --no-open` starts without opening the browser.

Open the page twice (laptop screen and projector) and both stay in sync.

## Presenter keys

Press H on the page to show these.

| Key | Does |
|:--|:--|
| Right, Page Down | Next screen |
| Left, Page Up | Previous screen |
| 1 to 5 | Go to a screen |
| V or 6 | Open the robot lab (Esc comes back) |
| N or Down, B or Up | Next or previous lesson step |
| T | Tick the next step, then show the step after it |
| U | Untick the last step |
| C | Robot permission on or off |
| L | Thai or English |
| P | Read this step aloud |
| A | Read each step aloud, on or off |
| G | Swap the robot twin and his video |
| Z | Lesson video full size, or back. The step's instruction stays on screen |
| Comma, period | Lesson video slower or faster: 1x, 0.75x, 0.5x, 0.25x (also buttons on the video) |
| O | Add a recording: upload, consent, steps |
| E | Show every learner test result (Esc comes back) |
| Space | Play or pause |
| Shift R | Reset to the start (under 3 seconds) |
| S | Load the saved run |
| Shift S | Save this run as the saved run |
| F | Full screen |

## Screens

1. The recording, with the two switches: Teach people and Teach robots.
2. Review: AI draft steps. Edit, approve, save.
3. Learn: a person learns, in Thai or English, with a Listen button. The lesson video has
   slow motion (1x to 0.25x) and a full size view that keeps the instruction on screen.
4. The worker: learners passed, who can use the recording, earnings (mockup).
5. Ending: the worker's reaction video if `media/reaction.mp4` exists, then the real count.
6. Robot lab (`/lab`): the robot side, locked until the gate opens. It replays his measured
   3D hand motion. No robot is trained here. C turns robot permission off and the lab goes dark.

## The gate

One function in `app/server.py`, `robot_open()`:

```
robot_open = learner_passed AND consent_live.robot
             AND labels.consent.robot AND labels.consent.confirmed
```

The screen and the download both use it. The download returns an error
whenever the robot side is locked, even if it is called directly.

- `learner_passed` means every step was ticked in the current run, or a saved run is loaded.
- The robot switch cannot be turned on unless `labels.json` says the worker
  agreed (`consent.robot` true) and that answer is confirmed (`consent.confirmed` true).
- Reset starts a new run. Real passes are never deleted.

## Add a recording

Open http://127.0.0.1:8790/onboard (or press O, or "Add a recording" on screen 1).
Seven steps: upload a work video, name the skill and cut the part to teach (5 seconds to
2 minutes; for a side by side stereo file, keep the left view), record his consent as four
separate answers, find hands on this laptop, write the steps or draft them with AI,
check everything is ready, then "Use in the demo". "Use the demo recording" switches back.

- His four answers are asked separately: teach people, send pictures to an AI service,
  robot labs, and showing his name and face. Each is yes, no or not asked. Who asked him,
  the date and "signed in his own language" are needed too. Every change is logged.
- "Draft with AI" is the only thing that sends anything off this laptop. It needs his
  yes to AI, "we own this recording", and a tick next to the button. It needs API access to an AI model too (see the notes at the top of `scripts/label.py`).
- A recording only goes into the demo with a clip, steps, complete consent with a yes to
  teaching people, "we own it", and "no faces, screens, logos or documents".
- Switching moves the files of the recording in use to `data/recordings/<id>/` and
  `media/recordings/<id>/`, and moves the chosen one in. Passes stay with their recording.

## Reaction loop

On the last step of /onboard:
- The learner records a short thank you on this laptop's camera, only after they agree.
  Download it and send it to the field team to show him.
- Upload his reaction video when it comes back. If his face is in it, that needs his yes
  to name and face; otherwise tick that his face is not in it. Screen 5 plays it.

## Files

- `data/labels.json`: steps and the worker's consent. Edit steps on screen 2.
  Consent comes from his signed answers, entered on /onboard (the Consent step).
- `data/active.json`: which recording the demo uses. `data/recordings/<id>/recording.json`:
  each recording's onboarding answers and consent log. Uploads live in `media/recordings/<id>/`.
- `data/hands.json`: hand points from `scripts/hands.py`.
- `data/learners.json`: one record per pass, written by the server. Not editable from the page.
- `data/state.json`: the current run. `data/saved_run.json`: the backup pass.
- `data/backups/`: a copy of labels.json from before every save.
- `data/hands3d.json`: 3D hand points in metres from the calibrated stereo pair (`scripts/hands3d.py`).
- `data/robot.json`: gripper poses retargeted from the 3D hands (`scripts/robot_twin.py`).
- `media/clip.mp4`, `media/poster.jpg`, optional `media/reaction.mp4`.
- `media/tts/`: computer voice clips (macOS `say`: Thai Kanya, English Samantha), made once and reused offline.
- `media/voice/<lang>_<step id>.m4a` (or .mp3, .wav): a person's recording. It replaces the computer
  voice for that step. Burmese has no computer voice, so Burmese audio needs these files.

## Stage mode

`./run.sh --kiosk` opens the demo in its own full screen Chrome window: the voice plays
without a click, Chrome's translate pop up stays away, and the Mac's screen stays awake
while the app runs. Quit that window with Cmd Q. It uses a separate Chrome profile, so
your own tabs and notifications stay out of it.

## Learner test

Open http://127.0.0.1:8790/tests on the trainer's laptop. For each learner, save the
language, steps right before and after one use of the lesson, and minutes. No names:
results are saved as Learner 1, 2, 3 in `data/learner_tests.json`, and every result
stays, including anyone who did worse. "Present results" shows the table big for the
projector. Test results are not stage passes and never change the learner count.

## Stage check

```
.venv/bin/python scripts/preflight.py
```

Prints OK, WARN or STOP for everything the stage run needs: real labels, consent,
native speaker checks, voice clips, saved run, reaction video, live mode, no secrets.
Run it before every rehearsal and on Friday morning.

## Tests

```
.venv/bin/python -m unittest -v tests/test_app.py
node tests/e2e.mjs              # section 9 acceptance run in headless Chrome
node tests/e2e_recordings.mjs   # slow motion, full size, switching to an upload and back
```

The tests start their own servers on temp copies of the data, so the real
files are never touched. To also check for client names, pass them in:
`MUEKRU_BLOCKLIST="name one,name two" python3 -m unittest tests/test_app.py`.

## Fonts

Bai Jamjuree and Noto Sans Myanmar, stored in `app/static/fonts` under the SIL
Open Font License 1.1 (license files next to them).
