"""Metric 3D hand points from the stereo pair, run fully on this machine.

Takes MediaPipe's 2D hand points from both eyes of the same stereo clip and
triangulates them with the rig's own Kalibr calibration. Points come out in
metres in the left camera's frame (x right, y down, z forward). The camera is
on the worker's head, so this is a head frame, not a world frame.

A hand is saved only when both eyes saw it, the 3D points project back into
both images within --max-err pixels, and the hand sits at a believable
distance. Nothing is smoothed, filled in or invented.

    # right-eye 2D points first (left eye is data/hands.json already):
    ffmpeg -i <stereo_2560x800.mp4> -vf crop=1280:800:1280:0 -an right.mp4
    .venv/bin/python scripts/hands.py --video right.mp4 --out hands_right.json
    # then:
    .venv/bin/python scripts/hands3d.py --right hands_right.json
"""
from __future__ import annotations

import argparse
import itertools
import json
import statistics
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent

# MediaPipe landmark ids used for the bone-length sanity check.
BONES = {
    "wrist to index knuckle": (0, 5),
    "wrist to middle knuckle": (0, 9),
    "index knuckle to tip": (5, 8),
    "index knuckle to pinky knuckle": (5, 17),
}


def load_kalibr(path: Path) -> dict:
    """Read the small YAML subset Kalibr writes (no PyYAML needed)."""
    cams: dict = {}
    cur = key = None
    for raw in path.read_text().splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        if not line.startswith(" ") and line.endswith(":"):
            cur, key = line[:-1], None
            cams[cur] = {}
            continue
        s = line.strip()
        if s.startswith("- ["):
            cams[cur][key].append([float(x) for x in s[3:-1].split(",")])
            continue
        k, _, v = s.partition(":")
        v = v.strip()
        if v == "":
            key = k
            cams[cur][k] = []
        elif v.startswith("["):
            cams[cur][k] = [float(x) for x in v[1:-1].split(",")]
        else:
            cams[cur][k] = v
    return cams


def camera(c: dict):
    fu, fv, pu, pv = c["intrinsics"]
    K = np.array([[fu, 0, pu], [0, fv, pv], [0, 0, 1]], dtype=np.float64)
    if c.get("distortion_model") not in ("plumb_bob", "radtan"):
        raise SystemExit(f"Unsupported distortion model: {c.get('distortion_model')}")
    D = np.array(c["distortion_coeffs"], dtype=np.float64)
    W, H = (int(x) for x in c["resolution"])
    return K, D, W, H


def by_frame(doc: dict) -> dict:
    return {f["frame"]: f for f in doc["frames"]}


def to_pixels(points, W, H) -> np.ndarray:
    return np.array(points, dtype=np.float64)[:, :2] * np.array([W, H], dtype=np.float64)


