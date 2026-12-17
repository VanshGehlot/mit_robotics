"""Live coach over a WebSocket relay, for a coach service without WebRTC (for example the
hackathon's relay). Used only when MUEKRU_COACH_TRANSPORT=ws.

    browser  <-- ws://127.0.0.1 (this laptop) -->  this server  <-- relay WebSocket -->  coach service

The key stays in this server. The browser gets a one-time token for a local WebSocket that
only accepts pages from 127.0.0.1 or localhost. This server opens the relay link with the key,
sets up the session itself (instructions, voice, audio format), and then passes events both
ways. From the browser it passes only a short list of event types: microphone audio, notes with
a still picture, and "answer now". So a page can never change the coach's instructions.
Nothing is stored: no audio, no pictures, no transcript.
"""
from __future__ import annotations

import json
import secrets
import sys
import threading
import time
from urllib.parse import parse_qs, quote, urlparse

C = None  # the coach module, set by init()
_lock = threading.Lock()
_server = None
_port = None
_pending: dict = {}  # token -> {"relay": connection, "created": monotonic seconds}
TOKEN_S = 20  # the browser must connect within 20 seconds
RATE = 24000  # PCM16 mono at 24 kHz, both ways
try:  # pause between retries when the relay is busy (the organisers said it may throttle)
    RETRY_S = max(0.0, min(5.0, float(__import__("os").environ.get("MUEKRU_COACH_RETRY_S") or 1.0)))
except ValueError:
    RETRY_S = 1.0

# What a page may send to the coach service, and nothing else.
ALLOWED = {"input_audio_buffer.append", "input_audio_buffer.commit", "input_audio_buffer.clear",
           "conversation.item.create", "response.create", "response.cancel"}


def init(coach_module) -> None:
    global C
    C = coach_module


def available() -> bool:
    try:
        import websockets.sync.client  # noqa: F401
        import websockets.sync.server  # noqa: F401
        return True
    except Exception:
        return False


def relay_url() -> str:
    b = C.base_url()
    if b.startswith("https://"):
        b = "wss://" + b[len("https://"):]
    elif b.startswith("http://"):
        b = "ws://" + b[len("http://"):]
    return f"{b}/v1/realtime?model={quote(C.MODEL)}"


def shape_of(created: dict) -> str:
    """Which event format the service speaks, from its session.created: "ga" (current) or
    "beta" (older: top-level modalities and audio formats, response.audio.delta)."""
    sess = (created or {}).get("session") or {}
    if "type" in sess or "audio" in sess or "output_modalities" in sess:
        return "ga"
    if "modalities" in sess or "input_audio_format" in sess:
        return "beta"
    return "ga"


def session_updates(labels: dict, lang: str, shape: str = "ga", instr: str | None = None) -> list:
    """The session settings to try, fullest first, until the service takes one.
    Turn detection never answers by itself: MueKru adds a picture first, then asks."""
    instr = C.instructions(labels, lang) if instr is None else instr
    if shape == "beta":
        td = {"type": "server_vad", "create_response": False, "interrupt_response": False,
              "silence_duration_ms": 700}
        base = {"instructions": instr, "modalities": ["audio", "text"], "input_audio_format": "pcm16",
                "output_audio_format": "pcm16", "turn_detection": td}
        return [{"type": "session.update", "session": dict(base, voice=C.VOICE)},
                {"type": "session.update", "session": base}]
    fmt = {"type": "audio/pcm", "rate": RATE}
    full = {"input": {"format": fmt, "turn_detection": {
                "type": "semantic_vad", "eagerness": "medium", "create_response": False,
                "interrupt_response": False}},
            "output": {"format": fmt, "voice": C.VOICE}}
    plain = {"input": {"turn_detection": {"type": "server_vad", "create_response": False,
                                          "interrupt_response": False, "silence_duration_ms": 700}},
             "output": {"voice": C.VOICE}}
    return [{"type": "session.update", "session": {"type": "realtime", "instructions": instr,
                                                    "output_modalities": ["audio"], "audio": a}}
            for a in (full, plain)]


