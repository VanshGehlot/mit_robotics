"""Worker for the teacher's tap. Runs as its own process so that a crash, a slow model
or a missing library can never touch the main app. app/tap.py starts it and talks to it
in JSON lines over stdin and stdout.

Two jobs:
    guard   is a hand or a face in this photo? (local, no network; nothing is kept)
    check   ask the AI model whether the part in the photo is right for this step

The photo lives in this process's memory only for the length of one request. It is never
written to disk here. Reference photos are the trainer's own photos of parts.

MUEKRU_TAP_FAKE=right|not_yet|cant_tell|slow|error   answer without the network (tests,
                                                     rehearsals with no internet)
MUEKRU_TAP_FAKE_GUARD=clear|hand|face                answer the guard without the models
"""
from __future__ import annotations

import base64
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HAND_MODEL = ROOT / "scripts" / "models" / "hand_landmarker.task"
DEADLINE_S = 4.0
# The model IDs to try, fastest first: set MUEKRU_TAP_MODELS="id1,id2,id3" in the environment.
MODELS = tuple(m.strip() for m in (os.environ.get("MUEKRU_TAP_MODELS") or "tap-model-a,tap-model-b,tap-model-c").split(",") if m.strip())
RESULTS = ("right", "not_yet", "cant_tell")

SYSTEM = """You check one photo of a small part lying on a work table. A beginner is learning \
a hand assembly job from a skilled worker's recorded lesson. At the end of a step the learner \
puts the part in a lit square, takes their hands away, and a camera above the table takes the \
photo. A human trainer stands next to the learner and makes every final decision. Your answer \
only tells the trainer and the learner where to look.

You are given, in this order: reference photos of the same step taken by the trainer (two of a \
part that is RIGHT and two of a part that is WRONG), then the step in words with the sign that \
it is done right, then the one photo to check.

Answer with one of three results:
- "right": the part in the photo clearly shows the sign that the step is done right, the way \
the RIGHT references do.
- "not_yet": the part is clearly in the photo and clearly does not show that sign yet.
- "cant_tell": anything else. The photo is blurred, dark, washed out or cropped, the part is \
missing or turned so the sign cannot be seen, it could go either way, or a hand, a face or any \
part of a person is in the photo.

Calling a bad part "right" is the worst mistake you can make here, because the learner would \
move on with a fault. Answer "right" only when you can see it. When you are unsure, answer \
"cant_tell": the trainer then checks by eye, and that costs nothing.

Judge only the part. Never describe or comment on a person.

"reason" is one short plain English sentence of at most 12 words for the trainer, saying what \
you saw. "fix" is one short sentence telling the learner what to do next, in simple words, in \
Thai, Burmese and English. Give "fix" only for "not_yet". For "right" and "cant_tell" leave all \
three fix texts empty."""

SCHEMA = {
    "type": "object",
    "properties": {
        "result": {"type": "string", "enum": list(RESULTS)},
        "reason": {"type": "string"},
        "fix": {
            "type": "object",
            "properties": {"th": {"type": "string"}, "my": {"type": "string"}, "en": {"type": "string"}},
            "required": ["th", "my", "en"],
            "additionalProperties": False,
        },
    },
    "required": ["result", "reason", "fix"],
    "additionalProperties": False,
}

_client = None
_guard = None
_ref_cache: dict = {}
_no_thinking_param: set = set()
_fake_n = 0


