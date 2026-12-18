"""Recordings: add a new work video to MueKru and choose which one the demo uses.

Everything here runs on this laptop. The one exception is "Draft with AI",
which sends pictures from the clip only when the worker's recorded answers allow
it, we have confirmed we own the recording, and a person ticks a box and presses
the button. The tests point MUEKRU_LABEL_SCRIPT at a fake script, so they never
send anything.

Where things live:
  DATA_DIR/active.json                    which recording the demo uses ("original" if missing)
  DATA_DIR/recordings/<id>/recording.json  onboarding answers, consent log, job status
  MEDIA_DIR/recordings/<id>/upload.<ext>   the uploaded file, kept so the part can be cut again
  MEDIA_DIR/recordings/<id>/preview.mp4    a browser friendly copy, when the upload is not one
  MEDIA_DIR/recordings/<id>/thanks/        thank you clips from learners, for the worker

The active recording's files sit at the demo's usual paths (data/labels.json,
media/clip.mp4 and so on), so the rest of the server never changes. Switching
moves the old set into its own folder and the new set out of its folder. While a
recording is not active, its files wait in those same folders.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

S = None  # the server module, set by init()

ORIGINAL = "original"
ID_RE = re.compile(r"^(original|r-\d{8}-\d{6}-[0-9a-f]{4})$")
VIDEO_EXTS = (".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi")
CONSENT_KEYS = ("people", "ai", "robots", "face")
ANSWERS = ("yes", "no", "unasked")
CONSENT_NAMES = {"people": "Teach people", "ai": "Outside service", "robots": "Robot labs", "face": "Name and face"}
ANSWER_NAMES = {"yes": "yes", "no": "no", "unasked": "not asked"}
JOB_NAMES = {"preview": "the preview", "clip": "the cut", "hands": "hand tracking",
             "draft": "writing the steps", "reaction": "his reaction video", "thanks": "the thank you clip"}

# The active recording's own files. Switching moves exactly these.
DATA_FILES = ("labels.json", "labels.ai.json", "hands.json", "hands_right.json", "hands3d.json",
              "robot.json", "saved_run.json", "learners.json", "learner_tests.json")
MEDIA_FILES = ("clip.mp4", "poster.jpg", "reaction.mp4", "hands_cutout.mp4", "hands_cutout.json")
MEDIA_DIRS = ("source", "voice")

CLIP_MIN_S, CLIP_MAX_S = 5.0, 120.0
GB = 1024 ** 3
MAX_UPLOAD = int(os.environ.get("MUEKRU_MAX_UPLOAD") or 4 * GB)
MAX_SMALL_UPLOAD = 600 * 1024 * 1024   # his reaction and thank you clips
FREE_MARGIN = int(os.environ.get("MUEKRU_FREE_MARGIN") or 2 * GB)
TOKENS_PER_FRAME = 1300                # one 1280 px wide frame, as label.py estimates
PRICE_IN = 4.00                        # USD per million input tokens
SCALE_1280 = r"scale=w=trunc(min(1280\,iw)/2)*2:h=-2"
SCALE_960 = r"scale=w=trunc(min(960\,iw)/2)*2:h=-2"

_probe_cache = {}   # (path, mtime) -> probe result
_hand_cache = {}    # path -> (mtime, stats)


class JobError(Exception):
    """A job stopped for a reason we can show the person as it is."""


def init(server_module) -> None:
    global S
    S = server_module


def err(status: int, message: str):
    return S.ApiError(status, message)


# ---------------------------------------------------------------- paths

def recs_data() -> Path:
    return S.DATA_DIR / "recordings"


def recs_media() -> Path:
    return S.MEDIA_DIR / "recordings"


def rdir(rid: str) -> Path:
    return recs_data() / rid


def mdir(rid: str) -> Path:
    return recs_media() / rid


def active_id() -> str:
    try:
        d = S.read_json(S.DATA_DIR / "active.json", {})
    except ValueError:
        d = {}
    rid = d.get("id") if isinstance(d, dict) else None
    if isinstance(rid, str) and ID_RE.match(rid) and (rid == ORIGINAL or (rdir(rid) / "recording.json").is_file()):
        return rid
    return ORIGINAL


def check_id(rid) -> str:
    if not isinstance(rid, str) or not ID_RE.match(rid):
        raise err(404, "No such recording")
    if rid != ORIGINAL and not (rdir(rid) / "recording.json").is_file():
        raise err(404, "No such recording")
    return rid


def data_path(rid: str, name: str, active: str | None = None) -> Path:
    active = active_id() if active is None else active
    return S.DATA_DIR / name if rid == active else rdir(rid) / name


def media_path(rid: str, name: str, active: str | None = None) -> Path:
    active = active_id() if active is None else active
    return S.MEDIA_DIR / name if rid == active else mdir(rid) / name


def file_version(path: Path):
    """A short token that changes when the file changes, for cache busting."""
    try:
        st = path.stat()
    except FileNotFoundError:
        return None
    return f"{int(st.st_mtime * 1000):x}{st.st_size:x}"


def media_url(path: Path):
    v = file_version(path)
    if v is None:
        return None
    rel = path.relative_to(S.MEDIA_DIR).as_posix()
    return f"/media/{quote(rel)}?v={v}"


def human_bytes(n: float) -> str:
    for unit in ("bytes", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit == "bytes" else f"{n:.1f} {unit}"
        n /= 1024


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", (text or "").lower()).strip("_")[:60]


def nice(skill) -> str:
    return skill.replace("_", " ").strip().capitalize() if isinstance(skill, str) else ""


# ---------------------------------------------------------------- probing

def probe(path: Path):
    """What ffprobe says about a video file, or None if it is not one we can read."""
    try:
        key = (str(path), path.stat().st_mtime)
    except FileNotFoundError:
        return None
    if key in _probe_cache:
        return _probe_cache[key]
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate:format=duration",
             "-of", "json", str(path)],
            capture_output=True, text=True, timeout=60)
        d = json.loads(out.stdout or "{}")
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None
    streams = d.get("streams") or []
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not v or not v.get("width"):
        return None
    try:
        dur = float((d.get("format") or {}).get("duration") or 0)
    except (TypeError, ValueError):
        dur = 0.0
    fps = None
    num, _, den = str(v.get("r_frame_rate") or "").partition("/")
    try:
        fps = round(float(num) / float(den or 1), 3)
    except (ValueError, ZeroDivisionError):
        pass
    result = {"duration_s": round(dur, 3), "width": v.get("width"), "height": v.get("height"),
              "codec": v.get("codec_name"), "pix_fmt": v.get("pix_fmt"), "fps": fps,
              "audio": any(s.get("codec_type") == "audio" for s in streams)}
    _probe_cache[key] = result
    return result


def hand_stats(path: Path):
    try:
        mt = path.stat().st_mtime
    except FileNotFoundError:
        return None
    hit = _hand_cache.get(str(path))
    if hit and hit[0] == mt:
        return hit[1]
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    frames = d.get("frames") or []
    stats = {"frames_total": int(d.get("frames_total") or len(frames)),
             "frames_with_hands": sum(1 for f in frames if f.get("hands")),
             "both": sum(1 for f in frames if len(f.get("hands") or []) >= 2)}
    _hand_cache[str(path)] = (mt, stats)
    return stats


def hands_summary(path: Path) -> dict:
    """What GET /api/rec/<id>/hands gives out: how well his hands were found,
    with no coordinates. per_second is the share of frames with a hand in each
    second, as a whole percent."""
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        d = {}
    frames = d.get("frames") or []
    fps = float(d.get("fps") or 30.0) or 30.0
    total = int(d.get("frames_total") or 0) or (max((int(f.get("frame", 0)) for f in frames), default=-1) + 1)
    secs = max(1, int(-(-total // fps))) if total else 0
    hits = [0] * secs
    left = right = with_hands = 0
    for f in frames:
        hs = f.get("hands") or []
        if not hs:
            continue
        with_hands += 1
        sides = {h.get("side") for h in hs if isinstance(h, dict)}
        left += "left" in sides
        right += "right" in sides
        i = int(f["frame"] / fps) if isinstance(f.get("frame"), int) else int(float(f.get("t") or 0))
        if 0 <= i < secs:
            hits[i] += 1
    per_second = []
    for i in range(secs):
        n = min(fps, total - i * fps)
        per_second.append(int(round(100 * hits[i] / n)) if n > 0 else 0)
    return {"fps": fps, "frames_total": total, "frames_with_hands": with_hands,
            "per_second": per_second, "left": left, "right": right}


def rec_voice(rid: str, query: dict) -> Path:
    """One step of one recording read aloud, for the trainer's Watch page: his recorded clip
    for that step if there is one, else this laptop's voice. Made here, nothing is sent.
    The recording in the lesson follows the lesson's own "Teach people" rule."""
    lang = (query.get("lang") or [""])[0]
    step_arg = (query.get("step") or [""])[0]
    if rid == active_id():
        S.require_content()
        return S.voice_clip(lang, step_arg)[0]
    if lang not in S.LANGS:
        raise err(404, "Unknown language")
    try:
        step_id = int(step_arg)
    except (TypeError, ValueError):
        raise err(404, "No such step")
    step = next((x for x in (read_labels(rid) or {}).get("steps") or []
                 if isinstance(x, dict) and x.get("id") == step_id), None)
    if step is None:
        raise err(404, f"No step {step_id}")
    for suffix in S.VOICE_SUFFIXES:
        f = media_path(rid, "voice") / f"{lang}_{step_id}{suffix}"
        if f.is_file():
            return f
    if not S.computer_voices().get(lang):
        raise err(404, f"No {S.LANG_NAMES[lang]} voice on this laptop yet")
    text = S.step_text(step, lang)
    if not text:
        raise err(404, f"No {S.LANG_NAMES[lang]} text for this step")
    try:
        return S.computer_clip(lang, text)
    except Exception as e:
        if e.__class__.__name__ == "ApiError":
            raise
        raise err(503, f"Could not make the {S.LANG_NAMES[lang]} voice clip")


