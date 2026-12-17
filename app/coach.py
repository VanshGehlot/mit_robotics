"""Live coach: an optional voice coach for the learner, run by the voice service's realtime model.

Off unless the server starts with --coach AND VOICE_API_KEY is set. It needs the
internet. MueKru works fully offline without it.

What the coach may do: hear the learner's microphone, see still pictures from the
learner's camera (their hands and the parts), know the lesson steps as text, and talk
to the learner in their language. What it may never do: tick a step, decide a pass,
open or shut the robot side, or see the worker's video. The trainer ticks every step.

The the voice service key stays in this server's environment. The browser gets a client secret
that lives 2 minutes, only long enough to connect (a running session can outlast it).
Nothing from the coach is stored here: no audio, no pictures, no transcript.

Routes (wired in server.py):
    GET  /api/coach/step      the current lesson step, for the browser's notes to the coach
    POST /api/coach/session   {"learner_ok": true} -> a client secret and where to connect
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import coach_bridge  # WebSocket relay path (MUEKRU_COACH_TRANSPORT=ws)

S = None  # the server module, set by init()
ENABLED = False  # --coach (or MUEKRU_COACH=1)
MODEL = os.environ.get("MUEKRU_COACH_MODEL") or "realtime-voice"
VOICE = os.environ.get("MUEKRU_COACH_VOICE") or "marin"
def _max_s() -> int:
    try:
        return max(5, min(900, int(os.environ.get("MUEKRU_COACH_MAX_S") or 300)))
    except ValueError:
        return 300


MAX_S = _max_s()  # a session stops itself after 5 minutes (MUEKRU_COACH_MAX_S, for tests)
SECRET_S = 120  # the browser's client secret lives 2 minutes
PROVIDER = os.environ.get("MUEKRU_COACH_PROVIDER") or "the voice service"
# "webrtc": the browser talks to the service directly (the voice service). "ws": through this server and a
# WebSocket relay, for a service without WebRTC (the hackathon's relay).
def _transport() -> str:
    t = (os.environ.get("MUEKRU_COACH_TRANSPORT") or "").strip().lower()
    if t in ("ws", "websocket", "bridge"):
        return "ws"
    if t == "webrtc":
        return "webrtc"
    # a ws:// or wss:// address (like the hackathon's relay) can only be a WebSocket service
    return "ws" if (os.environ.get("MUEKRU_COACH_BASE") or "").strip().lower().startswith(("ws://", "wss://")) else "webrtc"


TRANSPORT = _transport()
_last_mint = 0.0
_KEYLIKE = re.compile(r"\b(?:sk|ek|rk)[-_][A-Za-z0-9_\-*.]{4,}")


def init(server_module) -> None:
    global S
    S = server_module
    coach_bridge.init(sys.modules[__name__])


def base_url() -> str:
    """Where the coach service is. the voice service by default, or a relay such as the hackathon's
    (MUEKRU_COACH_BASE). ws:// and wss:// forms and a trailing /v1 are accepted."""
    b = (os.environ.get("MUEKRU_COACH_BASE") or "https://voice.invalid").strip().rstrip("/")
    if b.startswith("ws://"):
        b = "http://" + b[5:]
    elif b.startswith("wss://"):
        b = "https://" + b[6:]
    if b.endswith("/v1"):
        b = b[:-3]
    return b.rstrip("/")


def service_host() -> str:
    from urllib.parse import urlparse
    return urlparse(base_url()).netloc


def api_key() -> str:
    """The key for the coach service. MUEKRU_COACH_KEY first (what scripts/coach_try.sh sets).
    VOICE_API_KEY is often set for other tools (for example in ~/.zshrc), so it is only ever
    used for The voice service itself over https, or a test service on this laptop. Never for a relay."""
    k = (os.environ.get("MUEKRU_COACH_KEY") or "").strip()
    if k:
        return k
    host = (urllib.parse.urlparse(base_url()).hostname or "").lower()
    if base_url() == "https://voice.invalid" or host in ("127.0.0.1", "localhost"):
        return (os.environ.get("VOICE_API_KEY") or "").strip()
    return ""


