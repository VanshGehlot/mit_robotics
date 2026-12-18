#!/usr/bin/env python3
"""MueKru demo server.

Python standard library only. It listens on 127.0.0.1 and never talks to the
internet. All state lives in the data folder as plain JSON files.

The robot gate lives in one function, robot_open(). The screen (GET /api/state),
the download (GET /api/export) and every route that gives out hand coordinates
(GET /api/hands, /api/hands3d, /api/robot) go through it,
so they can never disagree. While the gate is shut they answer 403 with the
reason. Consent counts as confirmed only when labels.json says so AND the active
recording's own record is complete and signed (gate_consent). A pass counts only
for the steps it was earned on (steps_version).

Lessons follow a second rule, lesson_open(): the worker's "teach people" answer.
The learner's table view gets his hands as pixels only, a video cut out on black
(GET /api/table/video), never coordinates. /media/ refuses hand files.

Usage:
    python3 app/server.py [--port 8790] [--rehearsal] [--simulated] [--simulated-open]

    --simulated  rehearse as if he said yes, while his real answers are not in.
                 Every page shows it, passes are rehearsal passes, and the
                 download stays shut. Also MUEKRU_SIMULATED=1.

Environment (used by the tests):
    MUEKRU_DATA_DIR   folder with labels.json, hands.json, optional hands3d.json,
                      optional robot.json and runtime files
    MUEKRU_MEDIA_DIR  folder with clip.mp4, poster.jpg, optional reaction.mp4,
                      optional source/calibration.yaml, optional recorded voice
                      clips in voice/ and the computer voice cache in tts/
    MUEKRU_TTS=off    no computer voices (the tests use this, so they never run say)
"""
from __future__ import annotations

import argparse
import errno
import hashlib
import io
import json
import os
import re
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import types
import uuid
import zipfile
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = (ROOT / "app" / "static").resolve()
if str(ROOT / "app") not in sys.path:
    sys.path.insert(0, str(ROOT / "app"))
import recordings  # noqa: E402  (upload, onboarding and switching recordings)
import accounts  # noqa: E402  (trainer and trainee accounts, training sessions)
import tap  # noqa: E402  (optional teacher's tap: camera check of the part; off unless --tap)
import coach  # noqa: E402  (optional live coach, realtime voice; off unless --coach)
import devices  # noqa: E402  (Wi-Fi camera and Wio Terminal on the LAN; trainer's /devices page)
DATA_DIR = Path(os.environ.get("MUEKRU_DATA_DIR") or ROOT / "data").resolve()
MEDIA_DIR = Path(os.environ.get("MUEKRU_MEDIA_DIR") or ROOT / "media").resolve()

LABELS = DATA_DIR / "labels.json"
HANDS = DATA_DIR / "hands.json"
HANDS3D = DATA_DIR / "hands3d.json"
ROBOT = DATA_DIR / "robot.json"
CALIBRATION = MEDIA_DIR / "source" / "calibration.yaml"
LEARNERS = DATA_DIR / "learners.json"
STATE = DATA_DIR / "state.json"
SAVED_RUN = DATA_DIR / "saved_run.json"
LEARNER_TESTS = DATA_DIR / "learner_tests.json"  # before and after test results, no names
PERMISSION_LOG = DATA_DIR / "permission_log.json"  # every press of a permission switch on stage, with its time
PERMISSION_LOG_MAX = 500
BACKUPS = DATA_DIR / "backups"
VOICE_DIR = MEDIA_DIR / "voice"  # recorded clips: <lang>_<step id>.m4a, .mp3 or .wav
TTS_DIR = MEDIA_DIR / "tts"      # computer voice clips, made once and kept
VOICE_SUFFIXES = (".m4a", ".mp3", ".wav")

# Lesson languages, in picker order: Thai, then the languages of the four
# nationalities in Thailand's migrant worker agreements (Myanmar, Cambodia,
# Laos, Vietnam), then Chinese and English. English is the
# source text. Every other language is a draft until a native speaker checks it.
# This Mac has no Burmese, Khmer or Lao computer voice: those need a recorded clip.
#   code, English name, own name, lang tag for the page, font stack,
#   computer voices to try (best first)
_BODY_FONT = "'Bai Jamjuree', sans-serif"
LANGUAGES = (
    ("th", "Thai", "ไทย", "th", _BODY_FONT, ("Kanya",)),
    ("my", "Burmese", "မြန်မာ", "my", "'Noto Sans Myanmar', 'Myanmar Sangam MN', 'Bai Jamjuree', sans-serif", ()),
    ("km", "Khmer", "ខ្មែរ", "km", "'Bai Jamjuree', 'Noto Sans Khmer', 'Khmer Sangam MN', sans-serif", ()),
    ("lo", "Lao", "ລາວ", "lo", "'Bai Jamjuree', 'Noto Sans Lao', 'Lao Sangam MN', sans-serif", ()),
    ("vi", "Vietnamese", "Tiếng Việt", "vi", _BODY_FONT, ("Linh",)),
    ("zh", "Chinese", "中文", "zh-Hans",
     "'Bai Jamjuree', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
     ("Tingting", "Ting-Ting")),
    # More languages, offered in Add a recording. "ind" because a step already has an "id".
    ("hi", "Hindi", "हिन्दी", "hi",
     "'Bai Jamjuree', 'Kohinoor Devanagari', 'Devanagari Sangam MN', 'Noto Sans Devanagari', sans-serif", ("Lekha",)),
    ("bn", "Bengali", "বাংলা", "bn",
     "'Bai Jamjuree', 'Kohinoor Bangla', 'Bangla Sangam MN', 'Noto Sans Bengali', sans-serif", ("Piya",)),
    ("ne", "Nepali", "नेपाली", "ne",
     "'Bai Jamjuree', 'Kohinoor Devanagari', 'Devanagari Sangam MN', 'Noto Sans Devanagari', sans-serif", ()),
    ("ind", "Indonesian", "Bahasa Indonesia", "id", _BODY_FONT, ("Damayanti",)),
    ("ms", "Malay", "Bahasa Melayu", "ms", _BODY_FONT, ("Amira",)),
    ("tl", "Filipino", "Filipino", "fil", _BODY_FONT, ()),
    ("ja", "Japanese", "日本語", "ja",
     "'Bai Jamjuree', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', sans-serif", ("Kyoko",)),
    ("ko", "Korean", "한국어", "ko", "'Bai Jamjuree', 'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif", ("Yuna",)),
    ("en", "English", "English", "en", _BODY_FONT, ("Samantha", "Daniel", "Karen", "Moira", "Tessa")),
)
LANGS = tuple(row[0] for row in LANGUAGES)
TRANSLATED = tuple(code for code in LANGS if code != "en")  # each one has a <code>_status
LANG_NAMES = {row[0]: row[1] for row in LANGUAGES}
VOICE_PREFS = {row[0]: row[5] for row in LANGUAGES}
# A lesson with no choice saved in its labels.json ("languages") offers these, as before.
DEFAULT_LESSON_LANGS = ("th", "my", "km", "lo", "vi", "zh", "en")
# Groups for the language picker in Add a recording: languages of workers in Thailand first.
LANG_GROUPS = {code: ("source" if code == "en" else "workplace" if code in DEFAULT_LESSON_LANGS else "more")
               for code in LANGS}
DEFAULT_LANG = "th"
SCREENS = (1, 2, 3, 4, 5)
STATUSES = ("draft", "checked")

MSG_OPEN = "Open. It taught a person first."
MSG_OPEN_SIM = "Open in Simulated mode. No learner has passed yet."
MSG_LOCKED = "Locked. It has to teach a person first."
MSG_SAID_NO = "The worker said no."
MSG_NOT_AGREED = "The worker has not agreed."
MSG_NOT_CONFIRMED = "Consent not confirmed."
MSG_STALE = "The steps changed. A learner has to pass the new steps first."
MSG_SIMULATED = "Simulated consent for rehearsal. His real answers are not in yet."
MSG_SIM_EXPORT = "Simulated mode: the download needs his real signed consent."
MSG_HAND_FILES = "Hand files are not served here. The learner's view uses /api/table/video."

GATE_RULE = ("robot_open = learner_passed (on the current steps) AND consent_live.robot "
             "AND labels.consent.robot AND consent confirmed (labels.json and his signed record)")

NO_ROBOT_LINE = "No robot is trained in this demo."
TERMS_NOT_SET = "Use terms: set by the worker. Not set yet."

LOCK = threading.RLock()
MODE = "live"  # "rehearsal" when started with --rehearsal or --simulated
SIMULATED = False  # --simulated: rehearse as if he said yes, while his real answers are not in
SIMULATED_OPEN = False  # --simulated-open: Simulated, and the robot side opens without a pass
ROBOTS_ALWAYS_OPEN = False  # --robots-always-open: Simulated, the robot side is open and nothing shuts it
STAGE_IDS: tuple = ()  # --stage: the learner is tested on these steps only (the stage lesson). Empty: every step
STAGE_LANGS = ("th", "my", "en")  # --stage: the only lesson languages offered on stage
MSG_SIMULATED_STAGE = "Simulated on stage."
EPOCH = uuid.uuid4().hex[:8]  # changes on every start, so pages know to resync

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
}


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------- files

def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def mtime(path: Path):
    try:
        return path.stat().st_mtime
    except FileNotFoundError:
        return None


