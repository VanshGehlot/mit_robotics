"""The teacher's tap: an optional camera check of the learner's PART, with a wristband.

Off unless the server starts with --tap (or MUEKRU_TAP=1). With it off every route here
answers "off" and MueKru runs exactly as it does without this file.

What it does: at the end of a step the learner puts the part in a square on the table and
the trainer presses Space. The browser takes one cropped photo of the square and posts it
here. A local guard throws the photo away if a hand or a face is in it. Otherwise the photo
goes to the AI model with the trainer's own reference photos (right and wrong parts) and the
step's check text. The answer is right, not_yet or cant_tell. not_yet makes the wristband
tap once and beep. No answer in 4 seconds, or cant_tell: no tap, "Trainer, please check".

What it never does: tick a step, decide a pass, open or shut the robot side, score or track
the learner's hands, stream video, or send any frame of the worker's video anywhere. The
learner's photo is never written to disk on this laptop: it lives in memory for one request.
The log keeps only the time, the step, the result and who decided.

the AI model key stays in this server's environment (MUEKRU_TAP_KEY, typed by the trainer
in their own terminal: scripts/tap_try.sh). It is never sent to a page or written to a log.

Routes (wired in server.py under /api/tap/):
    GET  status    is it on, has the learner agreed, band, settings, counts
    POST agree     {"ok": true|false}   the learner's answer to the camera notice
    POST check     {"jpeg": base64}     one cropped photo of the square
    POST manual    the trainer sends the tap by hand ("Trainer's tap")
    POST band      {"action": "test"|"stop"|"strength", "value": 0-255}
    POST config    camera name, crop square, lit square, strength (setup page)
    POST sample    {"step", "kind": "right"|"wrong", "jpeg"}   the trainer's own part photos
    POST sample/undo, POST refs   manage those photos
    POST end       forget the learner's agreement and the last answer
"""
from __future__ import annotations

import base64
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import band

S = None            # the server module, set by init()
ENABLED = False     # --tap (or MUEKRU_TAP=1)
DEADLINE_S = 4.0    # no answer from the model in this time: the trainer checks
GUARD_S = 3.0
RESULTS = ("right", "not_yet", "cant_tell")
MODELS = tuple(m.strip() for m in (os.environ.get("MUEKRU_TAP_MODELS") or "tap-model-a,tap-model-b,tap-model-c").split(",") if m.strip())
DEFAULT_MODEL = MODELS[-1]
LOG_MAX = 2000
MSG_OFF = "The teacher's tap is off. Start MueKru with --tap to use it."
NOTICE = {
    "en": "A camera looks at your part. The photo goes to the AI model, then is deleted here.",
    "th": "กล้องจะถ่ายภาพชิ้นงานของคุณ ภาพจะถูกส่งไปที่ the AI model แล้วลบออกจากเครื่องนี้",
    "my": "ကင်မရာက သင့်အစိတ်အပိုင်းကို ကြည့်ပါမည်။ ဓာတ်ပုံကို the AI model ထံ ပို့ပြီးနောက် ဤနေရာတွင် ဖျက်ပါမည်။",
}
PLEASE_CHECK = "Trainer, please check"

_lock = threading.Lock()
_agreed_run = None
_last = None        # the last answer of this run, for the screen (memory only)
_count = 0
_worker = None


def init(server_module) -> None:
    global S
    S = server_module


def start() -> None:
    """Called once at startup when the tap is on: warm the worker, look for the band."""
    if not ENABLED:
        return
    band.set_strength(load_config().get("strength", 180))
    band.start()
    threading.Thread(target=lambda: worker().ask({"op": "warm"}, 30.0), daemon=True).start()


# ---------- files ----------

def _dir() -> Path:
    """Where the tap keeps its own files: the settings, the trainer's part photos, the log.
    MUEKRU_TAP_DIR lets a rehearsal on throwaway data use the real setup."""
    d = Path(os.environ.get("MUEKRU_TAP_DIR") or Path(S.DATA_DIR) / "tap")
    d.mkdir(parents=True, exist_ok=True)
    return d


def refs_dir(data: Path, step) -> Path:
    return Path(data) / "tap_refs" / f"step{int(step)}"


