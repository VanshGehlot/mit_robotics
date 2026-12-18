"""Room devices on the Wi-Fi: a small camera over the trainee's table and a Wio Terminal
beside them. Started by app/station.py; the plain app (app/server.py, run.sh) never
loads this.

    camera  POST /api/devices/heartbeat every ~2 s; it serves its own MJPEG stream
    wio     GET  /api/device/wio/poll every ~700 ms; the answer is what its screen shows

What this module adds on top of the first version from the device team:

  * One reader per camera. The camera board can feed only one viewer, so this laptop
    reads the stream once and hands the frames to every page and to the hand check.
  * One lesson per session. A trainee attends one session at a time, and each session
    practises one recording; assigning them to another lesson removes the old assignment.
  * A live hand check. The trainee's hands are found in the camera frames on this
    laptop (app/live_worker.py) and compared with a few plain facts about the
    teacher's hands in the same step: how many hands, how much they move. When
    something is off for a few seconds the Wio beeps and says so in a short line.
  * Trainer messages. One click sends a short line to the trainee's Wio.
  * Auto-advance (MUEKRU_AUTO_ADVANCE=1, on by default). When the trainee's live hand
    path covers most of the teacher's hand path for the step (hands.json), the step
    moves on by itself; the Wio beeps on the step change and the page beeps too.
  * VQA check with Claude (MUEKRU_VQA=1 when the anthropic package and credentials
    exist). Pressing A ("done") on the Wio sends the newest picture with the step
    description to Claude; if Claude says it is achieved with enough confidence, the
    step advances and the Wio beeps.

Rules kept from the rest of the app:

  * Only the trainer's Step buttons or the hand-path auto-advance move a trainee's
    step; nothing here records a pass or opens the robot side.
  * The teacher's hand points never leave this process. Only counts and a pace number
    are worked out from them, and only words about those go to a page.
  * The trainee's camera is live only. No frame and no hand point is written to disk.
  * His answer to "teach people" still decides. If he said no, his steps and his clip
    are not shown here or on the Wio.
"""
from __future__ import annotations

import base64
import bisect
import collections
import json
import math
import os
import queue
import re
import statistics
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import accounts
import recordings
import vqa

S = None
TRACK = True          # the live hand check; station.py turns it off with --no-track
OPEN_LAN = False      # station.py --open-lan: other laptops on the Wi-Fi may open the pages

KINDS = ("camera", "wio")
ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
DEFAULT_TTL = 6.0     # seconds without a check-in before a device is shown offline
FRAME_MAX = 2_000_000
RELAY_IDLE = 12.0     # a camera reader stops this long after the last viewer
NUDGE_SECONDS = 8.0
EVENTS_KEPT = 30

# Auto-advance: the trainee's live hand path is matched against the teacher's hand path
# for the current step (hands.json). When most of the teacher's path is covered, the step
# moves on by itself and the Wio beeps (it beeps on every step change).
AUTO_ADVANCE = os.environ.get("MUEKRU_AUTO_ADVANCE", "1").strip().lower() not in ("0", "false", "off", "no")
def _env_float(name: str, default: float) -> float:
    try:
        v = float(os.environ.get(name) or default)
        return v if math.isfinite(v) else default
    except ValueError:
        return default
MOTION_COVERAGE = _env_float("MUEKRU_MOTION_COVERAGE", 0.85)  # share of the step path matched
MOTION_EPS = _env_float("MUEKRU_MOTION_EPS", 0.09)            # mean landmark distance, in hand lengths
MOTION_MIN_MOVE = _env_float("MUEKRU_MOTION_MIN_MOVE", 0.15)  # teacher hand shape must change this much (hand lengths)
MOTION_HOLD = _env_float("MUEKRU_MOTION_HOLD", 0.35)          # seconds at/above the threshold
MOTION_COOLDOWN = _env_float("MUEKRU_MOTION_COOLDOWN", 1.5)   # seconds after an advance
MOTION_STEP_HZ = 10.0
MOTION_N = 24

# VQA check with Claude (app/vqa.py): pressing A ("done") on the Wio sends the newest
# camera picture with the current step's description to Claude, which says whether the
# step looks achieved.
VQA_COOLDOWN = _env_float("MUEKRU_VQA_COOLDOWN", 3.0)

NUDGES = {
    "good": ("Good work. Keep going.", 3),
    "slow": ("Slow down a little.", 1),
    "watch": ("Watch the step again.", 1),
    "trainer": ("Look at the trainer.", 2),
    "hands": ("Keep your hands under the camera.", 1),
}

# The live hand check. Each rule has to hold for `hold` seconds before it speaks,
# and stays quiet for `again` seconds after it spoke.
RULES = {
    "camera": {"text": "Camera feed lost. Check the camera.", "level": 2, "hold": 4.0, "again": 20.0},
    "hands_out": {"text": "Hands out of view. Work under the camera.", "level": 2, "hold": 4.0, "again": 12.0},
    "one_hand": {"text": "Use both hands, like the teacher.", "level": 2, "hold": 5.0, "again": 15.0},
    "fast": {"text": "Slow down. Follow the teacher's pace.", "level": 1, "hold": 4.0, "again": 15.0},
}
STEP_GRACE = 3.0      # after a step change the trainee is reading, not working

_devices = {}         # id -> {id, kind, name, ip, stream_url, rssi, uptime, fw, last_seen}
_relays = {}          # camera id -> Relay
_live = {}            # trainee id -> Live
_requests = {}        # trainee id -> {"kind", "at"}  (the Wio's buttons)
_profiles = {}        # (rid, version) -> [per step facts about the teacher's hands]
_templates = {}       # (rid, version, idx) -> teacher hand path or None
_mem = threading.RLock()   # guards the dicts above; never held while calling into the app
_wake = threading.Condition()   # wakes Wios waiting in a long poll when their screen changes
_wake_seq = 0
_closing = threading.Event()    # set on shutdown so open SSE streams end


def notify_change() -> None:
    """Wake every Wio that is waiting for its next screen. Cheap; safe to call from any thread."""
    global _wake_seq
    with _wake:
        _wake_seq += 1
        _wake.notify_all()


def init(server_module) -> None:
    global S
    S = server_module


def err(status: int, message: str):
    return S.ApiError(status, message)


def store_path():
    return S.DATA_DIR / "devices.json"


def blank() -> dict:
    return {"assignments": {}, "steps": {}}


def load() -> dict:
    """data/devices.json: assignments[trainee_id] = {camera, wio};
    steps[trainee_id] = {"lesson": the recording id they are on (None: the session's first),
                         "at": {recording id: step index}}.
    An older file kept one index per trainee; it is read as "at": {"*": index}, a
    place for whichever lesson they open next."""
    try:
        raw = S.read_json(store_path(), None)
    except ValueError:
        raw = None
    out = blank()
    if not isinstance(raw, dict):
        return out
    rows = raw.get("assignments")
    if isinstance(rows, dict):
        for tid, row in rows.items():
            if isinstance(tid, str) and isinstance(row, dict):
                out["assignments"][tid] = {
                    "camera": row.get("camera") if isinstance(row.get("camera"), str) else None,
                    "wio": row.get("wio") if isinstance(row.get("wio"), str) else None,
                }
    steps = raw.get("steps")
    if isinstance(steps, dict):
        for tid, v in steps.items():
            if not isinstance(tid, str):
                continue
            if isinstance(v, int) and not isinstance(v, bool):
                out["steps"][tid] = {"lesson": None, "at": {"*": v}}
            elif isinstance(v, dict):
                at = v.get("at") if isinstance(v.get("at"), dict) else {}
                done = v.get("done") if isinstance(v.get("done"), dict) else {}
                row = {
                    "lesson": v.get("lesson") if isinstance(v.get("lesson"), str) else None,
                    "at": {k: n for k, n in at.items()
                           if isinstance(k, str) and isinstance(n, int) and not isinstance(n, bool)},
                }
                marks = {k: True for k, mark in done.items() if isinstance(k, str) and mark is True}
                if marks:
                    row["done"] = marks
                out["steps"][tid] = row
    return out


def save(d: dict) -> None:
    S.write_json(store_path(), d)


def ttl() -> float:
    raw = os.environ.get("MUEKRU_DEVICE_TTL")
    if not raw:
        return DEFAULT_TTL
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_TTL
    return value if math.isfinite(value) and value > 0 else DEFAULT_TTL


def ascii_line(text, limit: int = 120) -> str:
    """The Wio's font has Latin letters only, so its lines are plain ASCII."""
    if not isinstance(text, str):
        return ""
    swaps = {"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": "-",
             "\u2026": "...", "\u00d7": "x", "\u00b7": "-", "\u00a0": " "}
    out = "".join(swaps.get(ch, ch) for ch in text)
    out = "".join(ch if 32 <= ord(ch) < 127 else " " for ch in out)
    return re.sub(r"\s+", " ", out).strip()[:limit]


# ---------------------------------------------------------------- registry


