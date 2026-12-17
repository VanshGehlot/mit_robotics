"""A stand-in for a realtime WebSocket relay (like the hackathon's), for the coach bridge tests.
Nothing leaves this laptop.

    relay = FakeRelay(key="sk-test")      # starts on a free port
    relay.url        ws://127.0.0.1:PORT/v1  (use as MUEKRU_COACH_BASE)
    relay.events     every event the bridge sent, parsed (audio replaced by its length, "t" = time),
                     plus {"type": "_closed"} when a link ends
    relay.headers    the request headers of each connection
    relay.drop()     close every open link, like a relay going away
    relay.close()

    python tests/fake_relay.py --key K --log FILE [--reply-ms 600] [--vad-after N] [--shape ga|beta]
        prints "PORT n", writes each event as one JSON line to FILE, runs until killed.
        SIGUSR1 drops every open link.

Every response.create is answered with a short tone as PCM16 24 kHz (3 audio deltas), a
transcript, and response.done with made-up usage. --vad-after N: after N mic chunks it reports
once that the learner spoke (speech_started, speech_stopped, committed). --shape beta speaks the
older event format (response.audio.delta, top-level session fields) and refuses the newer one.
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import signal
import sys
import threading
import time

from websockets.sync.server import serve

RATE = 24000


def tone_chunks(ms: int, parts: int = 3) -> list:
    n = int(RATE * ms / 1000)
    pcm = bytearray()
    for i in range(n):
        v = int(0.15 * 32767 * math.sin(2 * math.pi * 440 * i / RATE))
        pcm += v.to_bytes(2, "little", signed=True)
    step = (len(pcm) // parts) & ~1
    cuts = [pcm[i * step:(i + 1) * step] for i in range(parts - 1)] + [pcm[(parts - 1) * step:]]
    return [base64.b64encode(bytes(c)).decode() for c in cuts]


class FakeRelay:
    def __init__(self, key=None, reply_ms=300, reject_session=False, log=None, vad_after=None, shape="ga"):
        self.key = key
        self.reject_session = reject_session
        self.log = log
        self.vad_after = vad_after
        self.shape = shape
        self.appends = 0
        self.vad_done = False
        self.events = []
        self.headers = []
        self.conns = []
        self.replies = 0
        self._chunks = tone_chunks(reply_ms)
        self._lock = threading.Lock()
        self.server = serve(self._handle, "127.0.0.1", 0, process_request=self._check, max_size=None)
        self.port = self.server.socket.getsockname()[1]
        self.url = f"ws://127.0.0.1:{self.port}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def _check(self, connection, request):
        self.headers.append({k: v for k, v in request.headers.raw_items()})
        if self.key and request.headers.get("Authorization") != f"Bearer {self.key}":
            return connection.respond(401, "Invalid proxy API key.\n")
        if not request.path.startswith("/v1/realtime"):
            return connection.respond(404, "Not found\n")
        return None

    def _record(self, ev: dict) -> None:
        keep = dict(ev)
        keep["t"] = time.time()
        if keep.get("type") == "input_audio_buffer.append":
            keep["audio"] = len(keep.get("audio") or "")
        with self._lock:
            self.events.append(keep)
            if self.log:
                with open(self.log, "a", encoding="utf-8") as f:
                    f.write(json.dumps(keep) + "\n")

    def _session_ok(self, sess: dict) -> bool:
        if self.reject_session:
            return False
        if self.shape == "beta":  # the older format: no "type", no "audio" block
            return "modalities" in sess and "type" not in sess and "audio" not in sess
        return sess.get("type") == "realtime"

    def _handle(self, ws) -> None:
        self.conns.append(ws)
        send = lambda ev: ws.send(json.dumps(ev))  # noqa: E731
        beta = self.shape == "beta"
        created = ({"modalities": ["text", "audio"], "voice": "alloy", "input_audio_format": "pcm16"} if beta
                   else {"type": "realtime", "model": "fake-realtime", "output_modalities": ["audio"]})
        send({"type": "session.created", "session": created})
        audio_delta = "response.audio.delta" if beta else "response.output_audio.delta"
        tr = "response.audio_transcript" if beta else "response.output_audio_transcript"
        try:
            for raw in ws:
                ev = json.loads(raw)
                self._record(ev)
                t = ev.get("type")
                if t == "session.update":
                    if self._session_ok(ev.get("session") or {}):
                        send({"type": "session.updated", "session": ev.get("session", {})})
                    else:
                        send({"type": "error", "error": {"message": "Unknown parameter: session.audio"}})
                elif t == "input_audio_buffer.append":
                    self.appends += 1
                    if self.vad_after and not self.vad_done and self.appends >= self.vad_after:
                        self.vad_done = True
                        send({"type": "input_audio_buffer.speech_started", "audio_start_ms": 0})
                        send({"type": "input_audio_buffer.speech_stopped", "audio_end_ms": 900})
                        send({"type": "input_audio_buffer.committed", "item_id": "item_speech"})
                elif t == "conversation.item.create":
                    send({"type": "conversation.item.created", "item": {"id": f"item_{len(self.events)}"}})
                elif t == "response.create":
                    self.replies += 1
                    rid = f"resp_{self.replies}"
                    send({"type": "response.created", "response": {"id": rid}})
                    for c in self._chunks:
                        send({"type": audio_delta, "response_id": rid, "delta": c})
                    text = f"Fake coach reply {self.replies}."
                    send({"type": f"{tr}.delta", "delta": text[:6]})
                    send({"type": f"{tr}.done", "transcript": text})
                    send({"type": "response.done", "response": {"id": rid, "status": "completed", "usage": {
                        "input_tokens": 100, "output_tokens": 50,
                        "input_token_details": {"text_tokens": 60, "audio_tokens": 20, "image_tokens": 20, "cached_tokens": 0},
                        "output_token_details": {"text_tokens": 10, "audio_tokens": 40}}}})
        except Exception:
            pass
        finally:
            self._record({"type": "_closed"})

    def drop(self) -> None:
        for c in list(self.conns):
            try:
                c.close()
            except Exception:
                pass

    def close(self) -> None:
        self.drop()
        self.server.shutdown()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--key")
    ap.add_argument("--log")
    ap.add_argument("--reply-ms", type=int, default=600)
    ap.add_argument("--vad-after", type=int, default=0)
    ap.add_argument("--shape", choices=["ga", "beta"], default="ga")
    a = ap.parse_args()
    relay = FakeRelay(key=a.key, reply_ms=a.reply_ms, log=a.log, vad_after=a.vad_after or None, shape=a.shape)
    signal.signal(signal.SIGUSR1, lambda *_: relay.drop())
    signal.signal(signal.SIGTERM, lambda *_: (relay.close(), sys.exit(0)))
    print(f"PORT {relay.port}", flush=True)
    try:
        while True:
            signal.pause()
    except KeyboardInterrupt:
        relay.close()
