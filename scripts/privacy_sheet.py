#!/usr/bin/env python3
"""Privacy check helper. Runs on this laptop only, sends nothing anywhere.

1. Makes a contact sheet (one tile per second, with the time on each tile) so a
   person can look over the whole clip in about a minute.
2. Runs MediaPipe's face detector (bundled with the package, works offline)
   on two frames a second and outlines in red every tile where it found a face.
   If MediaPipe is missing it falls back to OpenCV's older face finder, which
   flags a lot of things that are not faces.

It does not replace the human check. The face finder misses faces at odd
angles and cannot see logos, screens, labels or documents. A person still has
to watch the clip before ticking "nothing private" on the Add a recording page.

Usage:
    .venv/bin/python scripts/privacy_sheet.py [--video media/clip.mp4] [--out proof/privacy_sheet.jpg]
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", default=str(ROOT / "media" / "clip.mp4"))
    ap.add_argument("--out", default=str(ROOT / "proof" / "privacy_sheet.jpg"))
    ap.add_argument("--tile", type=int, default=384, help="tile width in pixels")
    ap.add_argument("--cols", type=int, default=10)
    args = ap.parse_args()

    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        print(f"Cannot open {args.video}", file=sys.stderr)
        return 1
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    duration = total / fps if total else 0.0

    try:
        import mediapipe as mp
        detector = mp.solutions.face_detection.FaceDetection(model_selection=1, min_detection_confidence=0.6)
        finder = "MediaPipe face detector"

        def faces(img) -> int:
            res = detector.process(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
            return len(res.detections or [])
    except Exception:  # no MediaPipe: older, noisier finder
        front = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        side = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_profileface.xml")
        finder = "OpenCV Haar face finder (noisy)"

        def faces(img) -> int:
            g = cv2.equalizeHist(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY))
            min_size = (max(40, img.shape[1] // 25),) * 2
            n = 0
            for c in (front, side):
                n += len(c.detectMultiScale(g, scaleFactor=1.1, minNeighbors=6, minSize=min_size))
            n += len(side.detectMultiScale(cv2.flip(g, 1), scaleFactor=1.1, minNeighbors=6, minSize=min_size))
            return n

    seconds = int(duration) if duration else 0
    tiles, flagged, checked = [], [], 0
    for sec in range(seconds):
        hit = False
        tile_img = None
        for half in (0.0, 0.5):
            cap.set(cv2.CAP_PROP_POS_MSEC, (sec + half) * 1000.0)
            ok, frame = cap.read()
            if not ok:
                continue
            checked += 1
            if faces(frame):
                hit = True
            if tile_img is None:
                tile_img = frame
        if tile_img is None:
            continue
        h = int(tile_img.shape[0] * args.tile / tile_img.shape[1])
        t = cv2.resize(tile_img, (args.tile, h), interpolation=cv2.INTER_AREA)
        label = f"{sec // 60}:{sec % 60:02d}"
        cv2.rectangle(t, (0, 0), (74, 26), (0, 0, 0), -1)
        cv2.putText(t, label, (6, 19), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1, cv2.LINE_AA)
        if hit:
            flagged.append(sec)
            cv2.rectangle(t, (0, 0), (t.shape[1] - 1, t.shape[0] - 1), (40, 40, 220), 6)
        tiles.append(t)
    cap.release()

    if not tiles:
        print("No frames read.", file=sys.stderr)
        return 1
    th, tw = tiles[0].shape[:2]
    rows = (len(tiles) + args.cols - 1) // args.cols
    sheet = np.full((rows * (th + 6) + 6, args.cols * (tw + 6) + 6, 3), 245, np.uint8)
    for i, t in enumerate(tiles):
        r, c = divmod(i, args.cols)
        y, x = 6 + r * (th + 6), 6 + c * (tw + 6)
        sheet[y:y + t.shape[0], x:x + t.shape[1]] = t[:th, :tw]
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out), sheet, [cv2.IMWRITE_JPEG_QUALITY, 85])

    print(f"{finder}: checked {checked} frames over {duration:.1f} s. Sheet: {out} ({len(tiles)} tiles, one per second)")
    if flagged:
        print("Possible faces (red outline) at: " + ", ".join(f"{s // 60}:{s % 60:02d}" for s in flagged))
    else:
        print("The face finder flagged nothing.")
    print("Still needed: a person looks for faces, logos, screens, labels and documents, then ticks the check.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