def hands_outline_gate(rec: dict | None = None) -> dict:
    """Whether hand points may be drawn now: the robot gate, the same one /api/hands follows.
    A public sample is open: its hand tracking ships with the sample (static/samples)."""
    if rec is not None and prebaked(rec):
        return {"open": True, "why": ""}
    with S.LOCK:
        labels = S.load_labels()
        is_open, reason, _ = S.robot_open(S.load_state(labels), labels, S.load_passes(), S.load_saved_run())
    return {"open": bool(is_open), "why": "" if is_open else str(reason)}


def hands_outline(path: Path) -> dict:
    """What GET /api/rec/<id>/hands/outline gives the Hands step of Add a recording: the
    2D hand points per frame, as fractions of the picture, so the person who just ran
    hand tracking can see it drawn over his video on this laptop. 2D only: the 3D hand
    path and the robot path stay behind the robot gate."""
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        d = {}
    frames = {}
    for f in d.get("frames") or []:
        hs = [[str(h.get("side") or ""), [round(float(v), 4) for pt in h.get("points") or [] for v in pt[:2]]]
              for h in f.get("hands") or [] if isinstance(h, dict)]
        if hs and isinstance(f.get("frame"), int):
            frames[str(f["frame"])] = hs
    return {"fps": float(d.get("fps") or 30.0) or 30.0, "width": d.get("width"), "height": d.get("height"),
            "frames_total": int(d.get("frames_total") or 0), "frames": frames}


def active_consent():
    """The active recording's own record, for the server's gates:
    (complete and signed, what is still missing, his answers)."""
    rec = load_rec(active_id())
    ok, missing = consent_state(rec)
    return ok, missing, dict(rec["consent"])


# ---------------------------------------------------------------- the recording file

def blank_rec(rid: str) -> dict:
    return {
        "id": rid, "created": S.now_iso(), "title": "", "upload": None, "trim": None,
        "worker": {"display": "hands_only", "name": "", "collected_by": "", "collected_on": "", "signed": False},
        "consent": {"people": "unasked", "ai": "unasked", "robots": "unasked", "face": "unasked", "share_pct": None},
        "checks": {"owned": False, "no_private": False},
        "consent_log": [], "job": None, "reaction_face": None,
    }


# ---------------------------------------------------------------- sample videos
# The sample work videos on step 1 (app/static/samples) come with saved results in
# samples/prebaked/<name>/: hand tracking, the hand video, a poster and drafted steps.
# A recording made from one of them, kept whole, loads those at once instead of
# running ffmpeg, MediaPipe or the AI. Local only: never publish that folder.

def samples_dir() -> Path:
    return S.ROOT / "app" / "static" / "samples"


def samples_index() -> list:
    try:
        d = json.loads((samples_dir() / "samples.json").read_text())
    except (OSError, ValueError):
        return []
    return [x for x in (d.get("samples") or []) if isinstance(x, dict) and x.get("sha256") and x.get("prebaked")
            and (samples_dir() / "prebaked" / str(x["prebaked"])).is_dir()]


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def match_sample(path: Path, size: int):
    """The sample this upload is, byte for byte, or None. Only same-size files are hashed."""
    found = [x for x in samples_index() if x.get("bytes") == size]
    if not found:
        return None
    digest = file_sha256(path)
    return next((x for x in found if x["sha256"] == digest), None)


def prebaked(rec: dict):
    """The saved results folder for this recording, if it is a sample video kept whole."""
    smp = rec.get("sample")
    if not isinstance(smp, dict) or not re.fullmatch(r"[a-z0-9-]+", str(smp.get("id") or "")):
        return None
    trim, up = rec.get("trim"), rec.get("upload") or {}
    if isinstance(trim, dict):
        total = float(up.get("duration_s") or 0)
        if trim.get("stereo_left") or float(trim.get("start") or 0) > 0.05 or (
                total and abs(float(trim.get("end") or 0) - total) > 0.1):
            return None
    d = samples_dir() / "prebaked" / smp["id"]
    return d if d.is_dir() else None


def put_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f".{dst.name}.tmp")
    shutil.copyfile(src, tmp)
    os.replace(tmp, dst)