def read_json(path: Path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def write_json(path: Path, obj) -> None:
    """Write JSON atomically: a crash never leaves a half written file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------- data

def load_labels() -> dict:
    labels = read_json(LABELS, None)
    if not isinstance(labels, dict):
        raise ApiError(500, f"labels.json is missing or not valid in {DATA_DIR}")
    if not isinstance(labels.get("steps"), list):
        labels["steps"] = []
    return labels


def consent_of(labels: dict) -> dict:
    """What the worker really agreed to, as written in labels.json."""
    c = labels.get("consent") or {}
    return {
        "lesson": c.get("lesson") is True,
        "robot": c.get("robot") is True,
        "confirmed": c.get("confirmed") is True,
    }


def gate_consent(labels: dict) -> dict:
    """The consent every gate reads: the robot gate, the lesson rule and the switch.

    Real consent is confirmed only when labels.json says so AND the active
    recording's own record is complete and signed (every answer asked, who
    asked him, signed in his own language). A "no" in either place wins.

    With --simulated, while his real answers are not complete, a rehearsal acts
    as if he said yes to both. The state says so on every page, passes are
    rehearsal passes, and the download stays shut. A complete real record always
    wins over simulation, so his real no can never be simulated away.
    """
    c = consent_of(labels)
    ok, missing, answers = recordings.active_consent()
    if c["confirmed"] and ok:
        return {"lesson": c["lesson"] and answers.get("people") == "yes",
                "robot": c["robot"] and answers.get("robots") == "yes",
                "confirmed": True, "simulated": False, "missing": []}
    if ok:
        missing = ["His answers are not in labels.json yet"]
    elif not missing:
        missing = ["labels.json does not mark it confirmed"]
    if SIMULATED:
        return {"lesson": True, "robot": True, "confirmed": True, "simulated": True, "missing": missing}
    return {"lesson": c["lesson"], "robot": c["robot"], "confirmed": False, "simulated": False,
            "missing": missing}


def step_ids(labels: dict) -> list:
    return [s.get("id") for s in labels.get("steps", [])]


def steps_version(labels: dict) -> str:
    """A short fingerprint of the steps a learner is tested on: ids, times and
    English text. A pass counts only for the version it was earned on.
    Translations, check lines and review ticks do not change it."""
    def t(v):
        return round(float(v), 2) if isinstance(v, (int, float)) and not isinstance(v, bool) else None
    rows = [[s.get("id"), t(s.get("start")), t(s.get("end")), str(s.get("en") or "").strip()]
            for s in labels.get("steps", []) if isinstance(s, dict)]
    raw = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


def stage_ids() -> tuple:
    """The --stage steps, for the demo recording only: they are steps of that clip.
    Another recording put into the demo keeps its full lesson."""
    if not STAGE_IDS:
        return ()
    try:
        return STAGE_IDS if recordings.active_id() == recordings.ORIGINAL else ()
    except Exception:
        return STAGE_IDS


def lesson_labels(labels: dict) -> dict:
    """The steps a learner is tested on: every step, or with --stage only the
    stage lesson's steps. Review, editing, saving and the voice always use the
    full labels, so the stage lesson can never drop a step from labels.json."""
    ids = stage_ids()
    if not ids:
        return labels
    out = dict(labels)
    out["steps"] = [s for s in labels.get("steps", []) if isinstance(s, dict) and s.get("id") in ids]
    return out


def lesson_ids(labels: dict) -> list:
    return step_ids(lesson_labels(labels))


def lesson_version(labels: dict) -> str:
    """steps_version of the lesson being tested. The stage lesson has its own
    tag, so a stage pass never counts for the full lesson, or the other way round."""
    v = steps_version(lesson_labels(labels))
    return f"stage-{v}" if stage_ids() else v


def chosen_langs(labels) -> tuple:
    """The lesson languages picked for this recording in Add a recording. English is always in."""
    want = labels.get("languages") if isinstance(labels, dict) else None
    if not isinstance(want, list):
        return ()
    return tuple(c for c in LANGS if c in want or c == "en")


def lesson_langs(labels=None) -> tuple:
    chosen = chosen_langs(labels)
    if chosen:
        return chosen
    return tuple(c for c in LANGS if c in STAGE_LANGS) if stage_ids() else DEFAULT_LESSON_LANGS


def start_lang(labels=None) -> str:
    langs = lesson_langs(labels)
    return DEFAULT_LANG if DEFAULT_LANG in langs else langs[0]


def stage_summary(labels: dict):
    """What the screen shows about the stage lesson, or None for the full lesson."""
    wanted = stage_ids()
    if not wanted:
        return None
    ids = lesson_ids(labels)
    return {"steps": ids, "wanted": list(wanted), "missing": [i for i in wanted if i not in ids],
            "label": f"Stage lesson, {len(ids)} step{'s' if len(ids) != 1 else ''}",
            "languages": list(lesson_langs(labels))}


def load_passes() -> list:
    passes = read_json(LEARNERS, [])
    return passes if isinstance(passes, list) else []


def pass_for_run(passes: list, run_id, version=None):
    """This run's pass. With a version, only a pass earned on those steps."""
    for p in passes:
        if isinstance(p, dict) and p.get("run_id") == run_id and (
                version is None or p.get("steps_version") == version):
            return p
    return None


def load_saved_run():
    saved = read_json(SAVED_RUN, None)
    if isinstance(saved, dict) and isinstance(saved.get("pass"), dict):
        return saved
    return None


def new_run_id() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]


def fresh_state(labels: dict, version: int = 0) -> dict:
    g = gate_consent(labels)
    ids = lesson_ids(labels)
    return {
        "run_id": new_run_id(),
        "version": version + 1,
        "screen": 1,
        "step": ids[0] if ids else None,
        "ticks": [],
        "ticks_version": lesson_version(labels),
        "language": start_lang(labels),
        "consent_live": {
            "lesson": g["lesson"],
            "robot": g["robot"] and g["confirmed"],
        },
        "saved_run_loaded": False,
    }


def load_state(labels: dict) -> dict:
    state = read_json(STATE, None)
    if not isinstance(state, dict) or "run_id" not in state:
        state = fresh_state(labels)
        write_json(STATE, state)
        return state
    ids = lesson_ids(labels)
    state.setdefault("version", 1)
    state.setdefault("screen", 1)
    state.setdefault("language", start_lang(labels))
    if state.get("language") not in lesson_langs(labels):
        state["language"] = start_lang(labels)
    state.setdefault("saved_run_loaded", False)
    live = state.get("consent_live") or {}
    state["consent_live"] = {"lesson": live.get("lesson") is True, "robot": live.get("robot") is True}
    state["ticks"] = [t for t in state.get("ticks", []) if t in ids]
    v = lesson_version(labels)
    if state.get("ticks_version") != v:
        # Ticks are progress on one version of the steps. When the steps change,
        # the learner has to show the new ones, so earlier ticks no longer count.
        if state.get("ticks_version") is not None:
            state["ticks"] = []
        state["ticks_version"] = v
    if state.get("step") not in ids:
        state["step"] = ids[0] if ids else None
    return state


def save_state(state: dict) -> None:
    state["version"] = int(state.get("version", 0)) + 1
    write_json(STATE, state)


# ---------------------------------------------------------------- the gate

def learner_pass(state: dict, labels: dict, passes: list, saved_run):
    """The pass that lets a robot learn, if there is one.

    Only a pass earned on the current steps counts (steps_version). A pass for
    older steps, from this run or from a loaded saved run, is stale: it stays in
    learners.json and in the learner count, but it no longer unlocks anything.
    Returns (pass_record_or_None, stale).
    """
    v = lesson_version(labels)
    run_id = state.get("run_id")
    used = pass_for_run(passes, run_id, v)
    stale = False
    saved_pass = saved_run["pass"] if (state.get("saved_run_loaded") and saved_run) else None
    if used is None and saved_pass is not None:
        if saved_pass.get("steps_version") == v:
            used = saved_pass
        else:
            stale = True
    if used is None and pass_for_run(passes, run_id) is not None:
        stale = True
    return used, stale


def robot_open(state: dict, labels: dict, passes: list, saved_run):
    """The one robot gate. The screen, the download and every route that gives
    out hand coordinates call this.

        robot_open = learner_passed (on the current steps) AND consent_live.robot
                     AND labels.consent.robot AND consent confirmed

    With --simulated-open (implies --simulated, rehearsal only), learner_passed
    is not needed: the robot lab opens at once, tagged Simulated, and the
    download stays shut. Plain --simulated still needs a pass.

    learner_passed means a pass record for the current run and the current
    steps, or a loaded saved run earned on the current steps. Consent comes
    from gate_consent(): confirmed only with his complete, signed record, or
    simulated with --simulated.

    Returns (is_open, reason, pass_record_used).
    """
    g = gate_consent(labels)
    used, stale = learner_pass(state, labels, passes, saved_run)
    learner_passed = used is not None
    live_robot = (state.get("consent_live") or {}).get("robot") is True

    # --robots-always-open (Simulated rehearsal only, never real mode): open from the
    # start, and key C or the judge's No do not shut it. The download stays shut.
    if ROBOTS_ALWAYS_OPEN and g["simulated"]:
        return True, MSG_OPEN_SIM, used

    # --simulated-open (Simulated rehearsal only) opens without a pass, so the
    # team can show the robot lab at once. Plain --simulated still needs a pass. Real mode always needs a pass on the current steps.
    # Key C (live_robot) still shuts it, and the download stays shut (build_export).
    sim_open = SIMULATED_OPEN and g["simulated"] and not learner_passed
    is_open = (learner_passed or sim_open) and live_robot and g["robot"] and g["confirmed"]

    if is_open:
        reason = MSG_OPEN_SIM if sim_open else MSG_OPEN
    elif not g["confirmed"]:
        reason = MSG_NOT_CONFIRMED
    elif not g["robot"]:
        reason = MSG_NOT_AGREED
    elif not live_robot:
        reason = MSG_SAID_NO
    elif stale:
        reason = MSG_STALE
    else:
        reason = MSG_LOCKED
    return is_open, reason, used


MSG_LESSON_OPEN = "Open for teaching people."


def lesson_open(state: dict, labels: dict):
    """The lesson rule. The table view uses it, and the screen gets it in the state.

        lesson_open = consent_live.lesson
                      AND NOT (labels.consent.confirmed AND NOT labels.consent.lesson)

    Before his answers are entered, the switch alone decides, so the team can
    rehearse. Once they are entered, his "no" to teaching people keeps every
    lesson shut, whatever the switch says. Returns (is_open, reason).
    """
    c = gate_consent(labels)
    if c["confirmed"] and not c["lesson"]:
        return False, MSG_NOT_AGREED
    if (state.get("consent_live") or {}).get("lesson") is not True:
        return False, MSG_SAID_NO
    return True, MSG_LESSON_OPEN