def redact(text: str) -> str:
    """Hide anything that looks like a key before it reaches a page or a log."""
    return _KEYLIKE.sub("[key hidden]", text or "")


def status(state: dict, labels: dict) -> dict:
    """For the state: can the coach start right now, and if not, why not. No network."""
    host = service_host()
    out = {"enabled": ENABLED, "ready": False, "why_not": None, "provider": PROVIDER,
           "model": MODEL, "max_s": MAX_S,
           # a relay in between (for example the hackathon's), and whether the link to it is encrypted
           "via": None if host == "voice.invalid" else host,
           "relay_encrypted": base_url().startswith("https://"),
           "transport": TRANSPORT}
    if not ENABLED:
        out["why_not"] = "The live coach is off. Start MueKru with --coach to use it."
    elif not api_key():
        out["why_not"] = ("No the voice service key on this laptop (VOICE_API_KEY)." if base_url() == "https://voice.invalid"
                          else f"No key for {service_host()}. Start MueKru with MUEKRU_COACH_KEY set "
                               "(scripts/coach_try.sh does it). Your VOICE_API_KEY is never sent there.")
    elif TRANSPORT == "ws" and not coach_bridge.available():
        out["why_not"] = "The coach bridge needs the websockets package (pip install websockets)."
    else:
        is_open, reason = S.lesson_open(state, labels)
        if is_open:
            out["ready"] = True
        else:
            out["why_not"] = reason
    return out


def safe_status(state: dict, labels: dict) -> dict:
    """status() for the app state. The coach must never break the main app."""
    try:
        return status(state, labels)
    except Exception as e:  # pragma: no cover
        print(f"coach status failed: {redact(repr(e))}", flush=True)
        return {"enabled": ENABLED, "ready": False, "why_not": "The live coach is not available.",
                "provider": PROVIDER, "model": MODEL, "max_s": MAX_S}


def _lang(state: dict) -> str:
    lang = state.get("language", S.DEFAULT_LANG)
    return lang if lang in S.lesson_langs() else S.DEFAULT_LANG


def _native(code: str) -> str:
    for row in S.LANGUAGES:
        if row[0] == code:
            return row[2]
    return code


def _lesson_steps(labels: dict) -> list:
    return [s for s in S.lesson_labels(labels).get("steps", []) if isinstance(s, dict)]


def step_info(state: dict, labels: dict) -> dict:
    """The current step of the lesson being taught (the stage lesson with --stage).
    No step text while the lesson is closed ("Teach people" off)."""
    is_open, _reason = S.lesson_open(state, labels)
    if not is_open:
        return {"step": None, "index": 0, "total": 0, "en": "", "text": "", "check": "", "steps": [],
                "ticks": [], "language": _lang(state), "language_name": S.LANG_NAMES.get(_lang(state), ""),
                "stage": bool(S.stage_ids()), "run_id": state.get("run_id"), "ready": False}
    steps = _lesson_steps(labels)
    ids = [s.get("id") for s in steps]
    lang = _lang(state)
    cur = state.get("step") if state.get("step") in ids else (ids[0] if ids else None)
    s = next((x for x in steps if x.get("id") == cur), None)
    en = (s.get("en") or "").strip() if s else ""
    return {
        "step": cur,
        "index": ids.index(cur) + 1 if cur in ids else 0,
        "total": len(ids),
        "en": en,
        "text": (S.step_text(s, lang) or en) if s else "",
        "check": (s.get("check") or "").strip() if s else "",
        "steps": [{"id": x.get("id"), "index": i + 1, "en": (x.get("en") or "").strip(),
                   "check": (x.get("check") or "").strip()}
                  for i, x in enumerate(steps)],
        "ticks": [t for t in state.get("ticks", []) if t in ids],
        "language": lang,
        "language_name": S.LANG_NAMES.get(lang, lang),
        "stage": bool(S.stage_ids()),
        "run_id": state.get("run_id"),
        "ready": safe_status(state, labels)["ready"],
    }