def put_dir(src: Path, dst: Path) -> None:
    tmp = dst.with_name(f".{dst.name}.tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    shutil.copytree(src, tmp)
    if dst.exists():
        shutil.rmtree(dst)
    os.replace(tmp, dst)


def read_labels(rid: str, active: str | None = None):
    try:
        d = S.read_json(data_path(rid, "labels.json", active), None)
    except ValueError:
        return None
    return d if isinstance(d, dict) else None


def original_rec() -> dict:
    """The prepared demo clip, described from its labels.json the first time."""
    rec = blank_rec(ORIGINAL)
    labels = read_labels(ORIGINAL) or {}
    c = labels.get("consent") or {}
    if c.get("confirmed") is True:
        rec["consent"]["people"] = "yes" if c.get("lesson") is True else "no"
        rec["consent"]["robots"] = "yes" if c.get("robot") is True else "no"
    rec["checks"]["owned"] = (labels.get("source") or {}).get("ownership_confirmed") is True
    rec["title"] = labels.get("title_en") or nice(labels.get("skill")) or "Demo recording"
    return rec


def save_rec(rec: dict) -> None:
    S.write_json(rdir(rec["id"]) / "recording.json", rec)


def load_rec(rid: str) -> dict:
    try:
        rec = S.read_json(rdir(rid) / "recording.json", None)
    except ValueError:
        rec = None
    if not isinstance(rec, dict):
        if rid != ORIGINAL:
            raise err(404, "No such recording")
        rec = original_rec()
        save_rec(rec)
    base = blank_rec(rid)
    for k in ("worker", "consent", "checks"):
        rec[k] = {**base[k], **(rec.get(k) if isinstance(rec.get(k), dict) else {})}
    for k in ("title", "created", "upload", "trim", "job", "reaction_face"):
        rec.setdefault(k, base[k])
    if not isinstance(rec.get("consent_log"), list):
        rec["consent_log"] = []
    rec["id"] = rid
    if rid == ORIGINAL and all(rec["consent"][k] == "unasked" for k in CONSENT_KEYS):
        # nothing entered here yet: show what labels.json already records, if it was set elsewhere
        derived = original_rec()
        for k in ("people", "robots"):
            rec["consent"][k] = derived["consent"][k]
        rec["checks"]["owned"] = rec["checks"]["owned"] or derived["checks"]["owned"]
    job = rec.get("job")
    if isinstance(job, dict) and job.get("state") == "running" and job.get("epoch") != S.EPOCH:
        job.update(state="failed", message="Stopped when the app restarted. Try again.", finished=S.now_iso())
    return rec


def lang_choice(rec: dict):
    """The lesson languages picked on this recording's Languages step, or None if nobody picked.
    Kept on the recording, so they can be picked before any steps exist. English is always in."""
    want = rec.get("languages")
    if not isinstance(want, list):
        return None
    return [c for c in S.LANGS if c in want or c == "en"]


def sync_langs(rec: dict, labels: dict) -> None:
    """Write the picked languages that every step has text in into labels.json, which the
    lesson reads. A picked language joins the lesson once every step has text in it, so the
    lesson never shows a blank step."""
    choice = lang_choice(rec)
    if choice is None:
        return
    steps = [x for x in (labels.get("steps") or []) if isinstance(x, dict)]
    labels["languages"] = [c for c in choice if c == "en" or all(S.step_text(x, c) for x in steps)]


def consent_state(rec: dict):
    c, w = rec["consent"], rec["worker"]
    missing = [f"{CONSENT_NAMES[k]} not asked" for k in CONSENT_KEYS if c.get(k) not in ("yes", "no")]
    if not (w.get("collected_by") or "").strip():
        missing.append("Who asked him")
    if w.get("signed") is not True:
        missing.append("Signed in his own language")
    return not missing, missing


def apply_consent(rid: str, rec: dict) -> None:
    """Copy his recorded answers into the recording's labels.json, where the gate reads them."""
    labels = read_labels(rid)
    if labels is None:
        return
    ok, _ = consent_state(rec)
    c, w = rec["consent"], rec["worker"]
    who = (w.get("collected_by") or "").strip()
    when = f" on {w['collected_on']}" if w.get("collected_on") else ""
    labels["consent"] = {
        "lesson": c["people"] == "yes",
        "robot": c["robots"] == "yes",
        "confirmed": ok,
        "ai": c["ai"] == "yes",
        "face": c["face"] == "yes",
        "note": (f"Recorded in MueKru by {who}{when}. He signed it in his own language." if ok
                 else "Not complete yet. Set from his signed answers in Add a recording."),
    }
    src = labels.get("source") if isinstance(labels.get("source"), dict) else {}
    src["ownership_confirmed"] = rec["checks"]["owned"] is True
    labels["source"] = src
    show_name = c["face"] == "yes" and (w.get("name") or "").strip()
    labels["worker"] = {"display": "name" if show_name else "hands_only",
                        "name": w["name"].strip() if show_name else "",
                        "share_pct": c.get("share_pct"), "share_note": "Mockup. Not decided yet."}
    if rec.get("title"):
        labels["title_en"] = rec["title"]
    S.write_json(data_path(rid, "labels.json"), labels)


def new_labels(rec: dict, duration: float) -> dict:
    title = rec.get("title") or ""
    return {
        "skill": slug(title) or "new_skill",
        "title_en": title,
        "draft_source": "manual",
        "draft_note": "Steps written in MueKru. A person must review every step. Thai stays draft until a native speaker checks it.",
        "clip": {"file": "media/clip.mp4", "duration_s": duration},
        "source": {"owner": "", "ownership_confirmed": rec["checks"]["owned"] is True},
        "consent": {"lesson": False, "robot": False, "confirmed": False, "note": "Not complete yet."},
        "steps": [],
    }


# ---------------------------------------------------------------- what the page sees

def view(rid: str) -> dict:
    with S.LOCK:
        aid = active_id()
        rec = load_rec(rid)
        labels = read_labels(rid, aid) or {}
        steps = labels.get("steps") if isinstance(labels.get("steps"), list) else []
        clip = media_path(rid, "clip.mp4", aid)
        duration = (labels.get("clip") or {}).get("duration_s") if clip.is_file() else None
        if clip.is_file() and not duration:
            info = probe(clip)
            duration = info["duration_s"] if info else None
        if not duration:
            # Manual step times can be entered against the uploaded source before FFmpeg
            # has made the lesson clip. Playback and publishing still need clip.mp4.
            duration = (rec.get("upload") or {}).get("duration_s")
        ok, missing = consent_state(rec)
        job = rec.get("job")
        busy = isinstance(job, dict) and job.get("state") == "running"
        owned = rec["checks"]["owned"] is True
        no_private = rec["checks"]["no_private"] is True

        source_url = None
        up = rec.get("upload")
        if up:
            preview = mdir(rid) / "preview.mp4"
            if up.get("playable"):
                source_url = media_url(mdir(rid) / up["file"])
            elif preview.is_file():
                source_url = media_url(preview)

        # Simulated rehearsal only (--simulated and up), only for a public sample video kept whole, and
        # only while no real answers are recorded: his consent and the two checks count as met so the
        # flow can be shown end to end. Nothing is written: no answers, no "signed", no checks. The pages
        # mark it "Simulated consent". Live mode never does this, and real answers are never overridden.
        sim = bool(getattr(S, "SIMULATED", False)) and rid != ORIGINAL and not ok and prebaked(rec) is not None
        why = []
        if rid != ORIGINAL:
            if not clip.is_file():
                why.append("Cut the clip")
            if not steps:
                why.append("Write or draft the steps")
            if not sim:
                if not ok:
                    why.append("Finish his consent answers")
                elif rec["consent"]["people"] != "yes":
                    why.append("He has not agreed to teach people with it")
                if not owned:
                    why.append("Confirm we own this recording")
                if not no_private:
                    why.append("Check there are no faces, screens, logos or documents in view")
        if busy:
            why.append(f"Wait for {JOB_NAMES.get(job.get('kind'), 'the current job')} to finish")
        if rid == aid:
            why = ["It is in the demo now"]

        pre = prebaked(rec)
        frames = int((duration or 0) * 2) + 1 if duration and not pre else 0
        cost = round((frames * TOKENS_PER_FRAME + 800) * PRICE_IN / 1e6 + 0.10, 2) if frames else 0.0
        if not clip.is_file():
            draft_why = "Cut the clip first"
        elif pre:  # a sample's saved steps load from this laptop: nothing is sent anywhere
            draft_why = "Wait for the current job to finish" if busy else ""
        elif rec["consent"]["ai"] != "yes":
            draft_why = "He has not agreed to an outside service working on his video"
        elif not owned:
            draft_why = "Confirm we own this recording first"
        elif duration and duration > CLIP_MAX_S + 0.5 and not pre:
            draft_why = "The clip is too long to draft. Keep it to 2 minutes or less"
        elif busy:
            draft_why = "Wait for the current job to finish"
        else:
            draft_why = ""

        reaction = media_path(rid, "reaction.mp4", aid)
        thanks = []
        tdir = mdir(rid) / "thanks"
        if tdir.is_dir():
            for f in tdir.glob("thanks-*.mp4"):
                m = re.fullmatch(r"thanks-(\d+)\.mp4", f.name)
                if not m:
                    continue
                info = probe(f)
                thanks.append({"n": int(m.group(1)), "url": media_url(f),
                               "duration_s": info["duration_s"] if info else None,
                               "at": datetime.fromtimestamp(f.stat().st_mtime).astimezone().isoformat(timespec="seconds")})
            thanks.sort(key=lambda t: t["n"])

        hands = hand_stats(data_path(rid, "hands.json", aid))
        chosen = lang_choice(rec) or list(S.chosen_langs(labels)) or None
        lesson_codes = list(S.lesson_langs(labels))
        lang_rows = [dict(row, group=S.LANG_GROUPS.get(row["code"], "more"))
                     for row in S.languages_summary(labels, S.voices_available())]
        return {
            "id": rid,
            "is_original": rid == ORIGINAL,
            "active": rid == aid,
            "created": rec.get("created"),
            "title": rec.get("title") or "",
            "upload": ({k: up.get(k) for k in ("name", "bytes", "duration_s", "width", "height", "codec", "fps")}
                       if up else None),
            "source_url": source_url,
            "trim": rec.get("trim"),
            "clip_url": media_url(clip),
            "poster_url": media_url(media_path(rid, "poster.jpg", aid)),
            "clip_duration_s": duration,
            "worker": rec["worker"],
            "consent": rec["consent"],
            "checks": rec["checks"],
            "consent_confirmed": ok,
            "consent_missing": missing,
            "consent_log": rec["consent_log"][-50:],
            "steps": steps,
            "draft_source": labels.get("draft_source"),
            "draft_note": labels.get("draft_note") or "",
            "sample": rec.get("sample") if isinstance(rec.get("sample"), dict) else None,
            "languages": {"chosen": chosen, "fixed": rid == ORIGINAL, "rows": lang_rows,
                          "lesson": lesson_codes,
                          "waiting": [c for c in (chosen or []) if c not in lesson_codes]},
            "hands": hands,
            "has_3d": data_path(rid, "hands3d.json", aid).is_file(),
            "outline": hands_outline_gate(rec),  # may the Hands step draw his hands: {"open", "why"}
            "job": ({k: v for k, v in job.items() if k != "epoch"} if isinstance(job, dict) else None),
            "ready": {
                "clip": clip.is_file(), "steps": bool(steps),
                "approved": sum(1 for s in steps if isinstance(s, dict) and s.get("reviewed") is True),
                "steps_total": len(steps), "hands": bool(hands and hands["frames_with_hands"] > 0), "consent": ok,
                "languages": rid == ORIGINAL or bool(chosen),
                "owned": owned, "no_private": no_private,
                "can_activate": rid != aid and not why, "why_not": why, "simulated": sim,
            },
            "draft": {"allowed": not draft_why, "why_not": draft_why, "frames": frames, "cost_usd": cost,
                      "saved": bool(pre)},
            "reaction": ({"url": media_url(reaction), "duration_s": (probe(reaction) or {}).get("duration_s")}
                         if reaction.is_file() else None),
            "thanks": thanks,
        }


def list_ids() -> list:
    ids = []
    if recs_data().is_dir():
        ids = [p.name for p in recs_data().iterdir()
               if p.name != ORIGINAL and ID_RE.match(p.name) and (p / "recording.json").is_file()]
    return [ORIGINAL] + sorted(ids, reverse=True)


def list_view() -> dict:
    with S.LOCK:
        return {
            "active": active_id(),
            "recordings": [view(r) for r in list_ids()],
            "limits": {"max_upload_bytes": MAX_UPLOAD, "clip_min_s": CLIP_MIN_S, "clip_max_s": CLIP_MAX_S},
            "free_bytes": shutil.disk_usage(S.MEDIA_DIR).free,
        }


def active_summary() -> dict:
    """For the demo screens: which recording is on, and its title."""
    aid = active_id()
    try:
        rec = S.read_json(rdir(aid) / "recording.json", None)
    except ValueError:
        rec = None
    title = rec.get("title") if isinstance(rec, dict) else ""
    return {"id": aid, "is_original": aid == ORIGINAL, "title": title or ""}


# ---------------------------------------------------------------- jobs

def start_job(rid: str, kind: str, work, prepare=None) -> None:
    with S.LOCK:
        rec = load_rec(rid)
        job = rec.get("job")
        if isinstance(job, dict) and job.get("state") == "running":
            raise err(409, f"Busy with {JOB_NAMES.get(job.get('kind'), 'another job')}. Wait for it to finish.")
        if prepare:
            prepare(rec)
        rec["job"] = {"kind": kind, "state": "running", "progress": None, "message": "",
                      "started": S.now_iso(), "finished": None, "epoch": S.EPOCH}
        save_rec(rec)
    threading.Thread(target=_run_job, args=(rid, kind, work), daemon=True).start()


def _set_job(rid: str, **fields) -> None:
    with S.LOCK:
        try:
            rec = load_rec(rid)
        except S.ApiError:
            return  # deleted meanwhile
        job = rec.get("job") if isinstance(rec.get("job"), dict) else {}
        job.update(fields)
        rec["job"] = job
        save_rec(rec)


def _run_job(rid: str, kind: str, work) -> None:
    last = [0.0]

    def progress(p=None, message=None):
        now = time.monotonic()
        if now - last[0] < 0.4:
            return
        last[0] = now
        fields = {}
        if p is not None:
            fields["progress"] = round(max(0.0, min(1.0, p)), 3)
        if message is not None:
            fields["message"] = message
        if fields:
            _set_job(rid, **fields)

    try:
        message = work(progress) or "Done"
        _set_job(rid, state="done", progress=1.0, message=message, finished=S.now_iso())
    except JobError as e:
        _set_job(rid, state="failed", message=str(e), finished=S.now_iso())
    except Exception as e:  # never kill the server for one job
        print(f"MueKru job {kind} for {rid} stopped with an error: {e!r}", file=sys.stderr, flush=True)
        _set_job(rid, state="failed", message="Something went wrong. Try again.", finished=S.now_iso())


def run_ffmpeg(args: list, duration: float, progress, label: str) -> None:
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y"] + args
    progress(0.0 if duration else None, label)
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    errs = []
    reader = threading.Thread(target=lambda: errs.extend(p.stderr), daemon=True)
    reader.start()
    for line in p.stdout:
        k, _, v = line.strip().partition("=")
        if k in ("out_time_us", "out_time_ms") and v.isdigit() and duration:
            progress(int(v) / 1e6 / duration, label)
    p.wait()
    reader.join(timeout=2)
    if p.returncode != 0:
        tail = " ".join(x.strip() for x in errs[-2:]).strip()
        raise JobError(f"{label} did not work. {tail[:200]}".strip())


def run_script(cmd: list, progress, label: str, env: dict | None = None) -> list:
    progress(None, label)
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=str(S.ROOT), env=env)
    errs = []
    reader = threading.Thread(target=lambda: errs.extend(p.stderr), daemon=True)
    reader.start()
    lines = []
    for line in p.stdout:
        line = line.strip()
        m = re.fullmatch(r"progress (\d+)/(\d+)", line)
        if m:
            done, total = int(m.group(1)), int(m.group(2))
            progress(done / total if total else None, label)
        elif line:
            lines.append(line)
            progress(None, line[:160])
    p.wait()
    reader.join(timeout=2)
    if p.returncode != 0:
        last_err = next((e.strip() for e in reversed(errs) if e.strip()), "")
        raise JobError((last_err or (lines[-1] if lines else "") or f"{label} stopped")[:240])
    return lines


