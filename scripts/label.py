#!/usr/bin/env python3
"""Draft the MueKru lesson steps from the demo clip with an AI model.

Takes 2 frames a second (1280 px wide JPEG) with ffmpeg, sends them in order with
their timestamps to the AI model, and gets back steps in a fixed JSON format.

SAFETY: by default this is a dry run. It extracts the frames, prints what would be
sent and roughly what it costs, and sends nothing. To really send frames you must
pass --send together with BOTH confirmations:
    --owned       we own this clip (not filmed on a client rig, not delivered to a client)
    --consent-ai  the worker agreed to sending frames to an outside AI service
Without both, nothing leaves this machine.

Output: data/labels.ai.json (always). It replaces data/labels.json only when
labels.json is still the placeholder, or when you pass --replace. The old file is
backed up first. The worker's consent and the source details are carried over from
the existing labels.json, never invented here.

Provider: nothing about the AI provider is fixed in this file. Set these in the
environment before using --send:
    MUEKRU_LABEL_CLIENT   the provider's Python SDK client, as "package:ClientClass"
    MUEKRU_LABEL_MODEL    the model ID to call
The SDK reads its own API key from the environment. The key is never hardcoded,
printed or saved.

Usage:
    .venv/bin/python scripts/label.py                      # dry run
    .venv/bin/python scripts/label.py --send --owned --consent-ai
"""
import argparse
import base64
import importlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODEL = os.environ.get("MUEKRU_LABEL_MODEL", "")   # the model ID, set in the environment
REQUEST_BUDGET_BYTES = 24 * 1024 * 1024   # stay well under the 32 MB request limit
MAX_IMAGES = 600                          # per-request image limit on 1M-context models
PRICE_IN, PRICE_OUT = 4.00, 20.00         # USD per million tokens

# The languages to draft besides English. Add a recording passes the ones picked for this
# recording in MUEKRU_LABEL_LANGS (comma list of the codes in app/server.py). Unset: these six.
# Thai is always drafted, because the trainer's check line ("check_th") is in Thai.
DEFAULT_LANGS = ("th", "my", "km", "lo", "vi", "zh")
LANG_RULES = {
    "th": '"th" is the same instruction in natural, everyday Thai that a new factory worker in Thailand would understand. Keep it as short and plain as the English. A native Thai speaker will check it.',
    "my": '"my" is the same instruction in plain, everyday Burmese (Myanmar script, Unicode, never Zawgyi) that a new Myanmar factory worker in Thailand would understand. Keep it short and plain. A native Burmese speaker will check it.',
    "km": '"km" is the same instruction in plain, everyday Khmer (Khmer script, Unicode) that a new Cambodian factory worker in Thailand would understand.',
    "lo": '"lo" is the same instruction in plain, everyday Lao (Lao script, Unicode) that a new Lao factory worker in Thailand would understand.',
    "vi": '"vi" is the same instruction in plain, everyday Vietnamese with full tone marks.',
    "zh": '"zh" is the same instruction in plain Simplified Chinese.',
    "hi": '"hi" is the same instruction in plain, everyday Hindi (Devanagari script).',
    "bn": '"bn" is the same instruction in plain, everyday Bengali (Bengali script).',
    "ne": '"ne" is the same instruction in plain, everyday Nepali (Devanagari script).',
    "ind": '"ind" is the same instruction in plain, everyday Indonesian (Bahasa Indonesia).',
    "ms": '"ms" is the same instruction in plain, everyday Malay (Bahasa Melayu).',
    "tl": '"tl" is the same instruction in plain, everyday Filipino (Tagalog).',
    "ja": '"ja" is the same instruction in plain, everyday Japanese.',
    "ko": '"ko" is the same instruction in plain, everyday Korean (Hangul).',
}


def pick_langs() -> tuple:
    want = {c.strip() for c in os.environ.get("MUEKRU_LABEL_LANGS", "").split(",") if c.strip()}
    if not want & set(LANG_RULES):
        return DEFAULT_LANGS
    return tuple(c for c in LANG_RULES if c in want or c == "th")


