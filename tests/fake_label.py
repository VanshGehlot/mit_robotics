#!/usr/bin/env python3
"""A stand-in for scripts/label.py, for tests only. It never calls any API.

The server uses it when MUEKRU_LABEL_SCRIPT points here. It accepts the same
arguments, refuses without --send --owned --consent-ai like the real script, and
writes three made up steps into the labels file, keeping consent, source and
worker exactly as they were. FAKE_LABEL_FAIL=1 makes it fail, to test errors.
"""
import argparse
import json
import os
import sys
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video")
    ap.add_argument("--labels", required=True)
    ap.add_argument("--hint", default="")
    ap.add_argument("--send", action="store_true")
    ap.add_argument("--owned", action="store_true")
    ap.add_argument("--consent-ai", action="store_true")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--effort", default="high")
    args, _ = ap.parse_known_args()
    if not (args.send and args.owned and args.consent_ai):
        print("Refusing to send: both --owned and --consent-ai are required.", file=sys.stderr)
        return 2
    if os.environ.get("FAKE_LABEL_FAIL") == "1":
        print("No AI API access on this laptop. Set the API key in the environment.", file=sys.stderr)
        return 1
    path = Path(args.labels)
    old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    duration = float((old.get("clip") or {}).get("duration_s") or 6.0)
    third = round(duration / 3, 2)
    steps = [{"id": i + 1, "start": round(i * third, 2), "end": round(duration if i == 2 else (i + 1) * third, 2),
              "en": f"Fake step {i + 1}", "th": "", "my": "", "check": "Looks right", "check_th": "",
              "th_status": "draft", "my_status": "draft", "reviewed": False} for i in range(3)]
    # Like scripts/label.py: with MUEKRU_LABEL_LANGS set, write every picked language, Thai always.
    picked = [c.strip() for c in os.environ.get("MUEKRU_LABEL_LANGS", "").split(",") if c.strip()]
    if picked:
        for i, st in enumerate(steps):
            for code in ["th"] + [c for c in picked if c != "th"]:
                st[code] = f"ทดสอบ {i + 1}" if code == "th" else f"({code}) fake step {i + 1}"
                st[f"{code}_status"] = "draft"
    labels = dict(old)
    labels.update({"skill": "fake_skill", "title_en": args.hint or old.get("title_en", ""),
                   "draft_source": "fake", "draft_note": "Made by tests/fake_label.py. Nothing was sent anywhere.",
                   "steps": steps})
    print("Fake draft: frames not sent anywhere", flush=True)
    path.write_text(json.dumps(labels, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Fake draft: {len(steps)} steps")
    return 0


if __name__ == "__main__":
    sys.exit(main())