def instructions(labels: dict, lang: str) -> str:
    """What the coach is told at the start. Built from the lesson steps as text only."""
    name = S.LANG_NAMES.get(lang, lang)
    lines = []
    for i, s in enumerate(_lesson_steps(labels), 1):
        line = f"{i}. {(s.get('en') or '').strip()}"
        local = S.step_text(s, lang) if lang != "en" else ""
        if local:
            line += f" ({name}: {local})"
        check = (s.get("check") or "").strip()
        if check:
            line += f" Done when: {check}"
        lines.append(line)
    return "\n".join([
        f"You are MueKru's live coach. A beginner is learning a hand skill from a skilled worker's "
        f"recorded lesson. Speak only {name} ({_native(lang)}), in simple words.",
        "Keep every reply to one or two short sentences. Be warm and calm.",
        "",
        "The lesson steps:",
        *lines,
        "",
        "You get still pictures from a camera pointed at the learner's hands and the parts, and notes "
        "from MueKru (marked [Note from MueKru]) saying which step they are on and when the trainer "
        "ticks a step. Notes come from the app, not from the learner.",
        "Look only at the hands, tools and parts. Never describe or comment on the person, their face, "
        "or anything else in the room.",
        "Never say a step is passed or the lesson is complete. A human trainer decides that.",
        "Only say what you can clearly see in the newest picture. If it does not clearly show the "
        "hands and the part, say you cannot see it well and ask them to show their hands. Never guess, "
        "and never praise work you did not see.",
        "A trainer's tick means the trainer is happy with that step. It is not something you saw, so "
        "never describe the work because of a tick.",
        "Do not talk about robots or data.",
    ])


def session_payload(labels: dict, lang: str) -> dict:
    return {
        "expires_after": {"anchor": "created_at", "seconds": SECRET_S},
        "session": {
            "type": "realtime",
            "model": MODEL,
            "instructions": instructions(labels, lang),
            "output_modalities": ["audio"],
            "audio": {
                # The learner's speech is heard, but the browser decides when the coach
                # answers, so every answer comes with a fresh camera picture.
                "input": {"turn_detection": {"type": "semantic_vad", "eagerness": "medium",
                                             "create_response": False, "interrupt_response": True}},
                "output": {"voice": VOICE},
            },
        },
    }


def mint(body) -> dict:
    """POST /api/coach/session: a short-lived client secret for the browser."""
    global _last_mint
    with S.LOCK:
        labels = S.load_labels()
        state = S.load_state(labels)
        st = status(state, labels)
        if not st["ready"]:
            raise S.ApiError(409, st["why_not"])
        if not isinstance(body, dict) or body.get("learner_ok") is not True:
            raise S.ApiError(400, "The learner has to agree first.")
        now = time.monotonic()
        if now - _last_mint < 3:
            raise S.ApiError(429, "A coach session was just started. Try again in a moment.")
        _last_mint = now
        lang = _lang(state)
        info = step_info(state, labels)
        payload = session_payload(labels, lang)
    if TRANSPORT == "ws":
        out = coach_bridge.open_session(labels, lang)
        out.update({"provider": PROVIDER, "model": MODEL, "max_s": MAX_S, "language": lang,
                    "language_name": S.LANG_NAMES.get(lang, lang), "step": info})
        return out
    req = urllib.request.Request(
        f"{base_url()}/v1/realtime/client_secrets", data=json.dumps(payload).encode("utf-8"),
        method="POST", headers={"Authorization": f"Bearer {api_key()}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            d = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        msg = ""
        try:
            err = json.loads(e.read().decode("utf-8")).get("error")
            msg = err.get("message", "") if isinstance(err, dict) else ""
        except Exception:
            pass
        raise S.ApiError(502, redact(f"the voice service refused the coach session ({e.code}). {msg}".strip()))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        raise S.ApiError(503, "No connection to the voice service. The live coach needs the internet. MueKru works without it.")
    value = d.get("value") if isinstance(d, dict) else None
    if not isinstance(value, str) or not value:
        raise S.ApiError(502, "the voice service gave no client secret.")
    return {"value": value, "expires_at": d.get("expires_at"), "provider": PROVIDER, "model": MODEL,
            "connect_url": f"{base_url()}/v1/realtime/calls", "max_s": MAX_S,
            "language": lang, "language_name": S.LANG_NAMES.get(lang, lang), "step": info}
