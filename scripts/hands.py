#!/usr/bin/env python3
"""Hand tracking for the MueKru demo clip, run fully on this machine.

Writes data/hands.json: for every frame where MediaPipe finds a hand, the time,
the side (left or right, from the worker's point of view) and 21 points.
Frames with no hand are left out. Points are never invented or filled in.

Usage:
    python3 scripts/hands.py [--video media/clip.mp4] [--out data/hands.json]
"""
import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import mediapipe as mp
from mediapipe.tasks.python import BaseOptions
from mediapipe.tasks.python import vision

ROOT = Path(__file__).resolve().parent.parent
MODEL = ROOT / "scripts" / "models" / "hand_landmarker.task"

# MediaPipe's docs say it assumes a mirrored selfie image, but checked by eye on
# this head-camera clip (MediaPipe 0.10.21), its labels already match the
# worker's own hands. Keep them as they are. Re-check by eye for any new clip.
SWAP = {"Left": "left", "Right": "right"}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", default=str(ROOT / "media" / "clip.mp4"))
    ap.add_argument("--out", default=str(ROOT / "data" / "hands.json"))
    ap.add_argument("--min-score", type=float, default=0.5)
    ap.add_argument("--progress", action="store_true", help="print 'progress n/total' lines while working")
    args = ap.parse_args()

    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        print(f"Cannot open {args.video}", file=sys.stderr)
        return 1
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)

    options = vision.HandLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(MODEL)),
        running_mode=vision.RunningMode.VIDEO,
        num_hands=2,
        min_hand_detection_confidence=args.min_score,
        min_hand_presence_confidence=args.min_score,
        min_tracking_confidence=args.min_score,
    )

    frames = []
    n = 0
    t0 = time.time()
    with vision.HandLandmarker.create_from_options(options) as tracker:
        while True:
            ok, bgr = cap.read()
            if not ok:
                break
            t = n / fps
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            result = tracker.detect_for_video(image, int(round(t * 1000)))
            hands = []
            for lms, handed in zip(result.hand_landmarks, result.handedness):
                cat = handed[0]
                if cat.score < args.min_score:
                    continue
                hands.append({
                    "side": SWAP.get(cat.category_name, cat.category_name.lower()),
                    "score": round(float(cat.score), 3),
                    "points": [[round(p.x, 4), round(p.y, 4)] for p in lms],
                })
            if hands:
                frames.append({"t": round(t, 3), "frame": n, "hands": hands})
            n += 1
            if args.progress and n % 15 == 0:
                print(f"progress {n}/{max(total, n)}", flush=True)
    cap.release()

    out = {
        "video": Path(args.video).name,
        "width": width,
        "height": height,
        "fps": fps,
        "frames_total": n,
        "frames_with_hands": len(frames),
        "points": "21 MediaPipe hand landmarks, x and y as a fraction of frame width and height",
        "side": "from the worker's point of view (checked by eye on this clip)",
        "source": "MediaPipe Hand Landmarker, run locally; frames with no hand are left out",
        "frames": frames,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, separators=(",", ":")))
    both = sum(1 for f in frames if len(f["hands"]) == 2)
    print(f"{n} frames in {time.time() - t0:.0f}s; hands in {len(frames)} "
          f"({100 * len(frames) / max(n, 1):.0f}%), both hands in {both} "
          f"({100 * both / max(n, 1):.0f}%) -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
