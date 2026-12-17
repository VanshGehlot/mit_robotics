"""Wio Terminal over USB serial: the same poll/step answer as the Wi-Fi route,
carried on the USB cable instead of the network.

Firmware with USE_SERIAL = true writes a line every ~700 ms:

  POLL id=wio-1 uptime=123\n

and reads one line back:

  STATE {"assigned":true,"trainee":"Mai","action":"...","step":1,"total":3}\n
  ERR <message>\n

Any other line (the firmware's own debug prints, boot noise) is ignored, and
the firmware ignores lines that are not STATE/ERR. The bridge registers the
device through devices.poll_wio, so the /devices page treats it like a Wi-Fi
Wio Terminal; only its ip reads "USB serial".

Start with `python3 app/server.py --serial auto` (first /dev/cu.usbmodem*) or
`--serial /dev/cu.usbmodemXXXX`. Standard library only (termios + select).
"""
import errno
import glob
import json
import os
import select
import termios
import threading

import devices

SERIAL_IP = "USB serial"
BAUD = termios.B115200 if hasattr(termios, "B115200") else 115200

_spec = "auto"
_stop = threading.Event()
_thread = None


def start(spec: str) -> None:
    """Start reading the Wio Terminal on `spec` ("auto" finds /dev/cu.usbmodem*)."""
    global _spec, _thread
    _spec = (spec or "auto").strip() or "auto"
    _stop.clear()
    _thread = threading.Thread(target=_run, name="wio-serial", daemon=True)
    _thread.start()


def shutdown() -> None:
    _stop.set()
    if _thread is not None:
        _thread.join(timeout=2)


def find_port(spec: str):
    if spec == "auto":
        for pattern in ("/dev/cu.usbmodem*", "/dev/cu.usbserial*"):
            found = sorted(glob.glob(pattern))
            if found:
                return found[0]
        return None
    return spec if os.path.exists(spec) else None


def _open(port: str) -> int:
    fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    try:
        attrs = termios.tcgetattr(fd)
        attrs[0] = 0  # iflag: no CR/NL translation, no flow control
        attrs[1] = 0  # oflag: raw output
        attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL  # 8N1
        attrs[3] = 0  # lflag: no echo, no line editing
        attrs[4] = BAUD  # ispeed
        attrs[5] = BAUD  # ospeed
        attrs[6][termios.VMIN] = 0
        attrs[6][termios.VTIME] = 0
        termios.tcsetattr(fd, termios.TCSANOW, attrs)
    except (termios.error, OSError):
        os.close(fd)
        raise
    return fd


def _write(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view and not _stop.is_set():
        try:
            n = os.write(fd, view)
        except BlockingIOError:
            n = 0
        if n:
            view = view[n:]
            continue
        select.select([], [fd], [], 0.2)
    if view:
        raise OSError(errno.EAGAIN, "serial write stopped")


def _serve(fd: int) -> None:
    buf = b""
    while not _stop.is_set():
        ready, _, _ = select.select([fd], [], [], 0.2)
        if not ready:
            continue
        try:
            chunk = os.read(fd, 4096)
        except BlockingIOError:
            continue
        if not chunk:
            raise OSError(errno.EIO, "port closed")
        buf += chunk
        while b"\n" in buf:
            raw, buf = buf.split(b"\n", 1)
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith("POLL"):
                try:
                    _answer(fd, line)
                except OSError:
                    raise
                except Exception as e:
                    print(f"Wio serial: poll error: {type(e).__name__}: {e}", flush=True)
        if len(buf) > 4096:  # noise without a newline
            buf = b""


def _answer(fd: int, line: str) -> None:
    fields = {}
    for token in line.split()[1:]:
        if "=" in token:
            key, value = token.split("=", 1)
            fields[key] = value
    try:
        state = devices.poll_wio(
            fields.get("id"), name=fields.get("name"),
            rssi=devices.number_or_none(fields.get("rssi")),
            uptime=devices.number_or_none(fields.get("uptime")), ip=SERIAL_IP)
        payload = "STATE " + json.dumps(state, separators=(",", ":"), ensure_ascii=False) + "\n"
    except devices.S.ApiError as e:
        payload = "ERR " + str(e.message).replace("\n", " ") + "\n"
    _write(fd, payload.encode("utf-8"))


def _run() -> None:
    waiting = False
    while not _stop.is_set():
        port = find_port(_spec)
        if port is None:
            if not waiting:
                waiting = True
                if _spec == "auto":
                    print("Wio serial: waiting for a USB serial device (for example /dev/cu.usbmodem*)",
                          flush=True)
                else:
                    print(f"Wio serial: waiting for {_spec}", flush=True)
            _stop.wait(1.0)
            continue
        try:
            fd = _open(port)
        except OSError as e:
            if not waiting:
                waiting = True
                print(f"Wio serial: cannot open {port}: {e.strerror or e}", flush=True)
            _stop.wait(1.0)
            continue
        waiting = False
        print(f"Wio serial: reading {port} at 115200 baud", flush=True)
        try:
            _serve(fd)
        except OSError as e:
            if not _stop.is_set():
                print(f"Wio serial: {port} disconnected ({e.strerror or e}); waiting for it",
                      flush=True)
        finally:
            try:
                os.close(fd)
            except OSError:
                pass
        if not _stop.is_set():
            _stop.wait(1.0)
