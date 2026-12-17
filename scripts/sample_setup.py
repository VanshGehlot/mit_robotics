#!/usr/bin/env python3
"""Make a tiny starter data set so the app runs right after cloning.

    python3 scripts/sample_setup.py

Writes a 20 second test pattern video (made with ffmpeg, no real footage), a
poster picture and three placeholder steps. The worker's consent is left
empty on purpose, so the robot side starts locked: that is the rule working.

It never overwrites an existing data/labels.json. Replace the starter set with
a real recording at http://127.0.0.1:8790/onboard.
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
MEDIA = ROOT / "media"
SECONDS = 20

STEPS = [
    (0.0, 7.0, "Pick up the part", "The part is in the left hand."),
    (7.0, 14.0, "Fit the part into the housing", "The part sits flat in the housing."),
    (14.0, 20.0, "Press the cover down", "The cover is closed all the way round."),
]


def main() -> int:
    labels = DATA / "labels.json"
    if labels.exists():
        print("data/labels.json already exists. Nothing was changed.")
        return 0
    if not shutil.which("ffmpeg"):
        print("ffmpeg is needed to make the test video. Install it and run this again.", file=sys.stderr)
        return 1
    DATA.mkdir(exist_ok=True)
    MEDIA.mkdir(exist_ok=True)
    clip = MEDIA / "clip.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                    "-i", f"testsrc2=duration={SECONDS}:size=1280x800:rate=30",
                    "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", str(clip)], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", "1", "-i", str(clip),
                    "-frames:v", "1", "-q:v", "3", str(MEDIA / "poster.jpg")], check=True)
    labels.write_text(json.dumps({
        "skill": "starter_example",
        "title_en": "Starter example",
        "draft_source": "placeholder",
        "draft_note": "Placeholder steps for a test pattern video. Add a real recording at /onboard.",
        "clip": {"file": "media/clip.mp4", "duration_s": float(SECONDS)},
        "source": {"owner": "", "ownership_confirmed": False},
        "consent": {"lesson": False, "robot": False, "confirmed": False,
                    "note": "Not asked. Set from the worker's signed answers in Add a recording."},
        "steps": [{"id": i + 1, "start": a, "end": b, "en": en, "check": check, "reviewed": False}
                  for i, (a, b, en, check) in enumerate(STEPS)],
    }, indent=2), encoding="utf-8")
    (DATA / "hands.json").write_text(json.dumps({"fps": 30, "frames": []}), encoding="utf-8")
    print("Starter set ready: media/clip.mp4, media/poster.jpg, data/labels.json")
    print("Now run ./run.sh")
    return 0


if __name__ == "__main__":
    sys.exit(main())