LANGS = pick_langs()  # every lesson language drafted here except English

SYSTEM = """You turn a first-person work video into a short lesson for a beginner.

You get the video as frames in time order. A text line "t=12.5s" comes right before each frame and gives its time in seconds.

Write the steps a beginner must do to copy this job. Rules:
- 4 or 5 steps. When the same action repeats (for example one part after another), write it once as one step that covers all the repeats.
- start and end are seconds taken from the frame times. Steps run in order, do not overlap, the first starts at 0 and the last ends at the clip length.
- "en" is one short instruction in plain English, under 12 words, starting with a verb. Name only parts and tools you can actually see.
@@LANG_LINES@@
- Keep every translation as short and plain as the English. Use the same name for the same part in every step. A native speaker of each language will check it.
- "check" is what a trainer can see to confirm the step was done right, in plain English.
- Only describe what is visible in the frames. If something is unclear, say so in "notes" instead of guessing.
- "skill" is a short snake_case name for the whole job."""
SYSTEM = SYSTEM.replace("@@LANG_LINES@@", "\n".join(
    ["- " + LANG_RULES["th"], '- "check_th" is the "check" line in the same plain Thai.']
    + ["- " + LANG_RULES[c] for c in LANGS if c != "th"]))

SCHEMA = {
    "type": "object",
    "properties": {
        "skill": {"type": "string"},
        "title_en": {"type": "string"},
        "steps": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "integer"},
                    "start": {"type": "number"},
                    "end": {"type": "number"},
                    "en": {"type": "string"},
                    **{c: {"type": "string"} for c in LANGS},
                    "check": {"type": "string"},
                    "check_th": {"type": "string"},
                },
                "required": ["id", "start", "end", "en", *LANGS, "check", "check_th"],
                "additionalProperties": False,
            },
        },
        "notes": {"type": "string"},
    },
    "required": ["skill", "title_en", "steps", "notes"],
    "additionalProperties": False,
}


def extract_frames(video: Path, out_dir: Path, fps: float, width: int, q: int) -> list:
    for old in out_dir.glob("f_*.jpg"):
        old.unlink()
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(video), "-vf",
           f"fps={fps},scale={width}:-2", "-q:v", str(q), str(out_dir / "f_%04d.jpg")]
    subprocess.run(cmd, check=True)
    files = sorted(out_dir.glob("f_*.jpg"))
    return [(i / fps, f) for i, f in enumerate(files)]


def duration_of(video: Path) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                          "-of", "default=nw=1:nk=1", str(video)],
                         check=True, capture_output=True, text=True).stdout.strip()
    return float(out)


