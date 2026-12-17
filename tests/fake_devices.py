#!/usr/bin/env python3
"""Stand-ins for the Wi-Fi camera and the Wio Terminal, for trying the device station
with no hardware.

    python3 tests/fake_devices.py --server http://127.0.0.1:8790 --video media/clip.mp4
    python3 tests/fake_devices.py --server http://127.0.0.1:8790 --image media/poster.jpg

The camera stand-in serves an MJPEG stream on --stream-port (one viewer at a time, like
the real board) and checks in every 2 s. With --video the picture is that video played
in a loop (needs ffmpeg), so the hand check has real hands to look at. The Wio stand-in
polls every 0.7 s and prints what its screen would show.
"""
import argparse
import json
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

ap = argparse.ArgumentParser()
ap.add_argument("--server", default="http://127.0.0.1:8790")
ap.add_argument("--video")
ap.add_argument("--image")
ap.add_argument("--stream-port", type=int, default=8844)
ap.add_argument("--camera-id", default="cam-1")
ap.add_argument("--wio-id", default="wio-1")
ap.add_argument("--old-wio", action="store_true", help="poll like the first firmware (no fw=2)")
ap.add_argument("--no-camera", action="store_true")
ap.add_argument("--no-wio", action="store_true")
args = ap.parse_args()

frame = {"jpg": None}
lock = threading.Condition()


def put(jpg):
    with lock:
        frame["jpg"] = jpg
        lock.notify_all()


def play_video():
    while True:
        p = subprocess.Popen(
            ["ffmpeg", "-v", "error", "-re", "-stream_loop", "-1", "-i", args.video, "-an",
             "-vf", "fps=10,scale=640:-2", "-q:v", "6", "-f", "mjpeg", "-"],
            stdout=subprocess.PIPE)
        buf = b""
        while True:
            chunk = p.stdout.read1(65536)
            if not chunk:
                break
            buf += chunk
            while True:
                a = buf.find(b"\xff\xd8")
                b = buf.find(b"\xff\xd9", a + 2) if a >= 0 else -1
                if a < 0 or b < 0:
                    break
                put(buf[a:b + 2])
                buf = buf[b + 2:]
        time.sleep(1)


def show_image():
    jpg = open(args.image, "rb").read()
    while True:
        put(jpg)
        time.sleep(0.2)


class Cam(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=muekruframe")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while True:
                with lock:
                    lock.wait(1.0)
                    jpg = frame["jpg"]
                if jpg is None:
                    continue
                self.wfile.write(b"--muekruframe\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n" % len(jpg))
                self.wfile.write(jpg + b"\r\n")
        except OSError:
            pass


def camera():
    while True:
        body = json.dumps({"id": args.camera_id, "kind": "camera", "name": "Camera 1 (stand-in)",
                           "stream_url": f"http://127.0.0.1:{args.stream_port}/stream", "rssi": -48,
                           "uptime": int(time.monotonic())}).encode()
        try:
            urllib.request.urlopen(urllib.request.Request(args.server + "/api/devices/heartbeat", body,
                                   {"Content-Type": "application/json"}), timeout=3).read()
        except OSError as e:
            print("camera check-in failed:", e, flush=True)
        time.sleep(2)


def wio():
    last = None
    while True:
        q = {"id": args.wio_id, "rssi": -52, "uptime": int(time.monotonic())}
        if not args.old_wio:
            q["fw"] = 2
        try:
            d = json.loads(urllib.request.urlopen(
                args.server + "/api/device/wio/poll?" + urllib.parse.urlencode(q), timeout=3).read())
            key = json.dumps(d, sort_keys=True)
            if key != last:
                last = key
                if not d.get("assigned"):
                    line = "not assigned"
                elif d.get("alert"):
                    line = f"ALERT (level {d.get('alert_level')}, beep): {d['alert']}"
                else:
                    line = f"{d.get('action')} | Step {d.get('step')} / {d.get('total')} | {d.get('description')}"
                print(time.strftime("%H:%M:%S"), "WIO:", line, flush=True)
        except OSError as e:
            print("wio poll failed:", e, flush=True)
        time.sleep(0.7)


if not args.no_camera:
    if args.video:
        threading.Thread(target=play_video, daemon=True).start()
    elif args.image:
        threading.Thread(target=show_image, daemon=True).start()
    else:
        sys.exit("Give --video or --image for the camera stand-in (or --no-camera).")
    threading.Thread(target=camera, daemon=True).start()
if not args.no_wio:
    threading.Thread(target=wio, daemon=True).start()
if args.no_camera:
    while True:
        time.sleep(60)
HTTPServer(("127.0.0.1", args.stream_port), Cam).serve_forever()  # one viewer at a time, like the board
