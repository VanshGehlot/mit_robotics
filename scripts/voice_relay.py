"""Spoken steps through a realtime voice service (for example the hackathon's relay).

Used by scripts/voice_make.sh when the key is a relay key. For each step sentence it asks
the voice model to read the sentence aloud, word for word, and saves the audio as
media/recordings/<id>/voice/<lang>_<step>.m4a (or media/voice for the demo recording).

Only the step sentences are sent. No video, no picture, no hand data. The key comes from
MUEKRU_VOICE_KEY and is never printed or saved. A relay on ws:// is not encrypted.
"""
from __future__ import annotations

import base64
import warnings
warnings.simplefilter("ignore", DeprecationWarning)
import json
import os
import subprocess
import sys
import time
import wave
from pathlib import Path
from urllib.parse import quote

RATE = 24000
NAMES = {"my": "Burmese", "th": "Thai", "en": "English", "km": "Khmer", "lo": "Lao", "vi": "Vietnamese", "zh": "Chinese"}
KEY = os.environ.get("MUEKRU_VOICE_KEY", "")
BASE = (os.environ.get("MUEKRU_VOICE_BASE") or "ws://relay.invalid:18890/v1").rstrip("/")
MODEL = os.environ.get("VOICE_MODEL") or "realtime-voice-relay"
VOICE = os.environ.get("VOICE_NAME") or "marin"
LANGS = (os.environ.get("VOICE_LANGS") or "my").split()
ONLY = os.environ.get("VOICE_ONLY", "")  # "one": make a single clip, to listen before the rest


def url() -> str:
    b = BASE
    if b.startswith("https://"):
        b = "wss://" + b[8:]
    elif b.startswith("http://"):
        b = "ws://" + b[7:]
    if not b.endswith("/v1"):
        b += "/v1"
    return f"{b}/realtime?model={quote(MODEL)}"


def instructions(lang: str) -> str:
    name = NAMES.get(lang, lang)
    return (f"You are a voice that reads text aloud. The user sends one sentence in {name}. "
            f"Say exactly that sentence in {name}, word for word, slowly and clearly, like a calm trainer. "
            "Do not translate it, do not answer it, do not add or leave out any word, and say nothing else.")


def recv(conn, seconds: float):
    try:
        raw = conn.recv(timeout=seconds)
    except TimeoutError:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return {}


def wait(conn, types: set, seconds: float):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        ev = recv(conn, max(0.1, end - time.monotonic()))
        if ev is None:
            return None
        if ev.get("type") in types or ev.get("type") == "error":
            return ev
    return None


def err(ev) -> str:
    e = (ev or {}).get("error")
    msg = str((e.get("message") or e.get("code")) if isinstance(e, dict) else (e or "no answer"))
    return msg.replace(KEY, "[key]")[:160] if KEY else msg[:160]


def open_session(lang: str):
    from websockets.exceptions import InvalidStatus
    from websockets.sync.client import connect
    try:
        conn = connect(url(), additional_headers={"Authorization": f"Bearer {KEY}"}, open_timeout=12,
                       close_timeout=2, max_size=None, user_agent_header="MueKru")
    except InvalidStatus as e:
        code = getattr(getattr(e, "response", None), "status_code", 0)
        raise SystemExit(f"The voice service refused the link (HTTP {code})." + (" The key was not accepted." if code in (401, 403) else ""))
    except Exception as e:
        raise SystemExit(f"No connection to the voice service ({type(e).__name__}).")
    created = wait(conn, {"session.created"}, 10)
    if not created or created.get("type") == "error":
        raise SystemExit(f"The voice service did not start a session: {err(created)}")
    sess = created.get("session") or {}
    beta = not ("type" in sess or "audio" in sess or "output_modalities" in sess) and ("modalities" in sess or "input_audio_format" in sess)
    instr = instructions(lang)
    if beta:
        base = {"instructions": instr, "modalities": ["audio", "text"], "output_audio_format": "pcm16", "turn_detection": None}
        tries = [dict(base, voice=VOICE), base]
    else:
        fmt = {"type": "audio/pcm", "rate": RATE}
        tries = [{"type": "realtime", "instructions": instr, "output_modalities": ["audio"], "audio": a} for a in (
            {"input": {"turn_detection": None}, "output": {"format": fmt, "voice": VOICE}},
            {"output": {"voice": VOICE}}, {})]
    for s in tries:
        conn.send(json.dumps({"type": "session.update", "session": s}))
        ev = wait(conn, {"session.updated"}, 8)
        if ev and ev.get("type") == "session.updated":
            return conn, beta
    raise SystemExit(f"The voice service did not take the settings: {err(ev)}")


