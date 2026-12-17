"""A ten-second check of the coach service (for example the hackathon's relay) with your key.

    scripts/coach_try.sh probe        (asks for the key without showing it)

It tells you, in plain lines:
  1. whether the service takes the key, and which event format it speaks
  2. whether it takes MueKru's session settings (voice, audio format, no auto replies)
  3. a short spoken reply in Thai: the words, how long until the first sound, seconds of audio
  4. whether it can see a picture: a drawn red circle on white (nothing from the worker's video)
  5. whether it takes microphone audio in MueKru's format (half a second of silence)
and the tokens it used. It never prints the key and writes nothing to disk.
"""
from __future__ import annotations

import base64
import json
import sys
import time
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import coach  # noqa: E402
import coach_bridge  # noqa: E402

PRICE = {"audio_in": 32, "audio_out": 64, "text_in": 4, "text_out": 24, "image_in": 5, "cached_in": 0.4}
TEST_INSTR = ("This is a short technical test of a teaching app. Answer in one short sentence. "
              "Speak the language the request asks for.")


class ProbeError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def say(text: str) -> None:
    print(coach.redact(text), flush=True)


def red_circle_jpeg() -> str:
    import cv2
    import numpy as np
    img = np.full((256, 256, 3), 255, np.uint8)
    cv2.circle(img, (128, 128), 80, (0, 0, 255), -1)  # BGR: red
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 80])
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode()


def ask(conn, content: list, shape: str, timeout: float = 40.0) -> dict:
    """Send one user message and ask for a spoken answer. Collects what comes back."""
    conn.send(json.dumps({"type": "conversation.item.create",
                          "item": {"type": "message", "role": "user", "content": content}}))
    conn.send(json.dumps(coach_bridge.clean({"type": "response.create"}, shape)))
    t0 = time.monotonic()
    out = {"types": [], "audio_bytes": 0, "first_sound_s": None, "text": "", "errors": [], "usage": None, "done": False}
    while time.monotonic() - t0 < timeout:
        ev = coach_bridge._recv_json(conn, max(0.1, timeout - (time.monotonic() - t0)))
        if ev is None:
            break
        t = ev.get("type", "?")
        if t not in out["types"]:
            out["types"].append(t)
        if t in ("response.output_audio.delta", "response.audio.delta"):
            if out["first_sound_s"] is None:
                out["first_sound_s"] = time.monotonic() - t0
            out["audio_bytes"] += len(base64.b64decode(ev.get("delta") or ""))
        elif t in ("response.output_audio_transcript.done", "response.audio_transcript.done"):
            out["text"] = ev.get("transcript") or out["text"]
        elif t in ("response.output_text.done", "response.text.done") and not out["text"]:
            out["text"] = ev.get("text") or ""
        elif t == "error":
            out["errors"].append(coach_bridge._err_text(ev))
        elif t == "response.done":
            r = ev.get("response") or {}
            out["usage"] = r.get("usage")
            out["status"] = r.get("status")
            out["done"] = True
            break
    return out


def add_usage(total: dict, u: dict | None) -> None:
    if not u:
        return
    i, o = u.get("input_token_details") or {}, u.get("output_token_details") or {}
    for k, v in (("input_text", i.get("text_tokens")), ("input_audio", i.get("audio_tokens")),
                 ("input_image", i.get("image_tokens")), ("input_cached", i.get("cached_tokens")),
                 ("output_text", o.get("text_tokens")), ("output_audio", o.get("audio_tokens"))):
        total[k] = total.get(k, 0) + (v or 0)