def robot_no_simulated(state: dict, labels: dict) -> bool:
    """Is the worker's "no" on screen only the live switch?

        robot_no_simulated = NOT consent_live.robot
                             AND labels.consent.confirmed AND labels.consent.robot

    True means the screen says "The worker said no." while his recorded answer
    is yes, so the page marks that no as SIMULATED. When the recorded answer
    itself is no (confirmed true, robot false) this is False, because then the
    no on screen is true. Before consent is confirmed it is also False.
    This only labels the screen. It never opens or closes the gate.
    """
    if ROBOTS_ALWAYS_OPEN and SIMULATED:
        return False
    c = gate_consent(labels)
    live_robot = (state.get("consent_live") or {}).get("robot") is True
    return (not live_robot) and c["confirmed"] and c["robot"]


# ---------------------------------------------------------------- voice
# Spoken steps, offline. A recorded clip in media/voice/<lang>_<step id> (.m4a,
# .mp3 or .wav) always wins. Otherwise the laptop's own computer voice reads the
# step text, and the clip is kept in media/tts so it is made only once.

_VOICES = None   # language -> computer voice name or None, found once per start
_SAY_PATH = None
_VOICES_GUARD = threading.Lock()
_CLIP_LOCKS = {}
_CLIP_LOCKS_GUARD = threading.Lock()
_WARM = {"running": False, "again": False}
_WARM_GUARD = threading.Lock()


def find_voices() -> dict:
    global _SAY_PATH
    found = {lang: None for lang in LANGS}
    if os.environ.get("MUEKRU_TTS", "").strip().lower() == "off":
        return found
    say = shutil.which("say")
    if not say:
        return found
    try:
        out = subprocess.run([say, "-v", "?"], capture_output=True, encoding="utf-8",
                             errors="replace", timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return found
    installed = set()
    for line in out.splitlines():
        m = re.match(r"(.+?)\s+[a-z]{2,3}_[A-Za-z0-9]+\s+#", line)
        if m:
            installed.add(m.group(1).strip())
    for lang, names in VOICE_PREFS.items():
        found[lang] = next((n for n in names if n in installed), None)
    _SAY_PATH = say
    return found


def computer_voices() -> dict:
    """The computer voice to use per language, or None."""
    global _VOICES
    with _VOICES_GUARD:
        if _VOICES is None:
            _VOICES = find_voices()
        return _VOICES


def step_text(step: dict, lang: str) -> str:
    v = step.get(lang)
    return v.strip() if isinstance(v, str) else ""


def recorded_clip(lang: str, step_id):
    for suffix in VOICE_SUFFIXES:
        p = VOICE_DIR / f"{lang}_{step_id}{suffix}"
        if p.is_file():
            return p
    return None


def has_recording(lang: str) -> bool:
    try:
        return any(p.is_file() and p.suffix.lower() in VOICE_SUFFIXES and p.stem.startswith(f"{lang}_")
                   for p in VOICE_DIR.iterdir())
    except OSError:
        return False


def voices_available() -> dict:
    """Per language: is there any voice, recorded or computer."""
    found = computer_voices()
    return {lang: bool(found.get(lang)) or has_recording(lang) for lang in LANGS}


def languages_summary(labels: dict, voices: dict) -> list:
    """One row per lesson language, in picker order, for the language picker.

    written: steps with text in that language. checked: for English, steps a
    person approved; for every other language, steps a native speaker checked.
    recorded and recorded_steps: steps a person recorded aloud. draft: True until every step is checked.
    """
    steps = [s for s in labels.get("steps", []) if isinstance(s, dict)]
    out = []
    for code, name, native, tag, font, _ in LANGUAGES:
        written = [s for s in steps if step_text(s, code)]
        if code == "en":
            checked = sum(1 for s in written if s.get("reviewed") is True)
        else:
            checked = sum(1 for s in written if s.get(f"{code}_status") == "checked")
        recorded = [s.get("id") for s in steps if recorded_clip(code, s.get("id")) is not None]
        out.append({"code": code, "name": name, "native": native, "tag": tag, "script_font": font,
                    "voice": bool(voices.get(code)), "written": len(written), "checked": checked,
                    "recorded": len(recorded), "recorded_steps": recorded,
                    "total": len(steps), "draft": checked < len(steps)})
    return out


def clip_lock(path: Path):
    with _CLIP_LOCKS_GUARD:
        return _CLIP_LOCKS.setdefault(str(path), threading.Lock())


def computer_clip(lang: str, text: str) -> Path:
    """The computer voice reading text, as an .m4a file. Made once, then reused."""
    voice = computer_voices().get(lang)
    if not voice or not _SAY_PATH:
        raise ApiError(404, f"No {LANG_NAMES[lang]} voice on this laptop yet")
    key = hashlib.sha1((voice + chr(10) + text).encode("utf-8")).hexdigest()[:16]
    out = TTS_DIR / f"{lang}-{key}.m4a"
    if out.is_file() and out.stat().st_size > 0:
        return out
    with clip_lock(out):  # one writer per file; a second request waits, then reuses it
        if out.is_file() and out.stat().st_size > 0:
            return out
        TTS_DIR.mkdir(parents=True, exist_ok=True)
        tag = uuid.uuid4().hex[:8]
        txt = TTS_DIR / f".{out.stem}-{tag}.txt"
        tmp = TTS_DIR / f".{out.stem}-{tag}.m4a"
        try:
            txt.write_text(text, encoding="utf-8")  # text goes in a file, never on a command line
            subprocess.run([_SAY_PATH, "-v", voice, "-f", str(txt), "-o", str(tmp),
                            "--file-format=m4af", "--data-format=aac"],
                           check=True, capture_output=True, timeout=30)
            if not tmp.is_file() or tmp.stat().st_size == 0:
                raise RuntimeError("say wrote no audio")
            os.replace(tmp, out)
        finally:
            for f in (txt, tmp):
                try:
                    f.unlink()
                except FileNotFoundError:
                    pass
    return out


VOICE_MAX_BYTES = 20 * 1024 * 1024  # one spoken step is a few seconds
VOICE_MAX_S = 30


def voice_step(lang: str, step_arg: str) -> int:
    """The step id for a recording, checked against the language list and the steps."""
    if lang not in LANGS:
        raise ApiError(400, "Unknown language")
    try:
        step_id = int(step_arg)
    except (TypeError, ValueError):
        raise ApiError(404, f"No step {str(step_arg)[:20]}")
    with LOCK:
        if step_id not in step_ids(load_labels()):
            raise ApiError(404, f"No step {step_id}")
    return step_id


def put_aside_recording(lang: str, step_id: int) -> bool:
    """Move his old recording of this step to voice/old/, never delete it."""
    moved = False
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    for suffix in VOICE_SUFFIXES:
        f = VOICE_DIR / f"{lang}_{step_id}{suffix}"
        if f.is_file():
            (VOICE_DIR / "old").mkdir(parents=True, exist_ok=True)
            os.replace(f, VOICE_DIR / "old" / f"{lang}_{step_id}-{stamp}{suffix}")
            moved = True
    return moved


def audio_seconds(path: Path) -> float:
    """Length of an audio file in seconds, or 0 if ffprobe cannot read it."""
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                              "-of", "default=nw=1:nk=1", str(path)],
                             capture_output=True, text=True, timeout=30).stdout.strip()
        return float(out)
    except (OSError, subprocess.SubprocessError, ValueError):
        return 0.0


def voice_upload(handler, query: dict) -> None:
    """A person records one step in their language, in the browser. Any audio
    ffmpeg can read comes in. It is saved as media/voice/<lang>_<step>.m4a, which
    always wins over the computer voice. An older recording is put aside."""
    lang = (query.get("lang") or [""])[0]
    try:
        step_id = voice_step(lang, (query.get("step") or [""])[0])
    except ApiError:
        handler.close_connection = True
        raise
    tag = uuid.uuid4().hex[:8]
    src = VOICE_DIR / f".upload-{lang}_{step_id}-{tag}"
    out = VOICE_DIR / f".out-{lang}_{step_id}-{tag}.m4a"
    try:
        recordings.receive_upload(handler, src, VOICE_MAX_BYTES)
        try:
            r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-vn", "-t", str(VOICE_MAX_S),
                                "-ac", "1", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(out)],
                               capture_output=True, timeout=60)
        except (OSError, subprocess.SubprocessError):
            raise ApiError(500, "Could not save the recording")
        if r.returncode != 0 or not out.is_file() or out.stat().st_size < 500:
            raise ApiError(400, "This recording could not be read. Try again.")
        if audio_seconds(out) < 0.4:
            raise ApiError(400, "The recording is too short. Read the whole step.")
        with LOCK:
            put_aside_recording(lang, step_id)
            os.replace(out, VOICE_DIR / f"{lang}_{step_id}.m4a")
    finally:
        src.unlink(missing_ok=True)
        out.unlink(missing_ok=True)


def act_voice_remove(body: dict) -> None:
    """Take a person's recording of one step off the lesson. It is kept in voice/old/."""
    lang = body.get("lang")
    step_id = voice_step(lang if isinstance(lang, str) else "", body.get("step"))
    with LOCK:
        if not put_aside_recording(lang, step_id):
            raise ApiError(404, f"No recording of step {step_id} in {LANG_NAMES[lang]}")


def voice_clip(lang: str, step_arg: str):
    """(file, kind) for one step in one language. Raises ApiError when there is none."""
    if lang not in LANGS:
        raise ApiError(404, "Unknown language")
    try:
        step_id = int(step_arg)
    except (TypeError, ValueError):
        raise ApiError(404, f"No step {str(step_arg)[:20]}")
    with LOCK:
        labels = load_labels()
    step = next((s for s in labels.get("steps", []) if isinstance(s, dict) and s.get("id") == step_id), None)
    if step is None:
        raise ApiError(404, f"No step {step_id}")
    rec = recorded_clip(lang, step_id)
    if rec is not None:
        return rec, "recorded"
    if not computer_voices().get(lang):
        raise ApiError(404, f"No {LANG_NAMES[lang]} voice on this laptop yet")
    text = step_text(step, lang)
    if not text:
        raise ApiError(404, f"No {LANG_NAMES[lang]} text for this step")
    try:
        return computer_clip(lang, text), "computer"
    except ApiError:
        raise
    except Exception as e:
        print(f"Voice clip for {lang} step {step_id} not made: {e!r}", file=sys.stderr, flush=True)
        raise ApiError(503, f"Could not make the {LANG_NAMES[lang]} voice clip")