def clean_id(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise err(400, "Device id is needed")
    text = value.strip()
    if not ID_RE.match(text):
        raise err(400, "Device id can only use letters, digits, . _ - (40 at most)")
    return text


def number_or_none(value):
    """A whole number from JSON or a query string (negative allowed, for RSSI)."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(round(value)) if math.isfinite(value) else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            out = float(text)
        except ValueError:
            return None
        return int(round(out)) if math.isfinite(out) else None
    return None


def safe_stream_url(given, ip: str) -> str:
    """The camera says where its stream is. Only the port and the path are taken from
    it; the address is always the one the check-in came from, so a device cannot point
    this laptop at some other machine."""
    if not isinstance(given, str) or not given.strip() or not ip:
        return ""
    try:
        u = urlparse(given.strip())
        port = u.port
    except ValueError:
        return ""
    if u.scheme != "http":
        return ""
    path = u.path if u.path.startswith("/") else "/stream"
    if not re.fullmatch(r"[A-Za-z0-9_./-]{1,80}", path):
        path = "/stream"
    host = f"[{ip}]" if ":" in ip else ip
    return f"http://{host}{'' if port in (None, 80) else ':' + str(port)}{path}"


def register(device_id: str, kind: str, handler, name=None, stream_url=None, rssi=None, uptime=None,
             fw=None) -> dict:
    ip = handler.client_address[0] if getattr(handler, "client_address", None) else ""
    with _mem:
        old = _devices.get(device_id) or {}
        clean_name = ascii_line(name, 60) if isinstance(name, str) else ""
        stream = safe_stream_url(stream_url, ip) if kind == "camera" else ""
        dev = {
            "id": device_id,
            "kind": kind,
            "name": clean_name or old.get("name") or device_id,
            "ip": ip or old.get("ip") or "",
            "stream_url": stream or old.get("stream_url") or "",
            "rssi": rssi if rssi is not None else old.get("rssi"),
            "uptime": uptime if uptime is not None else old.get("uptime"),
            "fw": fw if fw is not None else old.get("fw"),
            "last_seen": time.time(),
        }
        _devices[device_id] = dev
        return dev


def is_online(dev) -> bool:
    return bool(dev) and (time.time() - dev.get("last_seen", 0)) < ttl()


def device_view(dev: dict) -> dict:
    age = max(0.0, time.time() - dev.get("last_seen", 0))
    out = {
        "id": dev["id"],
        "kind": dev.get("kind"),
        "name": dev.get("name") or dev["id"],
        "ip": dev.get("ip") or "",
        "rssi": dev.get("rssi"),
        "uptime": dev.get("uptime"),
        "age": round(age, 1),
        "online": age < ttl(),
    }
    if dev.get("kind") == "camera":
        out["has_stream"] = bool(dev.get("stream_url"))
        relay = _relays.get(dev["id"])
        out["fps"] = relay.fps() if relay else 0.0
    else:
        out["new_firmware"] = (dev.get("fw") or 0) >= 2
    return out


# ---------------------------------------------------------------- one reader per camera


class Relay:
    """Reads one camera's MJPEG stream and keeps the newest frame for everyone here."""

    def __init__(self, cam_id: str):
        self.cam_id = cam_id
        self.cond = threading.Condition()
        self.seq = 0
        self.jpg = None
        self.at = 0.0
        self.wanted = 0.0
        self.thread = None
        self.note = ""
        self.times = collections.deque(maxlen=30)

    def want(self) -> None:
        with self.cond:
            self.wanted = time.time()
            if self.thread is None or not self.thread.is_alive():
                self.thread = threading.Thread(target=self.run, daemon=True, name=f"relay-{self.cam_id}")
                self.thread.start()

    def fps(self) -> float:
        with self.cond:
            ts = [t for t in self.times if time.time() - t < 3.0]
        return round(len(ts) / 3.0, 1)

    def latest(self):
        with self.cond:
            return self.seq, self.at, self.jpg

    def wait_new(self, seen: int, timeout: float):
        with self.cond:
            if self.seq == seen:
                self.cond.wait(timeout)
            return self.seq, self.at, self.jpg

    def put(self, jpg: bytes) -> None:
        with self.cond:
            self.seq += 1
            self.jpg = jpg
            self.at = time.time()
            self.times.append(self.at)
            self.cond.notify_all()

    def run(self) -> None:
        while time.time() - self.wanted < RELAY_IDLE:
            with _mem:
                dev = dict(_devices.get(self.cam_id) or {})
            url = dev.get("stream_url")
            if not url or not is_online(dev):
                self.note = "The camera is offline"
                time.sleep(0.5)
                continue
            try:
                self.read(url)
            except (OSError, ValueError) as e:
                self.note = f"The camera stream stopped ({type(e).__name__})"
            time.sleep(0.4)
        with self.cond:
            self.thread = None

    def read(self, url: str) -> None:
        req = urllib.request.Request(url, headers={"User-Agent": "MueKru"})
        with urllib.request.urlopen(req, timeout=6) as resp:
            self.note = ""
            while time.time() - self.wanted < RELAY_IDLE:
                length, in_part = None, False
                while True:  # the part's header lines, up to the empty line that ends them
                    line = resp.readline(4096)
                    if not line:
                        raise OSError("stream closed")
                    text = line.strip().lower()
                    if text.startswith(b"--"):
                        in_part = True
                    elif text.startswith(b"content-length:"):
                        try:
                            length = int(text.split(b":", 1)[1])
                        except ValueError:
                            length = None
                    elif not text and in_part:
                        break
                if length is None:  # a camera that sends no length: find the picture's end
                    data = b""
                    while b"\xff\xd9" not in data:
                        chunk = resp.read1(65536)
                        if not chunk:
                            raise OSError("stream closed")
                        data += chunk
                        if len(data) > FRAME_MAX:
                            raise ValueError("frame too large")
                    start = data.find(b"\xff\xd8")
                    end = data.find(b"\xff\xd9", max(0, start)) + 2
                    if start >= 0:
                        self.put(data[start:end])
                    continue
                if length <= 0 or length > FRAME_MAX:
                    raise ValueError("bad frame length")
                data = b""
                while len(data) < length:
                    chunk = resp.read(length - len(data))
                    if not chunk:
                        raise OSError("stream closed")
                    data += chunk
                if data[:2] == b"\xff\xd8":
                    self.put(data)


def relay_for(cam_id: str) -> Relay:
    with _mem:
        relay = _relays.get(cam_id)
        if relay is None:
            relay = _relays[cam_id] = Relay(cam_id)
    relay.want()
    return relay


def send_stream(handler, query: dict) -> None:
    """GET /api/devices/stream?id=<camera>: the camera's picture, passed on by this laptop."""
    cam_id = clean_id(first(query, "id"))
    with _mem:
        if (_devices.get(cam_id) or {}).get("kind") != "camera":
            raise err(404, "No such camera")
    relay = relay_for(cam_id)
    handler.send_response(200)
    handler.send_header("Content-Type", "multipart/x-mixed-replace; boundary=muekruframe")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.close_connection = True
    if handler.command == "HEAD":
        return
    seen, quiet_since = 0, time.time()
    try:
        while time.time() - quiet_since < 30:
            relay.want()
            seq, _at, jpg = relay.wait_new(seen, 1.0)
            if seq == seen or jpg is None:
                continue
            seen, quiet_since = seq, time.time()
            handler.wfile.write(b"--muekruframe\r\nContent-Type: image/jpeg\r\nContent-Length: "
                                + str(len(jpg)).encode() + b"\r\n\r\n" + jpg + b"\r\n")
            handler.wfile.flush()
            time.sleep(0.05)  # 20 pictures a second at most
    except (BrokenPipeError, ConnectionResetError, OSError):
        return


def send_events(handler, query: dict) -> None:
    """GET /api/devices/events: Server-Sent Events for the web pages. Sends one
    'change' message whenever a step, lesson, assignment or alert changes, so the
    pages redraw at once instead of waiting for their next poll."""
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.close_connection = True
    if handler.command == "HEAD":
        return
    try:
        handler.wfile.write(b"retry: 1000\n\n")
        handler.wfile.flush()
        while not _closing.is_set():
            with _wake:
                seq = _wake_seq
                _wake.wait(10.0)
                changed = _wake_seq != seq
            if _closing.is_set():
                break
            if changed:
                handler.wfile.write(b"data: change\n\n")
            else:
                handler.wfile.write(b": keepalive\n\n")
            handler.wfile.flush()
    except (BrokenPipeError, ConnectionResetError, OSError):
        return


def send_snapshot(handler, query: dict) -> None:
    """GET /api/devices/snapshot?id=<camera>: the newest picture, once."""
    cam_id = clean_id(first(query, "id"))
    with _mem:
        if (_devices.get(cam_id) or {}).get("kind") != "camera":
            raise err(404, "No such camera")
    relay = relay_for(cam_id)
    seq, at, jpg = relay.latest()
    if jpg is None or time.time() - at > 3:
        seq, at, jpg = relay.wait_new(seq, 3.0)
    if jpg is None or time.time() - at > 5:
        raise err(503, relay.note or "No picture from the camera yet")
    handler.send_response(200)
    handler.send_header("Content-Type", "image/jpeg")
    handler.send_header("Content-Length", str(len(jpg)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    if handler.command != "HEAD":
        handler.wfile.write(jpg)


# ---------------------------------------------------------------- the lesson a trainee practises


def _seconds(value) -> float:
    if isinstance(value, bool) or value is None:
        return 0.0
    try:
        out = float(value)
    except (TypeError, ValueError):
        return 0.0
    return out if math.isfinite(out) and out > 0 else 0.0


def lesson_title(rid: str, labels: dict) -> str:
    title = labels.get("title_en")
    if isinstance(title, str) and title.strip():
        return title.strip()
    try:
        rec = recordings.load_rec(rid)
    except S.ApiError:
        rec = {}
    title = rec.get("title") if isinstance(rec, dict) else None
    if isinstance(title, str) and title.strip():
        return title.strip()
    skill = labels.get("skill")
    return (recordings.nice(skill) if isinstance(skill, str) else "") or "Lesson"


def teach_gate(rid: str):
    """May this recording's clip and steps be shown to a trainee? (open, why, rehearsal)

    Every recording follows its own record, the one open in the demo too: once his
    answers are complete and signed, his answer to "teach people" decides. Before
    that the team may rehearse with it, and the page says so. The demo's shared
    state (its screen, step and live switches in state.json) is never read here,
    so nothing done on the stage screen changes what a trainee sees."""
    try:
        rec = recordings.load_rec(rid)
        complete, _missing = recordings.consent_state(rec)
    except (S.ApiError, KeyError, TypeError):
        return False, "This recording's record cannot be read.", False
    if complete:
        if rec["consent"].get("people") == "yes":
            return True, "", False
        return False, "He did not agree to teach people with this recording.", False
    return True, "", True


def lesson_of(rid_wanted: str) -> dict:
    """The lesson a session practises. Call with S.LOCK held."""
    active = recordings.active_id()
    rid = rid_wanted or active
    try:
        recordings.check_id(rid)
    except S.ApiError:
        rid = active
    try:
        if rid == active:
            labels = S.load_labels()
        else:
            labels = S.read_json(recordings.data_path(rid, "labels.json", active), None)
    except (S.ApiError, ValueError):
        labels = None
    if not isinstance(labels, dict):
        return {"rid": rid, "title": "Lesson", "open": False, "why": "This recording has no steps yet.",
                "rehearsal": False, "steps": [], "clip_url": None, "poster_url": None, "version": ""}
    is_open, why, rehearsal = teach_gate(rid)
    steps = []
    if is_open:
        raw = [s for s in labels.get("steps", []) if isinstance(s, dict)]
        raw.sort(key=lambda s: _seconds(s.get("start")))
        for s in raw:
            start, end = _seconds(s.get("start")), _seconds(s.get("end"))
            steps.append({
                "id": s.get("id"),
                "start": start,
                "end": end if end > start else start,
                "description": s.get("en").strip() if isinstance(s.get("en"), str) else "",
                "translations": {code: S.step_text(s, code) for code in S.LANGS},
                "th": s.get("th").strip() if isinstance(s.get("th"), str) else "",
            })
    clip = recordings.media_path(rid, "clip.mp4", active)
    poster = recordings.media_path(rid, "poster.jpg", active)
    return {
        "rid": rid,
        "title": lesson_title(rid, labels),
        "open": is_open,
        "why": why,
        "rehearsal": rehearsal,
        "steps": steps,
        "clip_url": recordings.media_url(clip) if is_open else None,
        "poster_url": recordings.media_url(poster) if is_open else None,
        "version": json.dumps([[s["start"], s["end"]] for s in steps]),
    }


def progress_of(store: dict, trainee_id: str) -> dict:
    row = store["steps"].get(trainee_id)
    if not isinstance(row, dict):
        row = {"lesson": None, "at": {}}
        store["steps"][trainee_id] = row
    return row


def trainee_rid(store: dict, session, trainee_id: str) -> str:
    """The lesson this trainee is on: their own pick if it is still in the session, else its first."""
    rids = accounts.session_lessons(session) if session else [""]
    cur = (store["steps"].get(trainee_id) or {}).get("lesson")
    return cur if cur in rids else rids[0]


def set_step(store: dict, trainee_id: str, rid: str, idx: int) -> None:
    row = progress_of(store, trainee_id)
    at = row["at"]
    at.pop("*", None)
    at[rid] = idx
    marks = row.get("done")
    if isinstance(marks, dict):
        marks.pop(rid, None)


def is_done(store: dict, trainee_id: str, rid: str, total: int) -> bool:
    """True once the trainee has finished the last step of this lesson."""
    if total <= 0:
        return False
    marks = (store["steps"].get(trainee_id) or {}).get("done") or {}
    return marks.get(rid) is True


def set_done(store: dict, trainee_id: str, rid: str, done: bool) -> None:
    row = progress_of(store, trainee_id)
    marks = row.get("done")
    if not isinstance(marks, dict):
        marks = {}
        row["done"] = marks
    if done:
        marks[rid] = True
    else:
        marks.pop(rid, None)


def step_index(store: dict, trainee_id: str, total: int, rid: str) -> int:
    if total <= 0:
        return 0
    at = (store["steps"].get(trainee_id) or {}).get("at") or {}
    raw = at.get(rid, at.get("*", 0))
    try:
        idx = int(raw)
    except (TypeError, ValueError):
        idx = 0
    return max(0, min(total - 1, idx))


def find_trainee(store: dict, trainee_id):
    found = accounts.find_account(store, trainee_id) if isinstance(trainee_id, str) else None
    if found is None or found.get("role") != "trainee":
        return None
    return found


def session_of(acc: dict, trainee_id: str):
    for s in acc["sessions"]:
        people = s.get("attendees") or []
        if any(isinstance(p, dict) and p.get("id") == trainee_id for p in people):
            return s
    return None


# ---------------------------------------------------------------- the teacher's hands, as plain facts


def hand_box(points):
    """(centre x, centre y, size) of one hand from its 21 points, or None."""
    try:
        wx, wy = float(points[0][0]), float(points[0][1])
        mx, my = float(points[9][0]), float(points[9][1])
    except (IndexError, TypeError, ValueError):
        return None
    size = math.hypot(mx - wx, my - wy)
    if not math.isfinite(size) or size < 0.01:
        return None
    return (wx + mx) / 2.0, (wy + my) / 2.0, size


def pace(samples) -> float:
    """How much the hands move, in hand lengths a second. `samples` is a list of
    (t, {side: (cx, cy, size)}) in time order."""
    speeds = []
    for (t0, a), (t1, b) in zip(samples, samples[1:]):
        dt = t1 - t0
        if dt <= 0 or dt > 0.6:
            continue
        for side, (x1, y1, s1) in b.items():
            if side in a:
                x0, y0, s0 = a[side]
                speeds.append(math.hypot(x1 - x0, y1 - y0) / ((s0 + s1) / 2.0) / dt)
    return statistics.median(speeds) if len(speeds) >= 3 else 0.0


def teacher_profile(lesson: dict) -> list:
    """For each step: how many hands the teacher uses and how much they move. These few
    numbers are all that is ever taken from his hand data here. Call with S.LOCK held."""
    key = (lesson["rid"], lesson["version"])
    with _mem:
        if key in _profiles:
            return _profiles[key]
    out = [{"hands": 0, "share": 0.0, "pace": 0.0, "known": False} for _ in lesson["steps"]]
    try:
        raw = S.read_json(recordings.data_path(lesson["rid"], "hands.json"), None)
    except ValueError:
        raw = None
    frames = raw.get("frames") if isinstance(raw, dict) else None
    fps = _seconds(raw.get("fps")) if isinstance(raw, dict) else 0.0
    if isinstance(frames, list) and fps > 0:
        for i, step in enumerate(lesson["steps"]):
            counts, samples = [], []
            for fr in frames:
                if not isinstance(fr, dict):
                    continue
                t = _seconds(fr.get("t"))
                if not (step["start"] <= t < step["end"]):
                    continue
                boxes = {}
                for h in fr.get("hands") or []:
                    box = hand_box(h.get("points")) if isinstance(h, dict) else None
                    if box:
                        boxes[str(h.get("side") or len(boxes))] = box
                if boxes:
                    counts.append(len(boxes))
                    samples.append((t, boxes))
            total = max(1.0, (step["end"] - step["start"]) * fps)
            share = min(1.0, len(counts) / total)
            two = sum(1 for c in counts if c >= 2) / len(counts) if counts else 0.0
            out[i] = {
                "hands": 0 if share < 0.25 else (2 if two >= 0.6 else 1),
                "share": round(share, 2),
                "pace": round(pace(samples), 2),
                "known": True,
            }
    with _mem:
        if len(_profiles) > 40:
            _profiles.clear()
        _profiles[key] = out
    return out


def pace_word(value: float) -> str:
    if value <= 0.05:
        return "still"
    if value < 0.6:
        return "slow and careful"
    if value < 1.8:
        return "steady"
    return "quick"


def teacher_words(fact: dict) -> str:
    if not fact.get("known"):
        return "Hand tracking has not been run on this recording."
    if fact["hands"] == 0:
        return "The teacher's hands are mostly out of the picture in this step."
    hands = "both hands" if fact["hands"] == 2 else "one hand"
    return f"The teacher uses {hands}, {pace_word(fact['pace'])}."


# ---------------------------------------------------------------- the hand path, for auto-advance


def _pose_vector(points):
    """The 21 hand landmarks in a common frame: wrist at (0,0), rotated so the wrist to
    middle-finger base points up, measured in hand lengths. Comparable across cameras."""
    try:
        pts = [(float(p[0]), float(p[1])) for p in points]
    except (TypeError, ValueError, IndexError):
        return None
    if len(pts) < 21:
        return None
    wx, wy = pts[0]
    mx, my = pts[9]
    s = math.hypot(mx - wx, my - wy)
    if not math.isfinite(s) or s < 1e-6:
        return None
    vx, vy = (mx - wx) / s, (my - wy) / s
    cos, sin = vy, vx  # maps the wrist -> middle-finger-base direction to (0, 1)
    out = []
    for x, y in pts:
        dx, dy = (x - wx) / s, (y - wy) / s
        out.append((dx * cos - dy * sin, dx * sin + dy * cos))
    return out


def _best_pose(hands):
    """Pose of the largest hand in a frame (raw JSON hands), or None."""
    best, best_size = None, 0.0
    for h in hands or []:
        if not isinstance(h, dict):
            continue
        pts = h.get("points")
        if not isinstance(pts, list) or len(pts) < 21:
            continue
        box = hand_box(pts)
        if box and box[2] > best_size:
            p = _pose_vector(pts)
            if p is not None:
                best, best_size = p, box[2]
    return best


def _pose_dist(a, b) -> float:
    """Mean landmark distance between two poses, in hand lengths."""
    n = min(len(a), len(b))
    if not n:
        return 0.0
    return math.sqrt(sum((ax - bx) ** 2 + (ay - by) ** 2 for (ax, ay), (bx, by) in zip(a, b)) / n)


def _mid_pose(a, b):
    return [((x1 + x2) / 2, (y1 + y2) / 2) for (x1, y1), (x2, y2) in zip(a, b)]


def _despike_poses(poses, thr: float = 0.28) -> list:
    """Replace a single-frame tracking spike with the pose between its neighbours."""
    p = [list(x) for x in poses]
    n = len(p)
    if n < 3:
        return p
    for _ in range(2):
        q = [list(x) for x in p]
        for i in range(1, n - 1):
            mid = _mid_pose(p[i - 1], p[i + 1])
            if _pose_dist(p[i], mid) > thr:
                q[i] = mid
        if _pose_dist(q[0], q[1]) > thr:
            q[0] = list(q[1])
        if _pose_dist(q[-1], q[-2]) > thr:
            q[-1] = list(q[-2])
        p = q
    return p


def _center_poses(poses) -> list:
    """Subtract the mean pose of the sequence. This drops the static difference between
    the teacher's camera view and the trainee's; only how the hand moves is left."""
    n = len(poses)
    if not n or not poses[0]:
        return []
    k = len(poses[0])
    mean = [(sum(p[i][0] for p in poses) / n, sum(p[i][1] for p in poses) / n) for i in range(k)]
    return [[(x - mx, y - my) for (x, y), (mx, my) in zip(p, mean)] for p in poses]


def _trim_pose_rows(rows, idle: float = 0.08) -> list:
    """Drop leading (t, pose) rows while the hand is not changing (before the work starts)."""
    if len(rows) < 2:
        return []
    first = rows[0][1]
    for i, (_t, p) in enumerate(rows):
        if _pose_dist(p, first) > idle:
            return rows[max(0, i - 1):]
    return []


def _resample_poses(rows, n: int = MOTION_N) -> list:
    """rows: [(t, pose)], resampled evenly in time to n poses."""
    if len(rows) == 1:
        return [rows[0][1]] * n
    t0, t1 = rows[0][0], rows[-1][0]
    times = [r[0] for r in rows]
    out = []
    for k in range(n):
        t = t0 + (t1 - t0) * k / (n - 1)
        i = bisect.bisect_left(times, t)
        if i <= 0:
            out.append(rows[0][1])
        elif i >= len(rows):
            out.append(rows[-1][1])
        else:
            a, b = rows[i - 1], rows[i]
            w = 0.0 if b[0] == a[0] else (t - a[0]) / (b[0] - a[0])
            pa, pb = a[1], b[1]
            out.append([(ax + w * (bx - ax), ay + w * (by - ay)) for (ax, ay), (bx, by) in zip(pa, pb)])
    return out


def _build_template(lesson: dict, idx: int):
    """The teacher's hand-shape path for one step, from hands.json, or None."""
    step = lesson["steps"][idx]
    start, end = _seconds(step.get("start")), _seconds(step.get("end"))
    if end - start < 0.5:
        return None
    try:
        raw = S.read_json(recordings.data_path(lesson["rid"], "hands.json"), None)
    except (ValueError, S.ApiError):
        raw = None
    frames = raw.get("frames") if isinstance(raw, dict) else None
    if not isinstance(frames, list):
        return None
    rows = []
    for fr in frames:
        if not isinstance(fr, dict):
            continue
        t = _seconds(fr.get("t"))
        if t < start or t >= end:
            continue
        p = _best_pose(fr.get("hands"))
        if p is not None:
            rows.append((t, p))
    rows.sort(key=lambda r: r[0])
    if len(rows) < 6:
        return None
    # Longest run of frames without a gap bigger than 0.6 s.
    best, cur = [], []
    for row in rows:
        if cur and row[0] - cur[-1][0] > 0.6:
            if len(cur) > len(best):
                best = cur
            cur = []
        cur.append(row)
    if len(cur) > len(best):
        best = cur
    if len(best) < 6 or best[-1][0] - best[0][0] < 0.5:
        return None
    moved = _trim_pose_rows(best)
    if len(moved) < 4:
        return None
    raw_pts = _despike_poses(_resample_poses(moved))
    reach = max(_pose_dist(p, raw_pts[0]) for p in raw_pts)
    if reach < MOTION_MIN_MOVE:
        return None
    pts = _center_poses(raw_pts)
    return {"points": pts, "mirror": [[(-x, y) for x, y in p] for p in pts], "reach": round(reach, 2)}


def motion_template(lesson: dict, idx: int):
    """The teacher's hand path for one step (None when hands.json has no usable path)."""
    if idx < 0 or idx >= len(lesson["steps"]):
        return None
    key = (lesson["rid"], lesson.get("version", ""), idx)
    with _mem:
        if key in _templates:
            return _templates[key]
    out = _build_template(lesson, idx)
    with _mem:
        if len(_templates) > 40:
            _templates.clear()
        _templates[key] = out
    return out


def _motion_coverage(template_pts, live_pts) -> float:
    """How much of the template's path the live path covers: open-start DTW over the
    template prefixes, keeping the longest prefix whose mean pose distance is within
    MOTION_EPS (hand lengths). Returns 0..1."""
    m, k = len(template_pts), len(live_pts)
    if m < 2 or k < 2:
        return 0.0
    prev = [0.0] * k
    best = 0.0
    for i in range(m):
        cur = [0.0] * k
        ti = template_pts[i]
        for j in range(k):
            cost = _pose_dist(ti, live_pts[j])
            if i == 0:
                cur[j] = cost
            else:
                base = prev[j]
                if j > 0 and cur[j - 1] < base:
                    base = cur[j - 1]
                if j > 0 and prev[j - 1] < base:
                    base = prev[j - 1]
                cur[j] = cost + base
        if min(cur) / (i + 1) <= MOTION_EPS:
            best = (i + 1) / m
        prev = cur
    return best


def motion_check(job: dict, live: "Live", now: float, pose, advance: bool = True) -> float:
    """Feed one camera frame's hand pose into the trainee's live path and, when enough of
    the current step's teacher path is covered, move to the next step. Returns coverage."""
    with _mem:
        key = job["step_key"]
        if live.motion_key != key:
            live.motion_key = key
            live.motion.clear()
            live.motion_cov = 0.0
            live.motion_since = 0.0
            live.motion_has = False
        if now < live.motion_cooldown_until:
            live.motion_cov = 0.0
            live.motion_since = 0.0
            return 0.0
        if pose is not None:
            if live.motion and now - live.motion[-1][0] > 0.45:
                live.motion.clear()
            live.motion.append((now, pose))
        elif live.motion and now - live.motion[-1][0] > 0.45:
            live.motion.clear()
        if now - live.motion_checked < 0.1:
            return live.motion_cov
        live.motion_checked = now
        rows = list(live.motion)
        idx, total = job.get("idx", 0), job.get("total", 0)
    if len(rows) < 6 or total <= 0:
        with _mem:
            live.motion_cov = 0.0
            live.motion_since = 0.0
        return 0.0
    moved = _trim_pose_rows(rows)
    live_pts = _center_poses(_despike_poses(_resample_poses(moved))) if len(moved) >= 4 else []
    template = motion_template(job["lesson"], idx)
    with _mem:
        live.motion_has = template is not None
    if template is None or len(live_pts) < 2:
        cov = 0.0
    else:
        cov = max(_motion_coverage(template["points"], live_pts),
                  _motion_coverage(template["mirror"], live_pts))
    with _mem:
        live.motion_cov = round(cov, 3)
        if cov >= MOTION_COVERAGE and idx < total - 1:
            if not live.motion_since:
                live.motion_since = now
            ready = now - live.motion_since >= MOTION_HOLD
        else:
            live.motion_since = 0.0
            ready = False
    if ready and advance and AUTO_ADVANCE:
        _advance_from_motion(job, live, now)
    return cov


def _advance_job(job: dict, live: "Live", now: float, source: str, text: str) -> bool:
    """Move the trainee one step on, the same way the trainer's Next button does."""
    trainee_id = job["trainee"]
    rid, idx = job["rid"], job["idx"]
    with S.LOCK:
        acc = accounts.load()
        if find_trainee(acc, trainee_id) is None:
            return False
        d = load()
        bits = trainee_bits(d, acc, trainee_id, {})
        total = bits["total"]
        if bits["rid"] != rid or idx >= total - 1:
            return False
        if step_index(d, trainee_id, total, rid) != idx:
            return False
        set_step(d, trainee_id, rid, idx + 1)
        save(d)
    with _mem:
        live.motion_cov = 0.0
        live.motion_since = 0.0
        live.motion_cooldown_until = now + MOTION_COOLDOWN
        live.events.appendleft({"at": S.now_iso(), "text": text, "source": source, "level": 1})
    notify_change()
    return True


def _finish_job(job: dict, live: "Live", now: float, source: str, text: str) -> bool:
    """Mark the lesson done when the trainee is on its last step."""
    trainee_id = job["trainee"]
    rid, idx = job["rid"], job["idx"]
    with S.LOCK:
        acc = accounts.load()
        if find_trainee(acc, trainee_id) is None:
            return False
        d = load()
        bits = trainee_bits(d, acc, trainee_id, {})
        total = bits["total"]
        if bits["rid"] != rid or total <= 0 or idx < total - 1:
            return False
        if step_index(d, trainee_id, total, rid) != idx:
            return False
        set_done(d, trainee_id, rid, True)
        save(d)
    with _mem:
        live.motion_cov = 0.0
        live.motion_since = 0.0
        live.motion_cooldown_until = now + MOTION_COOLDOWN
        live.events.appendleft({"at": S.now_iso(), "text": text, "source": source, "level": 1})
    notify_change()
    return True


def _advance_from_motion(job: dict, live: "Live", now: float) -> bool:
    idx = job["idx"]
    return _advance_job(job, live, now, "motion",
                        f"Hand movement matched Step {idx + 1}. Moved to Step {idx + 2}.")


def _vqa_sync_step(live: "Live", step_key) -> None:
    """Forget the last VQA result when the trainee moves to another step."""
    with _mem:
        if live.vqa_step_key != step_key:
            live.vqa_step_key = step_key
            live.vqa_result = None


def _vqa_camera_jpg(cam_id: str):
    """The newest picture from the trainee's camera, or None if there is none."""
    if not cam_id:
        return None
    relay = relay_for(cam_id)
    seq, at, jpg = relay.latest()
    if jpg is None or time.time() - at > 2.0:
        seq, at, jpg = relay.wait_new(seq, 2.0)
    if jpg is None or time.time() - at > 5.0:
        return None
    return jpg


def start_vqa(job: dict, live: "Live", cam_id: str, step_no: int, total: int, description: str) -> bool:
    """Start one Claude VQA check for the trainee's current step, in a background thread."""
    st = vqa.status()
    if not st.get("ready") or total <= 0 or not description:
        return False
    with _mem:
        if live.vqa_busy:
            return False
        live.vqa_busy = True
        live.vqa_step_key = job["step_key"]
    job_copy = {k: job[k] for k in ("trainee", "step_key", "rid", "idx", "total")}
    threading.Thread(target=_vqa_worker,
                     args=(job_copy, live, cam_id, description, step_no, total),
                     daemon=True, name=f"vqa-{job['trainee']}").start()
    return True


def _vqa_worker(job: dict, live: "Live", cam_id: str, description: str, step_no: int, total: int) -> None:
    try:
        jpg = _vqa_camera_jpg(cam_id)
        if jpg is None:
            raise RuntimeError("No picture from the camera yet")
        res = vqa.evaluate(jpg, description, step_no, total)
    except Exception as e:
        res = {"ok": False, "error": vqa.safe_error(e)}
    now = time.time()
    advanced = False
    with _mem:
        live.vqa_busy = False
        live.vqa_cooldown_until = now + VQA_COOLDOWN
        if res.get("ok"):
            achieved = bool(res.get("achieved"))
            conf = float(res.get("confidence") or 0.0)
            live.vqa_result = {
                "at": S.now_iso(), "step": step_no, "achieved": achieved, "confidence": conf,
                "reason": res.get("reason") or "", "model": res.get("model") or vqa.MODEL,
                "advanced": False, "error": "",
            }
        else:
            achieved, conf = False, 0.0
            live.vqa_result = {
                "at": S.now_iso(), "step": step_no, "achieved": False, "confidence": 0.0,
                "reason": "", "model": vqa.MODEL, "advanced": False,
                "error": res.get("error") or "VQA failed",
            }
    if res.get("ok") and achieved and conf >= vqa.CONFIDENCE:
        if step_no >= total:
            text = f"VQA: Step {step_no} looks done ({conf:.0%}). Lesson done."
            finished = _finish_job(job, live, time.time(), "vqa", text)
            if not finished:
                with _mem:
                    live.events.appendleft({"at": S.now_iso(), "source": "vqa", "level": 1,
                                            "text": f"VQA: Step {step_no} looks done ({conf:.0%}). Last step."})
                notify_change()
            with _mem:
                if live.vqa_result and live.vqa_result.get("step") == step_no:
                    live.vqa_result["advanced"] = finished
        else:
            text = f"VQA: Step {step_no} looks done ({conf:.0%}). Moved to Step {step_no + 1}."
            advanced = _advance_job(job, live, time.time(), "vqa", text)
            with _mem:
                if live.vqa_result and live.vqa_result.get("step") == step_no:
                    live.vqa_result["advanced"] = advanced


# ---------------------------------------------------------------- the live hand check


class Live:
    """What the camera shows of one trainee right now. Memory only."""

    def __init__(self):
        self.obs = collections.deque(maxlen=160)   # (t, {side: (cx, cy, size)})
        self.hands = []                            # the newest frame's hands, for the page
        self.frame_at = 0.0
        self.step_key = None
        self.step_at = time.time()
        self.since = {}                            # rule code -> when it started to hold
        self.spoke = {}                            # rule code -> when it last spoke
        self.status = {"code": "wait", "text": "Waiting for the camera", "level": 0}
        self.alert = None                          # {"id", "text", "level", "code", "source", "until"}
        self.alert_n = 0
        self.events = collections.deque(maxlen=EVENTS_KEPT)
        self.pace = 0.0
        self.seen = 0.0
        self.motion = collections.deque(maxlen=600)  # (t, cx, cy, size) of the trainee's hand
        self.motion_key = None
        self.motion_cov = 0.0
        self.motion_has = False
        self.motion_since = 0.0
        self.motion_checked = 0.0
        self.motion_cooldown_until = 0.0
        self.vqa_busy = False
        self.vqa_step_key = None
        self.vqa_result = None
        self.vqa_cooldown_until = 0.0

    def say(self, text: str, level: int, code: str, source: str, seconds: float) -> None:
        self.alert_n += 1
        self.alert = {"id": self.alert_n, "text": ascii_line(text, 60), "level": level, "code": code,
                      "source": source, "until": time.time() + seconds}
        self.events.appendleft({"at": S.now_iso(), "text": self.alert["text"], "source": source, "level": level})
        notify_change()

    def current_alert(self):
        a = self.alert
        if a and time.time() < a["until"]:
            return a
        return None


def live_for(trainee_id: str) -> Live:
    with _mem:
        live = _live.get(trainee_id)
        if live is None:
            live = _live[trainee_id] = Live()
        return live


def judge(live: Live, fact: dict, step_key, tracking_on: bool, camera_ok: bool) -> None:
    """Sets live.status and, when a rule has held long enough, speaks to the Wio."""
    now = time.time()
    if step_key != live.step_key:
        live.step_key, live.step_at = step_key, now
        live.since.clear()
    recent4 = [(t, b) for t, b in live.obs if now - t <= 4.0]
    recent6 = [(t, b) for t, b in live.obs if now - t <= 6.0]
    live.seen = (sum(1 for _t, b in recent4 if b) / len(recent4)) if recent4 else 0.0
    live.pace = pace([(t, b) for t, b in recent6 if b])
    two = (sum(1 for _t, b in recent4 if len(b) >= 2) / len(recent4)) if recent4 else 0.0

    holds = None
    if not camera_ok or (tracking_on and now - live.frame_at > 3.0):
        holds = "camera"
    elif not tracking_on:
        live.status = {"code": "off", "text": "Hand check is off", "level": 0}
        live.since.clear()
        return
    elif fact.get("known") and fact.get("hands", 0) >= 1 and len(recent4) >= 6:
        if live.seen < 0.15:
            holds = "hands_out"
        elif fact["hands"] == 2 and two < 0.2 and live.seen > 0.6:
            holds = "one_hand"
        elif fact["pace"] > 0.15 and live.pace > max(1.2, 4.0 * fact["pace"]):
            holds = "fast"
    elif not fact.get("known") and len(recent4) >= 6 and live.seen < 0.15:
        holds = "hands_out"

    for code in list(live.since):
        if code != holds:
            del live.since[code]
    if holds is None:
        if len(recent4) >= 6 or not fact.get("known"):
            live.status = {"code": "ok", "text": "On track", "level": 0}
        else:
            live.status = {"code": "wait", "text": "Looking for hands", "level": 0}
        a = live.alert
        if a and a["source"] == "auto" and now < a["until"]:
            a["until"] = now  # the problem went away, so the Wio goes back to the step
        return
    rule = RULES[holds]
    live.status = {"code": holds, "text": rule["text"], "level": rule["level"]}
    if holds != "camera" and now - live.step_at < STEP_GRACE:
        return
    started = live.since.setdefault(holds, now)
    if now - started < rule["hold"]:
        return
    a = live.current_alert()
    if a and a["code"] == holds:
        a["until"] = now + 3.0  # still true: keep it on the Wio
        return
    if a and a["source"] != "auto":
        return                  # a trainer's line is on the Wio; let it finish
    if now - live.spoke.get(holds, 0) < rule["again"]:
        return
    live.spoke[holds] = now
    live.say(rule["text"], rule["level"], holds, "auto", 3.0)


class Tracker:
    """Runs app/live_worker.py and feeds it the newest camera frames."""

    def __init__(self):
        self.p = None
        self.q = None
        self.lock = threading.Lock()
        self.state = "idle"     # idle | starting | on | off
        self.why = ""
        self.thread = None
        self.seen = {}          # camera id -> last frame number checked
        self.failed_at = 0.0

    def info(self) -> dict:
        if not TRACK:
            return {"state": "off", "why": "Turned off with --no-track."}
        return {"state": self.state, "why": self.why}

    def ensure(self) -> None:
        if not TRACK:
            return
        with self.lock:
            if self.thread is None or not self.thread.is_alive():
                self.thread = threading.Thread(target=self.loop, daemon=True, name="hand-check")
                self.thread.start()

    def start_worker(self) -> bool:
        if time.time() - self.failed_at < 15:
            return False
        self.state = "starting"
        try:
            self.q = queue.Queue()
            self.p = subprocess.Popen(
                [sys.executable, str(Path(__file__).with_name("live_worker.py"))],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                text=True, encoding="utf-8", bufsize=1)
        except OSError as e:
            self.state, self.why, self.failed_at = "off", f"The hand check could not start ({type(e).__name__}).", time.time()
            return False
        p, q = self.p, self.q

        def read():
            try:
                for line in p.stdout:
                    try:
                        q.put(json.loads(line))
                    except ValueError:
                        pass
            except (OSError, ValueError):
                pass
            q.put(None)
        threading.Thread(target=read, daemon=True).start()
        try:
            hello = q.get(timeout=25)
        except queue.Empty:
            hello = None
        if not isinstance(hello, dict) or not hello.get("ready"):
            self.kill()
            self.state, self.failed_at = "off", time.time()
            self.why = (hello or {}).get("why") if isinstance(hello, dict) else ""
            self.why = self.why or "The hand check did not start."
            return False
        self.state, self.why = "on", ""
        return True

    def kill(self) -> None:
        p, self.p = self.p, None
        if p is not None:
            try:
                p.kill()
            except OSError:
                pass

    def ask(self, jpg: bytes, cam: str = ""):
        p, q = self.p, self.q
        if p is None or p.poll() is not None:
            return None
        try:
            p.stdin.write(json.dumps({"cam": cam, "jpg": base64.b64encode(jpg).decode("ascii")}) + "\n")
            p.stdin.flush()
            out = q.get(timeout=4)
        except (OSError, ValueError, queue.Empty):
            return None
        return out if isinstance(out, dict) else None

    def loop(self) -> None:
        idle_since = time.time()
        while True:
            jobs = watch_list()
            if not jobs:
                if time.time() - idle_since > 20:
                    self.kill()
                    if self.state == "on":
                        self.state = "idle"
                    with self.lock:
                        self.thread = None
                    return
                time.sleep(0.3)
                continue
            idle_since = time.time()
            if self.p is None or self.p.poll() is not None:
                if not self.start_worker():
                    for job in jobs:
                        tick(job, None, False)
                    time.sleep(1.0)
                    continue
            busy = False
            for job in jobs:
                relay = relay_for(job["camera"]) if job["camera_online"] else None
                seq, at, jpg = relay.latest() if relay else (0, 0.0, None)
                fresh = jpg is not None and seq != self.seen.get(job["camera"]) and time.time() - at < 2.0
                if fresh:
                    self.seen[job["camera"]] = seq
                    out = self.ask(jpg, job["camera"])
                    if out is None:
                        self.kill()
                        self.state, self.why = "idle", "The hand check restarted."
                        break
                    tick(job, out, True)
                    busy = True
                else:
                    tick(job, None, True)
            time.sleep(0.02 if busy else 0.12)


TRACKER = Tracker()


def watch_list() -> list:
    """Every trainee who has a camera assigned: who to check, and against what."""
    with S.LOCK:
        d = load()
        acc = accounts.load()
        jobs = []
        for tid, row in d["assignments"].items():
            cam_id = row.get("camera")
            if not cam_id or find_trainee(acc, tid) is None:
                continue
            bits = trainee_bits(d, acc, tid, {})
            lesson, total, idx = bits["lesson"], bits["total"], bits["idx"]
            fact = teacher_profile(lesson)[idx] if total else {"known": False}
            jobs.append({"trainee": tid, "camera": cam_id, "fact": fact, "lesson": lesson,
                         "rid": bits["rid"], "idx": idx, "total": total,
                         "step_key": (lesson["rid"], idx)})
    with _mem:
        for job in jobs:
            job["camera_online"] = is_online(_devices.get(job["camera"]))
    return jobs


def tick(job: dict, out, tracking_on: bool) -> None:
    live = live_for(job["trainee"])
    now = time.time()
    pose = _best_pose(out.get("hands")) if out is not None else None
    with _mem:
        if out is not None:
            boxes, shown = {}, []
            for h in out.get("hands") or []:
                box = hand_box(h.get("points"))
                if box:
                    side = str(h.get("side") or len(boxes))
                    if side in boxes:
                        side = side + "2"
                    boxes[side] = box
                    shown.append({"side": h.get("side"), "score": h.get("score"), "points": h.get("points")})
            live.obs.append((now, boxes))
            live.hands = shown
            live.frame_at = now
        elif time.time() - live.frame_at > 1.5:
            live.hands = []
        judge(live, job["fact"], job["step_key"], tracking_on, job["camera_online"])
    motion_check(job, live, now, pose)
    _vqa_sync_step(live, job["step_key"])


# ---------------------------------------------------------------- views


def trainee_bits(d: dict, acc: dict, tid: str, lessons: dict) -> dict:
    """Call with S.LOCK held."""
    session = session_of(acc, tid)
    rids = accounts.session_lessons(session) if session else [""]
    rid = trainee_rid(d, session, tid)
    if rid not in lessons:
        lessons[rid] = lesson_of(rid)
    lesson = lessons[rid]
    total = len(lesson["steps"])
    idx = step_index(d, tid, total, rid)
    return {"session": session, "lesson": lesson, "total": total, "rid": rid, "rids": rids,
            "lesson_number": rids.index(rid) + 1, "idx": idx,
            "done": is_done(d, tid, rid, total)}


def lesson_brief(lesson: dict) -> dict:
    return {"rid": lesson["rid"], "title": lesson["title"], "open": lesson["open"],
            "why": lesson["why"], "rehearsal": lesson["rehearsal"], "steps": len(lesson["steps"])}


def overview() -> dict:
    with S.LOCK:
        d = load()
        acc = accounts.load()
        lessons = {}
        sessions = []
        for s in acc["sessions"]:
            view = accounts.session_view(s)
            for rid in view["recording_ids"]:
                if rid not in lessons:
                    lessons[rid] = lesson_of(rid)
            view["lessons"] = [lesson_brief(lessons[r]) for r in view["recording_ids"]]
            view["lesson"] = view["lessons"][0]  # the first lesson, as before
            for person in view["attendees"]:
                asg = d["assignments"].get(person["id"]) or {}
                bits = trainee_bits(d, acc, person["id"], lessons)
                total, idx = bits["total"], bits["idx"]
                person["camera"] = asg.get("camera")
                person["wio"] = asg.get("wio")
                person["lesson_rid"] = bits["rid"]
                person["lesson_title"] = bits["lesson"]["title"]
                person["lesson_number"] = bits["lesson_number"]
                person["lesson_count"] = len(bits["rids"])
                person["step"] = idx + 1 if total else 0
                person["total"] = total
                person["done"] = bits["done"]
            sessions.append(view)
        trainees = [accounts.account_view(a) for a in acc["accounts"] if a.get("role") == "trainee"]
        choices = accounts.lesson_choices()
    with _mem:
        devices = sorted((device_view(v) for v in _devices.values()), key=lambda x: (x["kind"], x["id"]))
        for view in sessions:
            for person in view["attendees"]:
                person["camera_online"] = is_online(_devices.get(person["camera"])) if person["camera"] else False
                person["wio_online"] = is_online(_devices.get(person["wio"])) if person["wio"] else False
                live = _live.get(person["id"])
                person["status"] = dict(live.status) if live and person["camera"] else None
                req = _requests.get(person["id"])
                person["request"] = dict(req) if req else None
    if any(p["camera"] for v in sessions for p in v["attendees"]):
        TRACKER.ensure()
    return {"devices": devices, "sessions": sessions, "trainees": trainees, "lessons": choices,
            "languages": [{"code": row[0], "name": row[1], "native": row[2]} for row in S.LANGUAGES],
            "tracking": TRACKER.info(), "simulated": bool(S.SIMULATED)}


def trainee_view(trainee_id: str) -> dict:
    with S.LOCK:
        acc = accounts.load()
        trainee = find_trainee(acc, trainee_id)
        if trainee is None:
            raise err(404, "No such trainee")
        d = load()
        lessons = {}
        bits = trainee_bits(d, acc, trainee_id, lessons)
        lesson, total, idx = bits["lesson"], bits["total"], bits["idx"]
        fact = teacher_profile(lesson)[idx] if total else {"known": False}
        row = d["assignments"].get(trainee_id) or {}
        session = bits["session"]
        plan = []
        for i, rid in enumerate(bits["rids"]):
            if rid not in lessons:
                lessons[rid] = lesson_of(rid)
            one = lesson_brief(lessons[rid])
            n = len(lessons[rid]["steps"])
            one.update({"number": i + 1, "current": rid == bits["rid"],
                        "at": step_index(d, trainee_id, n, rid) + 1 if n else 0})
            plan.append(one)
    cur = lesson["steps"][idx] if total else {"start": 0.0, "end": 0.0, "description": "", "th": ""}
    cam_id, wio_id = row.get("camera"), row.get("wio")
    with _mem:
        cam = _devices.get(cam_id) if cam_id else None
        wio = _devices.get(wio_id) if wio_id else None
        cam_view = device_view(cam) if cam else None
        wio_view = device_view(wio) if wio else None
        req = _requests.get(trainee_id)
        req = dict(req) if req else None
    if cam_id:
        TRACKER.ensure()
    return {
        "trainee": {"id": trainee["id"], "name": trainee.get("name") or ""},
        "session": {"id": session.get("id"), "title": session.get("title") or ""} if session else None,
        "lesson": {"rid": lesson["rid"], "title": lesson["title"], "open": lesson["open"],
                   "why": lesson["why"], "rehearsal": lesson["rehearsal"],
                   "number": bits["lesson_number"], "count": len(bits["rids"])},
        "lessons": plan,
        "steps": [{"number": i + 1, "description": s["description"], "th": s["th"],
                   "start": s["start"], "end": s["end"]} for i, s in enumerate(lesson["steps"])],
        "camera": cam_view,
        "camera_id": cam_id,
        "stream_url": f"/api/devices/stream?id={cam_id}" if cam_view and cam_view["online"] else None,
        "wio": wio_view,
        "wio_id": wio_id,
        "step": {"index": idx, "number": idx + 1 if total else 0, "total": total,
                 "done": bits["done"],
                 "action": lesson["title"], "description": cur["description"], "th": cur["th"],
                 "start": cur["start"], "end": cur["end"]},
        "teacher": {"known": bool(fact.get("known")), "words": teacher_words(fact) if total else ""},
        "clip_url": lesson["clip_url"],
        "poster_url": lesson["poster_url"],
        "request": req,
        "tracking": TRACKER.info(),
        "nudges": [{"code": k, "text": v[0]} for k, v in NUDGES.items()],
        "live": live_view(trainee_id),
    }


def _motion_trail(live: "Live", seconds: float = 3.0, max_pts: int = 60) -> list:
    """Recent palm-centre positions (normalised frame coords) for the page's trail drawing."""
    now = time.time()
    pts = []
    for t, boxes in live.obs:
        if now - t > seconds or not boxes:
            continue
        best = None
        for box in boxes.values():
            if box and (best is None or box[2] > best[2]):
                best = box
        if best:
            pts.append([round(best[0], 3), round(best[1], 3)])
    if len(pts) > max_pts:
        pts = pts[-max_pts:]
    return pts


def live_view(trainee_id: str) -> dict:
    with _mem:
        live = _live.get(trainee_id)
        vqa_st = vqa.status()
        if live is None:
            return {"status": {"code": "wait", "text": "Waiting for the camera", "level": 0}, "hands": [],
                    "alert": None, "events": [], "seen": 0.0, "pace": "", "age": None,
                    "motion": {"coverage": 0.0, "threshold": MOTION_COVERAGE, "auto": AUTO_ADVANCE,
                               "template": False, "trail": [], "hold": MOTION_HOLD},
                    "vqa": {"status": vqa_st, "busy": False, "result": None,
                            "threshold": vqa.CONFIDENCE}}
        a = live.current_alert()
        hands = [dict(h) for h in live.hands] if time.time() - live.frame_at < 1.5 else []
        trail = _motion_trail(live)
        return {
            "status": dict(live.status),
            "hands": hands,
            "alert": {"id": a["id"], "text": a["text"], "level": a["level"], "source": a["source"]} if a else None,
            "events": list(live.events)[:8],
            "seen": round(live.seen, 2),
            "pace": pace_word(live.pace) if live.seen > 0.3 else "",
            "age": round(time.time() - live.frame_at, 1) if live.frame_at else None,
            "motion": {"coverage": round(live.motion_cov, 2), "threshold": MOTION_COVERAGE,
                       "auto": AUTO_ADVANCE, "template": live.motion_has,
                       "trail": trail, "hold": MOTION_HOLD},
            "vqa": {"status": vqa_st, "busy": live.vqa_busy,
                    "result": dict(live.vqa_result) if live.vqa_result else None,
                    "threshold": vqa.CONFIDENCE},
        }


# ---------------------------------------------------------------- handlers


def first(query: dict, key: str):
    values = query.get(key)
    return values[0] if values else None


def act_heartbeat(handler, body: dict) -> dict:
    device_id = clean_id(body.get("id"))
    kind = body.get("kind")
    if kind not in KINDS:
        raise err(400, "Kind must be camera or wio")
    name = body.get("name")
    stream_url = body.get("stream_url")
    if name is not None and not isinstance(name, str):
        raise err(400, "Name must be text")
    if stream_url is not None and not isinstance(stream_url, str):
        raise err(400, "Stream URL must be text")
    register(device_id, kind, handler, name=name, stream_url=stream_url,
             rssi=number_or_none(body.get("rssi")), uptime=number_or_none(body.get("uptime")))
    return {"ok": True}


def _wio_out(device_id: str, fw: int, button=None, nav=None) -> dict:
    """The Wio's screen state right now; also records a button press and a left/right
    step move from the Wio itself. Never waits."""
    moved = False
    with S.LOCK:
        d = load()
        trainee_id = next((tid for tid, row in d["assignments"].items()
                           if isinstance(row, dict) and row.get("wio") == device_id), None)
        if trainee_id is None:
            return {"assigned": False}
        acc = accounts.load()
        trainee = find_trainee(acc, trainee_id)
        if trainee is None:
            return {"assigned": False}
        bits = trainee_bits(d, acc, trainee_id, {})
        lesson, total, idx, rid = bits["lesson"], bits["total"], bits["idx"], bits["rid"]
        done = bits["done"]
        if nav in (-1, 1) and total > 0:
            if done:
                if nav == -1:   # back from the Done page to the last step
                    set_done(d, trainee_id, rid, False)
                    save(d)
                    done = False
                    moved = True
            elif nav == 1 and idx >= total - 1:   # right on the last step: finished
                set_done(d, trainee_id, rid, True)
                save(d)
                done = True
                moved = True
            else:
                nidx = max(0, min(total - 1, idx + nav))
                if nidx != idx:
                    set_step(d, trainee_id, rid, nidx)
                    save(d)
                    idx = nidx
                    moved = True
        cam_id = (d["assignments"].get(trainee_id) or {}).get("camera")
        has_camera = bool(cam_id)
    live = live_for(trainee_id)
    pressed = False
    done_pressed = False
    with _mem:
        if button in ("help", "done"):
            pressed = True
            done_pressed = button == "done"
            _requests[trainee_id] = {"kind": button, "at": S.now_iso()}
            text = "Trainee asks for help" if button == "help" else "Trainee says: done, please check"
            live.events.appendleft({"at": S.now_iso(), "text": text, "source": "wio", "level": 1})
        a = live.current_alert()
    if pressed or moved:
        notify_change()   # the trainer's page and the trainee's screen see it at once
    if has_camera:
        TRACKER.ensure()
    if done_pressed and has_camera and total > 0 and lesson["open"]:
        desc = str((lesson["steps"][idx] or {}).get("description") or "").strip()
        job = {"trainee": trainee_id, "rid": rid, "idx": idx, "total": total,
               "step_key": (lesson["rid"], idx)}
        start_vqa(job, live, cam_id, idx + 1, total, desc)
    session = bits.get("session") or {}
    if total:
        step_texts = lesson["steps"][idx]
        language = session.get("language") if session.get("language") in S.LANGS else "en"
        selected = step_texts.get("translations", {}).get(language, "")
        # The Wio font is Latin-only; use English where this lesson has no text in
        # the selected language, or where the device cannot display the script.
        description = ascii_line(selected if selected and selected.isascii() else step_texts["description"])
    else:
        description = ""
    if not lesson["open"]:
        description = ascii_line(lesson["why"] or "This lesson is not open.")
    out = {
        "assigned": True,
        "trainee": ascii_line(trainee.get("name") or "", 40),
        "trainee_id": trainee_id,
        "action": ascii_line(lesson["title"], 60),
        "description": description,
        "step": idx + 1 if total else 0,
        "total": total,
        "done": done,
        "rehearsal": bool(lesson["rehearsal"]),
        "alert": a["text"] if a else "",
        "alert_id": a["id"] if a else 0,
        "alert_level": a["level"] if a else 0,
    }
    if a and fw < 2:  # the first firmware knows no alerts: put the line where the step text is
        out["description"] = ascii_line("! " + a["text"])
    return out


def _screen_sig(out: dict) -> str:
    return json.dumps(out, sort_keys=True, ensure_ascii=False)


def act_wio_poll(handler, query: dict) -> dict:
    device_id = clean_id(first(query, "id"))
    fw = number_or_none(first(query, "fw")) or 1
    name = first(query, "name")
    rssi = number_or_none(first(query, "rssi"))
    uptime = number_or_none(first(query, "uptime"))
    register(device_id, "wio", handler, name=name, rssi=rssi, uptime=uptime, fw=fw)
    button = first(query, "btn")
    nav_raw = number_or_none(first(query, "nav"))
    nav = int(nav_raw) if nav_raw in (-1, 1) else None
    wait_s = number_or_none(first(query, "wait")) or 0.0
    wait_s = max(0.0, min(20.0, wait_s)) if fw >= 3 and not button and nav is None else 0.0
    out = _wio_out(device_id, fw, button, nav)
    if wait_s <= 0:
        return out

    # Firmware 3 keeps one poll open: it comes back the moment the step, lesson, alert
    # or assignment changes (notify_change), or after wait_s when nothing did. While
    # waiting the device is still here, so its last_seen is refreshed like a heartbeat.
    sig = _screen_sig(out)
    deadline = time.monotonic() + wait_s
    touch_every = max(0.1, min(2.0, ttl() / 2.0))
    touched = time.monotonic()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return _wio_out(device_id, fw)
        with _wake:
            _wake.wait(min(0.2, remaining))
        now = time.monotonic()
        if now - touched >= touch_every:
            register(device_id, "wio", handler, name=name, rssi=rssi, uptime=uptime, fw=fw)
            touched = now
        fresh = _wio_out(device_id, fw)
        if _screen_sig(fresh) != sig:
            return fresh


def poll_wio(device_id, name=None, rssi=None, uptime=None, ip=None) -> dict:
    """Answer a USB-serial Wio poll using the same state as the Wi-Fi route."""
    class SerialHandler:
        client_address = (ip or "USB serial", 0)

    query = {"id": [device_id], "fw": ["2"]}
    for key, value in (("name", name), ("rssi", rssi), ("uptime", uptime)):
        if value is not None:
            query[key] = [str(value)]
    return act_wio_poll(SerialHandler(), query)


def act_assign(handler, body: dict) -> dict:
    trainee_id = body.get("trainee_id")
    device_id = body.get("device_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    if not isinstance(device_id, str) or not device_id:
        raise err(400, "Say which device")
    with _mem:
        dev = dict(_devices.get(device_id) or {})
    with S.LOCK:
        acc = accounts.load()
        if find_trainee(acc, trainee_id) is None:
            raise err(404, "No such trainee")
        if not dev:
            raise err(404, "No such device")
        kind = body.get("kind") or dev.get("kind")
        if kind not in KINDS:
            raise err(400, "Kind must be camera or wio")
        if kind != dev.get("kind"):
            raise err(400, f"{device_id} is not a {kind} device")
        d = load()
        for row in d["assignments"].values():  # a device belongs to one trainee at a time
            if row.get(kind) == device_id:
                row[kind] = None
        row = d["assignments"].setdefault(trainee_id, {"camera": None, "wio": None})
        row[kind] = device_id
        save(d)
    notify_change()
    return overview()


def act_unassign(handler, body: dict) -> dict:
    trainee_id = body.get("trainee_id")
    kind = body.get("kind")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    if kind not in KINDS:
        raise err(400, "Kind must be camera or wio")
    with S.LOCK:
        d = load()
        row = d["assignments"].get(trainee_id)
        if row and row.get(kind):
            row[kind] = None
            save(d)
    notify_change()
    return overview()


def act_step(handler, body: dict) -> dict:
    trainee_id = body.get("trainee_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    with S.LOCK:
        acc = accounts.load()
        if find_trainee(acc, trainee_id) is None:
            raise err(404, "No such trainee")
        d = load()
        bits = trainee_bits(d, acc, trainee_id, {})
        total = bits["total"]
        rid = bits["rid"]
        if body.get("step") is not None:
            n = number_or_none(body.get("step"))
            if n is None:
                raise err(400, "Step must be a number")
            idx = max(0, min(total - 1, n - 1)) if total else 0  # 1-based, as shown on the Wio and the page
            set_step(d, trainee_id, rid, idx)
        elif body.get("delta") is not None:
            delta = number_or_none(body.get("delta"))
            if delta is None:
                raise err(400, "Delta must be a number")
            cur = step_index(d, trainee_id, total, rid)
            if total and delta > 0 and cur >= total - 1:
                set_done(d, trainee_id, rid, True)      # Next past the last step: finished
            elif bits["done"]:
                if delta < 0:
                    set_done(d, trainee_id, rid, False)  # back from Done to the last step
                    set_step(d, trainee_id, rid, total - 1)
            else:
                idx = max(0, min(total - 1, cur + delta)) if total else 0
                set_step(d, trainee_id, rid, idx)
        else:
            raise err(400, "Say step or delta")
        save(d)
    with _mem:
        _requests.pop(trainee_id, None)  # the trainer has looked
    notify_change()
    return overview()


def act_lesson(handler, body: dict) -> dict:
    """Assign one recording to the session's trainees.
    Send "recording_id", or a one-item "recording_ids" list for older clients."""
    sid = body.get("session_id")
    if not isinstance(sid, str) or not sid:
        raise err(400, "Say which session")
    rids = body.get("recording_ids")
    if rids is None:
        rids = [body.get("recording_id")]
    if not isinstance(rids, list) or not rids or not all(isinstance(r, str) for r in rids):
        raise err(400, "Say which lesson")
    if len(rids) != 1:
        raise err(400, "A session can have only one lesson")
    seen = [accounts.pin(rids[0])]
    with S.LOCK:
        for r in seen:
            if r:
                recordings.check_id(r)
        acc = accounts.load()
        session = next((s for s in acc["sessions"] if s.get("id") == sid), None)
        if session is None:
            raise err(404, "No such session")
        if accounts.session_lessons(session) != seen:
            session["recording_ids"] = seen
            session["recording_id"] = seen[0]
            accounts.save(acc)
    notify_change()
    return overview()


def act_trainee_lesson(handler, body: dict) -> dict:
    """Move one trainee to another lesson of their session: "recording_id", or "delta" of 1 or -1."""
    trainee_id = body.get("trainee_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    with S.LOCK:
        acc = accounts.load()
        if find_trainee(acc, trainee_id) is None:
            raise err(404, "No such trainee")
        d = load()
        bits = trainee_bits(d, acc, trainee_id, {})
        rids = bits["rids"]
        if "recording_id" in body:
            rid = body.get("recording_id")
            if rid not in rids:
                raise err(400, "That lesson is not in this session")
        else:
            delta = body.get("delta")
            if delta not in (-1, 1):
                raise err(400, "Send recording_id or delta of 1 or -1")
            rid = rids[max(0, min(len(rids) - 1, rids.index(bits["rid"]) + delta))]
        progress_of(d, trainee_id)["lesson"] = rid
        save(d)
    notify_change()
    return trainee_view(trainee_id)


def act_nudge(handler, body: dict) -> dict:
    """A short line from the trainer to the trainee's Wio."""
    trainee_id = body.get("trainee_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    code = body.get("code")
    if code in NUDGES:
        text, level = NUDGES[code]
    else:
        text, level, code = ascii_line(body.get("text"), 60), 1, "custom"
        if not text:
            raise err(400, "Write a short line in English letters")
    with S.LOCK:
        if find_trainee(accounts.load(), trainee_id) is None:
            raise err(404, "No such trainee")
    live = live_for(trainee_id)
    with _mem:
        live.say(text, level, code, "trainer", NUDGE_SECONDS)
        _requests.pop(trainee_id, None)
    return {"ok": True, "live": live_view(trainee_id)}


def act_ack(handler, body: dict) -> dict:
    trainee_id = body.get("trainee_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    with _mem:
        _requests.pop(trainee_id, None)
    return {"ok": True}


def act_trainee(handler, query: dict) -> dict:
    trainee_id = (first(query, "id") or "").strip()
    if not trainee_id:
        raise err(400, "Say which trainee")
    return trainee_view(trainee_id)


def act_live(handler, query: dict) -> dict:
    trainee_id = (first(query, "id") or "").strip()
    if not trainee_id:
        raise err(400, "Say which trainee")
    return live_view(trainee_id)


GET = {
    "/api/device/wio/poll": act_wio_poll,
    "/api/devices": lambda handler, query: overview(),
    "/api/devices/trainee": act_trainee,
    "/api/devices/live": act_live,
}
RAW_GET = {
    "/api/devices/stream": send_stream,
    "/api/devices/snapshot": send_snapshot,
    "/api/devices/events": send_events,
}
POST = {
    "/api/devices/heartbeat": act_heartbeat,
    "/api/devices/assign": act_assign,
    "/api/devices/unassign": act_unassign,
    "/api/devices/step": act_step,
    "/api/devices/lesson": act_lesson,
    "/api/devices/trainee/lesson": act_trainee_lesson,
    "/api/devices/nudge": act_nudge,
    "/api/devices/ack": act_ack,
}
# What a machine that is not this laptop may call: the two device check-ins, nothing else.
LAN_OPEN = {("GET", "/api/device/wio/poll"), ("POST", "/api/devices/heartbeat")}


def route(handler, method: str, path: str):
    """Every /api/devices* and /api/device/* request."""
    try:
        query = parse_qs(urlparse(handler.path).query)
        if method == "GET":
            raw = RAW_GET.get(path)
            if raw is not None:
                return raw(handler, query)
            fn = GET.get(path)
            if fn is None:
                return handler.send_error_json(404, "Not found")
            return handler.send_json(fn(handler, query))
        fn = POST.get(path)
        if fn is None:
            return handler.send_error_json(404, "Not found")
        return handler.send_json(fn(handler, handler.read_body()))
    except S.ApiError as e:
        return handler.send_error_json(e.status, e.message)
    except (BrokenPipeError, ConnectionResetError):
        return
    except Exception as e:
        print(f"{method} {path} failed: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        try:
            return handler.send_error_json(500, "Server error")
        except OSError:
            return


def shutdown() -> None:
    _closing.set()
    notify_change()
    TRACKER.kill()
