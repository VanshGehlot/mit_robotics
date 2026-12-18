"""VQA check with Claude: when the trainee puts their hands down, a still picture from
their camera is sent to Claude with the current step's description, and Claude says
whether that step looks achieved.

Off when MUEKRU_VQA=0. Needs the `anthropic` package and Anthropic credentials
(`ant auth login`, or ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN in the environment).
Nothing is stored here: the picture is sent and then dropped from memory.

The frame is a JPEG from the trainee's camera (live only). Claude is told to look only
at the hands, tools and materials, and to answer in a fixed JSON shape.
"""
from __future__ import annotations

import base64
import importlib.util
import json
import os
import re
import threading
from pathlib import Path

ENABLED = os.environ.get("MUEKRU_VQA", "1").strip().lower() not in ("0", "false", "off", "no")
MODEL = os.environ.get("MUEKRU_VQA_MODEL") or "claude-opus-5-5"


def _env_float(name: str, default: float) -> float:
    try:
        v = float(os.environ.get(name) or default)
        return v if v == v and v not in (float("inf"), float("-inf")) else default
    except ValueError:
        return default


CONFIDENCE = max(0.0, min(1.0, _env_float("MUEKRU_VQA_CONFIDENCE", 0.8)))
TIMEOUT_S = _env_float("MUEKRU_VQA_TIMEOUT", 30.0)
_KEYLIKE = re.compile(r"\b(?:sk|ek|rk)[-_][A-Za-z0-9_\-*.]{4,}")

_lock = threading.Lock()
_client = None
_probe = None  # {"ready", "why"} cached

SCHEMA = {
    "type": "object",
    "properties": {
        "achieved": {"type": "boolean"},
        "confidence": {"type": "number"},
        "reason": {"type": "string"},
    },
    "required": ["achieved", "confidence", "reason"],
    "additionalProperties": False,
}

SYSTEM = (
    "You are checking a still picture from a camera pointed at a beginner's hands at a work "
    "table. You are given one lesson step. Decide whether the picture shows that step "
    "achieved (done). Look only at the hands, tools and materials. Never describe or judge "
    "the person, their face, or anything else in the room. If the hands, tools or materials "
    "are not clearly visible, say achieved is false with low confidence. Be strict: only say "
    "achieved is true when the picture clearly shows the described result."
)


def _credentials_hint() -> str:
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        return ""
    if (Path.home() / ".config" / "anthropic").exists() or os.environ.get("ANTHROPIC_PROFILE"):
        return ""
    return "No Anthropic credentials found. Run `ant auth login` (or set ANTHROPIC_API_KEY) on this laptop."


def status() -> dict:
    """Can the VQA check run right now? Cheap after the first call."""
    global _probe
    out = {"enabled": ENABLED, "ready": False, "why": "", "model": MODEL, "confidence": CONFIDENCE}
    if not ENABLED:
        out["why"] = "VQA is off (MUEKRU_VQA=0)."
        return out
    if _probe is None:
        why = ""
        if importlib.util.find_spec("anthropic") is None:
            why = "The anthropic package is missing (.venv/bin/pip install anthropic)."
        else:
            why = _credentials_hint()
        _probe = {"ready": not why, "why": why}
    out["ready"] = _probe["ready"]
    out["why"] = _probe["why"]
    return out


def _get_client():
    global _client
    with _lock:
        if _client is None:
            import anthropic
            _client = anthropic.Anthropic(timeout=TIMEOUT_S, max_retries=1)
        return _client


def safe_error(e: Exception) -> str:
    text = f"{type(e).__name__}: {e}"
    text = _KEYLIKE.sub("[key hidden]", text)
    return text[:200]


def evaluate(jpg: bytes, description: str, step_number: int, total: int) -> dict:
    """Ask Claude whether the picture shows the step achieved. Raises on failure."""
    client = _get_client()
    image_b64 = base64.standard_b64encode(jpg).decode("ascii")
    prompt = (
        f"Lesson step {step_number} of {total}: {description}\n\n"
        "Does this picture show that step achieved? Answer with JSON only: "
        '{"achieved": true or false, "confidence": a number from 0 to 1, "reason": fewer than 15 words}.'
    )
    response = client.beta.messages.create(
        model=MODEL,
        max_tokens=512,
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        system=SYSTEM,
        messages=[{
            "role": "user",
            "content": [
                {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": image_b64}},
                {"type": "text", "text": prompt},
            ],
        }],
    )
    if getattr(response, "stop_reason", None) == "refusal":
        raise RuntimeError("The model declined to answer")
    text = next((b.text for b in response.content if getattr(b, "type", None) == "text"), "")
    if not text:
        raise RuntimeError("The model gave no text answer")
    try:
        data = json.loads(text)
    except ValueError:
        raise RuntimeError("The model's answer was not JSON")
    try:
        conf = float(data.get("confidence", 0))
    except (TypeError, ValueError):
        conf = 0.0
    conf = max(0.0, min(1.0, conf))
    return {
        "ok": True,
        "achieved": bool(data.get("achieved")),
        "confidence": round(conf, 3),
        "reason": str(data.get("reason") or "")[:160],
        "model": getattr(response, "model", MODEL) or MODEL,
    }