def start_voice_warm() -> None:
    """Make every missing computer voice clip in the background. Never blocks."""
    if not any(computer_voices().values()):
        return
    with _WARM_GUARD:
        if _WARM["running"]:
            _WARM["again"] = True  # labels changed while warming: go round once more
            return
        _WARM["running"] = True
    threading.Thread(target=_warm_loop, name="voice-warm", daemon=True).start()


def _warm_loop() -> None:
    while True:
        try:
            warm_voices_once()
        except Exception as e:
            print(f"Voice warm-up stopped early: {e!r}", file=sys.stderr, flush=True)
        with _WARM_GUARD:
            if not _WARM["again"]:
                _WARM["running"] = False
                return
            _WARM["again"] = False


def warm_voices_once() -> None:
    with LOCK:
        labels = load_labels()
    found = computer_voices()
    for s in labels.get("steps", []):
        if not isinstance(s, dict):
            continue
        for lang in lesson_langs(labels):
            text = step_text(s, lang)
            if not found.get(lang) or not text or recorded_clip(lang, s.get("id")) is not None:
                continue
            try:
                computer_clip(lang, text)
            except Exception as e:
                print(f"Voice clip for {lang} step {s.get('id')} not made: {e!r}", file=sys.stderr, flush=True)


# ---------------------------------------------------------------- snapshot

def snapshot() -> dict:
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        passes = load_passes()
        saved = load_saved_run()
        is_open, reason, used = robot_open(state, labels, passes, saved)
        _, stale = learner_pass(state, labels, passes, saved)
        lesson_is_open, lesson_reason = lesson_open(state, labels)
        content_is_open, content_reason = content_open(state, labels, passes, saved)
        g = gate_consent(labels)
        c = consent_of(labels)
        v = lesson_version(labels)
        voices = voices_available()
        # one learner per run: a run that passed again on changed steps is still one person
        live_runs = {p.get("run_id") for p in passes if isinstance(p, dict) and p.get("mode") == "live"}
        return {
            "epoch": EPOCH,
            "state": state,
            "robot_open": is_open,
            "reason": reason,
            "robot_no_simulated": robot_no_simulated(state, labels),
            "robots_always_open": bool(ROBOTS_ALWAYS_OPEN and SIMULATED),
            "pass_used": used,
            "run_pass": pass_for_run(passes, state["run_id"], v),
            "pass_stale": stale,
            "steps_version": v,
            "taught_count": len(live_runs),
            "mode": MODE,
            "simulated": g["simulated"],
            "simulated_reason": ((MSG_SIMULATED_STAGE if stage_ids() else MSG_SIMULATED)
                                 if g["simulated"] else None),
            "consent_missing": g["missing"],
            "saved_run_available": saved is not None,
            "saved_run_current": saved is not None and saved["pass"].get("steps_version") == v,
            "labels_consent": {
                "lesson": g["lesson"] if (g["confirmed"] and not g["simulated"]) else c["lesson"],
                "robot": g["robot"] if (g["confirmed"] and not g["simulated"]) else c["robot"],
                "confirmed": g["confirmed"] and not g["simulated"],
            },
            "draft_source": labels.get("draft_source"),
            "steps_total": len(lesson_ids(labels)),  # the lesson being tested
            "steps_all": len(labels.get("steps", [])),
            "stage": stage_summary(labels),
            "labels_mtime": mtime(LABELS),
            "hands_mtime": mtime(HANDS),
            "hands3d_mtime": mtime(HANDS3D),
            "robot_mtime": mtime(ROBOT),
            "hands_cutout": hands_cutout_info(),
            "voices": {k: v for k, v in voices.items() if k in lesson_langs(labels)},
            "languages": [row for row in languages_summary(lesson_labels(labels), voices)
                          if row["code"] in lesson_langs(labels)],
            "lesson_open": lesson_is_open,
            "lesson_reason": lesson_reason,
            "content_open": content_is_open,
            "content_reason": content_reason,
            "permission_log": load_permission_log()[-12:],
            "coach": coach.safe_status(state, labels),
            "tap": tap.safe_status(state),
            "active_recording": recordings.active_summary(),
            "clip_version": recordings.file_version(MEDIA_DIR / "clip.mp4"),
            "poster_version": recordings.file_version(MEDIA_DIR / "poster.jpg"),
            "reaction_version": recordings.file_version(MEDIA_DIR / "reaction.mp4"),
            "media": {
                "clip": (MEDIA_DIR / "clip.mp4").is_file(),
                "poster": (MEDIA_DIR / "poster.jpg").is_file(),
                "reaction": (MEDIA_DIR / "reaction.mp4").is_file(),
            },
        }


# ---------------------------------------------------------------- actions

def act_screen(body: dict) -> None:
    screen = body.get("screen")
    if screen not in SCREENS:
        raise ApiError(400, "screen must be 1 to 5")
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        state["screen"] = screen
        save_state(state)


def act_step(body: dict) -> None:
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        ids = lesson_ids(labels)
        if not ids:
            raise ApiError(409, "There are no steps")
        if "step" in body:
            if body["step"] not in ids:
                raise ApiError(400, "Unknown step")
            state["step"] = body["step"]
        else:
            delta = body.get("delta")
            if delta not in (-1, 1):
                raise ApiError(400, "Send step or delta of 1 or -1")
            i = ids.index(state["step"]) if state.get("step") in ids else 0
            state["step"] = ids[max(0, min(len(ids) - 1, i + delta))]
        save_state(state)


def act_language(body: dict) -> None:
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        langs = lesson_langs(labels)
        if body.get("cycle"):
            cur = state.get("language", DEFAULT_LANG)
            i = langs.index(cur) if cur in langs else -1
            state["language"] = langs[(i + 1) % len(langs)]
        else:
            lang = body.get("language")
            if lang not in langs:
                raise ApiError(400, "language must be one of " + ", ".join(langs))
            state["language"] = lang
        save_state(state)


def record_pass_if_done(state: dict, labels: dict) -> None:
    """Record a pass exactly once per run, when every step of the lesson is ticked."""
    ids = lesson_ids(labels)
    if not ids or state.get("saved_run_loaded"):
        return
    if not set(ids) <= set(state["ticks"]):
        return
    passes = load_passes()
    v = lesson_version(labels)
    if pass_for_run(passes, state["run_id"], v) is not None:
        return
    earlier = pass_for_run(passes, state["run_id"])  # same person, older steps
    if earlier is not None:
        name = earlier.get("learner")
    else:
        runs = {p.get("run_id") for p in passes if isinstance(p, dict) and p.get("mode") == MODE}
        name = f"Learner {len(runs) + 1}" if MODE == "live" else f"Rehearsal {len(runs) + 1}"
    passes.append({
        "learner": name,
        "language": state.get("language", DEFAULT_LANG),
        "run_id": state["run_id"],
        "mode": MODE,
        "passed_at": now_iso(),
        "steps_total": len(ids),
        "steps_ticked": len([t for t in state["ticks"] if t in ids]),
        "steps_version": v,
        "lesson": "stage" if stage_ids() else "full",
    })
    write_json(LEARNERS, passes)


def act_tick(body: dict) -> None:
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        ids = lesson_ids(labels)
        ticks = list(state["ticks"])
        action = body.get("action", "set")
        if action == "next":
            for i in ids:
                if i not in ticks:
                    ticks.append(i)
                    break
        elif action == "undo":
            if ticks:
                ticks.pop()
        elif action == "set":
            sid = body.get("id")
            if sid not in ids:
                raise ApiError(400, "Unknown step")
            if body.get("ticked") is True and sid not in ticks:
                ticks.append(sid)
            elif body.get("ticked") is False and sid in ticks:
                ticks.remove(sid)
        else:
            raise ApiError(400, "action must be next, undo or set")
        state["ticks"] = ticks
        record_pass_if_done(state, labels)
        save_state(state)


MSG_CONTENT_OFF = "He said no. His video and his steps are not shown."


def content_open(state: dict, labels: dict, passes=None, saved_run=None):
    """May his clip, his picture and his steps be shown at all?

        content_open = lesson_open OR robot_open

    With "Teach people" off nothing of his recording goes to a screen: the
    clip, the poster, the steps and the voice are all refused. The one
    exception is an open robot side, which he agreed to separately and which
    needs the clip and the steps to show its episodes. Adding a recording
    (/onboard, /api/rec) is the team's own tool and is not covered here.
    Returns (is_open, reason)."""
    is_lesson, reason = lesson_open(state, labels)
    if is_lesson:
        return True, MSG_LESSON_OPEN
    is_robot, _, _ = robot_open(state, labels, load_passes() if passes is None else passes,
                                load_saved_run() if saved_run is None else saved_run)
    if is_robot:
        return True, MSG_OPEN
    return False, (MSG_CONTENT_OFF if reason == MSG_SAID_NO else reason)


def require_content() -> None:
    with LOCK:
        labels = load_labels()
        is_open, reason = content_open(load_state(labels), labels)
    if not is_open:
        raise ApiError(403, reason)


def load_permission_log() -> list:
    log = read_json(PERMISSION_LOG, [])
    return log if isinstance(log, list) else []


def log_permission(state: dict, kind: str, value: bool, refused: str = "") -> None:
    """One line per press of a permission switch (the screen switches, key C,
    the judge page). These are presses on stage, never his recorded answers:
    every line is marked "stage" and kept apart from his consent log."""
    log = load_permission_log()
    row = {"at": now_iso(), "kind": kind, "value": value, "source": "stage",
           "run_id": state.get("run_id"), "mode": MODE, "simulated": bool(SIMULATED)}
    if refused:
        row["refused"] = refused
    log.append(row)
    write_json(PERMISSION_LOG, log[-PERMISSION_LOG_MAX:])


