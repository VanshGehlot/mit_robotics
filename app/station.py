#!/usr/bin/env python3
"""The device station: the MueKru app plus the room devices (a Wi-Fi camera and a Wio
Terminal). It is the same app as app/server.py with one page (/devices) and the device
addresses added, so server.py and run.sh stay exactly as they are.

    .venv/bin/python app/station.py --host 0.0.0.0 --port 8790 [--simulated] [...]
    ./scripts/station.sh                    (does the above and prints the firmware lines)

Every option of app/server.py works here too. Two more:

    --no-track    do not look for hands in the camera picture
    --open-lan    let other laptops on the Wi-Fi open the pages. Without it, a machine
                  that is not this laptop can only do the two device check-ins
                  (the camera's heartbeat and the Wio's poll). The app has no login, so
                  leave this off on a shared network.
"""
from __future__ import annotations

import socket
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))

import server  # noqa: E402
import devices  # noqa: E402


def lan_ip() -> str:
    """This laptop's address on the Wi-Fi, for the firmware. Sends no packet."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
        finally:
            s.close()
    except OSError:
        return ""


def is_local(handler) -> bool:
    ip = handler.client_address[0] if handler.client_address else ""
    return ip in ("::1", "::ffff:127.0.0.1") or ip.startswith("127.")


class StationHandler(server.Handler):
    def gate(self, method: str):
        """The path, or None when the request was already answered."""
        path = unquote(urlparse(self.path).path)
        if is_local(self) or devices.OPEN_LAN or (method, path) in devices.LAN_OPEN:
            return path
        try:
            self.send_error_json(403, "This address is for the room devices only.")
        except OSError:
            pass
        return None

    def do_GET(self):
        path = self.gate("GET")
        if path is None:
            return
        if path in ("/devices", "/devices.html"):
            try:
                return self.send_file(server.STATIC_DIR / "devices.html")
            except (BrokenPipeError, ConnectionResetError):
                return
        if path == "/api/devices" or path.startswith("/api/devices/") or path.startswith("/api/device/"):
            return devices.route(self, "GET", path)
        return super().do_GET()

    def do_POST(self):
        path = self.gate("POST")
        if path is None:
            return
        if path.startswith("/api/devices/"):
            return devices.route(self, "POST", path)
        return super().do_POST()

    def do_PUT(self):
        if self.gate("PUT") is None:
            return
        return super().do_PUT()


def main() -> int:
    args = sys.argv[1:]
    devices.TRACK = "--no-track" not in args
    devices.OPEN_LAN = "--open-lan" in args
    sys.argv = [sys.argv[0]] + [a for a in args if a not in ("--no-track", "--open-lan")]
    host, port = "127.0.0.1", "8790"
    for i, a in enumerate(sys.argv):
        if a == "--host" and i + 1 < len(sys.argv):
            host = sys.argv[i + 1]
        elif a.startswith("--host="):
            host = a.split("=", 1)[1]
        elif a == "--port" and i + 1 < len(sys.argv):
            port = sys.argv[i + 1]
        elif a.startswith("--port="):
            port = a.split("=", 1)[1]
    devices.init(server)
    server.Handler = StationHandler
    ip = lan_ip()
    if host in ("0.0.0.0", "::"):
        print(f"Device station: open http://127.0.0.1:{port}/devices on this laptop.", flush=True)
        print(f"Firmware: SERVER_HOST \"{ip or 'this laptop Wi-Fi address'}\", SERVER_PORT {port} "
              f"(firmware/camera and firmware/wio_terminal, in secrets.h).", flush=True)
        print("Other machines on the Wi-Fi can " + ("open every page (--open-lan)." if devices.OPEN_LAN
              else "only do the two device check-ins."), flush=True)
    else:
        print(f"Device station on {host}:{port}. The camera and the Wio cannot reach it: "
              f"start with --host 0.0.0.0 for that.", flush=True)
    try:
        return server.main()
    finally:
        devices.shutdown()


if __name__ == "__main__":
    sys.exit(main())