def session_update(labels: dict, lang: str, simple: bool = False) -> dict:
    """The current-format settings (kept for the tests): the full one, or the plain one."""
    return session_updates(labels, lang, "ga")[1 if simple else 0]


def _recv_json(conn, timeout: float):
    try:
        raw = conn.recv(timeout=timeout)
    except TimeoutError:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return {}


def _wait_for(conn, types: set, seconds: float):
    """The first event of one of these types, or an error event, or None."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        ev = _recv_json(conn, max(0.1, end - time.monotonic()))
        if ev is None:
            return None
        if ev.get("type") in types or ev.get("type") == "error":
            return ev
    return None


def _err_text(ev: dict) -> str:
    e = ev.get("error") if isinstance(ev, dict) else None
    if isinstance(e, dict):
        return C.redact(str(e.get("message") or e.get("code") or "error"))
    return C.redact(str(e or "error"))


def _connect():
    """Open the relay link with the key. Retries twice when the service is busy or unreachable."""
    from websockets.exceptions import InvalidStatus, WebSocketException
    from websockets.sync.client import connect
    host = C.service_host()
    last = ""
    for attempt in range(3):
        try:
            return connect(relay_url(), additional_headers={"Authorization": f"Bearer {C.api_key()}"},
                           open_timeout=10, close_timeout=2, max_size=None, ping_interval=20,
                           ping_timeout=20, user_agent_header="MueKru")
        except InvalidStatus as e:
            code = getattr(getattr(e, "response", None), "status_code", 0)
            if code in (401, 403):
                raise C.S.ApiError(502, f"The coach service at {host} refused the key ({code}).")
            last = f"it answered {code}"
        except (OSError, TimeoutError, WebSocketException) as e:
            last = C.redact(type(e).__name__)
        time.sleep(RETRY_S * (1 + attempt))
    raise C.S.ApiError(503, f"No connection to the coach service at {host} ({last}). "
                            "The live coach needs the internet. MueKru works without it.")


def _close(conn) -> None:
    try:
        conn.close()
    except Exception:
        pass


def open_session(labels: dict, lang: str) -> dict:
    """Connect to the relay, set up the session, and hand the browser a one-time local link."""
    t0 = time.monotonic()
    conn = _connect()
    t_conn = time.monotonic()
    try:
        first = _wait_for(conn, {"session.created"}, 10)
        if first is None:
            raise C.S.ApiError(504, f"The coach service at {C.service_host()} did not answer.")
        if first.get("type") == "error":
            raise C.S.ApiError(502, f"The coach service said: {_err_text(first)}")
        shape = shape_of(first)
        t_created = time.monotonic()
        done = None
        for upd in session_updates(labels, lang, shape):
            conn.send(json.dumps(upd))
            done = _wait_for(conn, {"session.updated"}, 10)
            if done is not None and done.get("type") == "session.updated":
                break
        if done is None or done.get("type") != "session.updated":
            why = _err_text(done) if done else "no answer"
            raise C.S.ApiError(502, f"The coach service did not take the session settings: {why}")
    except Exception:
        _close(conn)
        raise
    port = _ensure_server()
    token = secrets.token_urlsafe(24)
    now = time.monotonic()
    with _lock:
        for t, p in list(_pending.items()):  # links nobody picked up
            if now - p["created"] > TOKEN_S:
                _close(p["relay"])
                _pending.pop(t, None)
        _pending[token] = {"relay": conn, "created": now, "shape": shape}
    timing = {"connect_s": round(t_conn - t0, 2), "session_s": round(t_created - t_conn, 2),
              "settings_s": round(time.monotonic() - t_created, 2)}
    return {"transport": "ws", "ws_url": f"ws://127.0.0.1:{port}/coach?token={token}", "rate": RATE,
            "format": shape, "timing": timing}


def _ensure_server() -> int:
    global _server, _port
    with _lock:
        if _server is not None:
            return _port
        from websockets.sync.server import serve
        _server = serve(_handle, "127.0.0.1", 0, process_request=_check_request, max_size=2_000_000,
                        ping_interval=None, close_timeout=2)
        _port = _server.socket.getsockname()[1]
        threading.Thread(target=_server.serve_forever, name="coach-bridge", daemon=True).start()
        return _port


def _origin_ok(origin: str) -> bool:
    try:
        u = urlparse(origin or "")
    except ValueError:
        return False
    return u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost")


def _check_request(connection, request):
    if not request.path.startswith("/coach?") or not _origin_ok(request.headers.get("Origin", "")):
        return connection.respond(403, "Only MueKru on this laptop may connect.\n")
    return None


def clean(ev, shape: str = "ga"):
    """The event if a page may send it, rebuilt with only the fields it needs. Else None."""
    if not isinstance(ev, dict) or ev.get("type") not in ALLOWED:
        return None
    t = ev["type"]
    if t == "input_audio_buffer.append":
        audio = ev.get("audio")
        return {"type": t, "audio": audio} if isinstance(audio, str) and len(audio) < 1_000_000 else None
    if t == "conversation.item.create":
        item = ev.get("item") or {}
        content = item.get("content")
        if item.get("type") != "message" or item.get("role") != "user" or not isinstance(content, list):
            return None
        keep = []
        for c in content:
            if isinstance(c, dict) and c.get("type") == "input_text" and isinstance(c.get("text"), str):
                keep.append({"type": "input_text", "text": c["text"][:4000]})
            elif (isinstance(c, dict) and c.get("type") == "input_image" and isinstance(c.get("image_url"), str)
                  and c["image_url"].startswith("data:image/") and len(c["image_url"]) < 1_500_000):
                keep.append({"type": "input_image", "image_url": c["image_url"]})
        return {"type": t, "item": {"type": "message", "role": "user", "content": keep}} if keep else None
    if t == "response.create":  # never page instructions
        if shape == "beta":
            return {"type": t, "response": {"modalities": ["audio", "text"]}}
        return {"type": t, "response": {"output_modalities": ["audio"]}}
    return {"type": t}


def _handle(ws) -> None:
    token = (parse_qs(urlparse(ws.request.path).query).get("token") or [""])[0]
    with _lock:
        sess = _pending.pop(token, None)
    if sess is None or time.monotonic() - sess["created"] > TOKEN_S:
        if sess:
            _close(sess["relay"])
        ws.close(4001, "This coach link has expired. Start the coach again.")
        return
    relay = sess["relay"]
    shape = sess.get("shape", "ga")
    stop = threading.Event()
    deadline = time.monotonic() + C.MAX_S + 15  # the page stops itself at MAX_S; this is the backstop
    why = {"up": "", "down": ""}
    started = time.monotonic()

    def page_to_relay():
        try:
            for raw in ws:
                try:
                    ev = clean(json.loads(raw), shape)
                except (TypeError, ValueError):
                    ev = None
                if ev is not None:
                    relay.send(json.dumps(ev))
            why["up"] = "the page closed it"
        except Exception as e:  # noqa: BLE001
            why["up"] = f"page to service: {type(e).__name__}"
        finally:
            stop.set()

    threading.Thread(target=page_to_relay, name="coach-up", daemon=True).start()
    try:
        while not stop.is_set() and time.monotonic() < deadline:
            try:
                raw = relay.recv(timeout=0.5)
            except TimeoutError:
                continue
            if isinstance(raw, bytes):
                continue
            if '"error"' in raw[:200]:
                raw = C.redact(raw)
            ws.send(raw)
        if not stop.is_set():
            why["down"] = "time limit"
    except Exception as e:  # noqa: BLE001
        why["down"] = f"service to page: {type(e).__name__}"
    finally:
        stop.set()
        _close(relay)
        _close(ws)
        print(f"Live coach link ended after {time.monotonic() - started:.0f} s "
              f"({why['down'] or why['up'] or 'stopped'}).", file=sys.stderr, flush=True)
