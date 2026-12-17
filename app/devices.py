"""Wi-Fi training devices: an ESP32 camera and a Wio Terminal, on the LAN.

The devices reach this server over Wi-Fi (see firmware/camera and
firmware/wio_terminal):

  camera  POST /api/devices/heartbeat every ~2 s, and serves its own MJPEG stream
  wio     GET /api/device/wio/poll every ~700 ms; the answer carries the step
          ("Pick up the housing", Step 1 / 3) for the trainee it is assigned to.
          A Wio on USB serial (serial_wio.py, --serial) calls poll_wio directly
          with the same answer over a line protocol.

The trainer's /devices page drags a device onto a trainee of a session. Both
the device registry and the trainee's step live here; the step index is kept
on disk in data/devices.json, the registry only in memory.
"""
import math
import os
import re
import sys
import time
from urllib.parse import parse_qs, urlparse

import accounts
import recordings

S = None

KINDS = ("camera", "wio")
ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
DEFAULT_TTL = 6.0  # seconds without a poll before a device is shown offline

_devices = {}  # id -> {id, kind, name, ip, stream_url, rssi, uptime, last_seen}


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
    """data/devices.json: assignments[trainee_id] = {camera, wio}; steps[trainee_id] = index."""
    raw = S.read_json(store_path(), None)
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
            if isinstance(tid, str) and isinstance(v, int) and not isinstance(v, bool):
                out["steps"][tid] = v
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
            return int(round(float(text)))
        except ValueError:
            return None
    return None


def register(device_id: str, kind: str, handler, name=None, stream_url=None, rssi=None, uptime=None,
             ip=None) -> dict:
    if ip is None:
        ip = handler.client_address[0] if getattr(handler, "client_address", None) else ""
    with S.LOCK:
        old = _devices.get(device_id) or {}
        clean_name = name.strip()[:60] if isinstance(name, str) and name.strip() else ""
        clean_stream = stream_url.strip() if isinstance(stream_url, str) and stream_url.strip() else ""
        dev = {
            "id": device_id,
            "kind": kind,
            "name": clean_name or old.get("name") or device_id,
            "ip": ip or old.get("ip") or "",
            "stream_url": clean_stream or old.get("stream_url") or "",
            "rssi": rssi if rssi is not None else old.get("rssi"),
            "uptime": uptime if uptime is not None else old.get("uptime"),
            "last_seen": time.time(),
        }
        _devices[device_id] = dev
        return dev


def is_online(dev: dict) -> bool:
    return (time.time() - dev.get("last_seen", 0)) < ttl()


def device_view(dev: dict) -> dict:
    age = max(0.0, time.time() - dev.get("last_seen", 0))
    return {
        "id": dev["id"],
        "kind": dev.get("kind"),
        "name": dev.get("name") or dev["id"],
        "ip": dev.get("ip") or "",
        "stream_url": dev.get("stream_url") or "",
        "rssi": dev.get("rssi"),
        "uptime": dev.get("uptime"),
        "age": round(age, 1),
        "online": age < ttl(),
    }


# ---------------------------------------------------------------- lesson steps


def action_title(labels: dict) -> str:
    title = labels.get("title_en")
    if isinstance(title, str) and title.strip():
        return title.strip()
    skill = labels.get("skill")
    if isinstance(skill, str) and skill.strip():
        return recordings.nice(skill) or skill.strip()
    try:
        rec = recordings.load_rec(recordings.active_id())
    except S.ApiError:
        rec = {}
    title = rec.get("title") if isinstance(rec, dict) else None
    return title.strip() if isinstance(title, str) and title.strip() else "Lesson"


def steps_info():
    """(action title, [{start, end, description}]) for the active lesson, in time order."""
    try:
        labels = S.load_labels()
    except S.ApiError:
        return "Lesson", []
    raw = [s for s in labels.get("steps", []) if isinstance(s, dict)]
    raw.sort(key=lambda s: _seconds(s.get("start")))
    steps = []
    for s in raw:
        start = _seconds(s.get("start"))
        end = _seconds(s.get("end"))
        desc = s.get("en")
        steps.append({
            "start": start,
            "end": end if end > start else start,
            "description": desc.strip() if isinstance(desc, str) else "",
        })
    return action_title(labels), steps


def _seconds(value) -> float:
    if isinstance(value, bool) or value is None:
        return 0.0
    try:
        out = float(value)
    except (TypeError, ValueError):
        return 0.0
    return out if math.isfinite(out) and out > 0 else 0.0


def step_index(store: dict, trainee_id: str, total: int) -> int:
    if total <= 0:
        return 0
    raw = store["steps"].get(trainee_id, 0)
    try:
        idx = int(raw)
    except (TypeError, ValueError):
        idx = 0
    return max(0, min(total - 1, idx))


# ---------------------------------------------------------------- views


def find_trainee(store: dict, trainee_id):
    found = accounts.find_account(store, trainee_id) if isinstance(trainee_id, str) else None
    if found is None or found.get("role") != "trainee":
        return None
    return found


def overview() -> dict:
    with S.LOCK:
        d = load()
        acc = accounts.load()
        devices = sorted((device_view(v) for v in _devices.values()), key=lambda x: (x["kind"], x["id"]))
        action, steps = steps_info()
        total = len(steps)
        sessions = []
        for s in acc["sessions"]:
            view = accounts.session_view(s)
            for person in view["attendees"]:
                asg = d["assignments"].get(person["id"]) or {}
                cam_id = asg.get("camera")
                wio_id = asg.get("wio")
                cam = _devices.get(cam_id) if cam_id else None
                wio = _devices.get(wio_id) if wio_id else None
                idx = step_index(d, person["id"], total)
                person["camera"] = cam_id
                person["wio"] = wio_id
                person["camera_online"] = bool(cam and is_online(cam))
                person["wio_online"] = bool(wio and is_online(wio))
                person["step"] = idx + 1 if total else 0
                person["total"] = total
                person["action"] = action
            sessions.append(view)
        trainees = [accounts.account_view(a) for a in acc["accounts"] if a.get("role") == "trainee"]
        return {"devices": devices, "sessions": sessions, "trainees": trainees}