def job_preview(rid: str, progress) -> str:
    rec = load_rec(rid)
    up = rec["upload"]
    src = mdir(rid) / up["file"]
    tmp = mdir(rid) / ".preview.tmp.mp4"
    run_ffmpeg(["-i", str(src), "-map", "0:v:0", "-vf", SCALE_960, "-c:v", "libx264", "-preset", "ultrafast",
                "-crf", "28", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", "-f", "mp4", str(tmp)],
               up.get("duration_s") or 0, progress, "Making a preview")
    os.replace(tmp, mdir(rid) / "preview.mp4")
    info = probe(mdir(rid) / "preview.mp4")
    if info and not up.get("duration_s"):
        with S.LOCK:
            rec = load_rec(rid)
            rec["upload"]["duration_s"] = info["duration_s"]
            save_rec(rec)
    return "Preview ready"


def job_clip(rid: str, start: float, end: float, stereo_left: bool, progress) -> str:
    rec = load_rec(rid)
    src = mdir(rid) / rec["upload"]["file"]
    tmp_clip = mdir(rid) / ".clip.tmp.mp4"
    tmp_poster = mdir(rid) / ".poster.tmp.jpg"
    pre = prebaked(rec)
    if pre:  # a sample video is already a ready clip: copy it, no new encode
        shutil.copyfile(src, tmp_clip)
        shutil.copyfile(pre / "poster.jpg", tmp_poster)
    else:
        filters = (["crop=trunc(iw/4)*2:ih:0:0"] if stereo_left else []) + [SCALE_1280]
        run_ffmpeg(["-ss", f"{start:.3f}", "-i", str(src), "-t", f"{end - start:.3f}", "-map", "0:v:0",
                    "-vf", ",".join(filters), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                    "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", "-f", "mp4", str(tmp_clip)],
                   end - start, progress, "Cutting the clip")
    info = probe(tmp_clip)
    if not info or not info["duration_s"]:
        raise JobError("The cut clip could not be read. Try a different part.")
    duration = info["duration_s"]
    if not pre:
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{duration / 2:.3f}",
                        "-i", str(tmp_clip), "-frames:v", "1", "-q:v", "3", str(tmp_poster)],
                       capture_output=True, timeout=120)
    with S.LOCK:
        aid = active_id()
        clip = media_path(rid, "clip.mp4", aid)
        clip.parent.mkdir(parents=True, exist_ok=True)
        os.replace(tmp_clip, clip)
        if tmp_poster.is_file():
            os.replace(tmp_poster, media_path(rid, "poster.jpg", aid))
        for name in ("hands.json", "hands_right.json", "hands3d.json", "robot.json"):
            p = data_path(rid, name, aid)  # hand data from an old cut no longer fits
            if p.is_file():
                p.unlink()
        rec = load_rec(rid)
        labels = read_labels(rid, aid)
        if labels is None:
            labels = new_labels(rec, duration)
        else:
            labels["clip"] = {"file": "media/clip.mp4", "duration_s": duration}
            kept = []
            for s in labels.get("steps") or []:
                if not isinstance(s, dict) or float(s.get("start", 0)) >= duration - 0.05:
                    continue
                s["end"] = round(min(float(s.get("end", duration)), duration), 2)
                if s["end"] > float(s.get("start", 0)):
                    kept.append(s)
            labels["steps"] = kept
        S.write_json(data_path(rid, "labels.json", aid), labels)
        apply_consent(rid, rec)
        if rid == aid:
            S.act_reset({})
    if pre:  # a sample video: its saved hand tracking and robot poses are in at once, no button needed
        got = []
        try:
            saved_hands(rid, pre)
            got.append("hand tracking and robot poses")
        except Exception:
            pass  # the Hands step can still load them
        try:
            # A sample's saved steps ship with the sample and load from this laptop (nothing
            # is sent), so they come in at once like its hands. Never over a person's steps.
            if not (read_labels(rid) or {}).get("steps"):
                saved_draft(rid, pre)
                got.append("steps, captions and voices")
        except Exception:
            pass  # the Transcribe step can still load them
        if got:
            return f"Clip ready, {duration:.1f} seconds. Saved {' and '.join(got)} loaded"
    return f"Clip ready, {duration:.1f} seconds"


