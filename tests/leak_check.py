#!/usr/bin/env python3
"""Live leak check: call every data address of a running MueKru server and
report anything that gives out hand coordinates while robots are off.

Read only. It never changes the server's state. Standard library only.

    python3 tests/leak_check.py 8790:media 8791:/tmp/muekru_preview/media

Each argument is PORT or PORT:MEDIA_DIR. With a media folder, every file in it
is also requested through /media/ (first 4 KB for videos, whole JSON files).

A body leaks when its JSON holds a 21-point hand, an {x, y} point, or an
[x, y, z] triple with a fraction in it, or when a zip comes back.
Exit code 0 when nothing leaked, 1 otherwise.
"""
from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

ROBOT_ROUTES = ("/api/hands", "/api/hands3d", "/api/robot", "/api/export")


def coordinate_arrays(obj, path="$"):
    found = []
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)  # noqa: E731
    if isinstance(obj, dict):
        if num(obj.get("x")) and num(obj.get("y")):
            found.append(f"{path}: x, y point")
        for k, v in obj.items():
            found += coordinate_arrays(v, f"{path}.{k}")
    elif isinstance(obj, list):
        if len(obj) == 21 and all(isinstance(p, (list, dict)) for p in obj):
            found.append(f"{path}: 21-point hand")
        elif len(obj) == 3 and all(num(v) for v in obj) and any(float(v) != int(v) for v in obj):
            found.append(f"{path}: [x, y, z]")
        for i, v in enumerate(obj):
            found += coordinate_arrays(v, f"{path}[{i}]")
    return found


def get(port: int, path: str, head_only: bool = False):
    headers = {"Range": "bytes=0-4095"} if head_only else {}
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        with e:
            return e.code, e.read(), e.headers.get("Content-Type", "")


def check_port(port: int, media: Path | None) -> int:
    status, raw, _ = get(port, "/api/state")
    if status != 200:
        print(f"\nPort {port}: /api/state gave {status}. Is the server running?")
        return 1
    st = json.loads(raw)
    print(f"\nPort {port}  mode={st.get('mode')}  simulated={st.get('simulated')}  "
          f"robot_open={st.get('robot_open')}  reason=\"{st.get('reason')}\"  "
          f"consent confirmed={st.get('labels_consent', {}).get('confirmed')}  "
          f"steps_version={st.get('steps_version')}  pass_stale={st.get('pass_stale')}")
    if st.get("robot_open"):
        print("  Robots are ON here, so this is not a robots-off check. Nothing else tested.")
        return 1

    routes = ["/api/state", "/api/labels", "/api/tests", "/api/rec", *ROBOT_ROUTES, "/api/table/video",
              "/api/coach/step"]
    status, raw, _ = get(port, "/api/rec")
    recs = (json.loads(raw).get("recordings") or []) if status == 200 else []
    rec_ids = [r.get("id") for r in recs]
    # The four public samples ship their hand tracking in static/samples (on GitHub and the
    # website), so their outline is not a leak. Every other recording follows the robot gate.
    public_outline = {f"/api/rec/{r.get('id')}/hands/outline" for r in recs if isinstance(r.get("sample"), dict)}
    for rid in rec_ids:
        routes += [f"/api/rec/{rid}", f"/api/rec/{rid}/hands", f"/api/rec/{rid}/hands/outline", f"/api/table/video?rec={rid}"]
    for lang in [lang.get("code") for lang in st.get("languages") or []][:7]:
        routes.append(f"/api/voice?lang={lang}&step=1")
    if media and media.is_dir():
        for f in sorted(media.rglob("*")):
            if f.is_file() and "/tts/" not in f.as_posix() and "/backups/" not in f.as_posix():
                routes.append("/media/" + quote(f.relative_to(media).as_posix()))

    # Server-only files (the learner scorer's copy of his hand points, the raw hand files)
    # must never come back from any address, including path tricks.
    # /api/table/hands3d and the webcam check were removed on purpose: points are for the robot lab only.
    server_only = ["/api/table/hands3d", "/api/learner/check",
                   "/media/learner_ref_hands.json", "/static/learner_ref_hands.json",
                   "/data/learner_ref_hands.json", "/learner_ref_hands.json",
                   "/media/../data/learner_ref_hands.json", "/static/../../data/learner_ref_hands.json",
                   "/media/../data/hands3d.json", "/static/../../data/hands.json", "/data/hands3d.json"]
    routes += server_only

    leaks = 0
    for path in routes:
        is_media = path.startswith("/media/")
        head_only = (is_media and not path.endswith(".json")) or path.startswith("/api/table/video")
        status, body, kind = get(port, path, head_only=head_only)
        name = path.rsplit("/", 1)[-1].lower()
        problem = ""
        if path in public_outline:
            pass  # a public sample's hand outline (see above)
        elif path in server_only:
            if status == 200:
                problem = f"server-only file served ({status})"
        elif path in ROBOT_ROUTES and status != 403:
            problem = f"robot data route answered {status}, not 403"
        elif is_media and name.startswith("hands") and status != 403:
            problem = f"hand file served through /media/ ({status})"
        elif "zip" in kind:
            problem = "a zip came back"
        elif "json" in kind and body:
            try:
                hits = coordinate_arrays(json.loads(body))
            except ValueError:
                hits = []
            if hits:
                problem = f"hand coordinates: {hits[0]}" + (f" and {len(hits) - 1} more" if len(hits) > 1 else "")
        if problem:
            leaks += 1
        what = "json" if "json" in kind else (kind.split(";")[0] or "-")
        note = ""
        if "json" in kind and status >= 400:
            try:
                note = json.loads(body).get("error", "")
            except ValueError:
                note = ""
        print(f"  {'LEAK' if problem else 'ok  '}  {status}  {what:<18} {len(body):>9} B  {path}"
              + (f"  ({note})" if note else "") + (f"  <-- {problem}" if problem else ""))
    print(f"  {len(routes)} addresses, {leaks} leaks")
    return 1 if leaks else 0


def main() -> int:
    targets = sys.argv[1:] or ["8790:media"]
    bad = 0
    for t in targets:
        port, _, media = t.partition(":")
        bad |= check_port(int(port), Path(media).expanduser() if media else None)
    print("\nRESULT:", "no hand coordinates while robots are off" if not bad else "LEAKS FOUND")
    return bad


if __name__ == "__main__":
    sys.exit(main())
