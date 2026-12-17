<p align="center">
  <img src=".github/assets/banner.svg" alt="MueKru. One recording. Two students. A person learns first. A robot learns only if the worker says yes." width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-0f4a3a"></a>
  <img alt="Python 3.10 or newer" src="https://img.shields.io/badge/python-3.10%2B-0f4a3a">
  <img alt="The server has no dependencies" src="https://img.shields.io/badge/server-no%20dependencies-0f4a3a">
  <img alt="Runs offline" src="https://img.shields.io/badge/runs-offline-0f4a3a">
  <img alt="7 lesson languages" src="https://img.shields.io/badge/lesson%20languages-7-c98a12">
  <img alt="58 unit tests" src="https://img.shields.io/badge/unit%20tests-58%20passing-c98a12">
</p>

<p align="center">
  <b><a href="#quick-start">Quick start</a></b> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#the-lock">The lock</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#honest-limits">Honest limits</a> ·
  <a href="#questions-people-ask">Questions</a>
</p>

# MueKru (มือครู, "hand teacher")

**A skilled worker records a job once. That one recording teaches a person first, and becomes robot training data only if the worker says yes.**

MueKru turns a first person work video into a step by step lesson in seven languages. The same recording also holds 3D hand motion that robot labs want. That part stays locked until two things are true: a real person has learned from the lesson, and the worker's signed consent is on file. If he says no, the robot side shuts at once and the lesson for people keeps working.

It is one small app that runs on a laptop with no internet.

```bash
git clone https://github.com/VanshGehlot/mit_robotics.git
cd mit_robotics
python3 scripts/sample_setup.py   # a starter set made from a test pattern video
./run.sh                          # opens http://127.0.0.1:8790
```

## The problem

- **Know-how leaves with the worker.** Years of hand skill sit with one person and are hard to pass on.
- **Language keeps people out.** A lesson in one language does not reach a mixed workforce.
- **Robot data is taken, not given.** Hand motion is collected for robot training, and the person whose hands they are rarely gets a say.

MueKru answers all three with one recording and one rule.

## How it works

<p align="center">
  <img src=".github/assets/flow.svg" alt="Five steps: record, draft the steps, a person learns, the worker says yes, the robot data opens." width="100%">
</p>

| | A usual data pipeline | MueKru |
|:--|:--|:--|
| Who benefits first | The model | A person who learns the skill |
| Consent | One form, once | Four separate answers, logged, and he can say no later |
| If he says no | Data is already out | The robot side and the download shut at once |
| Where the video lives | A cloud bucket | The laptop |
| Translations | Shipped as final | Marked draft until a native speaker checks them |

## The lock

The whole idea is one rule, checked in one place (`robot_open()` in [`app/server.py`](app/server.py)):

```
robot_open = learner_passed        (on the steps as they are now)
             AND worker_said_yes   (to robots)
             AND answers_signed    (his signed record is on file)
```

- **Every route uses it.** The robot lab, the 3D hand points, the robot data and the download all call the same check. With the lock shut, each of them answers 403, even when called directly.
- **A pass belongs to its steps.** Edit a step and earlier passes stop opening the lock, so nobody can pass an easy lesson and unlock a different one.
- **His no always wins.** A recorded no cannot be overridden by a switch, a rehearsal mode or a saved run.
- **It is tested.** [`tests/leak_check.py`](tests/leak_check.py) calls every data address on a running server and fails if a single hand coordinate comes back while robots are off.

## What you get

| | |
|:--|:--|
| **A lesson in 7 languages** | Thai, Burmese, Khmer, Lao, Vietnamese, Chinese and English. Steps can be read aloud, slowed to 0.25x and shown full size. |
| **Steps drafted for you** | An AI model drafts 4 or 5 short steps from frames of the clip. A person edits and approves every one. |
| **Consent as data** | Teach people, send pictures to an AI service, robot labs, name and face. Four answers, each yes, no or not asked, with who asked him and a change log. |
| **3D hands from stereo video** | 21 points per hand found in each camera view, then triangulated with the rig's calibration. No smoothing, no guessing. |
| **Robot lab** | A rotatable 3D view of his real hand motion, per step episodes with a ready or review verdict, and an episode download that carries his consent. |
| **Add a recording in 6 steps** | Name the job, upload the video, find hands, write steps, record consent, review, use in the demo. All in the browser at `/onboard`. |
| **Learner tests** | Record a try before and a try after for each learner, including anyone who did worse. |
| **Stage ready** | Full screen mode, clicker support, a saved backup run, and a preflight script that says STOP when something is not ready. |

## Quick start

You need Python 3.10 or newer, `ffmpeg`, and a browser. The server itself uses only the Python standard library.

```bash
git clone https://github.com/VanshGehlot/mit_robotics.git
cd mit_robotics
python3 scripts/sample_setup.py
./run.sh
```

The starter set is a test pattern video with three placeholder steps and no consent, so the robot side starts locked. That is the rule working. To use a real recording, open `/onboard` and follow the six steps.