def job_hands(rid: str, progress) -> str:
    clip = media_path(rid, "clip.mp4")
    if not clip.is_file():
        raise JobError("Cut the clip first")
    pre = prebaked(load_rec(rid))
    if pre:
        return saved_hands(rid, pre)
    tmp = data_path(rid, "hands.json").with_name(".hands.tmp.json")
    tmp.parent.mkdir(parents=True, exist_ok=True)
    script = os.environ.get("MUEKRU_HANDS_SCRIPT") or str(S.ROOT / "scripts" / "hands.py")
    run_script([sys.executable, script, "--video", str(clip), "--out", str(tmp), "--progress"], progress, "Finding hands")
    with S.LOCK:
        out = data_path(rid, "hands.json")
        os.replace(tmp, out)
    st = hand_stats(out) or {"frames_total": 0, "frames_with_hands": 0, "both": 0}
    total = max(st["frames_total"], 1)
    msg = (f"Hands found in {100 * st['frames_with_hands'] / total:.0f}% of frames, "
           f"both hands in {100 * st['both'] / total:.0f}%")
    # His hands cut out on black for the learner's table view: pixels only.
    cutout = os.environ.get("MUEKRU_CUTOUT_SCRIPT") or str(S.ROOT / "scripts" / "hands_cutout.py")
    if cutout != "off":
        try:
            run_script([sys.executable, cutout, "--video", str(clip), "--hands", str(out),
                        "--hands3d", str(data_path(rid, "hands3d.json")),
                        "--out", str(media_path(rid, "hands_cutout.mp4"))], progress, "Cutting out his hands")
            msg += ". Hand video for the learner's table made"
        except JobError as e:
            msg += f". The hand video for the table view was not made ({e})"
    return msg


def saved_hands(rid: str, pre: Path) -> str:
    """Copy a sample's saved hand tracking in: made earlier on this laptop with MediaPipe."""
    with S.LOCK:
        aid = active_id()
        for name in ("hands.json", "hands_right.json", "hands3d.json", "robot.json"):
            if (pre / name).is_file():
                put_file(pre / name, data_path(rid, name, aid))
        for name in ("hands_cutout.mp4", "hands_cutout.json"):
            if (pre / name).is_file():
                put_file(pre / name, media_path(rid, name, aid))
        if (pre / "source").is_dir():
            put_dir(pre / "source", media_path(rid, "source", aid))
        st = hand_stats(data_path(rid, "hands.json", aid)) or {"frames_total": 0, "frames_with_hands": 0, "both": 0}
        has_3d = data_path(rid, "hands3d.json", aid).is_file()
    total = max(st["frames_total"], 1)
    return (f"Saved hand tracking for this sample, loaded at once: hands in {100 * st['frames_with_hands'] / total:.0f}% "
            f"of frames, both hands in {100 * st['both'] / total:.0f}%"
            + (". 3D hands from the stereo cameras too" if has_3d else ""))


def saved_voices(pre: Path) -> int:
    """Copy the sample's saved computer voice clips into the shared clip folder, so
    Listen plays at once. Clips are named by voice and text, so a clip only plays
    for the exact words it was made from. Returns how many are in place."""
    n = 0
    for f in sorted((pre / "tts").glob("*.m4a")):
        dst = S.TTS_DIR / f.name
        try:
            if not (dst.is_file() and dst.stat().st_size > 0):
                put_file(f, dst)
            n += 1
        except OSError as e:
            print(f"Saved voice clip {f.name} not copied: {e!r}", file=sys.stderr, flush=True)
    return n