def speak(conn, beta: bool, text: str):
    """PCM16 audio of the model reading text, and what it says it said."""
    conn.send(json.dumps({"type": "conversation.item.create", "item": {
        "type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}}))
    conn.send(json.dumps({"type": "response.create"}))
    pcm, said = bytearray(), ""
    end = time.monotonic() + 45
    while time.monotonic() < end:
        ev = recv(conn, 20)
        if ev is None:
            break
        t = ev.get("type", "")
        if t in ("response.output_audio.delta", "response.audio.delta") and isinstance(ev.get("delta"), str):
            pcm += base64.b64decode(ev["delta"])
        elif t in ("response.output_audio_transcript.done", "response.audio_transcript.done"):
            said = ev.get("transcript") or ""
        elif t == "error":
            raise RuntimeError(err(ev))
        elif t == "response.done":
            st = (ev.get("response") or {}).get("status")
            if st and st != "completed":
                why = ((ev.get("response") or {}).get("status_details") or {})
                why = why.get("reason") or (why.get("error") or {}).get("code") or ""
                raise RuntimeError(f"the answer ended as {st}" + (f" ({why})" if why else ""))
            break
    return bytes(pcm), said


def save(pcm: bytes, out: Path) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    wav = out.with_suffix(".part.wav")
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm)
    try:
        r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(wav), "-c:a", "aac", "-b:a", "64k", str(out)], capture_output=True)
        if r.returncode == 0 and out.stat().st_size > 1000:
            wav.unlink()
            return out
    except OSError:
        pass
    final = out.with_suffix(".wav")
    os.replace(wav, final)
    return final


def same(a: str, b: str) -> bool:
    strip = lambda s: "".join(ch for ch in s if ch.isalnum() or ord(ch) > 0x0E00)
    return strip(a) == strip(b)


def main() -> int:
    if not KEY:
        raise SystemExit("No key given.")
    root = Path(os.environ.get("MUEKRU_VOICE_ROOT") or Path(__file__).resolve().parent.parent)
    jobs = [(d.name, d / "labels.json", root / "media/recordings" / d.name / "voice")
            for d in sorted((root / "data/recordings").glob("r-*")) if (d / "labels.json").is_file()]
    if os.environ.get("WITH_DEMO") == "1" and (root / "data/labels.json").is_file():
        jobs.append(("demo", root / "data/labels.json", root / "media/voice"))
    print(f"Voice service: {url().split('?')[0]}, model {MODEL}, voice {VOICE}." + ("  Not encrypted (ws://)." if url().startswith("ws://") else ""))
    made = kept = failed = differ = 0
    for lang in LANGS:
        for name, labels, out_dir in jobs:
            steps = [s for s in json.loads(labels.read_text()).get("steps", []) if (s.get(lang) or "").strip()]
            todo = [s for s in steps if not any((out_dir / f"{lang}_{s['id']}{x}").is_file() for x in (".m4a", ".mp3", ".wav"))]
            kept += len(steps) - len(todo)
            if not todo:
                continue
            conn, beta = open_session(lang)
            try:
                for s in todo:
                    text = s[lang].strip()
                    pcm, said, problem = b"", "", ""
                    for attempt in range(3):  # a live voice model sometimes stops early: ask again
                        try:
                            pcm, said = speak(conn, beta, text)
                            if len(pcm) < RATE * 2 * float(os.environ.get("VOICE_MIN_S") or 0.5):  # too short to be a sentence
                                raise RuntimeError("no sound came back")
                            problem = ""
                            break
                        except RuntimeError as e:
                            problem = str(e)
                            time.sleep(1.5)
                    if problem:
                        failed += 1
                        print(f"  FAILED {name} {lang} step {s['id']}: {problem} (tried 3 times)")
                        continue
                    f = save(pcm, out_dir / f"{lang}_{s['id']}.m4a")
                    made += 1
                    note = ""
                    if said and not same(said, text):
                        differ += 1
                        note = "   CHECK: it may not have read the exact words"
                    print(f"  made  {name} {lang} step {s['id']}  {len(pcm) / 2 / RATE:.1f} s  {f.relative_to(root)}{note}")
                    if ONLY == "one":
                        print("One clip made. Listen to it, then run again for the rest.")
                        return 0
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
    print(f"Done: {made} made, {kept} already there, {failed} failed, {differ} to check by ear.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