def photos_dir(data: Path, step, kind: str) -> Path:
    return Path(data) / "tap_photos" / f"step{int(step)}" / kind


def ref_paths(data: Path, step) -> dict:
    d = refs_dir(data, step)
    return {kind: [str(p) for p in sorted(d.glob(f"{kind}_*.jpg"))[:2]] for kind in ("right", "wrong")}


def has_refs(data: Path, step) -> bool:
    r = ref_paths(data, step)
    return len(r["right"]) == 2 and len(r["wrong"]) == 2


def build_refs(data: Path, step) -> bool:
    """The first two right and first two wrong photos of a step become its references."""
    picks = {}
    for kind in ("right", "wrong"):
        files = sorted(photos_dir(data, step, kind).glob("*.jpg"))
        if len(files) < 2:
            return False
        picks[kind] = files[:2]
    out = refs_dir(data, step)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for kind, files in picks.items():
        for i, f in enumerate(files, 1):
            shutil.copyfile(f, out / f"{kind}_{i}.jpg")
    return True


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _write_json(path: Path, obj) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def load_config() -> dict:
    cfg = {"camera_label": "", "crop": None, "square": {"x": 0.5, "y": 0.5, "size": 0.34}, "strength": 180}
    saved = _read_json(_dir() / "tap_config.json", {}) if S else {}
    if isinstance(saved, dict):
        cfg.update({k: v for k, v in saved.items() if k in cfg})
    return cfg


def model() -> str:
    m = os.environ.get("MUEKRU_TAP_MODEL") or _read_json(_dir() / "tap_model.json", {}).get("model")
    return m if m in MODELS else DEFAULT_MODEL


_run_log: list = []  # results of the runs since start, newest last


def load_log() -> list:
    rows = _read_json(_dir() / "tap_log.json", [])
    return rows if isinstance(rows, list) else []