def saved_draft(rid: str, pre: Path) -> str:
    """A sample's saved draft: steps with times, in every language. Nothing is sent anywhere."""
    saved = S.read_json(pre / "labels.json", None)
    if not isinstance(saved, dict) or not isinstance(saved.get("steps"), list) or not saved["steps"]:
        raise JobError("The saved draft for this sample is missing")
    with S.LOCK:
        labels = read_labels(rid)
        if labels is None:
            raise JobError("Prepare the video first")
        labels["steps"] = saved["steps"]
        labels["draft_source"] = "saved_sample"
        labels["draft_note"] = saved.get("draft_note") or "Saved draft for this sample, made before today."
        if saved.get("skill"):
            labels["skill"] = saved["skill"]
        picked = lang_choice(load_rec(rid))
        sync_langs(load_rec(rid), labels)
        S.write_json(data_path(rid, "labels.json"), labels)
        apply_consent(rid, load_rec(rid))
        voiced = saved_voices(pre)
        for f in sorted((pre / "voice").glob("*.m4a")):  # recorded clips, e.g. Burmese: <lang>_<step id>.m4a
            put_file(f, media_path(rid, "voice") / f.name)
            voiced += 1
        if rid == active_id():
            S.act_reset({})
            S.start_voice_warm()
    n = len(saved["steps"])
    spoken = f" Spoken steps saved too ({voiced} clips)." if voiced else ""
    if picked is not None:
        k = sum(1 for code in picked if code != "en" and all(S.step_text(x, code) for x in saved["steps"]))
        langs = f"in English and the {k} language{'' if k == 1 else 's'} you picked"
    else:
        k = sum(1 for code in S.LANGS if code != "en" and all(S.step_text(x, code) for x in saved["steps"]))
        langs = f"in English and {k} more languages"
    return (f"Saved steps for this sample: {n} steps, {langs}.{spoken} "
            "Nothing was sent. A person must check every step.")


def fill_sample(rid: str) -> None:
    """A sample added before its saved steps loaded at once gets them now: steps, captions and
    voices, the same as at clip time. Only when it has a clip and no steps; nothing is sent."""
    try:
        rec = load_rec(rid)
        pre = prebaked(rec)
        if not pre or not media_path(rid, "clip.mp4").is_file() or (read_labels(rid) or {}).get("steps"):
            return
        job = rec.get("job")
        if isinstance(job, dict) and job.get("state") == "running":
            return
        saved_draft(rid, pre)
    except Exception:
        pass  # the Transcribe step can still load them


def job_draft(rid: str, progress) -> str:
    rec = load_rec(rid)
    pre = prebaked(rec)
    if pre:
        return saved_draft(rid, pre)
    script = os.environ.get("MUEKRU_LABEL_SCRIPT") or str(S.ROOT / "scripts" / "label.py")
    cmd = [sys.executable, script, "--video", str(media_path(rid, "clip.mp4")),
           "--labels", str(data_path(rid, "labels.json")), "--send", "--owned", "--consent-ai", "--replace"]
    if rec.get("title"):
        cmd += ["--hint", rec["title"]]
    env = dict(os.environ)
    picked = lang_choice(rec)
    if picked:  # draft straight into the languages picked on the step before
        env["MUEKRU_LABEL_LANGS"] = ",".join(c for c in picked if c != "en")
    try:
        run_script(cmd, progress, "Sending pictures to the outside service", env=env)
    except JobError as e:  # the page names no outside service; the server log keeps the full error
        msg = str(e)
        if "API access" in msg:
            msg = "No access to the outside service on this laptop. Sign it in first, or add the steps by hand."
        raise JobError(msg.replace("The AI model declined", "The outside service declined").replace("the AI model", "the outside service")) from None
    with S.LOCK:
        rec_now = load_rec(rid)
        apply_consent(rid, rec_now)  # his answers stay exactly as recorded
        labels = read_labels(rid)
        if isinstance(labels, dict) and lang_choice(rec_now) is not None:
            sync_langs(rec_now, labels)
            S.write_json(data_path(rid, "labels.json"), labels)
        if rid == active_id():
            S.act_reset({})
            S.start_voice_warm()
    n = len((read_labels(rid) or {}).get("steps") or [])
    return f"Drafted {n} steps. A person must check every step."


def transcode_with_audio(src: Path, out: Path, progress, label: str) -> None:
    info = probe(src) or {}
    tmp = out.with_name(f".{out.stem}.tmp.mp4")
    run_ffmpeg(["-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-vf", SCALE_1280, "-r", "30",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-f", "mp4", str(tmp)],
               info.get("duration_s") or 0, progress, label)
    with S.LOCK:
        out.parent.mkdir(parents=True, exist_ok=True)
        os.replace(tmp, out)


def job_reaction(rid: str, src: Path, progress) -> str:
    try:
        # media_path is read inside, under the lock, so a switch meanwhile is fine
        transcode_with_audio(src, mdir(rid) / ".reaction.out.mp4", progress, "Preparing his reaction")
        with S.LOCK:
            dst = media_path(rid, "reaction.mp4")
            dst.parent.mkdir(parents=True, exist_ok=True)
            os.replace(mdir(rid) / ".reaction.out.mp4", dst)
    finally:
        src.unlink(missing_ok=True)
    return "His reaction is ready. It plays on the Thanks screen when this recording is in the demo."


def job_thanks(rid: str, src: Path, n: int, progress) -> str:
    try:
        transcode_with_audio(src, mdir(rid) / "thanks" / f"thanks-{n}.mp4", progress, "Preparing the thank you clip")
    finally:
        src.unlink(missing_ok=True)
    return "Thank you clip ready. Download it and send it to your field team."


# ---------------------------------------------------------------- uploads

def receive_upload(handler, dest: Path, max_bytes: int) -> int:
    """Stream the request body to dest. Checks size and free disk space first."""
    raw = handler.headers.get("Content-Length") or ""
    if not raw.isdigit():
        handler.close_connection = True
        raise err(411, "The upload needs a length")
    length = int(raw)
    if length <= 0:
        raise err(400, "The file is empty")
    if length > max_bytes:
        handler.close_connection = True
        raise err(413, f"Too big. The limit is {human_bytes(max_bytes)}.")
    free = shutil.disk_usage(S.MEDIA_DIR).free
    if free < length + FREE_MARGIN:
        handler.close_connection = True
        raise err(507, f"Not enough free disk space: {human_bytes(free)} free. Free some space and try again.")
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    got = 0
    try:
        with open(part, "wb") as f:
            while got < length:
                chunk = handler.rfile.read(min(1 << 20, length - got))
                if not chunk:
                    break
                f.write(chunk)
                got += len(chunk)
        if got != length:
            handler.close_connection = True
            raise err(400, "The upload stopped before the end. Try again.")
        os.replace(part, dest)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    return length


def upload_ext(query: dict, handler) -> tuple:
    name = (query.get("name") or [""])[0]
    ext = Path(name).suffix.lower()
    if ext not in VIDEO_EXTS:
        handler.close_connection = True
        raise err(400, "Choose a video file: mp4, mov, m4v, mkv, webm or avi")
    return Path(name).name[:200], ext


def busy_check(rid: str, handler) -> None:
    job = load_rec(rid).get("job")
    if isinstance(job, dict) and job.get("state") == "running":
        handler.close_connection = True
        raise err(409, f"Busy with {JOB_NAMES.get(job.get('kind'), 'another job')}. Wait for it to finish.")


def upload_new(handler, query: dict) -> dict:
    name, ext = upload_ext(query, handler)
    rid = "r-" + datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]
    dest = mdir(rid) / f"upload{ext}"
    try:
        size = receive_upload(handler, dest, MAX_UPLOAD)
        info = probe(dest)
        if not info:
            raise err(400, "This file is not a video MueKru can read")
    except BaseException:
        shutil.rmtree(mdir(rid), ignore_errors=True)
        raise
    playable = (info["codec"] == "h264" and ext in (".mp4", ".m4v")
                and info.get("pix_fmt") in ("yuv420p", "yuvj420p") and info["duration_s"] > 0)
    rec = blank_rec(rid)
    rec["upload"] = {"name": name, "file": dest.name, "bytes": size, "duration_s": info["duration_s"],
                     "width": info["width"], "height": info["height"], "codec": info["codec"],
                     "fps": info["fps"], "playable": playable}
    smp = match_sample(dest, size)
    if smp:
        rec["sample"] = {"id": smp["prebaked"], "title": smp.get("title") or "", "file": smp.get("file") or ""}
    with S.LOCK:
        save_rec(rec)
    if not playable:
        start_job(rid, "preview", lambda progress: job_preview(rid, progress))
    return view(rid)


