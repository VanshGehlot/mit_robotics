#!/usr/bin/env python3
"""Make the learner's table video: his real hands cut out on black.

The video keeps only the pixels of his hands, with soft edges, on black. It
holds no coordinates: the 2D landmarks in hands.json are used here, on this
laptop, only to shape the mask, and they are not written into the output.

Also writes a small info file next to it with the video size and one scale
number (metres per pixel at the hands), so the table view can show the hands
life size. That number is a median over the clip, not a hand position.

    .venv/bin/python scripts/hands_cutout.py
    .venv/bin/python scripts/hands_cutout.py --video media/recordings/<id>/clip.mp4 \\
        --hands data/recordings/<id>/hands.json --hands3d data/recordings/<id>/hands3d.json \\
        --out media/recordings/<id>/hands_cutout.mp4
"""
import argparse
import json
import math
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
BONES = [(0, 1), (1, 2), (2, 3), (3, 4), (0, 5), (5, 6), (6, 7), (7, 8), (5, 9), (9, 10), (10, 11), (11, 12),
         (9, 13), (13, 14), (14, 15), (15, 16), (13, 17), (0, 17), (17, 18), (18, 19), (19, 20)]
PALM = [0, 1, 2, 5, 9, 13, 17]
HOLD = 3          # frames a mask is kept when the tracker drops a hand
SMOOTH = 0.35     # share of the previous mask, against flicker
FREEZE_S = 1.0    # a longer drop: hold the last good picture this long, never a black frame
FADE_OUT_S = 0.5  # after that his hands are really gone, so fade to black
CROSS_S = 0.2     # when the tracker finds his hands again, fade from the held picture to the new one
WORK_PAD = 0.9    # work area steps: how far past his hands the picture reaches, in palm sizes


def load_2d(path: Path, w: int, h: int) -> dict:
    d = json.loads(path.read_text())
    out = {}
    for f in d.get("frames", []):
        hands = []
        for hd in f.get("hands", []):
            pts = hd.get("points") or []
            if len(pts) >= 21:
                hands.append(np.array([[p[0] * w, p[1] * h] for p in pts[:21]], dtype=np.float32))
        if hands:
            out[int(f["frame"])] = hands
    return out


def load_sides(path: Path, w: int, h: int) -> dict:
    """frame -> {side: 21x2 points in source pixels}"""
    d = json.loads(path.read_text())
    out = {}
    for f in d.get("frames", []):
        by = {}
        for hd in f.get("hands", []):
            pts = hd.get("points") or []
            if len(pts) >= 21 and hd.get("side") in ("left", "right"):
                by[hd["side"]] = np.array([[p[0] * w, p[1] * h] for p in pts[:21]], dtype=np.float32)
        if by:
            out[int(f["frame"])] = by
    return out