def _image(b64: str) -> dict:
    return {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": b64}}


def _ref_b64(path: str) -> str:
    p = Path(path)
    key = (path, p.stat().st_mtime_ns)
    if key not in _ref_cache:
        _ref_cache[key] = base64.standard_b64encode(p.read_bytes()).decode("ascii")
    return _ref_cache[key]


def build_content(step_en: str, check: str, refs: dict, photo_b64: str) -> list:
    """refs = {"right": [path, path], "wrong": [path, path]}. The references come first and
    do not change between checks of one step, so they can be cached."""
    content = [{"type": "text", "text": "Reference photos for this step, taken by the trainer."}]
    for kind, label in (("right", "RIGHT"), ("wrong", "WRONG")):
        for i, path in enumerate(refs.get(kind) or [], 1):
            content.append({"type": "text", "text": f"{label} example {i}:"})
            content.append(_image(_ref_b64(path)))
    content[-1] = dict(content[-1], cache_control={"type": "ephemeral"})
    content.append({"type": "text", "text":
                    f"The step: {step_en}\nIt is done right when: {check}\n\nThe photo to check:"})
    content.append(_image(photo_b64))
    return content


def request_kwargs(model: str) -> dict:
    """Fast settings per model. The answer is one small JSON object."""
    kw = {
        "model": model,
        "max_tokens": 1024,
        "system": SYSTEM,
        "output_config": {"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
    }
    return kw


def _client_spec():
    """The provider's Python SDK client, from MUEKRU_TAP_CLIENT as "package:ClientClass"."""
    spec = os.environ.get("MUEKRU_TAP_CLIENT", "")
    if ":" not in spec:
        raise RuntimeError("Set MUEKRU_TAP_CLIENT (package:ClientClass) first.")
    return spec.split(":", 1)


def sdk():
    import importlib
    return importlib.import_module(_client_spec()[0])


def client(timeout: float = DEADLINE_S):
    global _client
    if _client is None:
        kw = {"max_retries": 0, "timeout": timeout}
        if os.environ.get("MUEKRU_TAP_KEY"):
            kw["api_key"] = os.environ["MUEKRU_TAP_KEY"]
        if os.environ.get("MUEKRU_TAP_BASE"):
            kw["base_url"] = os.environ["MUEKRU_TAP_BASE"]
        _client = getattr(sdk(), _client_spec()[1])(**kw)
    return _client


def clean(d) -> dict | None:
    """Strict check of the model's answer. Anything odd is no answer at all."""
    if not isinstance(d, dict) or d.get("result") not in RESULTS:
        return None
    fix = d.get("fix") if isinstance(d.get("fix"), dict) else {}
    out = {"result": d["result"], "reason": str(d.get("reason") or "").strip()[:160],
           "fix": {k: str(fix.get(k) or "").strip()[:200] for k in ("th", "my", "en")}}
    if out["result"] != "not_yet":
        out["fix"] = {"th": "", "my": "", "en": ""}
    return out


def ask_model(model: str, step_en: str, check: str, refs: dict, photo_b64: str,
              timeout: float = DEADLINE_S) -> dict:
    """One check. Returns {"ok": True, result, reason, fix, seconds} or {"ok": False, "why"}."""
    fake = os.environ.get("MUEKRU_TAP_FAKE")
    t0 = time.monotonic()
    if fake:
        if fake == "slow":
            time.sleep(timeout + 3)
        if fake == "error":
            return {"ok": False, "why": "offline", "seconds": 0.0}
        if fake.startswith("seq:"):  # seq:not_yet,right,right ... one after the other, round and round
            global _fake_n
            seq = [x for x in fake[4:].split(",") if x]
            fake = seq[_fake_n % len(seq)]
            _fake_n += 1
        res = fake if fake in RESULTS else "cant_tell"
        fix = {"th": "วางสกรูให้จมเรียบ", "my": "ဝက်အူကို ညီအောင်တပ်ပါ", "en": "Seat the screw flush."}
        return {"ok": True, "result": res, "reason": "Fake answer for a test.",
                "fix": fix if res == "not_yet" else {"th": "", "my": "", "en": ""},
                "seconds": round(time.monotonic() - t0, 2), "model": "fake"}
    try:
        provider = sdk()
    except Exception as e:
        return {"ok": False, "why": "error", "seconds": round(time.monotonic() - t0, 2), "detail": type(e).__name__}
    messages = [{"role": "user", "content": build_content(step_en, check, refs, photo_b64)}]
    try:
        try:
            resp = client(timeout).messages.create(messages=messages, **request_kwargs(model))
        except provider.BadRequestError as e:
            if "thinking" not in str(e).lower() or model in _no_thinking_param:
                raise
            _no_thinking_param.add(model)  # this model does not take our thinking setting
            resp = client(timeout).messages.create(messages=messages, **request_kwargs(model))
    except provider.AuthenticationError:
        return {"ok": False, "why": "key", "seconds": round(time.monotonic() - t0, 2)}
    except provider.RateLimitError:
        return {"ok": False, "why": "rate_limit", "seconds": round(time.monotonic() - t0, 2)}
    except provider.APIStatusError as e:
        return {"ok": False, "why": f"api_{e.status_code}", "seconds": round(time.monotonic() - t0, 2),
                "detail": str(getattr(e, "message", ""))[:200]}
    except provider.APIConnectionError:  # also a timeout
        return {"ok": False, "why": "offline", "seconds": round(time.monotonic() - t0, 2)}
    except Exception as e:  # no key at all, and anything else
        return {"ok": False, "why": "error", "seconds": round(time.monotonic() - t0, 2),
                "detail": type(e).__name__}
    seconds = round(time.monotonic() - t0, 2)
    if resp.stop_reason == "refusal":
        return {"ok": False, "why": "refusal", "seconds": seconds}
    try:
        text = next(b.text for b in resp.content if b.type == "text")
        d = clean(json.loads(text))
    except (StopIteration, ValueError):
        d = None
    if d is None:
        return {"ok": False, "why": "bad_answer", "seconds": seconds}
    usage = getattr(resp, "usage", None)
    return dict(d, ok=True, seconds=seconds, model=model,
                cache_read=getattr(usage, "cache_read_input_tokens", 0) or 0,
                input_tokens=getattr(usage, "input_tokens", 0) or 0,
                output_tokens=getattr(usage, "output_tokens", 0) or 0)


def load_guard():
    global _guard
    if _guard is None:
        import cv2
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        options = vision.HandLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(HAND_MODEL)),
            running_mode=vision.RunningMode.IMAGE, num_hands=2,
            min_hand_detection_confidence=0.35, min_hand_presence_confidence=0.35)
        hands = vision.HandLandmarker.create_from_options(options)
        face = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        _guard = (cv2, mp, hands, face)
    return _guard


