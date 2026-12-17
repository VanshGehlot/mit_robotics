#!/usr/bin/env python3
"""Burn 2D hand skeletons onto the clip for the trainer onboarding view.

Reads clip.mp4 and hands.json (from scripts/hands.py). Writes track2d.mp4 with
MediaPipe landmarks drawn on each frame. Output is pixels only; coordinates
stay in hands.json on disk and are not copied into the sidecar JSON.

    .venv/bin/python scripts/track2d.py \\
        --video media/recordings/<id>/clip.mp4 \\
        --hands data/recordings/<id>/hands.json \\
        --out media/recordings/<id>/track2d.mp4
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
BONES = [(0, 1), (1, 2), (2, 3), (3, 4), (0, 5), (5, 6), (6, 7), (7, 8), (5, 9), (9, 10), (10, 11), (11, 12),
         (9, 13), (13, 14), (14, 15), (15, 16), (13, 17), (0, 17), (17, 18), (18, 19), (19, 20)]
# BGR, matching onboard.js (#c98a12 left, #3f8f7c right)
COLOUR = {"left": (18, 138, 201), "right": (124, 143, 63)}


def load_sides(path: Path) -> dict:
    d = json.loads(path.read_text(encoding="utf-8"))
    out = {}
    for f in d.get("frames") or []:
        if not isinstance(f, dict):
            continue
        by = {}
        for hd in f.get("hands") or []:
            if not isinstance(hd, dict):
                continue
            pts = hd.get("points") or []
            side = hd.get("side")
            if side in ("left", "right") and len(pts) >= 21:
                by[side] = pts[:21]
        if by:
            out[int(f.get("frame", len(out)))] = by
    return out


def draw_hand(img, pts, side, scale):
    col = COLOUR.get(side, (255, 255, 255))
    h, w = img.shape[:2]
    xy = np.array([[p[0] * w, p[1] * h] for p in pts], dtype=np.float32)
    thick = max(2, int(round(3 * scale)))
    dot = max(2, int(round(4 * scale)))
    for a, b in BONES:
        cv2.line(img, tuple(xy[a].astype(int)), tuple(xy[b].astype(int)), (0, 0, 0), thick + 2, cv2.LINE_AA)
    for a, b in BONES:
        cv2.line(img, tuple(xy[a].astype(int)), tuple(xy[b].astype(int)), col, thick, cv2.LINE_AA)
    for p in xy:
        cv2.circle(img, tuple(p.astype(int)), dot, col, -1, cv2.LINE_AA)
        cv2.circle(img, tuple(p.astype(int)), dot, (0, 0, 0), 1, cv2.LINE_AA)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--hands", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--progress", action="store_true")
    args = ap.parse_args()

    hands_path = Path(args.hands)
    if not hands_path.is_file():
        print(f"Missing {hands_path}", file=sys.stderr)
        return 1
    sides = load_sides(hands_path)

    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        print(f"Cannot open {args.video}", file=sys.stderr)
        return 1
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    scale = w / 1280.0

    out = Path(args.out)
    tmp = out.with_name(out.stem + ".part.mp4")
    out.parent.mkdir(parents=True, exist_ok=True)
    ff = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", f"{fps}",
         "-i", "-", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
         "-movflags", "+faststart", "-map_metadata", "-1", str(tmp)],
        stdin=subprocess.PIPE)
    t0 = time.time()
    drawn = 0
    i = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        by = sides.get(i)
        if by:
            for side in ("left", "right"):
                if side in by:
                    draw_hand(frame, by[side], side, scale)
            drawn += 1
        ff.stdin.write(frame.tobytes())
        i += 1
        if args.progress and i % 15 == 0:
            print(f"progress {i}/{max(total, i)}", flush=True)
    cap.release()
    ff.stdin.close()
    if ff.wait() != 0:
        print("ffmpeg failed", file=sys.stderr)
        tmp.unlink(missing_ok=True)
        return 1
    tmp.replace(out)
    side_path = out.with_suffix(".json")
    side_path.write_text(json.dumps({
        "what": "Trainer preview: the clip with 2D hand skeletons burned in. Pixels only; no landmark coordinates.",
        "width": w, "height": h, "fps": fps, "frames": i, "frames_with_overlay": drawn,
        "source": "scripts/track2d.py from hands.json",
    }, indent=2), encoding="utf-8")
    print(f"{i} frames in {time.time() - t0:.0f}s; overlay on {drawn} frames -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())