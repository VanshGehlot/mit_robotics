#!/usr/bin/env python3
"""Stand-in for scripts/draft_local.py in tests. Never calls the network."""
import argparse
import json
import os
import sys
from pathlib import Path

LANGS = ("th", "my", "km", "lo", "vi", "zh")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video")
    ap.add_argument("--labels", required=True)
    ap.add_argument("--hands", default="")
    ap.add_argument("--hint", default="")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--progress", action="store_true")
    args, _ = ap.parse_known_args()
    if os.environ.get("FAKE_LABEL_FAIL") == "1":
        print("Local draft failed on purpose (FAKE_LABEL_FAIL=1).", file=sys.stderr)
        return 1
    path = Path(args.labels)
    old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    duration = float((old.get("clip") or {}).get("duration_s") or 6.0)
    third = round(duration / 3, 2)
    steps = [{
        "id": i + 1,
        "start": round(i * third, 2),
        "end": round(duration if i == 2 else (i + 1) * third, 2),
        "en": f"Fake step {i + 1}",
        **{k: "" for k in LANGS},
        "check": "Looks right",
        "check_th": "",
        **{f"{k}_status": "draft" for k in LANGS},
        "reviewed": False,
    } for i in range(3)]
    labels = dict(old)
    labels.update({
        "skill": "fake_skill",
        "title_en": args.hint or old.get("title_en", ""),
        "draft_source": "fake",
        "draft_note": "Made by tests/fake_draft.py.",
        "steps": steps,
    })
    print("Fake local draft", flush=True)
    path.write_text(json.dumps(labels, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())