def upload_reaction(handler, rid: str, query: dict) -> dict:
    face = (query.get("face") or [""])[0]
    rec = load_rec(rid)
    if face == "yes":
        if rec["consent"]["face"] != "yes":
            handler.close_connection = True
            raise err(403, "He has not agreed to show his face. If his face is not in it, tick that box.")
    elif face != "no_face":
        handler.close_connection = True
        raise err(400, "Say whether his face is in the video")
    _, ext = upload_ext(query, handler)
    busy_check(rid, handler)
    src = mdir(rid) / f".reaction.upload{ext}"
    receive_upload(handler, src, MAX_SMALL_UPLOAD)
    if not probe(src):
        src.unlink(missing_ok=True)
        raise err(400, "This file is not a video MueKru can read")
    start_job(rid, "reaction", lambda progress: job_reaction(rid, src, progress),
              prepare=lambda r: r.update(reaction_face=face))
    return view(rid)


def upload_thanks(handler, rid: str, query: dict) -> dict:
    if (query.get("learner_ok") or [""])[0] != "1":
        handler.close_connection = True
        raise err(403, "Ask the learner first, and tick that they agree")
    _, ext = upload_ext(query, handler)
    busy_check(rid, handler)
    tdir = mdir(rid) / "thanks"
    used = [int(m.group(1)) for f in (tdir.iterdir() if tdir.is_dir() else [])
            for m in [re.match(r"\.?thanks-(\d+)", f.name)] if m]
    n = max(used or [0]) + 1
    src = tdir / f".thanks-{n}.upload{ext}"
    receive_upload(handler, src, MAX_SMALL_UPLOAD)
    if not probe(src):
        src.unlink(missing_ok=True)
        raise err(400, "This file is not a video MueKru can read")
    start_job(rid, "thanks", lambda progress: job_thanks(rid, src, n, progress))
    return view(rid)


# ---------------------------------------------------------------- actions

