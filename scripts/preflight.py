"""Stage check for MueKru. Run it before every rehearsal and on Friday morning.

    .venv/bin/python scripts/preflight.py            # checks ~/muekru/data and media
    .venv/bin/python scripts/preflight.py --port 8790

Prints one line per check: OK, WARN (works, but fix if you can) or STOP (fix
before going on stage). It only reads files and asks the running app for
/api/health. It never changes anything and never sends anything anywhere.
"""
import argparse
import hashlib
import importlib.util
import json
import zipfile
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("muekru_server", ROOT / "app" / "server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)  # defines paths and helpers only; main() is not run

results = []


def say(level, text):
    results.append(level)
    print(f"{level:<5} {text}")


def read(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, json.JSONDecodeError):
        return None


def clip_seconds(path):
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0",
                              str(path)], capture_output=True, text=True, timeout=20).stdout.strip()
        return float(out)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8790)
    args = ap.parse_args()
    print(f"MueKru stage check. Data: {server.DATA_DIR}  Media: {server.MEDIA_DIR}\n")

    # which recording the demo uses (switched on /onboard)
    active = (read(server.DATA_DIR / "active.json") or {}).get("id") or "original"
    rec = read(server.DATA_DIR / "recordings" / active / "recording.json") or {}
    title = rec.get("title") or ""
    if active == "original":
        say("OK", f"demo uses the prepared recording{': ' + title if title else ''}")
    else:
        say("OK", f"demo uses an uploaded recording: {title or active}. Switch back on /onboard if that is not intended")

    # media
    clip = server.MEDIA_DIR / "clip.mp4"
    labels = read(server.LABELS) or {}
    if clip.is_file():
        secs = clip_seconds(clip)
        want = (labels.get("clip") or {}).get("duration_s")
        if secs and want and abs(secs - float(want)) > 1.0:
            say("WARN", f"clip.mp4 is {secs:.1f} s but labels.json says {want} s")
        else:
            say("OK", f"clip.mp4 found, {secs:.1f} s" if secs else "clip.mp4 found")
    else:
        say("STOP", "media/clip.mp4 is missing")
    say("OK" if (server.MEDIA_DIR / "poster.jpg").is_file() else "WARN", "poster.jpg (worker page photo)")
    fonts = list((server.STATIC_DIR / "fonts").glob("*.woff2"))
    scripts = {"Thai": "thai", "Burmese": "myanmar", "Khmer": "khmer", "Lao": "-lao-", "Vietnamese": "vietnamese"}
    have = {name: any(part in f.name for f in fonts) for name, part in scripts.items()}
    say("OK" if all(have.values()) else "STOP", f"local fonts: {len(fonts)} files, "
        + ", ".join(f"{name} {'yes' if ok else 'NO'}" for name, ok in have.items())
        + ". Chinese uses the laptop's own font")

    # labels
    steps = [s for s in labels.get("steps", []) if isinstance(s, dict)]
    if not steps:
        say("STOP", "labels.json has no steps")
    elif labels.get("draft_source") == "fake":
        say("STOP", "labels come from tests/fake_label.py (test steps). Draft or write the real steps")
    elif labels.get("draft_source") == "placeholder":
        say("STOP", f"labels are still the PLACEHOLDER ({len(steps)} steps). Run scripts/label.py once the clip is confirmed")
    else:
        say("OK", f"labels from {labels.get('draft_source')}, {len(steps)} steps")
    if steps:
        ok = sum(1 for s in steps if s.get("reviewed") is True)
        say("OK" if ok == len(steps) else "WARN", f"{ok} of {len(steps)} steps approved by a person (screen 2)")
        for lang in server.TRANSLATED:  # every lesson language is on the picker
            name = server.LANG_NAMES[lang]
            written = sum(1 for s in steps if (s.get(lang) or "").strip())
            checked = sum(1 for s in steps if s.get(f"{lang}_status") == "checked")
            if written < len(steps):
                say("WARN", f"{name}: {written} of {len(steps)} steps written")
            elif checked < len(steps):
                say("WARN", f"{name}: written, {checked} of {len(steps)} checked by a native speaker. Say it is a draft, never verified")
            else:
                say("OK", f"{name}: all steps checked by a native speaker")

    # consent and source
    c = labels.get("consent") or {}
    # The server's gate needs both: labels.json confirmed AND his own record
    # complete and signed (data/recordings/<active>/recording.json).
    answers, worker = rec.get("consent") or {}, rec.get("worker") or {}
    missing = [k for k in ("people", "ai", "robots", "face") if answers.get(k) not in ("yes", "no")]
    if not str(worker.get("collected_by") or "").strip():
        missing.append("who asked him")
    if worker.get("signed") is not True:
        missing.append("signed in his own language")
    if c.get("confirmed") is not True or missing:
        why = ", ".join(missing) if missing else "labels.json not marked confirmed"
        say("STOP", f"worker consent not complete ({why}). The robot side, robot data and download stay locked")
    else:
        say("OK", f"consent signed: teach people {answers.get('people')}, teach robots {answers.get('robots')}")
    src = labels.get("source") or {}
    say("OK" if src.get("ownership_confirmed") is True else "WARN",
        "clip ownership confirmed" if src.get("ownership_confirmed") is True
        else "clip ownership not confirmed yet (source.ownership_confirmed is false)")

    # hand and robot data
    for path, what in ((server.HANDS, "2D hands"), (server.DATA_DIR / "hands3d.json", "3D hands"), (server.ROBOT, "robot twin")):
        d = read(path)
        if d is None:
            say("WARN", f"{what}: {path.name} missing")
        else:
            seen = sum(1 for f in d.get("frames", []) if f.get("hands"))
            say("OK", f"{what}: {path.name}, {seen} frames with hands")

    # voice
    voices = server.computer_voices()
    for lang in server.LANGS:
        name = server.LANG_NAMES[lang]
        rec = cached = 0
        for s in steps:
            text = server.step_text(s, lang)
            if not text:
                continue
            if server.recorded_clip(lang, s.get("id")):
                rec += 1
            elif voices.get(lang):
                key = hashlib.sha1((voices[lang] + chr(10) + text).encode("utf-8")).hexdigest()[:16]
                cached += (server.TTS_DIR / f"{lang}-{key}.m4a").is_file()
        total = sum(1 for s in steps if server.step_text(s, lang))
        if not total:
            continue
        if rec == total:
            say("OK", f"{name} voice: all {total} steps recorded by a person")
        elif not voices.get(lang) and rec < total:
            say("WARN", f"{name} voice: {rec} of {total} steps recorded, no computer voice on this laptop. Text only, or record a native speaker")
        elif rec + cached == total:
            say("OK", f"{name} voice: {rec} recorded, {cached} computer voice clips ready offline")
        else:
            say("WARN", f"{name} voice: {total - rec - cached} clips not made yet. Start the app and wait a minute")

    # stage extras
    say("OK" if (server.MEDIA_DIR / "reaction.mp4").is_file() else "WARN", "reaction.mp4 (the worker's reaction, screen 5)")
    say("OK" if server.SAVED_RUN.is_file() else "WARN", "saved run (backup pass, key S)")
    passes = read(server.LEARNERS)
    real = len([p for p in (passes or []) if isinstance(p, dict) and p.get("mode") != "rehearsal"]) if isinstance(passes, list) else 0
    say("OK", f"real learner passes so far: {real}")
    videos = sorted((ROOT / "proof").glob("backup*.mp4"))
    if not videos:
        say("WARN", "no backup video in proof/")
    elif all("PREVIEW" in v.name for v in videos):
        say("WARN", "backup video is only the PREVIEW with test data. Re-record after real labels and consent")
    else:
        say("OK", f"backup video: {videos[-1].name}")

    # running app
    try:
        h = json.load(urllib.request.urlopen(f"http://127.0.0.1:{args.port}/api/health", timeout=2))
        mode = h.get("mode")
        say("WARN" if mode == "rehearsal" else "OK",
            f"app running on port {args.port} in {mode} mode" + (". Rehearsal passes are not counted. Use ./run.sh without --rehearsal on stage" if mode == "rehearsal" else ""))
    except Exception:
        say("WARN", f"app not running on port {args.port}. Start it with ./run.sh")

    # secrets and disk
    key_prefix = "sk" + "-" + "live" + "-"  # split so this file never matches its own search
    # bytes, not decoded text: decoding a binary file with errors ignored can
    # splice random bytes into something that looks like an email address
    pat = re.compile(re.escape(key_prefix).encode() + rb"[A-Za-z0-9_-]{8,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
    office = {".pptx", ".docx", ".xlsx", ".zip"}  # zip files: look inside at the real text
    skip = {".mp4", ".mov", ".m4a", ".wav", ".mp3", ".jpg", ".jpeg", ".png", ".gif", ".webp", ".woff2", ".task", ".tflite", ".pyc"}
    hits = []
    for f in ROOT.rglob("*"):
        if {".venv", "node_modules", ".git", "__pycache__"} & set(f.parts) or not f.is_file() or f.suffix.lower() in skip:
            continue
        try:
            if f.suffix.lower() in office:
                with zipfile.ZipFile(f) as z:
                    for info in z.infolist():
                        if info.file_size < 20_000_000 and not info.filename.lower().endswith(tuple(skip)) \
                                and pat.search(z.read(info)):
                            hits.append(f"{f.relative_to(ROOT)} ({info.filename})")
                            break
            elif f.stat().st_size < 5_000_000 and pat.search(f.read_bytes()):
                hits.append(str(f.relative_to(ROOT)))
        except (OSError, zipfile.BadZipFile):
            pass
    say("STOP" if hits else "OK", "no API keys or email addresses in the folder" if not hits else f"key or email found in: {', '.join(hits[:5])}")
    free = shutil.disk_usage("/").free / 1e9
    say("OK" if free > 3 else "WARN", f"{free:.1f} GB free on the disk")

    stops, warns = results.count("STOP"), results.count("WARN")
    print(f"\n{'NOT READY' if stops else 'READY'}: {stops} STOP, {warns} WARN, {results.count('OK')} OK")
    return 1 if stops else 0


if __name__ == "__main__":
    sys.exit(main())