# ---------------------------------------------------------------- handlers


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


def first(query: dict, key: str):
    values = query.get(key)
    return values[0] if values else None


def poll_wio(device_id, name=None, rssi=None, uptime=None, ip=None) -> dict:
    """Register the Wio and answer with the step of the trainee it is assigned to.

    Used by the Wi-Fi poll route and the USB serial bridge (serial_wio.py).
    """
    device_id = clean_id(device_id)
    register(device_id, "wio", None, name=name, rssi=rssi, uptime=uptime, ip=ip)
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
        action, steps = steps_info()
        total = len(steps)
        idx = step_index(d, trainee_id, total)
        return {
            "assigned": True,
            "trainee": trainee.get("name") or "",
            "trainee_id": trainee_id,
            "action": action,
            "description": steps[idx]["description"] if total else "",
            "step": idx + 1 if total else 0,
            "total": total,
        }


def act_wio_poll(handler, query: dict) -> dict:
    return poll_wio(first(query, "id"), name=first(query, "name"),
                    rssi=number_or_none(first(query, "rssi")),
                    uptime=number_or_none(first(query, "uptime")))


def act_assign(handler, body: dict) -> dict:
    trainee_id = body.get("trainee_id")
    device_id = body.get("device_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    if not isinstance(device_id, str) or not device_id:
        raise err(400, "Say which device")
    with S.LOCK:
        acc = accounts.load()
        trainee = find_trainee(acc, trainee_id)
        if trainee is None:
            raise err(404, "No such trainee")
        dev = _devices.get(device_id)
        if dev is None:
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
    return overview()


def act_step(handler, body: dict) -> dict:
    trainee_id = body.get("trainee_id")
    if not isinstance(trainee_id, str) or not trainee_id:
        raise err(400, "Say which trainee")
    with S.LOCK:
        acc = accounts.load()
        if find_trainee(acc, trainee_id) is None:
            raise err(404, "No such trainee")
        _action, steps = steps_info()
        total = len(steps)
        d = load()
        if body.get("step") is not None:
            n = number_or_none(body.get("step"))
            if n is None:
                raise err(400, "Step must be a number")
            idx = n - 1  # 1-based, as shown on the Wio and the page
        elif body.get("delta") is not None:
            delta = number_or_none(body.get("delta"))
            if delta is None:
                raise err(400, "Delta must be a number")
            idx = step_index(d, trainee_id, total) + delta
        else:
            raise err(400, "Say step or delta")
        idx = max(0, min(total - 1, idx)) if total else 0
        d["steps"][trainee_id] = idx
        save(d)
    return overview()


def act_trainee(handler, query: dict) -> dict:
    trainee_id = (first(query, "id") or "").strip()
    if not trainee_id:
        raise err(400, "Say which trainee")
    with S.LOCK:
        acc = accounts.load()
        trainee = find_trainee(acc, trainee_id)
        if trainee is None:
            raise err(404, "No such trainee")
        d = load()
        session = None
        for s in acc["sessions"]:
            people = s.get("attendees") or []
            if any(isinstance(p, dict) and p.get("id") == trainee_id for p in people):
                session = {"id": s.get("id"), "title": s.get("title") or ""}
                break
        row = d["assignments"].get(trainee_id) or {}
        cam_id = row.get("camera")
        wio_id = row.get("wio")
        cam = _devices.get(cam_id) if cam_id else None
        wio = _devices.get(wio_id) if wio_id else None
        action, steps = steps_info()
        total = len(steps)
        idx = step_index(d, trainee_id, total)
        cur = steps[idx] if total else {"start": 0.0, "end": 0.0, "description": ""}
        rid = recordings.active_id()
        clip_url = recordings.media_url(recordings.media_path(rid, "clip.mp4"))
        poster_url = recordings.media_url(recordings.media_path(rid, "poster.jpg"))
        return {
            "trainee": {"id": trainee["id"], "name": trainee.get("name") or ""},
            "session": session,
            "camera": device_view(cam) if cam else None,
            "camera_id": cam_id,
            "wio": device_view(wio) if wio else None,
            "wio_id": wio_id,
            "step": {
                "index": idx,
                "number": idx + 1 if total else 0,
                "total": total,
                "action": action,
                "description": cur["description"],
                "start": cur["start"],
                "end": cur["end"],
            },
            "clip_url": clip_url,
            "poster_url": poster_url,
        }


GET = {
    "/api/device/wio/poll": act_wio_poll,
    "/api/devices": lambda handler, query: overview(),
    "/api/devices/trainee": act_trainee,
}
POST = {
    "/api/devices/heartbeat": act_heartbeat,
    "/api/devices/assign": act_assign,
    "/api/devices/unassign": act_unassign,
    "/api/devices/step": act_step,
}


def route(handler, method: str, path: str):
    """Every /api/devices* and /api/device/* request."""
    try:
        if method == "GET":
            fn = GET.get(path)
            if fn is None:
                return handler.send_error_json(404, "Not found")
            query = parse_qs(urlparse(handler.path).query)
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
        print(f"{method} {path} failed: {type(e).__name__}", file=sys.stderr, flush=True)
        try:
            return handler.send_error_json(500, "Server error")
        except OSError:
            return