def main() -> int:
    coach.S = types.SimpleNamespace(ApiError=ProbeError, LANG_NAMES={})
    coach_bridge.init(coach)
    if not coach.api_key():
        say("No key. Run this through scripts/coach_try.sh probe.")
        return 2
    say(f"Service: {coach_bridge.relay_url()}")
    if not coach.base_url().startswith("https://"):
        say("(This link is not encrypted.)")
    t0 = time.monotonic()
    try:
        conn = coach_bridge._connect()
    except ProbeError as e:
        say(f"1. FAILED: {e}")
        return 1
    used: dict = {}
    try:
        first = coach_bridge._wait_for(conn, {"session.created"}, 10)
        if not first or first.get("type") != "session.created":
            say(f"1. FAILED: connected, but no session started ({coach_bridge._err_text(first) if first else 'no answer'}).")
            return 1
        shape = coach_bridge.shape_of(first)
        fields = sorted((first.get("session") or {}).keys())
        say(f"1. OK: the key works. Event format: {'current (GA)' if shape == 'ga' else 'older (beta)'}. "
            f"Session fields: {', '.join(fields[:14])}{' ...' if len(fields) > 14 else ''}")

        took = None
        tries = coach_bridge.session_updates({}, "th", shape, instr=TEST_INSTR)
        for n, upd in enumerate(tries, 1):
            conn.send(json.dumps(upd))
            done = coach_bridge._wait_for(conn, {"session.updated"}, 10)
            if done and done.get("type") == "session.updated":
                took = n
                break
            say(f"   settings {n} of {len(tries)} refused: {coach_bridge._err_text(done) if done else 'no answer'}")
        if not took:
            say("2. FAILED: it took none of MueKru's session settings. The live coach cannot run on it as built.")
            return 1
        say(f"2. OK: it took MueKru's settings ({'full' if took == 1 else 'plain'} version: "
            f"{'24 kHz PCM16 both ways, voice ' + coach.VOICE if took == 1 else 'default audio format'}; no auto replies).")

        r = ask(conn, [{"type": "input_text", "text": "Greet a learner in Thai in one short sentence."}], shape)
        add_usage(used, r["usage"])
        secs = r["audio_bytes"] / 48000
        if r["errors"] or not r["done"] or not r["audio_bytes"]:
            say(f"3. FAILED: spoken reply. Errors: {r['errors'] or 'none'}; audio {secs:.1f} s; events: {', '.join(r['types'])}")
        else:
            say(f"3. OK: spoken reply \"{r['text']}\" ({secs:.1f} s of audio, first sound after "
                f"{r['first_sound_s']:.1f} s).")

        r = ask(conn, [{"type": "input_text", "text": "In English, in one short sentence: what shape and colour is in this picture?"},
                       {"type": "input_image", "image_url": red_circle_jpeg()}], shape)
        add_usage(used, r["usage"])
        saw = r["text"].lower()
        if r["errors"] or not r["done"]:
            say(f"4. FAILED: pictures. Errors: {r['errors'] or 'none'}; events: {', '.join(r['types'])}")
        else:
            verdict = "OK" if ("red" in saw and "circle" in saw) else "UNSURE"
            say(f"4. {verdict}: picture test (a red circle). It said: \"{r['text']}\"")

        silence = base64.b64encode(bytes(24000)).decode()  # 0.5 s of 24 kHz PCM16 silence
        conn.send(json.dumps({"type": "input_audio_buffer.append", "audio": silence}))
        conn.send(json.dumps({"type": "input_audio_buffer.clear"}))
        late = coach_bridge._wait_for(conn, {"input_audio_buffer.cleared"}, 4)
        if late and late.get("type") == "error":
            say(f"5. FAILED: microphone audio refused: {coach_bridge._err_text(late)}")
        elif late:
            say("5. OK: it takes microphone audio in MueKru's format.")
        else:
            say("5. UNSURE: no answer to the microphone test (no error either).")

        cost = ((used.get("input_audio", 0)) * PRICE["audio_in"] + used.get("output_audio", 0) * PRICE["audio_out"]
                + max(0, used.get("input_text", 0) - used.get("input_cached", 0)) * PRICE["text_in"]
                + used.get("output_text", 0) * PRICE["text_out"] + used.get("input_image", 0) * PRICE["image_in"]
                + used.get("input_cached", 0) * PRICE["cached_in"]) / 1e6
        say(f"Tokens: {json.dumps(used)}. About ${cost:.3f} at the voice service list price (the relay may bill differently). "
            f"Took {time.monotonic() - t0:.0f} s.")
        return 0
    except Exception as e:  # noqa: BLE001
        say(f"Stopped with an error: {type(e).__name__}: {e}")
        return 1
    finally:
        coach_bridge._close(conn)


if __name__ == "__main__":
    sys.exit(main())