def number(v, what: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v or v in (float("inf"), float("-inf")):
        raise err(400, f"{what} must be a number")
    return float(v)


def put_rec(rid: str, body: dict) -> dict:
    with S.LOCK:
        rec = load_rec(rid)
        log = []
        if "title" in body:
            t = body["title"]
            if not isinstance(t, str) or len(t) > 120:
                raise err(400, "The title must be text, up to 120 letters")
            rec["title"] = t.strip()
        w_in = body.get("worker")
        if w_in is not None:
            if not isinstance(w_in, dict):
                raise err(400, "worker must be an object")
            w = rec["worker"]
            for k in ("name", "collected_by"):
                if k in w_in:
                    if not isinstance(w_in[k], str) or len(w_in[k]) > 120:
                        raise err(400, f"{k} must be text, up to 120 letters")
                    w[k] = w_in[k].strip()
            if "collected_on" in w_in:
                d = w_in["collected_on"]
                if not isinstance(d, str) or (d and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", d)):
                    raise err(400, "The date must look like 2026-12-17")
                w["collected_on"] = d
            if "signed" in w_in:
                if not isinstance(w_in["signed"], bool):
                    raise err(400, "signed must be true or false")
                if w_in["signed"] != w["signed"]:
                    log.append(f"Signed in his own language changed to {'yes' if w_in['signed'] else 'no'}")
                w["signed"] = w_in["signed"]
            if "display" in w_in and w_in["display"] not in ("hands_only", "name"):
                raise err(400, "display must be hands_only or name")
        c_in = body.get("consent")
        if c_in is not None:
            if not isinstance(c_in, dict):
                raise err(400, "consent must be an object")
            c = rec["consent"]
            for k in CONSENT_KEYS:
                if k in c_in:
                    if c_in[k] not in ANSWERS:
                        raise err(400, f"{k} must be yes, no or unasked")
                    if c_in[k] != c[k]:
                        log.append(f"{CONSENT_NAMES[k]} changed from {ANSWER_NAMES[c[k]]} to {ANSWER_NAMES[c_in[k]]}")
                    c[k] = c_in[k]
            if "share_pct" in c_in:
                v = c_in["share_pct"]
                if v is not None:
                    v = number(v, "His share")
                    if not 0 <= v <= 100:
                        raise err(400, "His share must be from 0 to 100")
                    v = round(v, 1)
                c["share_pct"] = v
        ch_in = body.get("checks")
        if ch_in is not None:
            if not isinstance(ch_in, dict):
                raise err(400, "checks must be an object")
            names = {"owned": "We own this recording", "no_private": "No faces, screens, logos or documents"}
            for k in ("owned", "no_private"):
                if k in ch_in:
                    if not isinstance(ch_in[k], bool):
                        raise err(400, f"{k} must be true or false")
                    if ch_in[k] != rec["checks"][k]:
                        log.append(f"{names[k]} changed to {'yes' if ch_in[k] else 'no'}")
                    rec["checks"][k] = ch_in[k]
        # a name is kept only when he agreed to show his name and face
        w = rec["worker"]
        if rec["consent"]["face"] != "yes":
            w["name"] = ""
        w["display"] = "name" if rec["consent"]["face"] == "yes" and w["name"] else "hands_only"
        if log:
            rec["consent_log"] = (rec["consent_log"] + [{"at": S.now_iso(), "change": x} for x in log])[-200:]
        save_rec(rec)
        if any(k in body for k in ("worker", "consent", "checks")):
            apply_consent(rid, rec)
        elif "title" in body and rec.get("title"):
            labels = read_labels(rid)  # a title change never rewrites his consent record
            if labels is not None:
                labels["title_en"] = rec["title"]
                S.write_json(data_path(rid, "labels.json"), labels)
    return view(rid)


def put_steps(rid: str, body: dict) -> dict:
    with S.LOCK:
        aid = active_id()
        rec = load_rec(rid)
        labels = read_labels(rid, aid)
        clip = media_path(rid, "clip.mp4", aid)
        duration = ((labels or {}).get("clip") or {}).get("duration_s") or 0
        if clip.is_file() and not duration:
            duration = (probe(clip) or {}).get("duration_s") or 0
        if not duration:
            duration = (rec.get("upload") or {}).get("duration_s") or 0
        if labels is None:
            if not rec.get("upload") or not duration:
                raise err(409, "Upload a readable video before adding steps")
            labels = new_labels(rec, float(duration))
        if not duration:
            raise err(409, "Could not read the video duration")
        steps_in = body.get("steps")
        if isinstance(steps_in, list) and not steps_in:
            steps = []
        else:
            steps = S.clean_steps(steps_in, labels.get("steps") or [], float(duration))
            by_id = {s.get("id"): s for s in steps_in if isinstance(s, dict)}
            for s in steps:
                ct = by_id.get(s["id"], {}).get("check_th")
                if isinstance(ct, str):
                    s["check_th"] = ct.strip()
        path = data_path(rid, "labels.json", aid)
        if path.is_file():
            S.BACKUPS.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
            shutil.copy2(path, S.BACKUPS / f"labels-{rid}-{stamp}.json")
        labels["steps"] = steps
        labels.setdefault("draft_source", "manual")
        sync_langs(load_rec(rid), labels)
        S.write_json(path, labels)
        if rid == aid:
            S.save_state(S.load_state(labels))  # drops ticks of steps that are gone
            S.start_voice_warm()
    return view(rid)


def post_clip(rid: str, body: dict) -> dict:
    if rid == ORIGINAL:
        raise err(409, "The demo recording is already cut")
    rec = load_rec(rid)
    up = rec.get("upload")
    if not up:
        raise err(409, "Upload a video first")
    start, end = number(body.get("start"), "Start"), number(body.get("end"), "End")
    total = float(up.get("duration_s") or 0)
    if not (0 <= start < end) or (total and end > total + 0.05):
        raise err(400, "Pick a start and an end inside the video, with the start first")
    if not CLIP_MIN_S <= end - start <= CLIP_MAX_S:
        raise err(400, f"The part must be {CLIP_MIN_S:.0f} seconds to {CLIP_MAX_S / 60:.0f} minutes long")
    stereo = body.get("stereo_left") is True
    trim = {"start": round(start, 3), "end": round(end, 3), "stereo_left": stereo}
    start_job(rid, "clip", lambda progress: job_clip(rid, start, end, stereo, progress),
              prepare=lambda r: r.update(trim=trim))
    return view(rid)


def post_hands(rid: str, _body: dict) -> dict:
    if not media_path(rid, "clip.mp4").is_file():
        raise err(409, "Cut the clip first")
    start_job(rid, "hands", lambda progress: job_hands(rid, progress))
    return view(rid)


def post_draft(rid: str, body: dict) -> dict:
    d = view(rid)["draft"]
    if not d["allowed"]:
        raise err(403, d["why_not"])
    if not d.get("saved") and body.get("confirm") is not True:
        raise err(403, "Tick that he agreed in writing to sending pictures to an outside service")
    start_job(rid, "draft", lambda progress: job_draft(rid, progress))
    return view(rid)


def post_languages(rid: str, body: dict) -> dict:
    """Pick the languages this lesson is taught in, before or after the steps are drafted.
    English, the source text, is always in. The AI draft then writes every picked language."""
    if rid == ORIGINAL:
        raise err(409, "The demo recording keeps its languages")
    want = body.get("languages")
    if not isinstance(want, list) or not all(isinstance(c, str) for c in want):
        raise err(400, "languages must be a list of language codes")
    bad = [c for c in want if c not in S.LANGS]
    if bad:
        raise err(400, "Unknown language: " + ", ".join(bad))
    with S.LOCK:
        rec = load_rec(rid)
        job = rec.get("job")
        if isinstance(job, dict) and job.get("state") == "running":
            raise err(409, f"Wait for {JOB_NAMES.get(job.get('kind'), 'the current job')} to finish")
        rec["languages"] = [c for c in S.LANGS if c in want or c == "en"]
        save_rec(rec)
        labels = read_labels(rid)
        if isinstance(labels, dict):
            sync_langs(rec, labels)
            S.write_json(data_path(rid, "labels.json"), labels)
    if rid == active_id():
        S.start_voice_warm()
    return view(rid)


def move_set(rid: str, to_store: bool) -> None:
    """Move one recording's files between the demo's paths and its own folder."""
    pairs = ([(S.DATA_DIR / n, rdir(rid) / n) for n in DATA_FILES]
             + [(S.MEDIA_DIR / n, mdir(rid) / n) for n in MEDIA_FILES + MEDIA_DIRS])
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    for live, stored in pairs:
        src, dst = (live, stored) if to_store else (stored, live)
        if (src.exists() or src.is_symlink()) and (dst.exists() or dst.is_symlink()):
            # should never happen; keep the old file beside it rather than delete it
            os.replace(dst, dst.with_name(f".leftover-{stamp}-{dst.name}"))
        if src.exists() or src.is_symlink():
            dst.parent.mkdir(parents=True, exist_ok=True)
            os.replace(src, dst)


def post_activate(rid: str, _body: dict) -> dict:
    with S.LOCK:
        aid = active_id()
        if rid == aid:
            return view(rid)
        target = view(rid)
        if rid != ORIGINAL and not target["ready"]["can_activate"]:
            raise err(409, "Not ready yet: " + "; ".join(target["ready"]["why_not"]))
        for r in (aid, rid):
            job = load_rec(r).get("job")
            if isinstance(job, dict) and job.get("state") == "running":
                raise err(409, f"Wait for {JOB_NAMES.get(job.get('kind'), 'the current job')} to finish")
        load_rec(aid)  # the demo recording gets its recording.json before its files move
        move_set(aid, to_store=True)
        move_set(rid, to_store=False)
        S.write_json(S.DATA_DIR / "active.json", {"id": rid, "since": S.now_iso()})
        S.act_reset({})
    S.start_voice_warm()
    return view(rid)


def post_delete(rid: str, _body: dict) -> dict:
    with S.LOCK:
        if rid == ORIGINAL:
            raise err(409, "The demo recording cannot be deleted here")
        if rid == active_id():
            raise err(409, "Switch the demo to another recording first")
        job = load_rec(rid).get("job")
        if isinstance(job, dict) and job.get("state") == "running":
            raise err(409, "Wait for the current job to finish")
        shutil.rmtree(rdir(rid), ignore_errors=True)
        shutil.rmtree(mdir(rid), ignore_errors=True)
    return {"ok": True}


def post_reaction_delete(rid: str, _body: dict) -> dict:
    with S.LOCK:
        busy = load_rec(rid).get("job")
        if isinstance(busy, dict) and busy.get("state") == "running":
            raise err(409, "Wait for the current job to finish")
        media_path(rid, "reaction.mp4").unlink(missing_ok=True)
        rec = load_rec(rid)
        rec["reaction_face"] = None
        save_rec(rec)
    return view(rid)


def post_thanks_delete(rid: str, body: dict) -> dict:
    n = body.get("n")
    if isinstance(n, bool) or not isinstance(n, int):
        raise err(400, "Say which clip, as a number")
    f = mdir(rid) / "thanks" / f"thanks-{n}.mp4"
    if not f.is_file():
        raise err(404, "No such thank you clip")
    f.unlink()
    return view(rid)


POST_ACTIONS = {
    "clip": post_clip, "hands": post_hands, "draft": post_draft, "activate": post_activate, "languages": post_languages,
    "delete": post_delete, "reaction/delete": post_reaction_delete, "thanks/delete": post_thanks_delete,
}


def route(handler, method: str, path: str, query: dict):
    """Answer one /api/rec request. Returns a dict to send as JSON, or a Path to send as a file."""
    parts = [p for p in path.split("/")[3:] if p]
    if method == "GET":
        if not parts:
            return list_view()
        rid = check_id(parts[0])
        if len(parts) == 1:
            fill_sample(rid)
            return view(rid)
        if parts[1:] == ["hands"]:
            # a summary only; hand coordinates are robot data, behind the robot gate
            p = data_path(rid, "hands.json")
            return hands_summary(p) if p.is_file() else hands_summary(Path("/nonexistent"))
        if parts[1:] == ["voice"]:
            return rec_voice(rid, query)
        if parts[1:] == ["hands", "outline"]:
            # Hand points are robot data: for every recording, the one in the lesson or one
            # still being added, they follow the robot gate exactly like /api/hands.
            g = hands_outline_gate(load_rec(rid))
            if not g["open"]:
                raise err(403, g["why"])
            return hands_outline(data_path(rid, "hands.json"))
    elif method == "POST":
        if parts == ["upload"]:
            return upload_new(handler, query)
        if len(parts) >= 2:
            rid = check_id(parts[0])
            action = "/".join(parts[1:])
            if action == "reaction":
                return upload_reaction(handler, rid, query)
            if action == "thanks":
                return upload_thanks(handler, rid, query)
            fn = POST_ACTIONS.get(action)
            if fn:
                return fn(rid, handler.read_body())
    elif method == "PUT":
        if len(parts) == 1:
            return put_rec(check_id(parts[0]), handler.read_body())
        if len(parts) == 2 and parts[1] == "steps":
            return put_steps(check_id(parts[0]), handler.read_body())
    handler.close_connection = True
    raise err(404, "Not found")
