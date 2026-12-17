"""The wristband: a small board on a USB cable that taps and beeps. Standard library only.

The band speaks plain lines at 115200 baud (see firmware/muekru_band):
    laptop -> band   "?" who are you    "N" not yet (one long tap, low beep)
                     "R" right (two short soft taps, no beep)    "T" test
                     "S" stop now       "P<0-255>" strength
    band -> laptop   "MUEKRU-BAND 1" at start and after "?",  "OK" after a command

A background thread looks for the band, keeps the cable open and notices when it is
unplugged. Nothing here can block or break the app: a missing band only means
status()["connected"] is False ("Band off") and play() returns False.

MUEKRU_BAND_PORT=/dev/cu.xxx   use this port only (also for a paired Bluetooth serial port)
"""
from __future__ import annotations

import glob
import os
import select
import termios
import threading
import time

PATTERNS = ("/dev/cu.usbserial*", "/dev/cu.SLAB_USBtoUART*", "/dev/cu.wchusbserial*", "/dev/cu.usbmodem*")
HELLO = "MUEKRU-BAND"
COMMANDS = {"not_yet": "N", "right": "R", "test": "T", "stop": "S"}

_lock = threading.Lock()
_fd = None
_port = None
_seen = 0.0       # last time the band said anything that proves it is our band
_strength = 180
_thread = None
_stop = threading.Event()


def _ports() -> list:
    only = os.environ.get("MUEKRU_BAND_PORT")
    if only:
        return [only]
    found = []
    for p in PATTERNS:
        found.extend(sorted(glob.glob(p)))
    return found


def _open(path: str):
    fd = os.open(path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    try:
        attrs = termios.tcgetattr(fd)
        attrs[0] = 0                                   # input: raw
        attrs[1] = 0                                   # output: raw
        attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
        attrs[3] = 0                                   # no echo, no line mode
        try:
            fast = list(attrs)
            fast[4] = fast[5] = termios.B115200
            termios.tcsetattr(fd, termios.TCSANOW, fast)
        except termios.error:
            termios.tcsetattr(fd, termios.TCSANOW, attrs)  # a test port has no speed; still raw, no echo
    except termios.error:
        pass
    return fd


def _close():
    global _fd, _port, _seen
    if _fd is not None:
        try:
            os.close(_fd)
        except OSError:
            pass
    _fd, _port, _seen = None, None, 0.0


def _write(text: str) -> bool:
    if _fd is None:
        return False
    try:
        os.write(_fd, (text + "\n").encode("ascii"))
        return True
    except OSError:
        _close()
        return False


def _read_lines(wait: float) -> list:
    """Whatever the band said in the next `wait` seconds, as lines."""
    if _fd is None:
        return []
    buf = b""
    end = time.monotonic() + wait
    while time.monotonic() < end:
        try:
            r, _, _ = select.select([_fd], [], [], max(0.0, end - time.monotonic()))
            if not r:
                break
            chunk = os.read(_fd, 256)
        except (OSError, ValueError):
            _close()
            break
        if not chunk:
            _close()  # unplugged
            break
        buf += chunk
        if b"\n" in buf and (HELLO.encode() in buf or b"OK" in buf):
            break
    return [x.strip() for x in buf.decode("ascii", "replace").splitlines() if x.strip()]


def _try_connect() -> None:
    global _fd, _port, _seen
    for path in _ports():
        try:
            fd = _open(path)
        except OSError:
            continue
        _fd, _port = fd, path
        # opening the cable restarts most boards: give it time to say hello
        end = time.monotonic() + 3.0
        while time.monotonic() < end and _fd is not None:
            lines = _read_lines(0.5)
            if any(HELLO in x for x in lines):
                _seen = time.monotonic()
                _write(f"P{_strength}")
                _read_lines(0.2)
                return
            _write("?")
        _close()


def _loop() -> None:
    global _seen
    while not _stop.is_set():
        with _lock:
            if _fd is None:
                _try_connect()
            elif not os.path.exists(_port):
                _close()
            elif _write("?"):
                if any(HELLO in x for x in _read_lines(0.4)):
                    _seen = time.monotonic()
                elif time.monotonic() - _seen > 6:
                    _close()
        _stop.wait(2.0)


def start() -> None:
    """Begin looking for the band. Safe to call more than once."""
    global _thread
    if _thread is None or not _thread.is_alive():
        _stop.clear()
        _thread = threading.Thread(target=_loop, name="muekru-band", daemon=True)
        _thread.start()


def stop_thread() -> None:
    _stop.set()
    with _lock:
        _close()


def connected() -> bool:
    return _fd is not None and (time.monotonic() - _seen) < 6


def status() -> dict:
    return {"connected": connected(), "port": os.path.basename(_port) if (_port and connected()) else None,
            "strength": _strength}


def play(what: str) -> bool:
    """Send one pattern. True only if the band took it. Never raises, never waits long."""
    cmd = COMMANDS.get(what)
    if cmd is None:
        return False
    if not _lock.acquire(timeout=0.6):
        return False
    try:
        if not connected() and what != "stop":
            return False
        if not _write(cmd):
            return False
        return any(x == "OK" for x in _read_lines(0.3)) or what == "stop"
    finally:
        _lock.release()


def set_strength(value) -> int:
    """0 to 255. Kept for the next taps and sent to the band if it is plugged in."""
    global _strength
    try:
        _strength = max(0, min(255, int(value)))
    except (TypeError, ValueError):
        return _strength
    if _lock.acquire(timeout=0.6):
        try:
            if connected():
                _write(f"P{_strength}")
                _read_lines(0.2)
        finally:
            _lock.release()
    return _strength
