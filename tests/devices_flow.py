#!/usr/bin/env python3
"""End-to-end check of the device station with stand-in devices. No hardware, no network.

    .venv/bin/python tests/devices_flow.py            # real hand model on the embroidery clip
    python3 tests/devices_flow.py --fake              # no model: scripted hands

It needs a lesson that is open for teaching people (the starter set is not: its consent
is "no", and then the Wio rightly shows no steps). MUEKRU_TEST_DATA and MUEKRU_TEST_MEDIA
point it at another data and media folder.

It copies data/ and media/ to a temp folder (APFS clones, so no real file is touched),
starts app/station.py on a spare port, starts tests/fake_devices.py, and walks the whole
flow: check-in, session, lesson, assign, steps, Wio answers, the camera relay, the live
hand check, an automatic alert, a trainer message, the Wio buttons and the LAN guard.
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ap = argparse.ArgumentParser()
ap.add_argument("--fake", action="store_true")
ap.add_argument("--port", type=int, default=8846)
args = ap.parse_args()
BASE = f"http://127.0.0.1:{args.port}"
EMB = "r-20261216-234500-e3b1"
results = []


def check(name, ok, note=""):
    results.append(bool(ok))
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({note})" if note else ""), flush=True)


def call(method, path, body=None, base=BASE):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data, {"Content-Type": "application/json"} if data else {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except OSError:
        return 0, {}


def wait_for(fn, seconds, step=0.4):
    end = time.time() + seconds
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    return last


def wio(extra=None):
    q = {"id": "wio-t", "fw": 2}
    q.update(extra or {})
    return call("GET", "/api/device/wio/poll?" + urllib.parse.urlencode(q))[1]


tmp = Path(tempfile.mkdtemp(prefix="muekru_devices_"))
procs = []
try:
    for name in ("data", "media"):
        src = Path(os.environ.get("MUEKRU_TEST_" + name.upper()) or ROOT / name)
        subprocess.run(["cp", "-c", "-R", str(src), str(tmp / name)], check=False)
        if not (tmp / name).is_dir():
            shutil.copytree(src, tmp / name)
    for f in ("accounts.json", "devices.json"):
        (tmp / "data" / f).unlink(missing_ok=True)
    has_emb = (tmp / "data" / "recordings" / EMB / "labels.json").is_file()
    env = dict(os.environ, MUEKRU_DATA_DIR=str(tmp / "data"), MUEKRU_MEDIA_DIR=str(tmp / "media"),
               PATH="/opt/homebrew/bin:" + os.environ.get("PATH", ""))
    if args.fake:
        env["MUEKRU_LIVE_FAKE"] = "moving"
    log = open(tmp / "station.log", "w")
    procs.append(subprocess.Popen([sys.executable, str(ROOT / "app" / "station.py"), "--host", "0.0.0.0",
                                   "--port", str(args.port)], env=env, stdout=log, stderr=log))
    check("station starts", wait_for(lambda: call("GET", "/api/health")[0] == 200, 15))

    clip = tmp / "media" / "recordings" / EMB / "clip.mp4" if has_emb else tmp / "media" / "clip.mp4"
    dev_log = open(tmp / "devices.log", "w")
    procs.append(subprocess.Popen([sys.executable, str(ROOT / "tests" / "fake_devices.py"), "--server", BASE,
                                   "--video", str(clip), "--stream-port", str(args.port + 1),
                                   "--camera-id", "cam-t", "--no-wio"], env=env, stdout=dev_log, stderr=dev_log))
    KEEP = ("robot_open", "run_pass", "pass_used", "taught_count", "lesson_open", "content_open")
    before = {k: call("GET", "/api/state")[1].get(k) for k in KEEP}
    wio()
    ov = wait_for(lambda: (lambda d: d if len(d.get("devices", [])) == 2 else None)(call("GET", "/api/devices")[1]), 10)
    check("camera and Wio check in and show online", ov and all(d["online"] for d in ov["devices"]))
    check("the camera's own address is not given to the page", ov and all("stream_url" not in d for d in ov["devices"]))
    check("unassigned Wio says so", wio() == {"assigned": False})

    _, trainer = call("POST", "/api/accounts", {"role": "trainer", "name": "Trainer"})
    _, trainee = call("POST", "/api/accounts", {"role": "trainee", "name": "Nok"})
    _, session = call("POST", "/api/sessions", {"title": "Practice", "trainer_id": trainer["id"]})
    call("POST", "/api/sessions/attend", {"session_id": session["id"], "trainee_id": trainee["id"]})
    tid = trainee["id"]
    if has_emb:
        st, ov = call("POST", "/api/devices/lesson", {"session_id": session["id"], "recording_id": EMB})
        check("trainer picks the embroidery lesson for the session",
              st == 200 and ov["sessions"][0]["lesson"]["title"] == "Sequin embroidery", ov["sessions"][0]["lesson"]["title"])
    st, _ = call("POST", "/api/devices/lesson", {"session_id": session["id"], "recording_id": "r-00000000-000000-0000"})
    check("a lesson that does not exist is refused", st == 404, str(st))
    st, _ = call("POST", "/api/devices/assign", {"trainee_id": tid, "device_id": "cam-t", "kind": "wio"})
    check("a camera cannot go in the Wio place", st == 400, str(st))
    call("POST", "/api/devices/assign", {"trainee_id": tid, "device_id": "cam-t"})
    st, ov = call("POST", "/api/devices/assign", {"trainee_id": tid, "device_id": "wio-t"})
    person = ov["sessions"][0]["attendees"][0]
    check("camera and Wio given to the trainee", person["camera"] == "cam-t" and person["wio"] == "wio-t")

    w = wio()
    check("Wio shows step 1 of the lesson in plain letters",
          w.get("assigned") and w["step"] == 1 and w["total"] >= 1 and w["description"].isascii() and w["description"],
          f"{w.get('action')} | {w.get('step')}/{w.get('total')} | {w.get('description')}")
    total = w["total"]
    for _ in range(total + 2):
        call("POST", "/api/devices/step", {"trainee_id": tid, "delta": 1})
    check("Next stops at the last step", wio()["step"] == total)
    call("POST", "/api/devices/step", {"trainee_id": tid, "step": 1})
    check("the trainer can jump to a step", wio()["step"] == 1)

    snap = urllib.request.urlopen(BASE + "/api/devices/snapshot?id=cam-t", timeout=8).read()
    check("this laptop passes the camera's picture on", snap[:2] == b"\xff\xd8" and len(snap) > 2000, f"{len(snap)} bytes")
    r1 = urllib.request.urlopen(BASE + "/api/devices/stream?id=cam-t", timeout=8)
    r2 = urllib.request.urlopen(BASE + "/api/devices/stream?id=cam-t", timeout=8)
    a, b = r1.read(30000), r2.read(30000)
    r1.close(); r2.close()
    check("two viewers get the stream at once (the board allows one)", b"\xff\xd8" in a and b"\xff\xd8" in b)

    def tracking():
        d = call("GET", f"/api/devices/trainee?id={tid}")[1]
        return d if d.get("tracking", {}).get("state") in ("on", "off") else None
    d = wait_for(tracking, 40)
    check("the hand check starts", d and d["tracking"]["state"] == "on", json.dumps(d["tracking"]) if d else "")
    check("the teacher's hands come as words, never as points",
          d and d["teacher"]["words"] and "points" not in json.dumps(d["teacher"]), d["teacher"]["words"] if d else "")
    live = wait_for(lambda: (lambda x: x if x["hands"] else None)(call("GET", f"/api/devices/live?id={tid}")[1]), 25, 0.2)
    check("the trainee's hands are found in the live picture", bool(live), f"seen {live['seen']}" if live else "")
    live = wait_for(lambda: (lambda x: x if x["status"]["code"] == "ok" else None)(call("GET", f"/api/devices/live?id={tid}")[1]), 15)
    check("hands at work read as on track", bool(live))

    # The camera goes away: the hand check must say so on the Wio by itself.
    procs[1].terminate()
    procs[1].wait(timeout=5)
    alert = wait_for(lambda: (lambda x: x if x.get("alert") else None)(wio()), 25)
    check("when the camera stops, the Wio gets a message with a beep level",
          bool(alert) and alert["alert_level"] == 2 and alert["alert_id"] > 0, alert.get("alert") if alert else "")
    old = wait_for(lambda: (lambda x: x if x.get("description", "").startswith("! ") else None)(
        call("GET", "/api/device/wio/poll?id=wio-t")[1]), 8)
    check("the first firmware gets the same line where the step text is", bool(old), old.get("description") if old else "")
    wio()  # back to firmware 2

    st, out = call("POST", "/api/devices/nudge", {"trainee_id": tid, "code": "good"})
    w = wio()
    check("a trainer's line reaches the Wio at once", st == 200 and w["alert"] == "Good work. Keep going." and w["alert_level"] == 3, w.get("alert"))
    st, _ = call("POST", "/api/devices/nudge", {"trainee_id": tid, "text": "ดีมาก"})
    check("a line the Wio cannot draw is refused", st == 400, str(st))
    call("POST", "/api/devices/nudge", {"trainee_id": tid, "text": "Turn the frame a little"})
    check("a typed line reaches the Wio", wio()["alert"] == "Turn the frame a little")

    wio({"btn": "help"})
    d = call("GET", f"/api/devices/trainee?id={tid}")[1]
    check("the Wio's help button reaches the trainer", (d.get("request") or {}).get("kind") == "help")
    call("POST", "/api/devices/ack", {"trainee_id": tid})
    check("the trainer can mark it seen", call("GET", f"/api/devices/trainee?id={tid}")[1].get("request") is None)

    state = call("GET", "/api/state")[1]
    check("the robot lock, the passes and the lesson switch are exactly as before",
          {k: state.get(k) for k in KEEP} == before)
    saved = json.loads((tmp / "data" / "devices.json").read_text())
    check("no picture and no hand point is written to disk",
          set(saved) == {"assignments", "steps"} and not list((tmp / "data").glob("**/*.jpg")))

    # The LAN guard: a machine that is not this laptop can only do the two check-ins.
    ip = ""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
    except OSError:
        pass
    if ip and not ip.startswith("127."):
        lan = f"http://{ip}:{args.port}"
        try:
            check("from the Wi-Fi: the Wio poll works", call("GET", "/api/device/wio/poll?id=wio-t&fw=2", base=lan)[0] == 200)
            check("from the Wi-Fi: the pages are refused", call("GET", "/devices", base=lan)[0] == 403)
            check("from the Wi-Fi: reset is refused", call("POST", "/api/reset", {}, base=lan)[0] == 403)
            check("from the Wi-Fi: the camera picture is refused", call("GET", "/api/devices/snapshot?id=cam-t", base=lan)[0] == 403)
        except OSError as e:
            check("the LAN guard could be reached", False, str(e))
    else:
        print("SKIP  LAN guard (this laptop has no Wi-Fi address)")
finally:
    for p in procs:
        try:
            p.terminate()
            p.wait(timeout=5)
        except Exception:
            p.kill()
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{sum(results)} of {len(results)} passed")
sys.exit(0 if all(results) else 1)