def scale_from_3d(path2: Path, path3: Path, w: int, h: int) -> float | None:
    """Metres per pixel at the hands: 3D palm width over 2D palm width, median."""
    if not path3.exists():
        return None
    d3 = json.loads(path3.read_text())
    two = json.loads(path2.read_text()) if path2.exists() else None
    side2 = {}
    if two:
        for f in two.get("frames", []):
            for hd in f.get("hands", []):
                if len(hd.get("points") or []) >= 21:
                    side2[(int(f["frame"]), hd.get("side"))] = hd["points"]
    ratios = []
    for f in d3.get("frames", []):
        for hd in f.get("hands", []):
            p = hd.get("points") or []
            q = side2.get((int(f["frame"]), hd.get("side")))
            if len(p) < 21 or not q:
                continue
            m = math.dist(p[5], p[17])
            px = math.dist((q[5][0] * w, q[5][1] * h), (q[17][0] * w, q[17][1] * h))
            if px > 8 and 0.03 < m < 0.15:
                ratios.append(m / px)
    if len(ratios) < 20:
        return None
    ratios.sort()
    return ratios[len(ratios) // 2]


def hand_mask(mask: np.ndarray, pts: np.ndarray) -> float:
    """Paint one hand into mask (float 0..1). Returns its palm width in px."""
    palm_w = float(np.linalg.norm(pts[5] - pts[17]))
    palm_l = float(np.linalg.norm(pts[0] - pts[9]))
    size = max(palm_w, palm_l * 0.8, 6.0)
    finger = max(3, int(round(size * 0.25)))
    m8 = np.zeros(mask.shape, dtype=np.uint8)
    # palm, with a short wrist stub so the hand does not end in a hard line
    wrist_dir = pts[0] - pts[9]
    n = np.linalg.norm(wrist_dir)
    stub = []
    if n > 1:
        wrist_dir = wrist_dir / n
        side = np.array([-wrist_dir[1], wrist_dir[0]])
        c = pts[0] + wrist_dir * size * 0.35
        stub = [c + side * size * 0.32, c - side * size * 0.32]
    hull = cv2.convexHull(np.array([pts[i] for i in PALM] + stub, dtype=np.float32).astype(np.int32))
    cv2.fillConvexPoly(m8, hull, 255, lineType=cv2.LINE_AA)
    for a, b in BONES:
        cv2.line(m8, tuple(int(v) for v in pts[a]), tuple(int(v) for v in pts[b]), 255, finger, cv2.LINE_AA)
    for i in (4, 8, 12, 16, 20):
        cv2.circle(m8, tuple(int(v) for v in pts[i]), int(finger * 0.55), 255, -1, cv2.LINE_AA)
    np.maximum(mask, m8.astype(np.float32) / 255.0, out=mask)
    return size


def work_area(mask: np.ndarray, hands: list, size: float) -> None:
    """Widen the mask to the place he is working, so the part and the tool in
    his hands stay in the picture: the area between and around his hands."""
    pts = np.vstack(hands).astype(np.int32)
    hull = cv2.convexHull(pts)
    m8 = np.zeros(mask.shape, dtype=np.uint8)
    cv2.fillConvexPoly(m8, hull, 255, lineType=cv2.LINE_AA)
    cv2.polylines(m8, [hull], True, 255, max(3, int(size * WORK_PAD * 2)), cv2.LINE_AA)
    np.maximum(mask, m8.astype(np.float32) / 255.0, out=mask)


PALM_IDS = (0, 5, 9, 13, 17)


def palm_c(pts: np.ndarray) -> np.ndarray:
    return np.asarray(pts, dtype=np.float64)[list(PALM_IDS)].mean(axis=0)


class Tools:
    """Hand-traced keyframes for the part and the tool in his hands (see
    data/tools_keyframes.json). Each keyframe shape is stored relative to the
    hand that holds it, so between keyframes it moves with that hand, and the
    two neighbouring keyframes are blended. Without a hand nearby it falls back
    to plain interpolation between the keyframes."""

    def __init__(self, path: Path, hands: dict, fps: float, n: int):
        d = json.loads(path.read_text())
        self.fps, self.n = fps, n
        self.shaft = int(d.get("shaft_px", 9))
        self.handle = int(d.get("handle_px", 24))
        self.hands = hands
        self.block = [self._key(k, {"q": np.array(k["q"], float)}) for k in d.get("block", [])]
        self.driver = [self._key(k, {p: np.array(k[p], float) for p in ("tip", "mid", "end")}) for k in d.get("driver", [])]

    def _hands_near(self, f: int):
        for df in (0, -1, 1, -2, 2, -3, 3, -5, 5):
            hs = self.hands.get(f + df)
            if hs:
                return hs
        return []

    def _key(self, k: dict, pts: dict) -> dict:
        f = int(round(k["t"] * self.fps))
        hs = self._hands_near(f)
        key = {"f": f, "pts": pts, "anchor": {}}
        for name, arr in pts.items():
            c = arr.reshape(-1, 2).mean(axis=0)
            if hs:
                pc = min((palm_c(h) for h in hs), key=lambda q: float(np.linalg.norm(q - c)))
                key["anchor"][name] = pc
        return key

    def _place(self, key: dict, i: int, name: str, want: np.ndarray):
        """Key shape `name` moved with the hand nearest to `want` in frame i, or None."""
        hs = self.hands.get(i) or []
        a = key["anchor"].get(name)
        if a is None or not hs:
            return None
        pc = min((palm_c(h) for h in hs), key=lambda q: float(np.linalg.norm(q - want)))
        if np.linalg.norm(pc - want) > 220:
            return None
        return key["pts"][name] + (pc - a)

    def _at(self, keys: list, i: int):
        if not keys or i < keys[0]["f"] or i > keys[-1]["f"] + int(self.fps * 0.2):
            return None
        j = 0
        while j + 1 < len(keys) and keys[j + 1]["f"] <= i:
            j += 1
        a = keys[j]
        b = keys[j + 1] if j + 1 < len(keys) else a
        w = 0.0 if b is a else (i - a["f"]) / max(1, b["f"] - a["f"])
        w = min(1.0, max(0.0, w))
        res = {}
        for name in a["pts"]:
            plain = a["pts"][name] * (1 - w) + b["pts"][name] * w
            if name in a["anchor"] and name in b["anchor"]:
                pa = a["anchor"][name] * (1 - w) + b["anchor"][name] * w
                pa_a = self._place(a, i, name, pa)
                pa_b = self._place(b, i, name, pa)
                if pa_a is not None and pa_b is not None:
                    res[name] = pa_a * (1 - w) + pa_b * w
                    continue
            res[name] = plain
        return res

    def _held(self, i: int, pts: np.ndarray) -> bool:
        """Only draw a part or tool while a tracked hand is right there, so a
        shape never floats on its own when the tracker loses his hand."""
        hs = self.hands.get(i) or []
        c = np.asarray(pts, float).reshape(-1, 2).mean(axis=0)
        return any(np.linalg.norm(palm_c(h) - c) < 170 for h in hs)

    def paint(self, mask: np.ndarray, i: int) -> bool:
        m8 = np.zeros(mask.shape, dtype=np.uint8)
        did = False
        blk = self._at(self.block, i)
        if blk and not self._held(i, blk["q"]):
            blk = None
        if blk:
            cv2.fillConvexPoly(m8, blk["q"].astype(np.int32), 255, lineType=cv2.LINE_AA)
            did = True
        drv = self._at(self.driver, i)
        if drv and not (self._held(i, drv["tip"]) or self._held(i, drv["end"])):
            drv = None
        if drv:
            tip, mid, end = (tuple(int(v) for v in drv[p]) for p in ("tip", "mid", "end"))
            cv2.line(m8, tip, mid, 255, self.shaft, cv2.LINE_AA)
            cv2.line(m8, mid, end, 255, self.handle, cv2.LINE_AA)
            cv2.circle(m8, end, self.handle // 2, 255, -1, cv2.LINE_AA)
            did = True
        if did:
            np.maximum(mask, m8.astype(np.float32) / 255.0, out=mask)
        return did


OUT_W, OUT_H = 1280, 800
OUT_MPP = 0.001      # output scale: 1 mm per pixel, so the frame is 128 x 80 cm of table
ASSUMED_PALM_M = 0.08  # only when a clip has no stereo 3D: a typical adult palm width
PALM_LEN_M = 0.095     # steady hold: a typical adult wrist-to-middle-knuckle length


def gauss_smooth(x: np.ndarray, sigma: float) -> np.ndarray:
    """Fill gaps by straight lines, then a Gaussian blur along time."""
    x = x.astype(np.float64).copy()
    ok = np.isfinite(x)
    if not ok.any():
        return x
    idx = np.arange(len(x))
    x[~ok] = np.interp(idx[~ok], idx[ok], x[ok])
    r = max(1, int(sigma * 3))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    pad = np.pad(x, r, mode="edge")
    return np.convolve(pad, k, mode="valid")


def track(hands_px: dict, sides: dict, path3: Path, path2: Path, n: int, w: int, h: int, fps: float):
    """Per frame: where his hands are (source px) and metres per source px.

    The centre follows both hands. When one hand drops out, the other hand's
    usual offset from the centre stands in, so the picture does not jump.
    Both tracks are smoothed over about a second: his hands still move on the
    table, but the head camera's drift is taken out.
    """
    cx = np.full(n, np.nan); cy = np.full(n, np.nan)
    off = {"left": None, "right": None}
    for f in range(n):
        by = sides.get(f) or {}
        pos = {sd: pts.mean(axis=0) for sd, pts in by.items()}
        if "left" in pos and "right" in pos:
            c = (pos["left"] + pos["right"]) / 2
            for sd in ("left", "right"):
                o = pos[sd] - c
                off[sd] = o if off[sd] is None else off[sd] * 0.9 + o * 0.1
        elif len(pos) == 1:
            sd, p = next(iter(pos.items()))
            c = p - off[sd] if off.get(sd) is not None else p
        else:
            continue
        cx[f], cy[f] = c
    # metres per source pixel, per frame, from the stereo palm width
    mpp = np.full(n, np.nan)
    source = "assumed"
    if path3.exists():
        d3 = json.loads(path3.read_text())
        for fr in d3.get("frames", []):
            f = int(fr["frame"])
            if f >= n:
                continue
            rs = []
            for hd in fr.get("hands", []):
                p = hd.get("points") or []
                q = (sides.get(f) or {}).get(hd.get("side"))
                if len(p) < 21 or q is None:
                    continue
                px = float(np.linalg.norm(q[5] - q[17]))
                m = math.dist(p[5], p[17])
                if px > 8 and 0.03 < m < 0.15:
                    rs.append(m / px)
            if rs:
                mpp[f] = float(np.median(rs))
        if np.isfinite(mpp).sum() >= 30:
            source = "stereo"
    if source == "assumed":
        mpp[:] = np.nan
        for f in range(n):
            pw = [float(np.linalg.norm(pts[5] - pts[17])) for pts in (sides.get(f) or {}).values()]
            pw = [x for x in pw if x > 8]
            if pw:
                mpp[f] = ASSUMED_PALM_M / float(np.median(pw))
    if not np.isfinite(cx).any():
        cx[:] = w / 2; cy[:] = h / 2
    if not np.isfinite(mpp).any():
        mpp[:] = OUT_MPP
    # robust: clip scale outliers before smoothing
    fin = mpp[np.isfinite(mpp)]
    lo, hi = np.percentile(fin, 5), np.percentile(fin, 95)
    mpp = np.where(np.isfinite(mpp), np.clip(mpp, lo, hi), np.nan)
    return gauss_smooth(cx, fps * 0.3), gauss_smooth(cy, fps * 0.3), gauss_smooth(mpp, fps * 0.4), source


def camera_motion(video: str, hands: dict, n: int, w: int, h: int):
    """How the head camera moved, from the table behind his hands.

    For every frame, a similarity transform (move, turn, zoom) from the frame
    before, found by optical flow on the background only: his hands, a margin
    around them and the bottom of the picture (his arms and lap) are masked
    out, and RANSAC drops anything else that moves. Chained together they give
    C[t]: first-frame ("table") pixels -> frame t pixels. Returns n 3x3 arrays.
    """
    ds = 640.0 / w
    sw, sh = int(round(w * ds)), int(round(h * ds))
    cap = cv2.VideoCapture(video)
    C = [np.eye(3)]
    prev = prev_mask = None
    i = 0
    while i < n:
        ok, frame = cap.read()
        if not ok:
            break
        g = cv2.cvtColor(cv2.resize(frame, (sw, sh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        mask = np.full((sh, sw), 255, np.uint8)
        mask[int(sh * 0.78):, :] = 0
        for pts in hands.get(i, []) or []:
            q = (pts * ds).astype(np.float32)
            size = max(float(np.linalg.norm(q[5] - q[17])), float(np.linalg.norm(q[0] - q[9])), 4.0)
            hull = cv2.convexHull(q.astype(np.int32))
            cv2.fillConvexPoly(mask, hull, 0)
            cv2.polylines(mask, [hull], True, 0, int(size * 1.4) | 1)
        if prev is not None:
            A = None
            p0 = cv2.goodFeaturesToTrack(prev, maxCorners=400, qualityLevel=0.01, minDistance=7, mask=prev_mask)
            if p0 is not None and len(p0) >= 20:
                p1, st, _ = cv2.calcOpticalFlowPyrLK(prev, g, p0, None, winSize=(21, 21), maxLevel=3)
                good = st.reshape(-1) == 1
                if good.sum() >= 15:
                    A, inl = cv2.estimateAffinePartial2D(p0[good], p1[good], method=cv2.RANSAC,
                                                         ransacReprojThreshold=1.5, maxIters=2000, confidence=0.99)
                    if A is not None and (inl is None or inl.sum() < 12):
                        A = None
            if A is None:
                A = np.array([[1, 0, 0], [0, 1, 0]], dtype=np.float64)
            A = A.astype(np.float64)
            A[:, 2] /= ds  # back to full-size pixels
            C.append(np.vstack([A, [0, 0, 1]]) @ C[-1])
        prev, prev_mask = g, mask
        i += 1
    cap.release()
    while len(C) < n:
        C.append(C[-1].copy())
    return C


def step_ranges(labels_path: Path, n: int, fps: float):
    try:
        d = json.loads(labels_path.read_text())
        out = []
        for s in d.get("steps", []):
            a, b = int(round(float(s["start"]) * fps)), int(round(float(s["end"]) * fps))
            if b > a:
                out.append({"id": s.get("id"), "start": float(s["start"]), "end": float(s["end"]), "a": max(0, a), "b": min(n, b)})
        if out:
            return out
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return [{"id": None, "start": 0.0, "end": n / fps, "a": 0, "b": n}]


def table_hold(video, hands, sides, path3, path2, labels, n, w, h, fps):
    """Lock the table, not the hands: undo the head camera's motion so the
    table stays still and his hands move on it as they really did. Each step
    is centred on where his hands work in that step, with a short glide
    between steps. Returns per-frame 2x3 transforms (source -> output), the
    per-step boxes his hands stay in (output pixels) and the scale source."""
    C = camera_motion(video, hands, n, w, h)
    Cinv = [np.linalg.inv(c) for c in C]
    _, _, mpp, source = track(hands, sides, path3, path2, n, w, h, fps)
    # metres per table pixel: per-frame metres per frame pixel x frame pixels per table pixel
    s = np.array([math.sqrt(abs(np.linalg.det(c[:2, :2]))) for c in C])
    mw = float(np.nanmedian(mpp * s))
    sc = mw / OUT_MPP  # table pixels -> output pixels, so 1 output pixel = 1 mm
    world = {}
    for f, hs in hands.items():
        if f < n:
            pts = np.vstack(hs)
            q = (Cinv[f] @ np.c_[pts, np.ones(len(pts))].T).T[:, :2]
            world[f] = q
    steps = step_ranges(labels, n, fps)
    anchor = np.full((n, 2), np.nan)
    boxes = []
    for st in steps:
        fr = [world[f] for f in range(st["a"], st["b"]) if f in world]
        if fr:
            allp = np.vstack(fr)
            cen = np.array([np.median([x[:, 0].mean() for x in fr]), np.median([x[:, 1].mean() for x in fr])])
            lo, hi = np.percentile(allp, 1, axis=0), np.percentile(allp, 99, axis=0)
            cen = (lo + hi) / 2  # centre the box his hands use in this step
        else:
            cen, lo, hi = None, None, None
        st["cen"], st["lo"], st["hi"] = cen, lo, hi
    last = next((st["cen"] for st in steps if st["cen"] is not None), np.array([w / 2, h / 2]))
    for st in steps:
        if st["cen"] is None:
            st["cen"] = last
        last = st["cen"]
        anchor[st["a"]:st["b"]] = st["cen"]
    ax = gauss_smooth(anchor[:, 0], fps * 0.25)
    ay = gauss_smooth(anchor[:, 1], fps * 0.25)
    M = []
    for f in range(n):
        T = sc * Cinv[f][:2, :]
        T[:, 2] += np.array([OUT_W / 2 - sc * ax[f], OUT_H / 2 - sc * ay[f]])
        M.append(T)
    for st in steps:
        if st["lo"] is None:
            box = [0, 0, OUT_W, OUT_H]
        else:
            lo = (st["lo"] - st["cen"]) * sc + [OUT_W / 2, OUT_H / 2]
            hi = (st["hi"] - st["cen"]) * sc + [OUT_W / 2, OUT_H / 2]
            pad = 0.04 * max(hi[0] - lo[0], hi[1] - lo[1])  # fingers reach a little past the joints
            box = [int(max(0, lo[0] - pad)), int(max(0, lo[1] - pad)), int(min(OUT_W, hi[0] + pad)), int(min(OUT_H, hi[1] + pad))]
        boxes.append({"id": st["id"], "start": st["start"], "end": st["end"], "box": box})
    drift = [float(np.hypot(*(C[f][:2, 2] - C[0][:2, 2]))) for f in range(0, n, max(1, n // 20))]
    print(f"table lock: scale {sc:.3f} out px per table px, camera moved up to {max(drift):.0f} px", flush=True)
    return M, boxes, source


def steady_hold(video, hands, sides, path3, path2, labels, n, w, h, fps):
    """Centre his hands at real size, take out the head camera's tilt, and
    move smoothly. Head turns and nods are removed because the picture follows
    his hands; head tilt (roll) is measured from the table behind his hands
    (optical flow, camera_motion) and turned back. Returns per-frame 2x3
    transforms (source -> output), per-step boxes (output pixels) and the scale source."""
    C = camera_motion(video, hands, n, w, h)
    roll = np.array([math.atan2(c[1, 0], c[0, 0]) for c in C])
    roll = gauss_smooth(roll - np.median(roll), fps * 0.3)
    cx, cy, mpp, source = track(hands, sides, path3, path2, n, w, h, fps)
    cx, cy = gauss_smooth(cx, fps * 0.6), gauss_smooth(cy, fps * 0.6)
    # Size from his palm in each frame, not the stereo depth (too noisy on this
    # lens): wrist to middle knuckle, or the knuckle span, whichever is less
    # foreshortened, median over both hands, then a rolling median over a
    # second. His hands keep one size, about life size (PALM_LEN_M).
    raw = np.full(n, np.nan)
    for f in range(n):
        v = []
        for pts in (sides.get(f) or {}).values():
            v.append(max(float(np.linalg.norm(pts[0] - pts[9])), float(np.linalg.norm(pts[5] - pts[17])) * 1.25))
        if v:
            raw[f] = float(np.median(v))
    half = int(fps * 0.5)
    med = np.array([np.nanmedian(raw[max(0, f - half):f + half + 1]) if np.isfinite(raw[max(0, f - half):f + half + 1]).any()
                    else np.nan for f in range(n)])
    mpp = PALM_LEN_M / gauss_smooth(med, fps * 0.5)
    source = "palm"
    M = []
    for f in range(n):
        sc = float(mpp[f]) / OUT_MPP
        a = -roll[f]
        R = sc * np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]])
        c = np.array([cx[f], cy[f]])
        M.append(np.c_[R, np.array([OUT_W / 2, OUT_H / 2]) - R @ c])
    boxes = []
    for st in step_ranges(labels, n, fps):
        q = [(M[f][:, :2] @ np.vstack(hands[f]).T).T + M[f][:, 2] for f in range(st["a"], st["b"]) if f in hands]
        if q:
            allp = np.vstack(q)
            lo, hi = np.percentile(allp, 2, axis=0), np.percentile(allp, 98, axis=0)
            pad = 0.06 * max(hi[0] - lo[0], hi[1] - lo[1]) + 12  # fingertips and the soft edge reach past the joints
            box = [int(max(0, lo[0] - pad)), int(max(0, lo[1] - pad)), int(min(OUT_W, hi[0] + pad)), int(min(OUT_H, hi[1] + pad))]
        else:
            box = [0, 0, OUT_W, OUT_H]
        boxes.append({"id": st["id"], "start": st["start"], "end": st["end"], "box": box})
    print(f"steady hold: head tilt removed up to {math.degrees(np.abs(roll).max()):.0f} deg", flush=True)
    return M, boxes, source


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--video", default=str(ROOT / "media/clip.mp4"))
    ap.add_argument("--hands", default=str(ROOT / "data/hands.json"))
    ap.add_argument("--hands3d", default=str(ROOT / "data/hands3d.json"))
    ap.add_argument("--out", default=str(ROOT / "media/hands_cutout.mp4"))
    ap.add_argument("--feather", type=float, default=0.18, help="edge softness, as a share of the palm width")
    ap.add_argument("--labels", default=str(ROOT / "data/labels.json"), help="steps, for framing each step")
    ap.add_argument("--out-mpp", type=float, default=0.001,
                    help="output metres per pixel (default 1 mm). Larger fits a wider reach into the frame")
    ap.add_argument("--work-steps", default="",
                    help="step numbers where the part and the tool must stay in the picture, for example 4,5. "
                         "In those steps the cut out keeps the area around his hands, not only his hands")
    ap.add_argument("--tools", default="",
                    help="hand-traced keyframes of the part and tool in his hands (JSON); "
                         "only those pixels are added to his hands, nothing around them")
    ap.add_argument("--dip", default="",
                    help="START:END seconds: fade to black before START and back in after END, hiding a bad patch")
    ap.add_argument("--hold", choices=("steady", "table", "follow"), default="steady",
                    help="steady: centre his hands, real size, head tilt removed, smooth (default); "
                         "table: undo all head motion (needs a narrow lens); follow: the older hand centring")
    args = ap.parse_args()
    global OUT_MPP
    OUT_MPP = args.out_mpp

    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        print(f"Cannot open {args.video}", file=sys.stderr)
        return 1
    w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
    hands = load_2d(Path(args.hands), w, h)
    sides = load_sides(Path(args.hands), w, h)
    boxes = None
    work_ids = {x.strip() for x in args.work_steps.split(",") if x.strip()}
    work_frames = np.zeros(n + 1, dtype=bool)
    for st in step_ranges(Path(args.labels), n, fps):
        if str(st["id"]) in work_ids:
            work_frames[st["a"]:st["b"]] = True
    if args.hold == "steady":
        Ms, boxes, scale_source = steady_hold(args.video, hands, sides, Path(args.hands3d), Path(args.hands),
                                              Path(args.labels), n, w, h, fps)
    elif args.hold == "table":
        Ms, boxes, scale_source = table_hold(args.video, hands, sides, Path(args.hands3d), Path(args.hands),
                                             Path(args.labels), n, w, h, fps)
    else:
        cx, cy, mpp, scale_source = track(hands, sides, Path(args.hands3d), Path(args.hands), n, w, h, fps)
    if boxes:
        grow = int(WORK_PAD * PALM_LEN_M / OUT_MPP)  # the work area reaches this far past his hands
        for b in boxes:
            if str(b["id"]) in work_ids:
                x0, y0, x1, y1 = b["box"]
                b["box"] = [max(0, x0 - grow), max(0, y0 - grow), min(OUT_W, x1 + grow), min(OUT_H, y1 + grow)]
    tools = Tools(Path(args.tools), hands, fps, n) if args.tools else None
    dip = None
    if args.dip:
        a_s, b_s = (float(x) for x in args.dip.split(":"))
        dip = (a_s, b_s, 0.15)

    def dip_k(i: int) -> float:
        if not dip:
            return 1.0
        t_s = i / fps
        a_s, b_s, ramp = dip
        if t_s < a_s - ramp or t_s > b_s + ramp:
            return 1.0
        if a_s <= t_s <= b_s:
            return 0.0
        return (a_s - t_s) / ramp if t_s < a_s else (t_s - b_s) / ramp

    out = Path(args.out)
    tmp = out.with_name(out.stem + ".part.mp4")
    ff = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{OUT_W}x{OUT_H}", "-r", f"{fps}",
         "-i", "-", "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p",
         "-movflags", "+faststart", "-map_metadata", "-1", str(tmp)],
        stdin=subprocess.PIPE)
    prev = np.zeros((h, w), dtype=np.float32)
    last_seen, last_hands = -99, []
    freeze_n, fade_n, cross_n = int(round(FREEZE_S * fps)), max(1, int(round(FADE_OUT_S * fps))), max(1, int(round(CROSS_S * fps)))
    good = None          # the last picture with his hands in it
    gap = 0              # frames since that picture
    cross = 0            # frames left of the fade from the held picture to the new one
    held_frames = 0
    i = shown = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        cur = np.zeros((h, w), dtype=np.float32)
        hs = hands.get(i)
        if hs:
            last_seen, last_hands = i, hs
        elif i - last_seen <= HOLD:
            hs = last_hands
        size = 0.0
        for pts in hs or []:
            size = max(size, hand_mask(cur, pts))
        if size and work_frames[min(i, n)]:
            work_area(cur, hs, size)
        if size and tools is not None:
            tools.paint(cur, i)
        dk = dip_k(i)
        if dk < 1.0:
            cross = 0
        if not size and good is not None:
            # The tracker lost his hands. Hold the last good picture, then fade
            # out if they stay away. The mask memory is kept for when they return.
            gap += 1
            held_frames += 1
            k = 1.0 if gap <= freeze_n else max(0.0, 1.0 - (gap - freeze_n) / fade_n)
            k = k * dk
            out_frame = good if k >= 1.0 else (good.astype(np.float32) * k).astype(np.uint8)
            if gap > HOLD:
                cross = cross_n if k > 0 else 0
            ff.stdin.write(out_frame.tobytes())
            i += 1
            continue
        if size:
            shown += 1
            k = max(3, int(size * args.feather) | 1)
            cur = cv2.GaussianBlur(cur, (0, 0), sigmaX=k / 2.0)
        m = cur * (1 - SMOOTH) + prev * SMOOTH
        prev = m
        comp = (frame.astype(np.float32) * m[:, :, None]).clip(0, 255).astype(np.uint8)
        # hold his hands still: centre them at a fixed real-world scale
        if boxes is not None:
            M = Ms[min(i, len(Ms) - 1)]
        else:
            j = min(i, len(cx) - 1)
            sc = float(mpp[j]) / OUT_MPP
            M = np.array([[sc, 0, OUT_W / 2 - sc * cx[j]], [0, sc, OUT_H / 2 - sc * cy[j]]], dtype=np.float64)
        held = cv2.warpAffine(comp, M, (OUT_W, OUT_H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        if size:
            if cross > 0 and good is not None:
                a = cross / (cross_n + 1.0)   # share of the held picture, falling to 0
                held = cv2.addWeighted(good, a, held, 1.0 - a, 0)
                cross -= 1
            else:
                good = held
            gap = 0
        if dk < 1.0:
            held = (held.astype(np.float32) * dk).astype(np.uint8)
        ff.stdin.write(held.tobytes())
        i += 1
    cap.release()
    ff.stdin.close()
    if ff.wait() != 0:
        print("ffmpeg failed", file=sys.stderr)
        tmp.unlink(missing_ok=True)
        return 1
    tmp.replace(out)
    info = {
        "what": "His hands cut out on black, held still and centred, for the learner's table view. Pixels only: no hand coordinates in the video or in this file.",
        "width": OUT_W, "height": OUT_H, "fps": fps, "frames": i, "frames_with_hands": shown,
        "frames_held": held_frames,
        "tools": bool(args.tools),
        "tools_note": ("In steps 4 and 5 the switch block and the screwdriver were traced by hand every 0.5 s and move "
                       "with his hands in between, so only his hands and what he holds show, nothing around them.") if args.tools else "",
        "dip": args.dip,
        "dip_note": "A short fade to black and back in hides a jump in the source video." if args.dip else "",
        "frames_held_note": "Frames where the hand tracker lost his hands. They show the last good picture, held and then faded, never an empty frame.",
        "work_steps": sorted(work_ids),
        "work_steps_note": "In these steps the cut out keeps the area around his hands too, so the part and the tool stay in the picture.",
        "m_per_px": OUT_MPP,
        "m_per_px_note": ("Fixed output scale: 1 mm per pixel. Each frame was scaled from the stereo palm width so his hands keep their real size."
                          if scale_source == "stereo" else
                          f"About {OUT_MPP * 1000:g} mm per pixel: each frame is scaled so his palm is a typical 9.5 cm, so his hands keep one size. Not measured."
                          if scale_source == "palm" else
                          "Fixed output scale: 1 mm per pixel, but this clip has no usable stereo 3D, so the size assumes an 8 cm palm. Not measured."),
        "scale_source": scale_source,
        "hold": args.hold,
        "hold_note": {"steady": "His hands are centred at real size and move smoothly; the head camera's tilt is turned back "
                                "(optical flow on the table behind his hands), so his head movement does not show.",
                      "table": "The head camera's motion is taken out (optical flow on the table), so the table stays still.",
                      "follow": "Centred on his hands every frame."}[args.hold],
        "steps": boxes or [],
        "steps_note": "Per step, one box (output pixels) his hands stay inside, so the table view can fit them on screen. Not hand positions.",
        "made": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    out.with_suffix(".json").write_text(json.dumps(info, indent=2) + "\n")
    print(f"Wrote {out} ({i} frames, hands in {shown}), scale from {scale_source}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
