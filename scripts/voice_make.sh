#!/bin/bash
# Makes spoken Burmese steps for the sample recordings with a text to speech API.
# English and Thai need nothing: the laptop's own voices read them.
#
#   scripts/voice_make.sh              Burmese for the four sample recordings
#   scripts/voice_make.sh --with-demo  also the demo recording (media/voice)
#   VOICE_LANGS="my th" scripts/voice_make.sh   more languages
#
# Only the step sentences are sent. No video, no picture, no hand data.
# The key is asked for here and is never saved or printed.
set -e
cd "$(dirname "$0")/.."
if [ -z "$MUEKRU_VOICE_KEY" ]; then
  printf "Paste the voice key (it stays hidden), then Enter: "
  read -r -s MUEKRU_VOICE_KEY; echo
fi
[ -n "$MUEKRU_VOICE_KEY" ] || { echo "No key given."; exit 1; }
export MUEKRU_VOICE_KEY
WITH_DEMO=0; [ "$1" = "--with-demo" ] && WITH_DEMO=1
WITH_DEMO=$WITH_DEMO python3 -I - <<'PY'
import json, os, subprocess, sys, tempfile
from pathlib import Path

RAW = os.environ["MUEKRU_VOICE_KEY"]
# A pasted key often carries things that are not part of it: spaces, a line end,
# quotes, a "Bearer " prefix or the terminal's paste markers. Take them off.
import re
KEY = re.sub(r"\x1b\[20[01]~", "", RAW)
KEY = "".join(ch for ch in KEY if 32 < ord(ch) < 127).strip("'\"")
if KEY.lower().startswith("bearer"):
    KEY = KEY[6:]
if KEY.startswith("VOICE_API_KEY="):
    KEY = KEY.split("=", 1)[1].strip("'\"")
kind = ("a project key (sk-proj-)" if KEY.startswith("sk-proj-") else "a service key (sk-svcacct-)" if KEY.startswith("sk-svcacct-")
        else "a standard style key (sk-)" if KEY.startswith("sk-") else "NOT a standard style key (it does not start with sk-)")
print(f"Key read: {len(KEY)} characters, {kind}." + (f" Removed {len(RAW) - len(KEY)} stray characters from the paste." if len(RAW) != len(KEY) else ""))
BASE = (os.environ.get("MUEKRU_VOICE_BASE") or "https://voice.invalid").rstrip("/")
if BASE.endswith("/v1"):
    BASE = BASE[:-3]
def call(args):
    with tempfile.NamedTemporaryFile("w", suffix=".cfg", delete=False) as cfg:
        cfg.write(f'header = "Authorization: Bearer {KEY}"\n')
    try:
        return subprocess.run(["curl", "-sS", "-m", "60", "-K", cfg.name] + args, capture_output=True, text=True)
    finally:
        os.unlink(cfg.name)
r = call(["-o", os.devnull, "-w", "%{http_code}", BASE + "/v1/models"])
if r.stdout.strip() != "200":
    print(f"Key check at {BASE}: HTTP {r.stdout.strip() or r.stderr.strip()[:80]}.")
    relay = os.environ.get("MUEKRU_VOICE_RELAY") or "ws://relay.invalid:18890/v1"
    print(f"The voice service itself does not take this key, so it is treated as the hackathon relay key. Trying {relay}.")
    env = dict(os.environ, MUEKRU_VOICE_KEY=KEY, MUEKRU_VOICE_BASE=relay)
    py = ".venv/bin/python" if os.path.exists(".venv/bin/python") else sys.executable
    os.execve(py, [py, "scripts/voice_relay.py"], env)
print(f"Key check at {BASE}: OK.")
LANGS = (os.environ.get("VOICE_LANGS") or "my").split()
MODEL = os.environ.get("VOICE_MODEL") or "speech-model"
VOICE = os.environ.get("VOICE_NAME") or "alloy"
NAMES = {"my": "Burmese", "th": "Thai", "en": "English"}
jobs = []
for d in sorted(Path("data/recordings").glob("r-*")):
    if (d / "labels.json").is_file():
        jobs.append((d.name, d / "labels.json", Path("media/recordings") / d.name / "voice"))
if os.environ.get("WITH_DEMO") == "1" and Path("data/labels.json").is_file():
    jobs.append(("demo", Path("data/labels.json"), Path("media/voice")))
made = failed = kept = 0
for name, labels, out_dir in jobs:
    steps = json.loads(labels.read_text()).get("steps", [])
    for lang in LANGS:
        for s in steps:
            text = (s.get(lang) or "").strip()
            out = out_dir / f"{lang}_{s['id']}.mp3"
            if not text:
                continue
            if out.is_file() and out.stat().st_size > 2000:
                kept += 1
                continue
            out_dir.mkdir(parents=True, exist_ok=True)
            body = json.dumps({"model": MODEL, "voice": VOICE, "input": text, "response_format": "mp3",
                               "instructions": f"Speak {NAMES.get(lang, lang)} slowly and clearly, like a calm trainer."})
            tmp = out.with_suffix(".part")
            r = call(["-H", "Content-Type: application/json", "-o", str(tmp), "-w", "%{http_code}",
                      "--data-binary", body, BASE + "/v1/audio/speech"])
            if r.stdout.strip() == "200" and tmp.stat().st_size > 2000:
                os.replace(tmp, out); made += 1
                print(f"  made  {name} {lang} step {s['id']}")
            else:
                failed += 1
                why = ""
                try:
                    why = json.loads(tmp.read_text()).get("error", {}).get("code") or ""
                except Exception:
                    pass
                tmp.unlink(missing_ok=True)
                print(f"  FAILED {name} {lang} step {s['id']}: HTTP {r.stdout.strip()} {why}")
                if r.stdout.strip() in ("401", "403"):
                    print("The key was refused. Stopping."); sys.exit(1)
print(f"Done: {made} made, {kept} already there, {failed} failed.")
sys.exit(1 if failed else 0)
PY