def guard(jpeg: bytes) -> dict:
    """Is a hand or a face in the photo? Yes or no only: no positions are returned or kept."""
    fake = os.environ.get("MUEKRU_TAP_FAKE_GUARD")
    if fake:
        return {"ok": True, "found": None if fake == "clear" else fake}
    import numpy as np
    cv2, mp, hands, face = load_guard()
    img = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return {"ok": False, "why": "not_a_photo"}
    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    for k in range(4):  # a hand can come in from any side of the square
        turned = np.ascontiguousarray(np.rot90(rgb, k))
        res = hands.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=turned))
        if res.hand_landmarks:
            return {"ok": True, "found": "hand"}
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    h, w = gray.shape[:2]
    faces = face.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=7,
                                  minSize=(max(24, w // 6), max(24, h // 6)))
    if len(faces):
        return {"ok": True, "found": "face"}
    return {"ok": True, "found": None}


def main() -> int:
    # Keep our own line to the parent, and send any library chatter to stderr instead.
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)

    def say(obj):
        out.write(json.dumps(obj, ensure_ascii=False) + "\n")
        out.flush()

    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        rid = msg.get("id")
        try:
            op = msg.get("op")
            if op == "warm":
                ok_guard = True
                try:
                    if not os.environ.get("MUEKRU_TAP_FAKE_GUARD"):
                        load_guard()
                except Exception as e:
                    ok_guard = False
                    print(f"tap worker: hand guard not available: {type(e).__name__}", file=sys.stderr)
                ok_sdk = True
                try:
                    if not os.environ.get("MUEKRU_TAP_FAKE"):
                        sdk()
                except Exception:
                    ok_sdk = False
                say({"id": rid, "ok": True, "guard": ok_guard, "sdk": ok_sdk})
            elif op == "guard":
                say(dict(guard(base64.standard_b64decode(msg["jpeg"])), id=rid))
            elif op == "check":
                say(dict(ask_model(msg["model"], msg["step_en"], msg["check"], msg["refs"], msg["jpeg"]),
                         id=rid))
            else:
                say({"id": rid, "ok": False, "why": "unknown_op"})
        except Exception as e:
            print(f"tap worker: {msg.get('op')} failed: {type(e).__name__}", file=sys.stderr, flush=True)
            say({"id": rid, "ok": False, "why": "error"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
