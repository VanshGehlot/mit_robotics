"""Retarget the worker's 3D hands onto two simple two finger grippers.

Reads data/hands3d.json (metric 3D hand points from the calibrated stereo
pair) and writes data/robot.json: for each hand and each frame where that
hand was measured, where a gripper would sit, which way it points, and how
wide it would open.

This is a retargeting of his hand motion. It is not robot data and no robot
is trained from it here. Frames where a hand was not measured get nothing.

    .venv/bin/python scripts/robot_twin.py
"""
import argparse
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

WRIST, THUMB_TIP, INDEX_MCP, INDEX_TIP, MIDDLE_MCP, PINKY_MCP = 0, 4, 5, 8, 9, 17
GRIPPER_MAX_M = 0.09      # widest opening we draw
SMOOTH = 5                # centred window, in frames, only over frames where the hand was seen
AXIS_MIN_WIDTH_M = 0.015  # below this the thumb to index direction is too noisy to trust


def sub(a, b): return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
def add(a, b): return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
def mul(a, k): return [a[0] * k, a[1] * k, a[2] * k]
def dot(a, b): return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
def cross(a, b): return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
def norm(a): return math.sqrt(dot(a, a))


def unit(a):
    n = norm(a)
    return [a[0] / n, a[1] / n, a[2] / n] if n > 1e-9 else None


def ortho(v, z):
    """v with its z component removed, as a unit vector."""
    return unit(sub(v, mul(z, dot(v, z))))


def percentile(values, q):
    v = sorted(values)
    if not v:
        return None
    k = (len(v) - 1) * q
    lo, hi = math.floor(k), math.ceil(k)
    return v[lo] + (v[hi] - v[lo]) * (k - lo)


def r4(v): return [round(x, 4) for x in v]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hands3d", default=str(ROOT / "data" / "hands3d.json"))
    ap.add_argument("--out", default=str(ROOT / "data" / "robot.json"))
    args = ap.parse_args()

    src = json.loads(Path(args.hands3d).read_text())
    fps = src.get("fps") or 30
    total = src.get("frames_total") or len(src.get("frames", []))

    # side -> frame -> 21 points
    seen = {"left": {}, "right": {}}
    times = {}
    for f in src.get("frames", []):
        times[f["frame"]] = f["t"]
        for h in f.get("hands", []):
            if h.get("side") in seen and len(h.get("points") or []) == 21:
                seen[h["side"]][f["frame"]] = h["points"]

    half = SMOOTH // 2
    out_frames = {}
    tcps = []
    for side, by_frame in seen.items():
        last_x = None
        for fr in sorted(by_frame):
            window = [by_frame[k] for k in range(fr - half, fr + half + 1) if k in by_frame]
            pts = [[sum(w[i][a] for w in window) / len(window) for a in range(3)] for i in range(21)]
            tcp = mul(add(pts[THUMB_TIP], pts[INDEX_TIP]), 0.5)
            width = norm(sub(pts[INDEX_TIP], pts[THUMB_TIP]))
            z = unit(sub(tcp, pts[WRIST])) or unit(sub(pts[MIDDLE_MCP], pts[WRIST]))
            if z is None:
                continue
            x = None
            if width >= AXIS_MIN_WIDTH_M:
                x = ortho(sub(pts[INDEX_TIP], pts[THUMB_TIP]), z)
            if x is None and last_x is not None:
                x = ortho(last_x, z)
            if x is None:
                x = ortho(sub(pts[INDEX_MCP], pts[PINKY_MCP]), z)
            if x is None:
                continue
            if last_x is not None and dot(x, last_x) < 0:
                x = mul(x, -1)  # keep the jaws from flipping between frames
            last_x = x
            y = cross(z, x)
            out_frames.setdefault(fr, []).append({
                "side": side,
                "tcp": r4(tcp),
                "x": r4(x), "y": r4(y), "z": r4(z),
                "width": round(min(width, GRIPPER_MAX_M), 4),
            })
            tcps.append(tcp)

    frames = [{"t": times[fr], "frame": fr, "hands": sorted(hs, key=lambda h: h["side"])}
              for fr, hs in sorted(out_frames.items())]
    centre = [percentile([p[a] for p in tcps], 0.5) for a in range(3)] if tcps else [0, 0, 0.3]
    grid_z = percentile([p[2] for p in tcps], 0.95) if tcps else 0.35

    doc = {
        "units": "metres",
        "frame": src.get("frame") or "left camera",
        "fps": fps,
        "frames_total": total,
        "method": (
            "Two finger gripper pose per hand from the 3D hand points. Tool point = midpoint of thumb tip "
            "and index tip. Opening = thumb tip to index tip distance, capped at "
            f"{GRIPPER_MAX_M * 100:.0f} cm. Approach axis = wrist to tool point. Jaw axis = thumb tip to "
            "index tip, kept from the last good frame when the fingers are closed. Points averaged over "
            f"{SMOOTH} frames, only frames where that hand was measured."
        ),
        "smoothing_frames": SMOOTH,
        "gripper_max_m": GRIPPER_MAX_M,
        "source": "hands3d.json",
        "limits": [
            "A retargeting of human hand motion, not robot data.",
            "No robot was trained or run.",
            "No force, touch or object pose.",
        ],
        "scene": {"centre": r4(centre), "grid_z": round(grid_z, 4)},
        "frames": frames,
    }
    Path(args.out).write_text(json.dumps(doc, separators=(",", ":")))
    widths = [h["width"] for f in frames for h in f["hands"]]
    print(f"wrote {args.out}: {len(frames)} of {total} frames, {len(widths)} gripper poses")
    print(f"opening cm: median {percentile(widths, 0.5) * 100:.1f}, 10th {percentile(widths, 0.1) * 100:.1f}, "
          f"90th {percentile(widths, 0.9) * 100:.1f}; centre {r4(centre)}; grid_z {grid_z:.3f}")


if __name__ == "__main__":
    main()