def act_consent(body: dict) -> None:
    kind = body.get("kind")
    if kind not in ("lesson", "robot"):
        raise ApiError(400, "kind must be lesson or robot")
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        c = gate_consent(labels)
        value = (not state["consent_live"][kind]) if body.get("toggle") else body.get("value")
        if not isinstance(value, bool):
            raise ApiError(400, "Send value true or false, or toggle true")
        refused = ""
        if value and kind == "robot":
            if not c["confirmed"]:
                refused = MSG_NOT_CONFIRMED
            elif not c["robot"]:
                refused = MSG_NOT_AGREED
        if value and kind == "lesson" and c["confirmed"] and not c["lesson"]:
            refused = MSG_NOT_AGREED
        log_permission(state, kind, value, refused)  # every press, also one that is refused
        if refused:
            raise ApiError(409, refused)
        state["consent_live"][kind] = value
        save_state(state)


def act_reset(_body: dict) -> None:
    with LOCK:
        labels = load_labels()
        old = read_json(STATE, {}) or {}
        state = fresh_state(labels, int(old.get("version", 0)) if isinstance(old, dict) else 0)
        write_json(STATE, state)


def act_saved_save(_body: dict) -> None:
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        if state.get("saved_run_loaded"):
            raise ApiError(409, "A saved run is loaded. Reset first.")
        run_pass = pass_for_run(load_passes(), state["run_id"], lesson_version(labels))
        if run_pass is None:
            raise ApiError(409, "No pass on these steps in this run yet. Nothing to save.")
        write_json(SAVED_RUN, {"saved_at": now_iso(), "pass": run_pass})


def act_saved_load(_body: dict) -> None:
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        saved = load_saved_run()
        if saved is None:
            raise ApiError(409, "No saved run yet.")
        if saved["pass"].get("steps_version") != lesson_version(labels):
            raise ApiError(409, "The saved run was on older steps. Save a new run on these steps first.")
        state["saved_run_loaded"] = True
        state["ticks"] = lesson_ids(labels)
        save_state(state)


def clean_steps(new_steps, old_steps: list, duration: float) -> list:
    if not isinstance(new_steps, list) or not new_steps:
        raise ApiError(400, "At least one step is needed.")
    old_by_id = {s.get("id"): s for s in old_steps if isinstance(s, dict)}
    seen = set()
    out = []
    for s in new_steps:
        if not isinstance(s, dict):
            raise ApiError(400, "Each step must be an object.")
        sid = s.get("id")
        if not isinstance(sid, int) or isinstance(sid, bool) or sid in seen:
            raise ApiError(400, "Each step needs its own whole number id.")
        seen.add(sid)
        try:
            start, end = float(s.get("start")), float(s.get("end"))
        except (TypeError, ValueError):
            raise ApiError(400, f"Step {sid}: start and end must be numbers.")
        if not (0 <= start < end <= duration + 0.5):
            raise ApiError(400, f"Step {sid}: times must be inside the clip, and start before end.")
        for key in ("en", "check") + TRANSLATED:
            if not isinstance(s.get(key, ""), str):
                raise ApiError(400, f"Step {sid}: {key} must be text.")
        if not s.get("en", "").strip():
            raise ApiError(400, f"Step {sid}: English text is empty.")
        for code in TRANSLATED:
            if s.get(f"{code}_status", "draft") not in STATUSES:
                raise ApiError(400, f"Step {sid}: {code}_status must be draft or checked.")
        if not isinstance(s.get("reviewed", False), bool):
            raise ApiError(400, f"Step {sid}: reviewed must be true or false.")
        step = dict(old_by_id.get(sid, {}))
        step.update({
            "id": sid,
            "start": round(start, 2),
            "end": round(end, 2),
            "en": s.get("en", "").strip(),
            "check": s.get("check", "").strip(),
            "reviewed": s.get("reviewed", False),
        })
        for code in TRANSLATED:
            if code in s or code not in step:
                step[code] = s.get(code, "").strip()
            if f"{code}_status" in s or f"{code}_status" not in step:
                step[f"{code}_status"] = s.get(f"{code}_status", "draft")
        out.append(step)
    out.sort(key=lambda x: x["start"])
    return out


# ---------------------------------------------------------------- learner test
# Handoff section 10: each learner tries once with no help, uses the lesson
# once, then tries again. A trainer counts correct steps both times. No names
# are stored, only Learner 1, 2, 3. Every result is kept and shown.

TEST_NOTE_MAX = 200


def load_tests() -> list:
    d = read_json(LEARNER_TESTS, {})
    tests = d.get("tests") if isinstance(d, dict) else None
    return [t for t in tests if isinstance(t, dict)] if isinstance(tests, list) else []


def save_tests(tests: list) -> None:
    write_json(LEARNER_TESTS, {
        "note": "Learner test: steps right before and after one use of the lesson. No names. Every result is kept.",
        "tests": tests,
    })


def whole(v, lo: int, hi: int, what: str) -> int:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi or v != int(v):
        raise ApiError(400, f"{what} must be a whole number from {lo} to {hi}")
    return int(v)


def act_tests_add(body: dict) -> None:
    with LOCK:
        total = whole(body.get("steps_total", len(lesson_ids(load_labels())) or 1), 1, 50, "Steps in the task")
        lang = body.get("language")
        if lang not in LANGS:
            raise ApiError(400, "Pick a language from the list")
        before = whole(body.get("before"), 0, total, "Steps right before")
        after = whole(body.get("after"), 0, total, "Steps right after")
        minutes = body.get("minutes")
        if minutes in (None, ""):
            minutes = None
        elif isinstance(minutes, bool) or not isinstance(minutes, (int, float)) or not 0 <= minutes <= 180:
            raise ApiError(400, "Minutes must be a number from 0 to 180")
        else:
            minutes = round(float(minutes), 1)
        note = body.get("note") or ""
        if not isinstance(note, str):
            raise ApiError(400, "The note must be text")
        tests = load_tests()
        n = max([t["n"] for t in tests if isinstance(t.get("n"), int)] or [0]) + 1
        tests.append({"n": n, "learner": f"Learner {n}", "language": lang, "steps_total": total,
                      "before": before, "after": after, "minutes": minutes,
                      "note": note.strip()[:TEST_NOTE_MAX], "at": now_iso()})
        save_tests(tests)


def act_tests_remove(body: dict) -> None:
    """Remove one result, for a typing mistake. A copy of the file is kept first."""
    with LOCK:
        n = body.get("n")
        tests = load_tests()
        keep = [t for t in tests if t.get("n") != n]
        if len(keep) == len(tests):
            raise ApiError(404, f"No result for learner {n}")
        BACKUPS.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        shutil.copy2(LEARNER_TESTS, BACKUPS / f"learner_tests-{stamp}.json")
        save_tests(keep)


def act_labels_put(body: dict) -> None:
    """Save edited steps. Only steps can change here: consent and source
    always stay exactly as they are in the file."""
    with LOCK:
        labels = load_labels()
        is_open, reason = content_open(load_state(labels), labels)
        if not is_open:  # the page was given no steps, so a save from it must never replace them
            raise ApiError(403, reason)
        duration = float((labels.get("clip") or {}).get("duration_s") or 60.0)
        steps = clean_steps(body.get("steps"), labels.get("steps", []), duration)
        BACKUPS.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        shutil.copy2(LABELS, BACKUPS / f"labels-{stamp}.json")
        labels["steps"] = steps
        write_json(LABELS, labels)
        state = load_state(labels)
        save_state(state)
    start_voice_warm()  # new or changed step text gets its voice clip in the background


# ---------------------------------------------------------------- data card
# README.md inside the export. Every fact in it is read from the files at
# export time. Consent lines are copied from labels.json, never written here.

def is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def yes_no(value) -> str:
    """Words for a value exactly as written in labels.json."""
    if value is True:
        return "yes"
    if value is False:
        return "no"
    return "not set"


