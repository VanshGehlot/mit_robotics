"""Worker for the live hand check. Runs as its own process so a missing library, a slow
model or a crash can never touch the main app. app/devices.py starts it and talks to
it in JSON lines over stdin and stdout.

One job: find the hands in one camera picture and give back their 21 points each, as
fractions of the picture's width and height. The picture lives in this process's memory
for the length of one request. Nothing is written to disk and nothing leaves the laptop.

MUEKRU_LIVE_FAKE=none|one|two|moving   answer without the model (tests)
"""
from __future__ import annotations

import base64
import json
import math
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HAND_MODEL = ROOT / "scripts" / "models" / "hand_landmarker.task"


def say(obj) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def fake_hand(cx: float, cy: float, side: str) -> dict:
    pts = [[round(cx + 0.02 * (i % 5) - 0.04, 4), round(cy - 0.03 * (i // 5), 4)] for i in range(21)]
    pts[0] = [round(cx, 4), round(cy + 0.06, 4)]
    pts[9] = [round(cx, 4), round(cy - 0.06, 4)]
    return {"side": side, "score": 0.9, "points": pts}


def run_replay() -> int:
    """MUEKRU_LIVE_FAKE=replay: replay a teacher's hands.json path (for testing the
    auto-advance without hardware). MUEKRU_FAKE_HANDS is the file, MUEKRU_FAKE_T0 /
    MUEKRU_FAKE_T1 pick a time range, MUEKRU_FAKE_STRIDE skips frames."""
    path = os.environ.get("MUEKRU_FAKE_HANDS", "")
    try:
        t0 = float(os.environ.get("MUEKRU_FAKE_T0") or 0)
        t1 = float(os.environ.get("MUEKRU_FAKE_T1") or 1e9)
        stride = max(1, int(os.environ.get("MUEKRU_FAKE_STRIDE") or 1))
        data = json.load(open(path, encoding="utf-8"))
        frames = [f for f in data.get("frames") or []
                  if isinstance(f, dict) and f.get("hands") and t0 <= float(f.get("t") or 0) < t1]
    except Exception:
        frames = []
        stride = 1
    # Same longest continuous run as the step template in devices.py, then skip frames if asked.
    best, cur = [], []
    for f in frames:
        if cur and float(f.get("t") or 0) - float(cur[-1].get("t") or 0) > 0.6:
            if len(cur) > len(best):
                best = cur
            cur = []
        cur.append(f)
    if len(cur) > len(best):
        best = cur
    frames = best[::stride]
    say({"ready": True, "fake": "replay"})
    i = 0
    for line in sys.stdin:
        if not line.strip():
            continue
        hands = []
        if frames:
            f = frames[i % len(frames)]
            i += 1
            for h in f.get("hands") or []:
                if isinstance(h, dict) and h.get("points"):
                    hands.append({"side": h.get("side") or "", "score": h.get("score") or 0.9,
                                  "points": h["points"]})
        say({"hands": hands})
    return 0


def run_fake(kind: str) -> int:
    if kind == "replay":
        return run_replay()
    say({"ready": True, "fake": kind})
    t0 = time.time()
    for line in sys.stdin:
        if not line.strip():
            continue
        if kind == "none":
            hands = []
        elif kind == "two":
            hands = [fake_hand(0.35, 0.55, "left"), fake_hand(0.65, 0.55, "right")]
        elif kind == "moving":
            x = 0.5 + 0.2 * math.sin((time.time() - t0) * 4.0)
            hands = [fake_hand(x, 0.55, "right")]
        else:
            hands = [fake_hand(0.5, 0.55, "right")]
        say({"hands": hands})
    return 0


def main() -> int:
    fake = os.environ.get("MUEKRU_LIVE_FAKE")
    if fake:
        return run_fake(fake)
    try:
        import cv2
        import numpy as np
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
    except Exception as e:  # the app's own Python has no hand libraries: say so and stop
        say({"ready": False, "why": "Hand tracking needs the project's .venv (mediapipe, opencv). "
                                    f"Start the station with ./scripts/station.sh. ({type(e).__name__})"})
        return 0
    if not HAND_MODEL.is_file():
        say({"ready": False, "why": "The hand model file is missing (scripts/models/hand_landmarker.task)."})
        return 0
    def make():
        options = vision.HandLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(HAND_MODEL)),
            # Video mode follows a hand from one picture to the next, which finds far more
            # of the small, half-hidden hands of fine work than looking at each picture alone.
            running_mode=vision.RunningMode.VIDEO,
            num_hands=2,
            min_hand_detection_confidence=0.4,
            min_hand_presence_confidence=0.4,
            min_tracking_confidence=0.4,
        )
        return vision.HandLandmarker.create_from_options(options)

    trackers = {}   # camera id -> [tracker, last timestamp in ms]
    try:
        trackers[""] = [make(), 0]
    except Exception as e:
        say({"ready": False, "why": f"The hand model did not load ({type(e).__name__})."})
        return 0
    say({"ready": True})
    for line in sys.stdin:
        if not line.strip():
            continue
        hands = []
        try:
            req = json.loads(line)
            cam = str(req.get("cam") or "")
            if cam not in trackers:
                if len(trackers) > 8:
                    trackers.clear()
                trackers[cam] = [make(), 0]
            slot = trackers[cam]
            slot[1] = max(slot[1] + 1, int(time.monotonic() * 1000))
            raw = np.frombuffer(base64.b64decode(req["jpg"]), dtype=np.uint8)
            img = cv2.imdecode(raw, cv2.IMREAD_COLOR)
            if img is not None:
                h, w = img.shape[:2]
                if w > 640:  # small is enough to find a hand, and much faster
                    img = cv2.resize(img, (640, max(1, int(h * 640 / w))))
                rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
                res = slot[0].detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), slot[1])
                for i, marks in enumerate(res.hand_landmarks or []):
                    side, score = "", 0.0
                    if res.handedness and i < len(res.handedness) and res.handedness[i]:
                        cat = res.handedness[i][0]
                        # The model names the hand as seen in a mirror; the room camera is not one.
                        side = "right" if (cat.category_name or "").lower() == "left" else "left"
                        score = float(cat.score or 0.0)
                    hands.append({"side": side, "score": round(score, 3),
                                  "points": [[round(float(p.x), 4), round(float(p.y), 4)] for p in marks]})
        except Exception as e:  # one bad picture must not stop the check
            say({"hands": [], "error": type(e).__name__})
            continue
        say({"hands": hands})
    return 0


if __name__ == "__main__":
    sys.exit(main())