def triangulate(uv0, uv1, K0, D0, K1, D1, R, t):
    p0 = cv2.undistortPoints(uv0.reshape(-1, 1, 2), K0, D0).reshape(-1, 2)
    p1 = cv2.undistortPoints(uv1.reshape(-1, 1, 2), K1, D1).reshape(-1, 2)
    P0 = np.hstack([np.eye(3), np.zeros((3, 1))])
    P1 = np.hstack([R, t.reshape(3, 1)])
    Xh = cv2.triangulatePoints(P0, P1, p0.T, p1.T)
    X = (Xh[:3] / Xh[3]).T
    r0, _ = cv2.projectPoints(X, np.zeros(3), np.zeros(3), K0, D0)
    rvec1, _ = cv2.Rodrigues(R)
    r1, _ = cv2.projectPoints(X, rvec1, t, K1, D1)
    err = (np.linalg.norm(r0.reshape(-1, 2) - uv0, axis=1)
           + np.linalg.norm(r1.reshape(-1, 2) - uv1, axis=1)) / 2
    return X, float(err.mean())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--left", default=str(ROOT / "data" / "hands.json"))
    ap.add_argument("--right", required=True, help="MediaPipe output for the right eye")
    ap.add_argument("--calib", default=str(ROOT / "media" / "source" / "calibration.yaml"))
    ap.add_argument("--out", default=str(ROOT / "data" / "hands3d.json"))
    ap.add_argument("--max-err", type=float, default=6.0,
                    help="mean reprojection error limit, in full-resolution pixels")
    ap.add_argument("--min-z", type=float, default=0.10)
    ap.add_argument("--max-z", type=float, default=1.20)
    args = ap.parse_args()

    cal = load_kalibr(Path(args.calib))
    K0, D0, W0, H0 = camera(cal["cam0"])
    K1, D1, W1, H1 = camera(cal["cam1"])
    T = np.array(cal["cam1"]["T_cn_cnm1"], dtype=np.float64)
    R, t = T[:3, :3], T[:3, 3]

    left = json.loads(Path(args.left).read_text())
    right = json.loads(Path(args.right).read_text())
    if left.get("frames_total") != right.get("frames_total"):
        raise SystemExit("Left and right files cover different frame counts.")
    rmap = by_frame(right)

    out_frames = []
    kept = 0
    rejected = {"seen in one eye only": 0, "reprojection error": 0, "implausible depth": 0}
    errs, depths = [], {"left": [], "right": []}
    bones = {name: [] for name in BONES}

    for lf in left["frames"]:
        rf = rmap.get(lf["frame"])
        lhands = lf["hands"]
        rhands = rf["hands"] if rf else []
        if not rhands:
            rejected["seen in one eye only"] += len(lhands)
            continue
        # Pair hands by geometry, not by the right eye's left/right label:
        # try every assignment and keep the one that reprojects best.
        best = None
        n = min(len(lhands), len(rhands))
        for li in itertools.permutations(range(len(lhands)), n):
            for ri in itertools.permutations(range(len(rhands)), n):
                pairs = []
                total = 0.0
                for a, b in zip(li, ri):
                    uv0 = to_pixels(lhands[a]["points"], W0, H0)
                    uv1 = to_pixels(rhands[b]["points"], W1, H1)
                    X, e = triangulate(uv0, uv1, K0, D0, K1, D1, R, t)
                    pairs.append((a, X, e))
                    total += e
                if best is None or total < best[0]:
                    best = (total, pairs)
        rejected["seen in one eye only"] += len(lhands) - n
        hands_out = []
        for a, X, e in best[1]:
            side = lhands[a]["side"]
            if e > args.max_err:
                rejected["reprojection error"] += 1
                continue
            z = X[:, 2]
            if z.min() < args.min_z or z.max() > args.max_z:
                rejected["implausible depth"] += 1
                continue
            kept += 1
            errs.append(e)
            depths[side].append(float(np.median(z)))
            for name, (i, j) in BONES.items():
                bones[name].append(float(np.linalg.norm(X[i] - X[j])))
            hands_out.append({
                "side": side,
                "reproj_px": round(e, 2),
                "points": [[round(float(v), 4) for v in p] for p in X],
            })
        if hands_out:
            out_frames.append({"t": lf["t"], "frame": lf["frame"], "hands": hands_out})

    doc = {
        "units": "metres",
        "frame": ("left camera (cam0) optical frame: x right, y down, z forward. "
                  "The camera is head mounted, so this is not a world frame."),
        "points": "21 MediaPipe hand landmarks per hand, same order as hands.json",
        "method": ("MediaPipe 2D points from both eyes, undistorted and triangulated "
                   "with the rig's Kalibr stereo calibration. Hands paired across eyes "
                   "by lowest reprojection error. No smoothing, no filling in."),
        "sources": {
            "left_2d": Path(args.left).name,
            "right_2d": "MediaPipe on the right eye of the same stereo clip",
            "calibration": "media/source/calibration.yaml (Kalibr camchain-imu, 1920x1200 per eye)",
        },
        "limits": {"max_reproj_px": args.max_err, "z_range_m": [args.min_z, args.max_z]},
        "fps": left.get("fps"),
        "frames_total": left.get("frames_total"),
        "frames_with_3d": len(out_frames),
        "hands_kept": kept,
        "hands_rejected": rejected,
        "frames": out_frames,
    }
    Path(args.out).write_text(json.dumps(doc, separators=(",", ":")))

    def med(v):
        return statistics.median(v) if v else float("nan")

    total = left.get("frames_total") or 1
    print(f"3D hands in {len(out_frames)} of {total} frames "
          f"({100 * len(out_frames) / total:.0f}%); kept {kept} hands; rejected {rejected}")
    print(f"Reprojection error: median {med(errs):.2f} px (full-res), "
          f"90th pct {np.percentile(errs, 90):.2f} px")
    for side in ("left", "right"):
        if depths[side]:
            print(f"{side} hand distance from camera: median {100 * med(depths[side]):.1f} cm")
    print("Bone lengths (median, and spread as 10th to 90th percentile):")
    for name, v in bones.items():
        if v:
            p10, p90 = np.percentile(v, [10, 90])
            print(f"  {name}: {100 * med(v):.1f} cm ({100 * p10:.1f} to {100 * p90:.1f})")
    print(f"Wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