def clock(t) -> str:
    """Seconds as m:ss, keeping tenths when the time is not a whole second."""
    if not is_number(t):
        return "unknown"
    t = round(float(t), 1)
    m = int(t // 60)
    s = round(t - m * 60, 1)
    if s == int(s):
        return f"{m}:{int(s):02d}"
    return f"{m}:{s:04.1f}"


def json_object(raw):
    if raw is None:
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def hands_facts(raw):
    """Counts measured from hands.json itself."""
    h = json_object(raw)
    if h is None or not isinstance(h.get("frames"), list):
        return None
    seen = [f for f in h["frames"] if isinstance(f, dict) and f.get("hands")]
    return {"frames": len(seen), "frames_total": h.get("frames_total"),
            "width": h.get("width"), "height": h.get("height"), "fps": h.get("fps")}


def hands3d_facts(raw):
    """Counts and the median reprojection error, measured from hands3d.json."""
    h = json_object(raw)
    if h is None or not isinstance(h.get("frames"), list):
        return None
    seen = [f for f in h["frames"]
            if isinstance(f, dict) and isinstance(f.get("hands"), list) and f["hands"]]
    hands = [hd for f in seen for hd in f["hands"] if isinstance(hd, dict)]
    errors = [hd["reproj_px"] for hd in hands if is_number(hd.get("reproj_px"))]
    rejected = h.get("hands_rejected") if isinstance(h.get("hands_rejected"), dict) else {}
    return {
        "frames": len(seen),
        "frames_total": h.get("frames_total"),
        "hands": len(hands),
        "units": h.get("units") if isinstance(h.get("units"), str) else "units not stated",
        "frame": h.get("frame") if isinstance(h.get("frame"), str) else "",
        "median_px": statistics.median(errors) if errors else None,
        "rejected": {k: v for k, v in rejected.items() if isinstance(v, int) and not isinstance(v, bool)},
    }


def robot_facts(raw):
    """Counts measured from robot.json itself."""
    h = json_object(raw)
    if h is None or not isinstance(h.get("frames"), list):
        return None
    seen = [f for f in h["frames"]
            if isinstance(f, dict) and isinstance(f.get("hands"), list) and f["hands"]]
    return {"frames": len(seen), "frames_total": h.get("frames_total"),
            "smoothing_frames": h.get("smoothing_frames"), "gripper_max_m": h.get("gripper_max_m")}


def use_terms(labels: dict) -> str:
    terms = labels.get("licence", labels.get("license"))
    if terms is None or (isinstance(terms, str) and not terms.strip()):
        return TERMS_NOT_SET
    if isinstance(terms, str):
        return f"Use terms: {terms.strip()}"
    return "Use terms: " + json.dumps(terms, ensure_ascii=False)


def data_card(labels: dict, record: dict, hands, hands3d, hands3d_unreadable: bool,
              calibration, robot=None, robot_unreadable: bool = False) -> str:
    """The README.md for the export. Plain English, no claims the files can't back."""
    def obj(key):
        v = labels.get(key)
        return v if isinstance(v, dict) else {}

    consent, source, clip = obj("consent"), obj("source"), obj("clip")
    steps = [s for s in labels.get("steps", []) if isinstance(s, dict)]
    p = record.get("pass_record") if isinstance(record.get("pass_record"), dict) else {}
    out = []
    add = out.append

    add(f"# MueKru data pack: {labels.get('skill') or 'skill not named'}")
    add("")
    add(NO_ROBOT_LINE)
    add("")
    add(f"Made {record['exported_at']} from run {record['run_id']}. "
        "The MueKru app wrote this file when the pack was downloaded.")
    add("")

    add("## What this pack holds")
    add("")
    about = []
    if is_number(clip.get("duration_s")):
        about.append(f"{clip['duration_s']:g} seconds")
    if hands and is_number(hands.get("width")) and is_number(hands.get("height")):
        size = f"{int(hands['width'])} x {int(hands['height'])}"
        if is_number(hands.get("fps")):
            size += f" at {hands['fps']:g} frames a second"
        about.append(size)
    if calibration is not None:
        about.append("first person view from the head mounted stereo rig")
    add(f"- clip.mp4: the work video, {', '.join(about)}.")
    card_langs = tuple(c for c in (chosen_langs(labels) or DEFAULT_LESSON_LANGS) if c != "en")
    langs = [LANG_NAMES[k] for k in ("en",) + card_langs
             if steps and all(isinstance(x.get(k), str) and x.get(k).strip() for x in steps)]
    written = ("written in " + (", ".join(langs[:-1]) + " and " + langs[-1] if len(langs) > 1 else langs[0])
               if langs else "with text")
    add(f"- labels.json: {len(steps)} steps with start and end times, {written}, "
        "each with its review status. They are listed under Steps below.")
    if hands:
        of = f" of {hands['frames_total']}" if is_number(hands.get("frames_total")) else ""
        add(f"- hands.json: 2D hand points, 21 MediaPipe landmarks per hand, "
            f"found in {hands['frames']}{of} frames.")
    else:
        add("- hands.json: 2D hand points. The file could not be read to count them.")
    if hands3d:
        of = f" of {hands3d['frames_total']}" if is_number(hands3d.get("frames_total")) else ""
        line = (f"- hands3d.json: 3D hand points in {hands3d['units']} from the calibrated "
                f"stereo pair, {hands3d['hands']} hands in {hands3d['frames']}{of} frames.")
        if hands3d["median_px"] is not None:
            line += f" Median reprojection error {hands3d['median_px']:.1f} px."
        frame = hands3d["frame"].strip()
        if frame:
            line += f" Frame: {frame}" + ("" if frame.endswith(".") else ".")
        add(line)
        if hands3d["rejected"]:
            left = ", ".join(f"{n} ({why})" for why, n in hands3d["rejected"].items())
            add(f"  Hands left out: {left}.")
    if calibration is not None:
        kind = " in Kalibr format" if b"kalibr" in calibration.lower() else ""
        add(f"- calibration.yaml: the stereo camera calibration of the recording rig{kind}. "
            "It was used to make the 3D points.")
    if robot:
        of = f" of {robot['frames_total']}" if is_number(robot.get("frames_total")) else ""
        wide = "how wide it would open"
        if is_number(robot.get("gripper_max_m")) and robot["gripper_max_m"] > 0:
            wide += f", up to {robot['gripper_max_m'] * 100:g} cm"
        line = (f"- robot.json: gripper poses worked out from the 3D hand points, per hand and per "
                f"frame: where a two finger gripper would sit and {wide}, in {robot['frames']}{of} frames.")
        k = robot.get("smoothing_frames")
        if isinstance(k, int) and not isinstance(k, bool):
            line += f" Smoothed over {k} frames." if k > 1 else " Not smoothed."
        line += " It retargets his hand motion. It is not robot data."
        add(line)
    add("- consent.json: the consent record when the pack was made, and the gate rule.")
    if p:
        lang = LANG_NAMES.get(p.get("language"), p.get("language") or "an unknown language")
        line = f"- The learner pass that unlocked it: {p.get('learner') or 'a learner'} passed with the lesson in {lang}"
        line += f" at {p['passed_at']}." if p.get("passed_at") else "."
        if is_number(p.get("steps_ticked")) and is_number(p.get("steps_total")):
            line += f" The trainer ticked {p['steps_ticked']} of {p['steps_total']} steps."
        if record.get("from_saved_run"):
            line += " This pass was loaded from a saved run."
        if p.get("mode") == "rehearsal":
            line += " It was a rehearsal pass, so it is not counted as a learner."
        add(line)
    add("")

    add("## What this pack does not hold")
    add("")
    add("- Force or touch data.")
    add("- Head pose in a world frame.")
    if not hands3d:
        add("- 3D hand points." + (" hands3d.json was found but could not be read, so it was left out."
                                   if hands3d_unreadable else ""))
    if robot_unreadable:
        add("- Gripper poses. robot.json was found but could not be read, so it was left out.")
    add("- Many hours or many workers. This is one clip from one worker.")
    add("- Any robot data.")
    add(f"- A trained robot. {NO_ROBOT_LINE}")
    add("")

    add("## Where it comes from")
    add("")
    country = source.get("country")
    add(f"- Recorded in {country} by a worker, first person view." if country else
        "- Recorded by a worker, first person view. The country is not in labels.json.")
    owner = source.get("owner")
    add(f"- Collected by {owner}, the team lead's company." if owner else
        "- Who collected it is not in labels.json.")
    add(f"- Ownership confirmed in labels.json: {yes_no(source.get('ownership_confirmed'))}.")
    if clip.get("session"):
        add(f"- Source session: {clip['session']}.")
    drafted = {
        "ai": "Steps drafted by an AI model from frames of the clip. "
                  "People review each step, as marked below.",
        "placeholder": "These steps are PLACEHOLDER text, not the AI's labels.",
    }.get(labels.get("draft_source"), "Who drafted the steps is not in labels.json.")
    add(f"- {drafted}")
    add("")

    add("## Consent")
    add("")
    add("Copied from labels.json when the pack was made. The app never sets these.")
    add("")
    add(f"- Teach people: {yes_no(consent.get('lesson'))}")
    add(f"- Teach robots: {yes_no(consent.get('robot'))}")
    add(f"- Confirmed: {yes_no(consent.get('confirmed'))}")
    if isinstance(consent.get("note"), str) and consent["note"].strip():
        add(f"- Note in labels.json: {consent['note'].strip()}")
    live = record.get("consent_live") if isinstance(record.get("consent_live"), dict) else {}
    add(f"- Robot switch on screen when the pack was made: {'on' if live.get('robot') is True else 'off'}")
    add("")
    add("The app only makes this pack after a learner has passed every step and the "
        f"worker's consent allows robots. Gate: {GATE_RULE}.")
    add("")
    add(use_terms(labels))
    add("")

    add("## Steps")
    add("")
    for i, s in enumerate(steps, 1):
        add(f"### Step {i}, {clock(s.get('start'))} to {clock(s.get('end'))}")
        add("")
        en = (s.get("en") or "").strip() if isinstance(s.get("en"), str) else ""
        status = "approved by a person" if s.get("reviewed") is True else "not yet approved by a person"
        add(f"- English ({status}): {en or 'not written yet'}")
        for key in card_langs:
            text = (s.get(key) or "").strip() if isinstance(s.get(key), str) else ""
            if not text:
                add(f"- {LANG_NAMES[key]}: not written yet")
                continue
            checked = s.get(f"{key}_status") == "checked"
            add(f"- {LANG_NAMES[key]} ({'checked by a native speaker' if checked else 'draft, not yet checked by a native speaker'}): {text}")
        check = (s.get("check") or "").strip() if isinstance(s.get("check"), str) else ""
        add(f"- Trainer check: {check or 'none written'}")
        add("")
    return "\n".join(out).rstrip() + "\n"


def build_export():
    """Returns (zip bytes, filename). Raises ApiError 403 when the gate is shut."""
    with LOCK:
        labels = load_labels()
        state = load_state(labels)
        passes = load_passes()
        saved = load_saved_run()
        is_open, reason, used = robot_open(state, labels, passes, saved)
        if not is_open:
            raise ApiError(403, reason)
        if gate_consent(labels)["simulated"]:
            raise ApiError(403, MSG_SIM_EXPORT)
        clip = MEDIA_DIR / "clip.mp4"
        if not clip.is_file():
            raise ApiError(409, "media/clip.mp4 is missing")
        if not HANDS.is_file():
            raise ApiError(409, "data/hands.json is missing")
        hands_bytes = HANDS.read_bytes()
        hands3d_bytes = HANDS3D.read_bytes() if HANDS3D.is_file() else None
        robot_bytes = ROBOT.read_bytes() if ROBOT.is_file() else None
        calib_bytes = CALIBRATION.read_bytes() if CALIBRATION.is_file() else None
        record = {
            "exported_at": now_iso(),
            "gate": GATE_RULE,
            "run_id": state["run_id"],
            "labels_consent": labels.get("consent"),
            "consent_live": state["consent_live"],
            "pass_record": used,
            "steps_version": lesson_version(labels),
            "lesson": {"kind": "stage" if stage_ids() else "full", "steps": lesson_ids(labels)},
            "consent_record_signed": True,
            "from_saved_run": bool(state.get("saved_run_loaded")) and pass_for_run(
                passes, state["run_id"], lesson_version(labels)) is None,
            "skill": labels.get("skill"),
            "clip": labels.get("clip"),
            "source": labels.get("source"),
        }
        labels_text = json.dumps(labels, ensure_ascii=False, indent=2)
    hands3d = hands3d_facts(hands3d_bytes)
    hands3d_unreadable = hands3d_bytes is not None and hands3d is None
    if hands3d is None:
        hands3d_bytes = None  # an unreadable file is left out, and the card says so
    robot = robot_facts(robot_bytes)
    robot_unreadable = robot_bytes is not None and robot is None
    if robot is None:
        robot_bytes = None  # an unreadable file is left out, and the card says so
    card = data_card(labels, record, hands_facts(hands_bytes), hands3d,
                     hands3d_unreadable, calib_bytes, robot, robot_unreadable)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.write(clip, "clip.mp4", compress_type=zipfile.ZIP_STORED)
        z.writestr("labels.json", labels_text, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("hands.json", hands_bytes, compress_type=zipfile.ZIP_DEFLATED)
        if hands3d_bytes is not None:
            z.writestr("hands3d.json", hands3d_bytes, compress_type=zipfile.ZIP_DEFLATED)
        if calib_bytes is not None:
            z.writestr("calibration.yaml", calib_bytes, compress_type=zipfile.ZIP_DEFLATED)
        if robot_bytes is not None:
            z.writestr("robot.json", robot_bytes, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("consent.json", json.dumps(record, ensure_ascii=False, indent=2),
                   compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("README.md", card, compress_type=zipfile.ZIP_DEFLATED)
    skill = re.sub(r"[^a-z0-9_-]+", "-", str(labels.get("skill") or "skill").lower())
    return buf.getvalue(), f"muekru-{skill}-{state['run_id']}.zip"


POST_ACTIONS = {
    "/api/screen": act_screen,
    "/api/step": act_step,
    "/api/language": act_language,
    "/api/tick": act_tick,
    "/api/consent": act_consent,
    "/api/reset": act_reset,
    "/api/saved/save": act_saved_save,
    "/api/saved/load": act_saved_load,
    "/api/tests/add": act_tests_add,
    "/api/tests/remove": act_tests_remove,
    "/api/voice/remove": act_voice_remove,
}


# ---------------------------------------------------------------- http

def is_hand_file(f: Path) -> bool:
    """Files /media/ must never serve: hand coordinates, and his hand video,
    which has its own gated route. Matched by name, in any folder."""
    name = f.name.lower()
    return name.startswith("hands") or name.startswith(".hands") or name == "robot.json"


def hands_cutout_info():
    """For the state: is there a hand cut-out for the active recording, and its one
    scale number (metres per pixel at his hands, from the stereo palm width)."""
    f = MEDIA_DIR / "hands_cutout.mp4"
    if not f.is_file():
        return None
    side = read_json(MEDIA_DIR / "hands_cutout.json", None) if (MEDIA_DIR / "hands_cutout.json").is_file() else None
    m = side.get("m_per_px") if isinstance(side, dict) else None
    # Per-step framing boxes (output pixels his hands stay inside during a step),
    # so the table view can fit each step on screen. Boxes only, no hand positions.
    steps = []
    for s in (side.get("steps") if isinstance(side, dict) and isinstance(side.get("steps"), list) else []):
        b = s.get("box") if isinstance(s, dict) else None
        if (isinstance(b, list) and len(b) == 4 and all(is_number(x) for x in b)
                and is_number(s.get("start")) and is_number(s.get("end"))):
            steps.append({"start": s["start"], "end": s["end"], "box": [int(x) for x in b]})
    return {"mtime": mtime(f), "version": recordings.file_version(f),
            "m_per_px": m if is_number(m) else None, "steps": steps}


def table_video(rid_arg: str) -> Path:
    """The hand cut-out a learner may see, or an ApiError with the reason."""
    with LOCK:
        aid = recordings.active_id()
        rid = rid_arg or aid
        if rid == aid:
            labels = load_labels()
            is_open, reason = lesson_open(load_state(labels), labels)
            f = MEDIA_DIR / "hands_cutout.mp4"
        else:
            rid = recordings.check_id(rid)
            c = consent_of(recordings.read_labels(rid) or {})
            is_open, reason = (False, MSG_NOT_AGREED) if (c["confirmed"] and not c["lesson"]) else (True, "")
            f = recordings.mdir(rid) / "hands_cutout.mp4"
    if not is_open:
        raise ApiError(403, reason)
    if not f.is_file():
        raise ApiError(404, "Hand cut-out not made yet")
    return f


def safe_path(base: Path, rel: str):
    p = (base / rel.lstrip("/")).resolve()
    if p == base or base in p.parents:
        return p
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "MueKru/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep the terminal quiet
        pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error_json(self, status, message):
        self.send_json({"error": message}, status)

    def read_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length > 2_000_000:
            raise ApiError(413, "Body too large")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "Body must be JSON")
        if not isinstance(data, dict):
            raise ApiError(400, "Body must be a JSON object")
        return data

    def send_file(self, path: Path, cache="no-cache", headers=None):
        ctype = CONTENT_TYPES.get(path.suffix.lower(), "application/octet-stream")
        size = path.stat().st_size
        start, end = 0, size - 1
        status = 200
        rng = self.headers.get("Range")
        if rng:
            m = re.fullmatch(r"\s*bytes=(\d*)-(\d*)\s*", rng)
            if not m or (m.group(1) == "" and m.group(2) == ""):
                return self.send_range_error(size)
            if m.group(1) == "":
                start = max(0, size - int(m.group(2)))
            else:
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            if start > end or start >= size:
                return self.send_range_error(size)
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", cache)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(path, "rb") as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(1 << 20, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def send_range_error(self, size):
        self.send_response(416)
        self.send_header("Content-Range", f"bytes */{size}")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            path = unquote(urlparse(self.path).path)
            if path == "/api/health":
                return self.send_json({"ok": True, "mode": MODE})
            if path == "/api/state":
                return self.send_json(snapshot())
            if path == "/api/labels":
                with LOCK:
                    labels = load_labels()
                    is_open, reason = content_open(load_state(labels), labels)
                    if not is_open:  # "Teach people" is off: his steps are not given out
                        labels = dict(labels, steps=[], steps_blocked=reason)
                    return self.send_json(labels)
            if path.startswith("/api/tap/"):
                return tap.route(self, "GET", path)
            if path.startswith("/api/devices") or path.startswith("/api/device/"):
                return devices.route(self, "GET", path)
            if path == "/api/coach/step":
                with LOCK:
                    labels = load_labels()
                    return self.send_json(coach.step_info(load_state(labels), labels))
            if path == "/api/rec" or path.startswith("/api/rec/"):
                return self.rec_route("GET")
            if path == "/favicon.ico":  # no icon; answer quietly instead of a 404
                self.send_response(204)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path in ("/onboard", "/onboard.html"):
                return self.send_file(STATIC_DIR / "onboard.html")
            if path in ("/lab", "/lab.html"):
                return self.send_file(STATIC_DIR / "lab.html")
            if path in ("/devices", "/devices.html"):
                return self.send_file(STATIC_DIR / "devices.html")
            if path == "/api/tests":
                with LOCK:
                    return self.send_json({"tests": load_tests(), "steps_total": len(lesson_ids(load_labels()))})
            if path in ("/tests", "/tests.html"):
                return self.send_file(STATIC_DIR / "tests.html")
            if path == "/api/table/video":
                # His hands cut out on black, for the learner's table. Pixels
                # only, no coordinates. It teaches a person, so it follows the
                # lesson rule (for another recording: his recorded answer).
                q = parse_qs(urlparse(self.path).query)
                f = table_video((q.get("rec") or [""])[0])
                return self.send_file(f, cache="no-store")
            if path in ("/api/hands", "/api/hands3d", "/api/robot"):
                # Hand coordinates: robot data. Shut until a person has learned
                # the current steps and he agreed, with his signed record.
                with LOCK:
                    labels = load_labels()
                    is_open, reason, _ = robot_open(load_state(labels), labels, load_passes(), load_saved_run())
                if not is_open:
                    return self.send_error_json(403, reason)
            if path == "/api/hands":
                if not HANDS.is_file():
                    return self.send_error_json(404, "hands.json is missing")
                return self.send_file(HANDS, cache="no-store")
            if path == "/api/hands3d":
                if not HANDS3D.is_file():
                    return self.send_json({"frames": []})  # no 3D yet is not an error
                return self.send_file(HANDS3D, cache="no-store")
            if path == "/api/robot":
                if not ROBOT.is_file():
                    return self.send_json({"frames": []})  # no robot twin yet is not an error
                return self.send_file(ROBOT, cache="no-store")
            if path == "/api/voice":
                require_content()  # the voice reads his steps aloud
                q = parse_qs(urlparse(self.path).query)
                f, kind = voice_clip((q.get("lang") or [""])[0], (q.get("step") or [""])[0])
                return self.send_file(f, headers={"X-Voice-Kind": kind})
            if path == "/api/export":
                data, name = build_export()
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Content-Disposition", f'attachment; filename="{name}"')
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            if path.startswith("/media/"):
                f = safe_path(MEDIA_DIR, path[len("/media/"):])
                if f is None or not f.is_file():
                    return self.send_error_json(404, "Not found")
                if is_hand_file(f):
                    return self.send_error_json(403, MSG_HAND_FILES)
                if f.parent == MEDIA_DIR.resolve() and f.name in ("clip.mp4", "poster.jpg"):
                    require_content()  # the clip and the picture in use follow "Teach people"
                return self.send_file(f)
            if path == "/api/accounts":
                return self.send_json(accounts.overview())
            if path in ("/accounts", "/accounts.html"):
                return self.send_file(STATIC_DIR / "accounts.html")
            if path in ("/", "/index.html"):
                return self.send_file(STATIC_DIR / "home.html")
            if path == "/lesson":
                return self.send_file(STATIC_DIR / "index.html")
            if path in ("/lesson/trainees", "/lesson/trainees/"):
                return self.send_file(STATIC_DIR / "lesson_trainees.html")
            if path in ("/lesson/trainee", "/lesson/trainee/"):
                return self.send_file(STATIC_DIR / "lesson_trainee.html")
            if path == "/trainee" or path.startswith("/trainee/"):  # /trainee/<id>: a trainee's own screen
                return self.send_file(STATIC_DIR / "trainee.html")
            if path.startswith("/static/"):
                f = safe_path(STATIC_DIR, path[len("/static/"):])
                if f is None or not f.is_file():
                    return self.send_error_json(404, "Not found")
                return self.send_file(f)
            return self.send_error_json(404, "Not found")
        except ApiError as e:
            return self.send_error_json(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:  # never crash the demo on one bad request
            print(f"GET {self.path} failed: {e!r}", file=sys.stderr, flush=True)
            try:
                return self.send_error_json(500, "Server error")
            except OSError:
                return

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/accounts" or path.startswith("/api/accounts/") or path.startswith("/api/sessions"):
            return self.accounts_route("POST")
        if self.is_rec():
            return self.rec_route("POST")
        if urlparse(self.path).path == "/api/voice/upload":
            return self.handle_voice_upload()
        if urlparse(self.path).path == "/api/coach/session":
            return self.handle_coach_session()
        if urlparse(self.path).path.startswith("/api/tap/"):
            return tap.route(self, "POST", urlparse(self.path).path)
        if path.startswith("/api/devices"):
            return devices.route(self, "POST", path)
        self.handle_write(POST_ACTIONS)

    def handle_coach_session(self):
        """A short-lived the voice service client secret for the live coach (see app/coach.py)."""
        try:
            return self.send_json(coach.mint(self.read_body()))
        except ApiError as e:
            return self.send_error_json(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            print(f"POST {self.path} failed: {coach.redact(repr(e))}", file=sys.stderr, flush=True)
            try:
                return self.send_error_json(500, "Server error")
            except OSError:
                return

    def handle_voice_upload(self):
        try:
            voice_upload(self, parse_qs(urlparse(self.path).query))
            return self.send_json(snapshot())
        except ApiError as e:
            return self.send_error_json(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            print(f"POST {self.path} failed: {e!r}", file=sys.stderr, flush=True)
            try:
                return self.send_error_json(500, "Server error")
            except OSError:
                return

    def do_PUT(self):
        if self.is_rec():
            return self.rec_route("PUT")
        self.handle_write({"/api/labels": act_labels_put})

    def is_rec(self) -> bool:
        path = urlparse(self.path).path
        return path == "/api/rec" or path.startswith("/api/rec/")

    def accounts_route(self, method: str):
        try:
            u = urlparse(self.path)
            body = self.read_body() if method == "POST" else {}
            return self.send_json(accounts.route(method, unquote(u.path), body))
        except ApiError as e:
            return self.send_error_json(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            print(f"{method} {self.path} did not work: {e!r}", file=sys.stderr, flush=True)
            try:
                return self.send_error_json(500, "Server error")
            except OSError:
                return

    def rec_route(self, method: str):
        """Recordings: upload, onboarding answers, jobs and switching. See app/recordings.py."""
        try:
            u = urlparse(self.path)
            result = recordings.route(self, method, unquote(u.path), parse_qs(u.query))
            if isinstance(result, Path):
                return self.send_file(result, cache="no-store")
            return self.send_json(result)
        except ApiError as e:
            return self.send_error_json(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:  # never crash the demo on one bad request
            print(f"{method} {self.path} did not work: {e!r}", file=sys.stderr, flush=True)
            try:
                return self.send_error_json(500, "Server error")
            except OSError:
                return

    def handle_write(self, routes):
        try:
            path = urlparse(self.path).path
            action = routes.get(path)
            if action is None:
                return self.send_error_json(404, "Not found")
            action(self.read_body())
            return self.send_json(snapshot())
        except ApiError as e:
            return self.send_error_json(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            print(f"{self.command} {self.path} failed: {e!r}", file=sys.stderr, flush=True)
            try:
                return self.send_error_json(500, "Server error")
            except OSError:
                return


class QuietServer(ThreadingHTTPServer):
    """Says nothing when a browser closes a connection; other errors still print."""

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            print("FAILED: isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):")
            return
        # A client that connects and closes before sending a request (a port probe,
        # or a device that gave up) arrives as ENOTCONN on macOS.
        if isinstance(exc, OSError) and exc.errno == errno.ENOTCONN:
            print("Failed: isinstance(exc, OSError) and exc.errno == errno.ENOTCONN:")
            print(devices.err)
            return
        super().handle_error(request, client_address)


recordings.init(sys.modules.get(__name__) or types.SimpleNamespace(**globals()))
accounts.init(sys.modules.get(__name__) or types.SimpleNamespace(**globals()))
coach.init(sys.modules.get(__name__) or types.SimpleNamespace(**globals()))
tap.init(sys.modules.get(__name__) or types.SimpleNamespace(**globals()))
devices.init(sys.modules.get(__name__) or types.SimpleNamespace(**globals()))


def lan_ip() -> str:
    """This laptop's LAN address, for the URL given to the Wi-Fi devices. Sends no packet."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
        finally:
            s.close()
    except OSError:
        return ""


def main() -> int:
    global MODE, SIMULATED, SIMULATED_OPEN, ROBOTS_ALWAYS_OPEN, STAGE_IDS
    ap = argparse.ArgumentParser(description="MueKru demo server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8790)
    ap.add_argument("--rehearsal", action="store_true",
                    help="record passes as rehearsal; they are not counted")
    ap.add_argument("--simulated", action="store_true",
                    help="rehearse as if he said yes while his real answers are not in; "
                         "shown on every page, passes are rehearsal, the download stays shut")
    ap.add_argument("--stage", nargs="?", const="3,4,5", default=None, metavar="IDS",
                    help="stage lesson: the learner is tested on these steps only (default 3,4,5), "
                         "with Thai, Burmese and English. It has its own steps version, so its pass "
                         "never counts for the full lesson. Consent is unchanged: add --simulated if "
                         "his real answers are not in")
    ap.add_argument("--coach", action="store_true",
                    help="allow the optional live coach (realtime voice): needs VOICE_API_KEY and the "
                         "internet. It never ticks, passes or opens anything. Also MUEKRU_COACH=1")
    ap.add_argument("--tap", action="store_true",
                    help="allow the optional teacher's tap: a camera checks the learner's part and a wristband "
                         "taps. Needs an AI model key and the internet for the check. It never ticks, passes or "
                         "opens anything. Also MUEKRU_TAP=1")
    ap.add_argument("--robots-always-open", action="store_true",
                    help="like --simulated-open, and nothing shuts the robot side (key C and the judge's No "
                         "are ignored). Simulated rehearsal only; the download stays shut. Also MUEKRU_ROBOTS_ALWAYS_OPEN=1")
    ap.add_argument("--simulated-open", action="store_true",
                    help="like --simulated, and the robot side opens without a learner pass "
                         "(show the robot lab at once; the download stays shut). Also MUEKRU_SIMULATED_OPEN=1")
    args = ap.parse_args()
    ROBOTS_ALWAYS_OPEN = bool(args.robots_always_open) or os.environ.get("MUEKRU_ROBOTS_ALWAYS_OPEN") == "1"
    SIMULATED_OPEN = ROBOTS_ALWAYS_OPEN or bool(args.simulated_open) or os.environ.get("MUEKRU_SIMULATED_OPEN") == "1"
    SIMULATED = SIMULATED_OPEN or bool(args.simulated) or os.environ.get("MUEKRU_SIMULATED") == "1"
    MODE = "rehearsal" if (args.rehearsal or SIMULATED) else "live"
    coach.ENABLED = bool(args.coach) or os.environ.get("MUEKRU_COACH") == "1"
    tap.ENABLED = bool(args.tap) or os.environ.get("MUEKRU_TAP") == "1"
    tap.start()
    if args.stage is not None:
        try:
            ids = tuple(int(x) for x in str(args.stage).replace(" ", "").split(",") if x)
        except ValueError:
            ids = ()
        if not ids or any(i < 1 for i in ids) or len(set(ids)) != len(ids):
            print("--stage takes step numbers, for example --stage 3,4,5", file=sys.stderr)
            return 2
        STAGE_IDS = ids

    try:
        labels = load_labels()
    except ApiError as e:
        print(e.message, file=sys.stderr)
        return 1
    missing = [i for i in STAGE_IDS if i not in step_ids(labels)]
    if missing:
        print(f"Warning: stage lesson steps {missing} are not in labels.json. The stage lesson "
              f"has only {lesson_ids(labels)}.", file=sys.stderr, flush=True)
    with LOCK:
        load_state(labels)
    found = computer_voices()

    try:
        httpd = QuietServer((args.host, args.port), Handler)
    except OSError as e:
        print(f"Cannot start on {args.host}:{args.port}: {e}. Is MueKru already running?", file=sys.stderr)
        return 1
    httpd.daemon_threads = True
    print(f"MueKru running at http://{args.host}:{args.port} ({MODE} mode"
          + (", SIMULATED consent" if SIMULATED else "")
          + (", robot side always open (nothing shuts it)" if ROBOTS_ALWAYS_OPEN
             else ", robot side open without a pass" if SIMULATED_OPEN else "")
          + (f", stage lesson: steps {', '.join(map(str, lesson_ids(labels)))} in Thai, Burmese, English"
             if STAGE_IDS else "")
          + (", live coach allowed (needs the internet)" if coach.ENABLED and coach.api_key() else "")
          + ")", flush=True)
    if args.host in ("0.0.0.0", "::"):
        print(f"Device hub: http://{lan_ip() or '<your LAN IP>'}:{args.port}/devices  "
              f"(firmware in admin-panel/firmware/)", flush=True)
    if coach.ENABLED and not coach.api_key():
        print("Warning: --coach is on but VOICE_API_KEY is not set, so the live coach stays off.",
              file=sys.stderr, flush=True)
    print("Voices: " + ", ".join(f"{LANG_NAMES[k]} {found.get(k) or 'none'}" for k in LANGS),
          flush=True)
    start_voice_warm()
    try:
        httpd.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        tap.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
