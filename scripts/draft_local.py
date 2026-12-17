#!/usr/bin/env python3
"""Draft lesson steps on this laptop from the clip (no network).

Uses scene cuts, hand motion, and (when installed) BLIP captions on cropped
hand regions plus full frames. Writes short imperative English per step.

    .venv/bin/python scripts/draft_local.py --video media/.../clip.mp4 \\
        --labels data/.../labels.json --replace --progress
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeout
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
LANGS = ("th", "my", "km", "lo", "vi", "zh")
BLIP_ID = "Salesforce/blip-image-captioning-base"
BLIP_LOAD_TIMEOUT_S = 25
BLIP_CAPTION_TIMEOUT_S = 25
TARGET_STEPS = (4, 5)

# caption junk to drop before turning text into a step line
JUNK_PHRASES = (
    "a person", "a man", "a woman", "someone", "the person", "an individual",
    "is seen", "in the video", "on a table", "in a room", "in the image",
    "close up of", "close-up of", "there is", "this is", "that is",
    "with his hands", "with her hands", "with their hands",
)
GERUND_TO_IMP = (
    ("opening", "Open"), ("closing", "Close"), ("moving", "Move"), ("holding", "Hold"),
    ("placing", "Place"), ("putting", "Put"), ("pressing", "Press"), ("picking", "Pick up"),
    ("lifting", "Lift"), ("lowering", "Lower"), ("rotating", "Rotate"), ("turning", "Turn"),
    ("twisting", "Twist"), ("screwing", "Screw"), ("tightening", "Tighten"), ("loosening", "Loosen"),
    ("pouring", "Pour"), ("grabbing", "Grab"), ("grasping", "Grasp"), ("sliding", "Slide"),
    ("pushing", "Push"), ("pulling", "Pull"), ("inserting", "Insert"), ("removing", "Remove"),
    ("wiping", "Wipe"), ("cleaning", "Clean"), ("assembling", "Assemble"), ("installing", "Install"),
    ("using", "Use"), ("working", "Work on"), ("handling", "Handle"),
)


def duration_of(video: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(video)],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    return float(out)


def _load_blip_models():
    os.environ.pop("HF_TOKEN", None)
    os.environ.pop("HUGGING_FACE_HUB_TOKEN", None)
    from transformers import BlipForConditionalGeneration, BlipProcessor
    import torch

    proc = BlipProcessor.from_pretrained(BLIP_ID, token=False, use_fast=False)
    model = BlipForConditionalGeneration.from_pretrained(BLIP_ID, token=False)
    model.eval()
    model.to("cpu")
    torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))
    return proc, model, torch


def load_blip():
    if os.environ.get("MUEKRU_DRAFT_BLIP", "").strip().lower() in ("0", "off", "no"):
        return None, None, None
    pool = ThreadPoolExecutor(max_workers=1)
    fut = pool.submit(_load_blip_models)
    try:
        proc, model, torch = fut.result(timeout=BLIP_LOAD_TIMEOUT_S)
        print("Scene caption model ready.", flush=True)
        return proc, model, torch
    except FuturesTimeout:
        print(
            f"Scene model load timed out after {BLIP_LOAD_TIMEOUT_S}s; "
            "describing each step from the video frames instead.",
            file=sys.stderr,
            flush=True,
        )
        return None, None, None
    except Exception as e:
        print(
            f"Scene captions unavailable ({e}). Install torch, transformers, and pillow in .venv; "
            "until then steps are described from the video frames.",
            file=sys.stderr,
            flush=True,
        )
        return None, None, None
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def caption_image(proc, model, torch, bgr: np.ndarray) -> str:
    from PIL import Image

    if bgr is None or bgr.size == 0:
        return ""
    h, w = bgr.shape[:2]
    if max(h, w) > 384:
        scale = 384 / max(h, w)
        bgr = cv2.resize(bgr, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    pil = Image.fromarray(rgb)
    with torch.inference_mode():
        inputs = proc(pil, return_tensors="pt")
        out = model.generate(**inputs, max_new_tokens=20, num_beams=1)
    return proc.decode(out[0], skip_special_tokens=True).strip()


def load_hands_index(path: Path | None) -> dict[int, list]:
    if not path or not path.is_file():
        return {}
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    out: dict[int, list] = {}
    for f in d.get("frames") or []:
        n = int(f.get("frame", -1))
        if n >= 0 and f.get("hands"):
            out[n] = f["hands"]
    return out


def frame_at(cap: cv2.VideoCapture, t: float):
    cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t) * 1000)
    ok, frame = cap.read()
    return frame if ok else None


def crop_hands(frame: np.ndarray, hands: list, pad: float = 0.2) -> np.ndarray | None:
    h, w = frame.shape[:2]
    xs, ys = [], []
    for hd in hands:
        for p in hd.get("points") or []:
            xs.append(float(p[0]) * w)
            ys.append(float(p[1]) * h)
    if not xs:
        return None
    x0, x1 = max(0, int(min(xs) - pad * w)), min(w, int(max(xs) + pad * w))
    y0, y1 = max(0, int(min(ys) - pad * h)), min(h, int(max(ys) + pad * h))
    if x1 - x0 < 32 or y1 - y0 < 32:
        return None
    return frame[y0:y1, x0:x1]


def nearest_hands(index: dict[int, list], frame_i: int, max_back: int = 8) -> list:
    if frame_i in index:
        return index[frame_i]
    for b in range(1, max_back + 1):
        if frame_i - b in index:
            return index[frame_i - b]
        if frame_i + b in index:
            return index[frame_i + b]
    return []


def segment_motion(hands_index: dict[int, list], fps: float, start: float, end: float) -> dict:
    f0, f1 = int(start * fps), max(int(start * fps), int(end * fps) - 1)
    speeds, pinches, centers = [], [], []
    prev_c = None
    for fi in range(f0, f1 + 1):
        hs = hands_index.get(fi)
        if not hs:
            continue
        cx = cy = 0.0
        npt = 0
        pinch = 0.0
        for hd in hs:
            pts = hd.get("points") or []
            if len(pts) < 9:
                continue
            wx, wy = pts[0][0], pts[0][1]
            tx, ty = pts[4][0], pts[4][1]
            ix, iy = pts[8][0], pts[8][1]
            cx += (wx + tx + ix) / 3
            cy += (wy + ty + iy) / 3
            npt += 1
            pinch += ((tx - ix) ** 2 + (ty - iy) ** 2) ** 0.5
        if not npt:
            continue
        cx /= npt
        cy /= npt
        centers.append((cx, cy))
        pinches.append(pinch / npt)
        if prev_c is not None:
            speeds.append(((cx - prev_c[0]) ** 2 + (cy - prev_c[1]) ** 2) ** 0.5)
        prev_c = (cx, cy)
    drift = 0.0
    if len(centers) >= 2:
        drift = ((centers[-1][0] - centers[0][0]) ** 2 + (centers[-1][1] - centers[0][1]) ** 2) ** 0.5
    pinch_delta = (pinches[-1] - pinches[0]) if len(pinches) >= 2 else 0.0
    return {
        "speed": float(np.mean(speeds)) if speeds else 0.0,
        "drift": float(drift),
        "pinch_delta": float(pinch_delta),
        "hands": bool(centers),
    }


def wants_three_phase(hint: str) -> bool:
    h = (hint or "").lower()
    if "bottle" in h or "bottel" in h:
        return True
    return "open" in h and "close" in h


def per_frame_speed(hands_index: dict[int, list], total: int) -> np.ndarray:
    speed = np.zeros(total, dtype=np.float32)
    prev = None
    for fi in range(total):
        hs = hands_index.get(fi)
        if not hs:
            continue
        x = y = 0.0
        n = 0
        for hd in hs:
            pts = hd.get("points") or []
            if len(pts) < 9:
                continue
            wx, wy = pts[0][0], pts[0][1]
            tx, ty = pts[4][0], pts[4][1]
            ix, iy = pts[8][0], pts[8][1]
            x += (wx + tx + ix) / 3
            y += (wy + ty + iy) / 3
            n += 1
        if not n:
            continue
        x /= n
        y /= n
        if prev is not None:
            speed[fi] = ((x - prev[0]) ** 2 + (y - prev[1]) ** 2) ** 0.5
        prev = (x, y)
    return speed


def smooth_series(arr: np.ndarray, radius: int = 7) -> np.ndarray:
    if len(arr) == 0:
        return arr
    r = max(1, radius)
    kernel = np.ones(2 * r + 1, dtype=np.float32) / (2 * r + 1)
    return np.convolve(arr.astype(np.float32), kernel, mode="same")


def round_time(t: float, fps: float) -> float:
    return round(round(t * fps) / fps, 2)


def move_burst_bounds(sm: np.ndarray, fps: float, duration: float) -> tuple[float, float]:
    """Start/end of the move burst: quiet valleys before and after the speed peak."""
    total = len(sm)
    if total == 0 or float(sm.max()) <= 0:
        return duration / 3, 2 * duration / 3
    peak = int(np.argmax(sm))
    peak_v = float(sm[peak])
    quiet = max(0.008, 0.22 * peak_v)
    min_seg = max(0.5, duration * 0.08)
    back = max(0, peak - int(5 * fps))
    t1 = min_seg
    for i in range(peak, back, -1):
        if float(sm[i]) <= quiet:
            t1 = max(min_seg, (i + 1) / fps)
            break
    fwd = min(total - 1, peak + int(5 * fps))
    t2 = duration - min_seg
    for i in range(peak, fwd):
        if float(sm[i]) <= quiet:
            t2 = min(duration - min_seg, i / fps)
            break
    if t2 - t1 < min_seg:
        t1 = max(min_seg, peak / fps - min_seg * 0.5)
        t2 = min(duration - min_seg, t1 + max(min_seg, duration * 0.32))
    return t1, t2


def three_phase_times(speed: np.ndarray, fps: float, duration: float) -> list[float]:
    """Open (still hands), move (speed burst), close (end)."""
    r = max(3, int(round(0.22 * fps)))
    sm = smooth_series(speed, radius=r)
    t1, t2 = move_burst_bounds(sm, fps, duration)
    t1, t2 = round_time(t1, fps), round_time(t2, fps)
    min_seg = max(0.5, duration * 0.08)
    t1 = max(min_seg, min(t1, duration - 2 * min_seg))
    t2 = max(t1 + min_seg, min(t2, duration - min_seg))
    return [0.0, t1, t2, round_time(duration, fps)]


def local_minima(sm: np.ndarray, fps: float, margin_s: float = 0.45) -> list[int]:
    margin = int(margin_s * fps)
    mins = []
    for i in range(margin, len(sm) - margin):
        if sm[i] <= sm[i - 1] and sm[i] <= sm[i + 1]:
            mins.append(i)
    return mins


def cut_times_from_motion(speed: np.ndarray, fps: float, duration: float, want: int) -> list[float]:
    """Step boundaries from valleys in hand speed (between action bursts)."""
    want = max(2, min(6, want))
    if want == 3:
        return three_phase_times(speed, fps, duration)
    sm = smooth_series(speed, radius=max(3, int(0.2 * fps)))
    mins = local_minima(sm, fps)
    if len(mins) < want - 1:
        return [round_time(i * duration / want, fps) for i in range(want + 1)]
    # pick want-1 valleys that are lowest and evenly spaced
    scored = sorted((float(sm[i]), i) for i in mins)
    picks = []
    min_gap = int(0.9 * fps)
    for _ in range(want - 1):
        best_i = None
        target = duration * (len(picks) + 1) / want
        for _, i in scored:
            if any(abs(i - p) < min_gap for p in picks):
                continue
            if best_i is None or abs(i / fps - target) < abs(best_i / fps - target):
                best_i = i
        if best_i is None:
            break
        picks.append(best_i)
    picks.sort()
    times = [0.0] + [round_time(i / fps, fps) for i in picks] + [round_time(duration, fps)]
    return times


def object_noun(hint: str) -> str:
    if not hint:
        return ""
    m = re.search(r"\b(?:a|an|the)\s+([a-z][a-z0-9\s-]{2,40})", hint, re.I)
    if m:
        return re.sub(r"\s+", " ", m.group(1).strip())
    words = [w for w in re.findall(r"[a-z]{3,}", hint.lower()) if w not in ("opening", "closing", "and", "the")]
    return words[-1] if words else ""


def clean_caption(text: str) -> str:
    t = re.sub(r"\s+", " ", (text or "").lower()).strip(" .")
    for junk in JUNK_PHRASES:
        t = t.replace(junk, " ")
    t = re.sub(r"\s+", " ", t).strip()
    return t


def caption_to_imperative(caption: str, noun: str) -> str:
    t = clean_caption(caption)
    if not t:
        return ""
    for ger, imp in GERUND_TO_IMP:
        if ger in t:
            idx = t.index(ger)
            rest = t[idx + len(ger):].strip(" .")
            rest = re.sub(r"^(a |an |the )", "", rest)
            if not rest and noun:
                rest = f"the {noun}"
            return f"{imp} {rest}".strip()[:140]
    t = re.sub(r"^(a |an |the )", "", t)
    if re.match(r"^[a-z]", t):
        t = t[0].upper() + t[1:]
    return t[:140]


def visible_to_en(visible: str) -> str:
    v = (visible or "").strip().rstrip(".")
    if not v:
        return ""
    if v.lower().startswith("hands "):
        rest = v[6:].strip()
        if rest:
            return rest[0].upper() + rest[1:]
    return v


def caption_to_visible(caption: str) -> str:
    """Plain English for the trainer-check field: what the frames show."""
    raw = re.sub(r"\s+", " ", (caption or "").strip(" ."))
    if not raw:
        return ""
    t = raw
    for junk in JUNK_PHRASES:
        t = re.sub(re.escape(junk), " ", t, flags=re.I)
    t = re.sub(r"\s+", " ", t).strip(" .")
    if not t:
        t = raw
    if re.match(r"^[a-z]", t):
        t = t[0].upper() + t[1:]
    if len(t) > 158:
        t = t[:155].rsplit(" ", 1)[0].rstrip(".,;") + "."
    elif not t.endswith((".", "!", "?")):
        t += "."
    return t


def flow_scene_line(
    cap: cv2.VideoCapture,
    fps: float,
    start: float,
    end: float,
    hands_index: dict[int, list],
    noun: str,
) -> str:
    """Describe visible change in the hand region from frame-to-frame motion."""
    mid = start + 0.5 * (end - start)
    t0 = start + 0.15 * (end - start)
    t1 = start + 0.85 * (end - start)
    f0 = frame_at(cap, t0)
    f1 = frame_at(cap, t1)
    if f0 is None or f1 is None:
        return ""
    fi = int(round(mid * fps))
    hs = nearest_hands(hands_index, fi)
    crop0 = crop_hands(f0, hs) if hs else f0
    crop1 = crop_hands(f1, hs) if hs else f1
    if crop0 is None or crop1 is None:
        return ""
    g0 = cv2.cvtColor(crop0, cv2.COLOR_BGR2GRAY)
    g1 = cv2.cvtColor(crop1, cv2.COLOR_BGR2GRAY)
    if g0.shape != g1.shape:
        g1 = cv2.resize(g1, (g0.shape[1], g0.shape[0]))
    flow = cv2.calcOpticalFlowFarneback(g0, g1, None, 0.5, 3, 15, 3, 5, 1.2, 0)
    mag = float(np.sqrt(flow[..., 0] ** 2 + flow[..., 1] ** 2).mean())
    obj = f"the {noun}" if noun and not noun.startswith("the ") else (noun or "the part")
    if mag > 1.35:
        return f"Hands carry or slide {obj} across the frame."
    if mag > 0.55:
        return f"Hands reposition or rotate {obj} in view."
    return f"Hands stay on {obj} with little movement."


def motion_to_visible(feat: dict, noun: str) -> str:
    obj = f"the {noun}" if noun and not noun.startswith("the ") else (noun or "the part")
    spd, drift, pd = feat["speed"], feat["drift"], feat["pinch_delta"]
    if not feat["hands"]:
        return f"Hands and tools are out of view; focus on how {obj} looks in this moment."
    if pd < -0.04 and spd < 0.06:
        return f"Fingers are pinching {obj} as if tightening or closing it."
    if pd > 0.04:
        return f"Fingers are spreading or releasing grip on {obj}."
    if drift > 0.12 or spd > 0.08:
        return f"Hands slide or carry {obj} across the work area."
    if spd > 0.04:
        return f"Hands adjust grip or angle on {obj} without much travel."
    return f"Hands hold {obj} steady in place."


def motion_to_imperative(feat: dict, noun: str, step_i: int) -> str:
    obj = noun or "the part"
    spd, drift, pd = feat["speed"], feat["drift"], feat["pinch_delta"]
    if not feat["hands"]:
        return f"Work on {obj} as shown in this part of the clip"
    if pd < -0.04 and spd < 0.06:
        return f"Close or tighten {obj}"
    if pd > 0.04:
        return f"Open or release {obj}"
    if drift > 0.12 or spd > 0.08:
        return f"Move {obj} to the next position"
    if spd > 0.04:
        return f"Adjust your grip on {obj}"
    return f"Hold {obj} steady"


def pick_best_caption(captions: list[str]) -> str:
    best, score = "", -1
    for c in captions:
        t = clean_caption(c)
        if not t:
            continue
        s = len(t)
        if any(g in t for g, _ in GERUND_TO_IMP):
            s += 20
        if score < s:
            score, best = s, c
    return best


def scene_captions_for_segment(
    cap: cv2.VideoCapture,
    fps: float,
    start: float,
    end: float,
    hands_index: dict[int, list],
    proc,
    model,
    torch,
) -> list[str]:
    if proc is None or (end - start) < 0.15:
        return []
    captions: list[str] = []
    for frac in (0.5,):
        t = start + frac * (end - start)
        frame = frame_at(cap, t)
        if frame is None:
            continue
        fi = int(round(t * fps))
        hs = nearest_hands(hands_index, fi)
        crop = crop_hands(frame, hs) if hs else None
        images = [crop, frame] if crop is not None else [frame]
        for img in images:
            if img is None:
                continue
            pool = ThreadPoolExecutor(max_workers=1)
            try:
                fut = pool.submit(caption_image, proc, model, torch, img)
                cap_txt = fut.result(timeout=BLIP_CAPTION_TIMEOUT_S)
                if cap_txt:
                    captions.append(cap_txt)
            except FuturesTimeout:
                print(f"Caption at {t:.1f}s timed out; using frame motion.", file=sys.stderr, flush=True)
                break
            finally:
                pool.shutdown(wait=False, cancel_futures=True)
            if crop is not None:
                break
    return captions


def describe_segment(
    cap: cv2.VideoCapture,
    fps: float,
    start: float,
    end: float,
    hands_index: dict[int, list],
    proc,
    model,
    torch,
    hint: str,
) -> tuple[str, str]:
    noun = object_noun(hint)
    feats = segment_motion(hands_index, fps, start, end)
    cap_best = pick_best_caption(scene_captions_for_segment(
        cap, fps, start, end, hands_index, proc, model, torch,
    ))
    if cap_best:
        visible = caption_to_visible(cap_best)
    else:
        flow_line = flow_scene_line(cap, fps, start, end, hands_index, noun)
        motion_line = motion_to_visible(feats, noun)
        if flow_line and ("steady" in motion_line.lower() or "out of view" in motion_line.lower()):
            visible = flow_line
        else:
            visible = motion_line
    en = caption_to_imperative(cap_best, noun) if cap_best else ""
    if not en or len(en) < 6:
        en = motion_to_imperative(feats, noun, 1)
    if cap_best and len(en) < 8 and visible:
        en = visible_to_en(visible) or visible.rstrip(".")
    if (not cap_best) and flow_line and len(flow_line) > len(visible) - 5:
        visible = flow_line
    if not en[0].isupper():
        en = en[0].upper() + en[1:]
    check = visible if visible else "Describe what you see in the video for this step."
    if len(check) > 160:
        check = check[:157].rsplit(" ", 1)[0].rstrip(".,;") + "."
    return en, check


def motion_curve(hands_path: Path | None, frames: int, fps: float) -> np.ndarray:
    curve = np.zeros(frames, dtype=np.float32)
    if not hands_path or not hands_path.is_file():
        return curve
    try:
        d = json.loads(hands_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return curve
    prev = {}
    for f in d.get("frames") or []:
        n = int(f.get("frame", -1))
        if n < 0 or n >= frames:
            continue
        speed = 0.0
        for hd in f.get("hands") or []:
            pts = hd.get("points") or []
            if len(pts) < 10:
                continue
            side = hd.get("side") or "hand"
            wx, wy = pts[0][0], pts[0][1]
            if side in prev:
                speed += ((wx - prev[side][0]) ** 2 + (wy - prev[side][1]) ** 2) ** 0.5
            prev[side] = (wx, wy)
        curve[n] = speed
    if curve.max() > 0:
        curve /= curve.max()
    return curve


def scene_scores(cap: cv2.VideoCapture, sample_every: int, total: int) -> np.ndarray:
    scores = np.zeros(max(1, total // sample_every + 1), dtype=np.float32)
    prev = None
    i = si = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if i % sample_every == 0:
            small = cv2.resize(frame, (160, 90))
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            hist = cv2.calcHist([gray], [0], None, [32], [0, 256]).flatten()
            hist /= hist.sum() + 1e-6
            if prev is not None:
                scores[si] = 1.0 - float(np.minimum(hist, prev).sum())
            prev = hist
            si += 1
        i += 1
    if scores.max() > 0:
        scores /= scores.max()
    return scores


def pick_cuts(combined: np.ndarray, want: int) -> list[int]:
    n = len(combined)
    if n <= want:
        return list(range(1, n))
    order = np.argsort(-combined)
    cuts = {0, n}
    for idx in order:
        if len(cuts) >= want + 1:
            break
        if idx == 0:
            continue
        cuts.add(int(idx))
    while len(cuts) < want + 1:
        for k in range(1, want):
            cuts.add(int(round(k * n / want)))
    ordered = sorted(cuts)
    return ordered[1:-1]


def indices_to_times(cut_indices: list[int], sample_every: int, fps: float, duration: float) -> list[float]:
    times = [0.0]
    for ci in cut_indices:
        times.append(min(duration, (ci * sample_every) / fps))
    times.append(duration)
    merged = [times[0]]
    for t in times[1:]:
        if t - merged[-1] < 0.8 and len(merged) > 1:
            continue
        merged.append(t)
    if merged[-1] != duration:
        merged.append(duration)
    return merged


def write_labels(path: Path, old: dict, steps: list, duration: float, meta: dict, hint: str) -> None:
    labels = dict(old)
    skill = old.get("skill") or re.sub(r"[^a-z0-9]+", "_", (hint or "work").lower()).strip("_") or "work"
    labels.update({
        "skill": skill,
        "title_en": old.get("title_en") or hint or labels.get("title_en") or "",
        "draft_source": "local",
        "draft_note": "Drafted on this laptop from scene understanding. A person must review every step.",
        "draft_meta": meta,
        "clip": old.get("clip") or {"file": "media/clip.mp4", "duration_s": duration},
        "steps": steps,
    })
    draft_path = path.with_name("labels.local.json")
    draft_path.write_text(json.dumps(labels, ensure_ascii=False, indent=2), encoding="utf-8")
    path.write_text(json.dumps(labels, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Saved {len(steps)} steps to {path.name}")
    for s in steps:
        print(f"  {s['id']}. {s['start']:>5.1f}-{s['end']:<5.1f} {s['en']}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--labels", required=True)
    ap.add_argument("--hands", default="")
    ap.add_argument("--hint", default="")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--progress", action="store_true")
    args = ap.parse_args()

    video = Path(args.video)
    if not video.is_file():
        print(f"Missing {video}", file=sys.stderr)
        return 1
    labels_path = Path(args.labels)
    old = json.loads(labels_path.read_text(encoding="utf-8")) if labels_path.is_file() else {}
    if not args.replace and steps_have_content(old):
        print("Labels already have steps; use --replace to overwrite.", file=sys.stderr)
        return 1

    duration = duration_of(video)
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        print(f"Cannot open {video}", file=sys.stderr)
        return 1
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0) or max(1, int(duration * fps))
    sample_every = max(1, int(round(fps / 2)))

    hands_path = Path(args.hands) if args.hands else None
    hands_index = load_hands_index(hands_path)
    three_phase = wants_three_phase(args.hint)
    if three_phase:
        if hands_index:
            speed = per_frame_speed(hands_index, total)
            times = three_phase_times(speed, fps, duration)
            print(f"Three-phase task: cuts at {times[1]:.1f}s and {times[2]:.1f}s", flush=True)
        else:
            times = [0.0, round(duration / 3, 2), round(2 * duration / 3, 2), round(duration, 2)]
            print("Three-phase task: equal thirds (no hand track yet)", flush=True)
    else:
        want = TARGET_STEPS[0] if duration < 14 else TARGET_STEPS[1]
        if hands_index:
            speed = per_frame_speed(hands_index, total)
            times = cut_times_from_motion(speed, fps, duration, want)
        else:
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            scene = scene_scores(cap, sample_every, total)
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            motion = motion_curve(hands_path, total, fps)
            mot_s = np.array([motion[min(len(motion) - 1, i * sample_every)] for i in range(len(scene))], dtype=np.float32)
            combined = 0.65 * scene + 0.35 * mot_s
            times = indices_to_times(pick_cuts(combined, want), sample_every, fps, duration)

    proc, model, torch = load_blip()
    steps = []
    n_seg = len(times) - 1
    for si in range(n_seg):
        start, end = times[si], times[si + 1]
        en, check = describe_segment(
            cap, fps, start, end, hands_index, proc, model, torch, args.hint,
        )
        steps.append({
            "id": si + 1,
            "start": round(start, 2),
            "end": round(end, 2),
            "en": en,
            "check": check,
            "check_th": "",
            **{k: "" for k in LANGS},
            **{f"{k}_status": "draft" for k in LANGS},
            "reviewed": False,
        })
        if args.progress:
            print(f"progress {si + 1}/{n_seg}", flush=True)
    cap.release()

    meta = {
        "engine": "scripts/draft_local.py",
        "caption_model": BLIP_ID if proc is not None else "none",
        "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "segments": n_seg,
        "duration_s": duration,
    }
    write_labels(labels_path, old, steps, duration, meta, args.hint)
    return 0


def steps_have_content(labels: dict) -> bool:
    for s in labels.get("steps") or []:
        if isinstance(s, dict) and (s.get("en") or "").strip():
            return True
    return False


if __name__ == "__main__":
    sys.exit(main())