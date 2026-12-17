"""Prove the teacher's tap on the trainer's own photos, and pick the model.

Run it through scripts/tap_try.sh prove (it asks for the AI model key in your terminal).

Photos: <tap folder>/tap_photos/step<N>/right/*.jpg and .../wrong/*.jpg, taken on the setup
page (/static/tapsetup.html). For every step the first 2 right and the first 2 wrong photos
become the references; all the others are the test. Nothing from the worker's video is used.

For each model it counts: right answers, wrong answers, can't tell, and separately the worst
mistake, a bad part called right. It times every answer. The pick is the most accurate model
that answers in under 3 seconds on average (and is over the 4 second stage limit in at most
1 answer in 10). The pick is saved to <tap folder>/tap_model.json and the table to
proof/tap_prove.md.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
import tap  # noqa: E402  (file helpers only)
import tap_worker  # noqa: E402

FAST_S = 3.0
STAGE_S = 4.0


def steps_with_photos(tap_dir: Path, labels: dict) -> list:
    out = []
    own = {}
    try:
        own = json.loads((tap_dir / "tap_checks.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    for s in labels.get("steps", []):
        sid = s.get("id")
        right = sorted(tap.photos_dir(tap_dir, sid, "right").glob("*.jpg"))
        wrong = sorted(tap.photos_dir(tap_dir, sid, "wrong").glob("*.jpg"))
        if len(right) >= 3 and len(wrong) >= 3:
            check = str(own.get(str(sid)) or s.get("check") or "").strip()
            out.append({"id": sid, "en": (s.get("en") or "").strip(), "check": check,
                        "tests": [("right", p) for p in right[2:]] + [("wrong", p) for p in wrong[2:]]})
    return out


def run_model(model: str, steps: list, tap_dir: Path) -> dict:
    rows = []
    for step in steps:
        refs = tap.ref_paths(tap_dir, step["id"])
        for truth, path in step["tests"]:
            b64 = base64.standard_b64encode(path.read_bytes()).decode("ascii")
            r = tap_worker.ask_model(model, step["en"], step["check"], refs, b64, timeout=30.0)
            got = r.get("result") if r.get("ok") else "cant_tell"
            rows.append({"step": step["id"], "truth": truth, "file": path.name, "got": got,
                         "seconds": r.get("seconds", 0.0), "why": r.get("why", ""),
                         "reason": r.get("reason", ""), "cache_read": r.get("cache_read", 0)})
            mark = "ok " if (truth == "right") == (got == "right") and got != "cant_tell" else ("?? " if got == "cant_tell" else "BAD")
            print(f"  {mark} {model:18s} step {step['id']} {truth:5s} {path.name:8s} -> {got:9s} "
                  f"{r.get('seconds', 0):4.1f}s  {r.get('why') or r.get('reason', '')}", flush=True)
            if r.get("why") == "key":
                raise SystemExit("the AI model key was refused. Nothing more was run.")
    return summary(model, rows)


def summary(model: str, rows: list) -> dict:
    secs = [r["seconds"] for r in rows] or [0.0]
    good = sum(1 for r in rows if (r["truth"] == "right" and r["got"] == "right")
               or (r["truth"] == "wrong" and r["got"] == "not_yet"))
    cant = sum(1 for r in rows if r["got"] == "cant_tell")
    bad_right = sum(1 for r in rows if r["truth"] == "wrong" and r["got"] == "right")
    good_wrong = sum(1 for r in rows if r["truth"] == "right" and r["got"] == "not_yet")
    slow = sum(1 for s in secs if s > STAGE_S)
    return {"model": model, "n": len(rows), "right_answers": good, "wrong_answers": bad_right + good_wrong,
            "cant_tell": cant, "bad_called_right": bad_right, "good_called_not_yet": good_wrong,
            "avg_s": round(statistics.mean(secs), 2), "max_s": round(max(secs), 2),
            "over_4s": slow, "errors": sorted({r["why"] for r in rows if r["why"]}), "rows": rows}


def pick(stats: list):
    ok = [s for s in stats if s["n"] and s["avg_s"] < FAST_S and s["over_4s"] <= s["n"] / 10
          and s["cant_tell"] < s["n"]]
    if not ok:
        return None
    # fewest bad parts called right first, then most right answers, then speed
    ok.sort(key=lambda s: (s["bad_called_right"], -s["right_answers"], s["avg_s"]))
    return ok[0]


def main() -> int:
    ap = argparse.ArgumentParser(description="Time and score the tap's models on your photos")
    ap.add_argument("--tap-dir", default=os.environ.get("MUEKRU_TAP_DIR") or str(ROOT / "data" / "tap"))
    ap.add_argument("--labels", default=str(ROOT / "data" / "labels.json"))
    ap.add_argument("--models", default=",".join(tap_worker.MODELS))
    args = ap.parse_args()
    tap_dir = Path(args.tap_dir)
    labels = json.loads(Path(args.labels).read_text(encoding="utf-8"))
    for s in labels.get("steps", []):
        tap.build_refs(tap_dir, s.get("id"))
    steps = steps_with_photos(tap_dir, labels)
    if not steps:
        print("No photos yet. Take them on the setup page first: at least 3 right and 3 wrong per step "
              "(10 of each is the plan).")
        return 2
    n = sum(len(s["tests"]) for s in steps)
    models = [m for m in args.models.split(",") if m]
    print(f"Steps with photos: {', '.join(str(s['id']) for s in steps)}. Test photos: {n}. "
          f"Models: {len(models)}. That is {n * len(models)} checks, a few cents.\n")
    stats = []
    for m in models:
        stats.append(run_model(m, steps, tap_dir))
        print()
    best = pick(stats)
    head = "| Model | Photos | Right answers | Wrong answers | Bad part called right | Can't tell | Average s | Slowest s | Over 4 s |"
    lines = [head, "|:--|--:|--:|--:|--:|--:|--:|--:|--:|"]
    for s in stats:
        lines.append(f"| {s['model']} | {s['n']} | {s['right_answers']} | {s['wrong_answers']} | "
                     f"{s['bad_called_right']} | {s['cant_tell']} | {s['avg_s']} | {s['max_s']} | {s['over_4s']} |")
    table = "\n".join(lines)
    print(table)
    verdict = (f"Picked: {best['model']} (most accurate under {FAST_S:.0f} seconds)." if best
               else f"No model answered in under {FAST_S:.0f} seconds on average. The tap should stay OFF.")
    print("\n" + verdict)
    errs = sorted({e for s in stats for e in s["errors"]})
    if errs:
        print("Errors seen: " + ", ".join(errs))
    if best:
        (tap_dir / "tap_model.json").write_text(json.dumps(
            {"model": best["model"], "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
             "stats": {k: v for k, v in best.items() if k != "rows"}}, indent=1), encoding="utf-8")
    proof = ROOT / "proof"
    proof.mkdir(exist_ok=True)
    per_step = []
    for s in stats:
        for sid in sorted({r["step"] for r in s["rows"]}):
            rows = [r for r in s["rows"] if r["step"] == sid]
            st = summary(s["model"], rows)
            per_step.append(f"| {s['model']} | {sid} | {st['n']} | {st['right_answers']} | {st['wrong_answers']} | "
                            f"{st['bad_called_right']} | {st['cant_tell']} | {st['avg_s']} |")
    (proof / "tap_prove.md").write_text(
        f"# Teacher's tap: the check on the trainer's own photos\n\n"
        f"Run {time.strftime('%Y-%m-%d %H:%M %Z')} with `scripts/tap_try.sh prove`. "
        f"2 right and 2 wrong photos per step are the references; the other {n} photos are the test. "
        f"\"Wrong answers\" counts both kinds of mistake; a bad part called right is the worst one "
        f"and has its own column.\n\n{table}\n\n**{verdict}**\n\n"
        f"## By step\n\n| Model | Step | Photos | Right answers | Wrong answers | Bad part called right | Can't tell | Average s |\n"
        f"|:--|--:|--:|--:|--:|--:|--:|--:|\n" + "\n".join(per_step) + "\n", encoding="utf-8")
    print("Report: proof/tap_prove.md")
    return 0 if best else 1


if __name__ == "__main__":
    sys.exit(main())