def _log(step, result: str, by: str) -> None:
    """Only the time, the step, the result and who decided. No photo, no words."""
    rows = load_log()
    rows.append({"at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "step": step, "result": result, "by": by})
    _write_json(_dir() / "tap_log.json", rows[-LOG_MAX:])


def check_text(step: dict) -> str:
    """The sign that the step is done, for a photo with no hands in it. A step whose own
    check talks about the worker's hands can get a part-only wording in tap_checks.json."""
    own = _read_json(_dir() / "tap_checks.json", {})
    if isinstance(own, dict) and str(own.get(str(step.get("id")), "")).strip():
        return str(own[str(step.get("id"))]).strip()
    return (step.get("check") or "").strip()


# ---------- the worker process ----------

class Worker:
    """One helper process (app/tap_worker.py). Asked one thing at a time; killed and
    started again if it does not answer in time."""

    def __init__(self):
        self.p = None
        self.q = None
        self.lock = threading.Lock()
        self.n = 0
        self.info = {}

    def _start(self):
        self.q = queue.Queue()
        self.p = subprocess.Popen(
            [sys.executable, str(Path(__file__).with_name("tap_worker.py"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8", bufsize=1)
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

    def kill(self):
        p, self.p = self.p, None
        if p is not None:
            try:
                p.kill()
                p.wait(timeout=2)
            except Exception:
                pass

    def ask(self, msg: dict, timeout: float):
        """The worker's answer, or None if it did not answer in time or died."""
        with self.lock:
            try:
                if self.p is None or self.p.poll() is not None:
                    self._start()
                self.n += 1
                rid = self.n
                self.p.stdin.write(json.dumps(dict(msg, id=rid)) + "\n")
                self.p.stdin.flush()
                end = time.monotonic() + timeout
                while True:
                    left = end - time.monotonic()
                    if left <= 0:
                        raise queue.Empty
                    got = self.q.get(timeout=left)
                    if got is None:
                        self.kill()
                        return None
                    if got.get("id") == rid:
                        if msg.get("op") == "warm":
                            self.info = got
                        return got
            except queue.Empty:
                self.kill()  # too slow: start fresh next time
                return None
            except (OSError, ValueError):
                self.kill()
                return None


def worker() -> Worker:
    global _worker
    if _worker is None:
        _worker = Worker()
    return _worker


def shutdown() -> None:
    if _worker is not None:
        _worker.kill()
    band.stop_thread()


# ---------- state ----------

def _snapshot():
    """Labels and state under the app's lock. The lock is never held during a check."""
    with S.LOCK:
        labels = S.load_labels()
        state = S.load_state(labels)
        is_open, reason = S.lesson_open(state, labels)
        steps = [s for s in S.lesson_labels(labels).get("steps", []) if isinstance(s, dict)]
    return labels, state, is_open, reason, steps


def _lang(state: dict) -> str:
    lang = state.get("language", S.DEFAULT_LANG)
    return lang if lang in ("th", "my", "en") else "en"


def _agreed(state: dict) -> bool:
    return _agreed_run is not None and _agreed_run == state.get("run_id")


def status(state=None) -> dict:
    if not ENABLED:
        return {"enabled": False}
    if state is None:
        _labels, state, is_open, reason, steps = _snapshot()
    else:
        is_open, reason, steps = None, None, None
    out = {
        "enabled": True,
        "agreed": _agreed(state),
        "run_id": state.get("run_id"),
        "screen": state.get("screen"),
        "step": state.get("step"),
        "language": _lang(state),
        "band": band.status(),
        "last": _last if (_last and _last.get("run_id") == state.get("run_id")) else None,
        "deadline_s": DEADLINE_S,
        "log": [{k: r[k] for k in ("at", "step", "result", "by")} for r in list(_run_log)
                if r.get("run_id") == state.get("run_id")],
    }
    if steps is not None:
        data = _dir()
        cfg = load_config()
        info = worker().info
        out.update({
            "lesson_open": is_open, "lesson_reason": reason,
            "model": model(), "config": cfg, "notice": NOTICE, "please_check": PLEASE_CHECK,
            "ready": bool(cfg.get("crop")),
            "guard": info.get("guard"), "fake": bool(os.environ.get("MUEKRU_TAP_FAKE")),
            "steps": [{"id": s.get("id"), "en": (s.get("en") or "").strip(), "check": check_text(s),
                       "end": s.get("end"), "start": s.get("start"), "refs": has_refs(data, s.get("id")),
                       "right": len(list(photos_dir(data, s.get("id"), "right").glob("*.jpg"))),
                       "wrong": len(list(photos_dir(data, s.get("id"), "wrong").glob("*.jpg")))}
                      for s in steps],
        })
    return out


def safe_status(state: dict) -> dict:
    """A small status for the app state. The tap must never break the main app."""
    try:
        return status(state)
    except Exception as e:  # pragma: no cover
        print(f"tap status failed: {type(e).__name__}", flush=True)
        return {"enabled": ENABLED, "agreed": False}


def _photo(body) -> str:
    """The posted photo as clean base64 JPEG, or an ApiError."""
    data = body.get("jpeg") if isinstance(body, dict) else None
    if not isinstance(data, str) or not data:
        raise S.ApiError(400, "No photo.")
    if "," in data[:64]:  # a data: URL
        data = data.split(",", 1)[1]
    try:
        raw = base64.b64decode(data, validate=True)
    except ValueError:
        raise S.ApiError(400, "The photo is not readable.")
    if raw[:3] != b"\xff\xd8\xff" or len(raw) > 1_400_000:
        raise S.ApiError(400, "The photo must be a JPEG under 1.4 MB.")
    return base64.standard_b64encode(raw).decode("ascii")


def _finish(state: dict, step, result: str, by: str, **extra) -> dict:
    """Tap the band if needed, remember the answer for the screen, log one line."""
    global _last, _count
    tapped = False
    if result == "not_yet":
        tapped = band.play("not_yet")
    elif result == "right":
        tapped = band.play("right")
    _log(step, result, by)
    with _lock:
        _count += 1
        # this run's results for the status: time, step, result and who decided. Kept in memory only.
        _run_log.append({"run_id": state.get("run_id"), "at": time.strftime("%H:%M:%S"), "step": step,
                         "result": result, "by": by})
        del _run_log[:-200]
        _last = dict(extra, n=_count, run_id=state.get("run_id"), step=step, result=result, by=by,
                     label="Trainer's tap" if by == "trainer" else "",
                     checked_by="Checked by trainer" if by == "trainer" else "Checked by camera",
                     please_check=PLEASE_CHECK if result == "cant_tell" else "",
                     tapped=tapped, band=band.status())
        return dict(_last)


# ---------- actions ----------

def act_status(_body) -> dict:
    return status()


def act_agree(body) -> dict:
    global _agreed_run, _last
    _labels, state, is_open, reason, _steps = _snapshot()
    if isinstance(body, dict) and body.get("ok") is True:
        if not is_open:
            raise S.ApiError(409, reason)
        _agreed_run = state.get("run_id")
    else:
        _agreed_run, _last = None, None
    return status()


def act_end(_body) -> dict:
    global _agreed_run, _last
    _agreed_run, _last = None, None
    band.play("stop")
    return status()


def act_check(body) -> dict:
    _labels, state, is_open, reason, steps = _snapshot()
    if not is_open:
        raise S.ApiError(409, reason)
    if not _agreed(state):
        raise S.ApiError(409, "The learner has to agree to the camera first.")
    step = next((s for s in steps if s.get("id") == state.get("step")), None)
    if step is None:
        raise S.ApiError(409, "This step is not part of the lesson.")
    photo = _photo(body)
    sid = step["id"]
    w = worker()
    g = w.ask({"op": "guard", "jpeg": photo}, GUARD_S)
    if not g or not g.get("ok"):
        # no guard, no photo sent: the trainer checks by eye
        return _finish(state, sid, "cant_tell", "camera", why="guard", reason="", fix={}, seconds=0)
    if g.get("found"):
        return {"retake": True, "found": g["found"]}  # thrown away, nothing logged
    data = _dir()
    if not has_refs(data, sid):
        return _finish(state, sid, "cant_tell", "camera", why="no_refs", reason="", fix={}, seconds=0)
    t0 = time.monotonic()
    r = w.ask({"op": "check", "model": model(), "step_en": (step.get("en") or "").strip(),
               "check": check_text(step), "refs": ref_paths(data, sid), "jpeg": photo}, DEADLINE_S)
    seconds = round(time.monotonic() - t0, 2)
    del photo
    if not r:
        return _finish(state, sid, "cant_tell", "camera", why="timeout", reason="", fix={}, seconds=seconds)
    if not r.get("ok") or r.get("result") not in RESULTS:
        return _finish(state, sid, "cant_tell", "camera", why=str(r.get("why") or "error"),
                       reason="", fix={}, seconds=seconds)
    fix = r.get("fix") if isinstance(r.get("fix"), dict) else {}
    if r["result"] == "not_yet":
        lang = _lang(state)
        fallback = (step.get(f"check_{lang}") or step.get("check") or "").strip()
        fix = {k: (str(fix.get(k) or "").strip() or (fallback if k == lang else "")) for k in ("th", "my", "en")}
    return _finish(state, sid, r["result"], "camera", why="", reason=str(r.get("reason") or ""),
                   fix=fix, seconds=seconds)


def act_manual(_body) -> dict:
    """The trainer taps by hand. No photo, no model."""
    _labels, state, _is_open, _reason, _steps = _snapshot()
    return _finish(state, state.get("step"), "not_yet", "trainer", why="", reason="", fix={}, seconds=0)


def act_band(body) -> dict:
    action = body.get("action") if isinstance(body, dict) else None
    if action == "test":
        ok = band.play("test")
    elif action == "stop":
        ok = band.play("stop")
    elif action == "strength":
        value = band.set_strength(body.get("value"))
        cfg = load_config()
        cfg["strength"] = value
        _write_json(_dir() / "tap_config.json", cfg)
        ok = True
    else:
        raise S.ApiError(400, "Use test, stop or strength.")
    return {"ok": bool(ok), "band": band.status()}


def _unit(v, lo=0.0, hi=1.0) -> float:
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise S.ApiError(400, "A number between 0 and 1 is needed.")
    if not (lo <= f <= hi):
        raise S.ApiError(400, "A number between 0 and 1 is needed.")
    return round(f, 4)


def act_config(body) -> dict:
    if not isinstance(body, dict):
        raise S.ApiError(400, "Settings are needed.")
    cfg = load_config()
    if "camera_label" in body:
        cfg["camera_label"] = str(body.get("camera_label") or "")[:200]
    if isinstance(body.get("crop"), dict):
        c = body["crop"]
        crop = {k: _unit(c.get(k)) for k in ("x", "y", "w", "h")}
        if crop["w"] < 0.03 or crop["h"] < 0.03 or crop["x"] + crop["w"] > 1.001 or crop["y"] + crop["h"] > 1.001:
            raise S.ApiError(400, "The square does not fit in the picture.")
        cfg["crop"] = crop
    if isinstance(body.get("square"), dict):
        q = body["square"]
        cfg["square"] = {"x": _unit(q.get("x")), "y": _unit(q.get("y")), "size": _unit(q.get("size"), 0.05, 1.0)}
    _write_json(_dir() / "tap_config.json", cfg)
    return status()


def _sample_target(body):
    _labels, _state, _open, _reason, steps = _snapshot()
    kind = body.get("kind") if isinstance(body, dict) else None
    ids = [s.get("id") for s in steps]
    if kind not in ("right", "wrong") or body.get("step") not in ids:
        raise S.ApiError(400, "Pick a lesson step and right or wrong.")
    return body["step"], kind


def act_sample(body) -> dict:
    """One of the trainer's own photos of a part (never the learner's, never the worker's video)."""
    step, kind = _sample_target(body)
    photo = _photo(body)
    g = worker().ask({"op": "guard", "jpeg": photo}, GUARD_S)
    if not g or not g.get("ok"):
        raise S.ApiError(503, "The hand check is not ready. Try again in a moment.")
    if g.get("found"):
        return {"retake": True, "found": g["found"]}
    d = photos_dir(_dir(), step, kind)
    d.mkdir(parents=True, exist_ok=True)
    nums = [int(p.stem) for p in d.glob("*.jpg") if p.stem.isdigit()]
    (d / f"{(max(nums) + 1 if nums else 1):02d}.jpg").write_bytes(base64.standard_b64decode(photo))
    return status()


def act_sample_undo(body) -> dict:
    step, kind = _sample_target(body)
    files = sorted(photos_dir(_dir(), step, kind).glob("*.jpg"))
    if files:
        files[-1].unlink()
    return status()


def act_refs(body) -> dict:
    step = body.get("step") if isinstance(body, dict) else None
    _labels, _state, _open, _reason, steps = _snapshot()
    if step not in [s.get("id") for s in steps]:
        raise S.ApiError(400, "Pick a lesson step.")
    if not build_refs(_dir(), step):
        raise S.ApiError(409, "Take at least 2 right and 2 wrong photos of this step first.")
    return status()


GET = {"/api/tap/status": act_status}
POST = {
    "/api/tap/agree": act_agree, "/api/tap/end": act_end, "/api/tap/check": act_check,
    "/api/tap/manual": act_manual, "/api/tap/band": act_band, "/api/tap/config": act_config,
    "/api/tap/sample": act_sample, "/api/tap/sample/undo": act_sample_undo, "/api/tap/refs": act_refs,
}


def route(handler, method: str, path: str):
    """Every /api/tap/ request. Nothing raised here reaches the rest of the app."""
    try:
        if not ENABLED:
            if method == "GET" and path == "/api/tap/status":
                return handler.send_json({"enabled": False})
            return handler.send_error_json(409, MSG_OFF)
        fn = (GET if method == "GET" else POST).get(path)
        if fn is None:
            return handler.send_error_json(404, "Not found")
        return handler.send_json(fn(handler.read_body() if method == "POST" else {}))
    except S.ApiError as e:
        return handler.send_error_json(e.status, e.message)
    except (BrokenPipeError, ConnectionResetError):
        return
    except Exception as e:
        print(f"{method} {path} failed: {type(e).__name__}", file=sys.stderr, flush=True)
        try:
            return handler.send_error_json(500, "Server error")
        except OSError:
            return