| Command | What it does |
|:--|:--|
| `./run.sh` | Start and open the browser |
| `./run.sh --rehearsal` | Practice run. Passes are tagged and not counted |
| `./run.sh --simulated` | Rehearse as if he said yes. Every page says Simulated and the download stays shut |
| `./run.sh --stage` | Test the learner on a short set of steps |
| `./run.sh --kiosk` | Full screen window for a stage, screen kept awake |

Finding hands in your own video needs a few extra packages (`mediapipe`, `opencv-python`, `numpy`) in a Python 3.12 environment. The lesson side works without them. Local step drafting uses the same stack; optional `torch`, `transformers`, and `pillow` add BLIP scene captions on the laptop (no network).

## The screens

| Key | Screen | What happens |
|:--|:--|:--|
| 1 | Recording | The clip, and the two switches: Teach people and Teach robots |
| 2 | Review | Edit and approve each step and each language |
| 3 | Learn | A person follows the lesson. A trainer presses T for each step done right |
| 4 | Robot lab | His 3D hand motion and robot episodes. Locked until the rule is met |
| 5 | Worker | Who learned from him, who may use the recording, his share |
| 6 | Thanks | His reaction video and the real count of people taught |

Other keys: `L` language, `P` read aloud, `Z` full size video, `,` and `.` speed, `C` robot permission, `O` add a recording, `E` learner tests, `Shift R` reset, `H` help. A clicker's Page Down follows screens 1 to 6.

## Room devices (Wi-Fi camera and Wio Terminal)

A small camera over the trainee's table and a Wio Terminal beside them. The trainer's page, `/devices`, shows the teacher's clip beside the trainee's live picture. The laptop finds the trainee's hands in that picture and compares them with the teacher's in the same step. When something is off for a few seconds, the Wio beeps and says so in one line. The trainer can also send a line with one click.

```bash
./scripts/station.sh      # the app plus the devices; prints this laptop's Wi-Fi address
```

It never ticks a step or opens the robot side, saves no picture, and other machines on the Wi-Fi can only do the two device check-ins. Flashing, the full rule list and a no-hardware test are in [docs/devices.md](docs/devices.md).

## Honest limits

We would rather tell you than have you find out.

- **No robot was trained.** The app maps hand motion to a generic 6 joint robot hand and exports episodes. It has not been run on a real robot.
- **One clip is not a dataset.** The point is the pipeline: consent, a person tested lesson and checked hand motion, repeated across many workers.
- **Translations are drafts.** Every language except the one a person approved stays marked draft until a native speaker checks it.
- **The worker's share is a mockup.** The screen shows where it would go. The number is not decided.
- **This repository has code only.** Recordings, hand data and consent records stay on the demo laptop.

## Tests

```bash
python3 -m unittest tests/test_app.py          # 58 unit tests, each on its own temp server
python3 tests/leak_check.py 8790               # live check: no hand data while robots are off
node tests/e2e.mjs                             # the full demo flow in headless Chrome
```

The browser tests run Chrome behind a dead proxy, so nothing can leave the machine during a test.

## Project layout

```
app/server.py          the server, the lock and every route (standard library only)
app/recordings.py      upload, consent answers, jobs, switching recordings
app/static/            the screens: lesson, robot lab, onboarding, learner tests
app/station.py         the app plus the room devices (app/devices.py, app/live_worker.py)
firmware/              sketches for the Wi-Fi camera, the Wio Terminal and the wristband
scripts/hands.py       2D hand points in a video
scripts/hands3d.py     3D hand points from a calibrated stereo pair
scripts/robot_twin.py  hand motion mapped to gripper poses
scripts/label.py       draft the lesson steps from frames (dry run by default)
scripts/preflight.py   stage check: OK, WARN or STOP for every part
tests/                 unit tests, browser tests and the leak check
pitch/                 the script that builds the pitch deck
DEMO.md                the 3 minute demo script
```

## Questions people ask

**Why would a worker record?**
The plan is a share each time his recording teaches (the number is not decided yet). His name goes on the lesson if he wants it, and he decides whether robots may learn from it.

**Who pays?**
Training centres and factories pay for lessons. Robot labs pay for licensed, consented hand data.

**Does anything leave the laptop?**
Step drafting runs on the laptop by default (scene cuts plus optional BLIP captions). Cloud AI drafting is optional and still needs his consent before frames leave. Hand tracking and the rest stay local.

**Can I use my own video?**
Yes. Any work video from 5 seconds to 2 minutes. For 3D hands you need a calibrated stereo pair.

**What happens if he changes his mind?**
Set his answer to no. The robot lab, the robot data and the download shut on the next request. The lesson for people is a separate answer.

## Built at

The AI & Robotics Hackathon 2026: Building Better Futures, hosted by Bangkok Bank and the MIT Media Lab. All MueKru code was written at the event.

## License

[MIT](LICENSE). Bundled fonts keep their own licences in [`app/static/fonts`](app/static/fonts).

<p align="center">
  <img src=".github/assets/logo.svg" alt="MueKru logo" width="56"><br>
  <b>One recording. Two students. The worker stays in charge.</b><br>
  If this is useful to you, a star helps other people find it.
</p>