def validate(result: dict, duration: float) -> list:
    problems = []
    steps = result.get("steps", [])
    if not 4 <= len(steps) <= 5:
        problems.append(f"{len(steps)} steps, expected 4 or 5")
    prev_end = 0.0
    for s in steps:
        if s["end"] <= s["start"]:
            problems.append(f"step {s['id']}: end {s['end']} is not after start {s['start']}")
        if s["start"] < prev_end - 0.01:
            problems.append(f"step {s['id']}: overlaps the step before")
        prev_end = s["end"]
        for k in ("en", "check", "check_th") + LANGS:
            if not s[k].strip():
                problems.append(f"step {s['id']}: empty {k}")
    if steps and abs(steps[-1]["end"] - duration) > 1.0:
        problems.append(f"last step ends at {steps[-1]['end']}, clip is {duration:.1f}s")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--video", default=str(ROOT / "media" / "clip.mp4"))
    ap.add_argument("--fps", type=float, default=2.0)
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--send", action="store_true", help="really call the API (needs --owned and --consent-ai)")
    ap.add_argument("--owned", action="store_true", help="confirm we own this clip")
    ap.add_argument("--consent-ai", action="store_true", help="confirm the worker agreed to frames going to an outside AI service")
    ap.add_argument("--replace", action="store_true", help="replace data/labels.json even if it is not the placeholder")
    ap.add_argument("--effort", default="high", choices=["low", "medium", "high", "xhigh", "max"])
    ap.add_argument("--labels", default=str(ROOT / "data" / "labels.json"),
                    help="the labels.json to update (default data/labels.json)")
    ap.add_argument("--hint", default="", help="what the person who added the video calls the job")
    args = ap.parse_args()

    video = Path(args.video)
    duration = duration_of(video)
    work = Path(tempfile.mkdtemp(prefix="muekru_frames_"))
    try:
        # Pick the best JPEG quality that keeps the whole request under budget.
        for q in (3, 5, 7, 9, 12):
            frames = extract_frames(video, work, args.fps, args.width, q)
            raw = sum(f.stat().st_size for _, f in frames)
            if raw * 4 / 3 < REQUEST_BUDGET_BYTES:
                break
        if raw * 4 / 3 >= REQUEST_BUDGET_BYTES:
            print("Frames are too big even at low quality. Lower --fps or --width.", file=sys.stderr)
            return 1
        if len(frames) > MAX_IMAGES:
            print(f"{len(frames)} frames is over the {MAX_IMAGES} image limit.", file=sys.stderr)
            return 1
        tok_per_img = -(-args.width // 28) * -(-int(args.width * 800 / 1280) // 28)
        est_in = len(frames) * (tok_per_img + 10) + 800
        print(f"Clip {video.name}: {duration:.1f}s -> {len(frames)} frames at {args.fps} fps, "
              f"{args.width}px, JPEG q={q}, {raw * 4 / 3 / 1e6:.1f} MB as base64")
        print(f"About {est_in:,} input tokens, roughly ${est_in * PRICE_IN / 1e6:.2f} in plus output. Model {MODEL or 'not set'}, effort {args.effort}.")

        if not args.send:
            print("Dry run. Nothing was sent. Add --send --owned --consent-ai once both are confirmed.")
            return 0
        if not (args.owned and args.consent_ai):
            print("Refusing to send: both --owned and --consent-ai are required.", file=sys.stderr)
            return 2

        # The provider's SDK is only needed when really sending.
        spec = os.environ.get("MUEKRU_LABEL_CLIENT", "")
        if ":" not in spec or not MODEL:
            print("Set MUEKRU_LABEL_CLIENT (package:ClientClass) and MUEKRU_LABEL_MODEL first.", file=sys.stderr)
            return 1
        sdk_name, client_name = spec.split(":", 1)
        try:
            sdk = importlib.import_module(sdk_name)
        except ImportError:
            print(f"The package {sdk_name} is not installed.", file=sys.stderr)
            return 1

        content = []
        for t, f in frames:
            content.append({"type": "text", "text": f"t={t:.1f}s"})
            content.append({"type": "image", "source": {
                "type": "base64", "media_type": "image/jpeg",
                "data": base64.standard_b64encode(f.read_bytes()).decode("ascii")}})
        if args.hint.strip():
            content.append({"type": "text", "text": f"The person who added this video calls the job: {args.hint.strip()[:120]}"})
        content.append({"type": "text", "text": f"The clip is {duration:.1f} seconds long. Write the steps."})

        client = getattr(sdk, client_name)()
        t0 = time.time()
        try:
            with client.beta.messages.stream(
                model=MODEL,
                max_tokens=64000,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                system=SYSTEM,
                output_config={"effort": args.effort,
                               "format": {"type": "json_schema", "schema": SCHEMA}},
                messages=[{"role": "user", "content": content}],
            ) as stream:
                msg = stream.get_final_message()
        except sdk.BadRequestError as e:
            print(f"Bad request: {e.message}", file=sys.stderr); return 1
        except sdk.AuthenticationError:
            print("No valid credentials. Set the API key in the environment.", file=sys.stderr); return 1
        except sdk.CredentialsError:  # a saved sign-in whose credentials file is missing or unreadable
            print("No AI API access on this laptop. Set the API key in the environment.", file=sys.stderr); return 1
        except sdk.PermissionDeniedError:
            print("These credentials cannot use this model.", file=sys.stderr); return 1
        except sdk.RateLimitError:
            print("Rate limited after retries. Try again in a minute.", file=sys.stderr); return 1
        except sdk.APIStatusError as e:
            print(f"API error {e.status_code}: {e.message}", file=sys.stderr); return 1
        except sdk.APIConnectionError:
            print("Network error. Check the connection.", file=sys.stderr); return 1
        except TypeError as e:  # the SDK found no key and no sign-in
            if "authentication" in str(e).lower():
                print("No AI API access on this laptop. Set the API key in the environment.", file=sys.stderr); return 1
            raise

        if msg.stop_reason == "refusal":
            cat = msg.stop_details.category if msg.stop_details else None
            print(f"The AI model declined (category {cat}). Nothing saved.", file=sys.stderr); return 1
        if msg.stop_reason == "max_tokens":
            print("Reply was cut off at max_tokens. Nothing saved.", file=sys.stderr); return 1
        text = next((b.text for b in msg.content if b.type == "text"), None)
        if not text:
            print("No text in the reply. Nothing saved.", file=sys.stderr); return 1
        raw_path = Path(args.labels).with_name("labels.ai.raw.json")
        raw_path.write_text(text)  # saved first, so a bug below can never lose a paid reply
        result = json.loads(text)

        problems = validate(result, duration)
        u = msg.usage
        cost = u.input_tokens * PRICE_IN / 1e6 + u.output_tokens * PRICE_OUT / 1e6
        print(f"Done in {time.time() - t0:.0f}s, served by {msg.model}. "
              f"{u.input_tokens:,} in / {u.output_tokens:,} out, about ${cost:.2f}. request {getattr(msg, '_request_id', None) or 'n/a'}")

        old_path = Path(args.labels)
        old = json.loads(old_path.read_text()) if old_path.exists() else {}
        labels = {
            "skill": result["skill"],
            "title_en": result["title_en"],
            "draft_source": "ai",
            "draft_note": "Drafted by AI from frames. A person must review every step. Every translation stays draft until a native speaker checks it.",
            "draft_meta": {"model": msg.model, "effort": args.effort, "fps": args.fps,
                           "frames": len(frames), "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                           "notes": result["notes"], "problems": problems},
            "clip": old.get("clip", {"file": "media/clip.mp4", "duration_s": duration}),
            "source": old.get("source", {"owner": "", "country": "", "ownership_confirmed": False}),
            "consent": old.get("consent", {"lesson": False, "robot": False, "confirmed": False}),
            **({"worker": old["worker"]} if isinstance(old.get("worker"), dict) else {}),
            "steps": [{
                "id": i + 1, "start": float(s["start"]), "end": float(s["end"]),
                "en": s["en"].strip(), "check": s["check"].strip(), "check_th": s["check_th"].strip(),
                **{k: s[k].strip() for k in LANGS}, **{f"{k}_status": "draft" for k in LANGS},
                "reviewed": False,
            } for i, s in enumerate(result["steps"])],
        }
        draft_path = old_path.with_name("labels.ai.json")
        draft_path.write_text(json.dumps(labels, ensure_ascii=False, indent=2))
        print(f"Saved {draft_path.name}")
        for s in labels["steps"]:
            print(f"  {s['id']}. {s['start']:>5.1f}-{s['end']:<5.1f} {s['en']}  | check: {s['check']}")
        if problems:
            print("Check these before using it:", *problems, sep="\n  ")
        if result["notes"].strip():
            print(f"The AI's notes: {result['notes']}")

        if old.get("draft_source") == "placeholder" or args.replace or not old_path.exists():
            if old_path.exists():
                backups = old_path.parent / "backups"
                backups.mkdir(parents=True, exist_ok=True)
                stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                shutil.copy2(old_path, backups / f"labels_{stamp}.json")
            shutil.copy2(draft_path, old_path)
            print(f"{old_path.name} now uses this draft (old file backed up in {old_path.parent.name}/backups).")
        else:
            print("data/labels.json was left alone because it has your edits. Use --replace to overwrite it.")
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
