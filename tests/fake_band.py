"""A stand-in wristband on a pseudo terminal, for tests/tap_flow.mjs. Prints the port's
path, then answers like the real band until it is killed (that is the "unplug")."""
import os
import pty
import select
import sys
import tty

master, slave = pty.openpty()
tty.setraw(slave)
print(os.ttyname(slave), flush=True)
os.write(master, b"MUEKRU-BAND 1\n")
buf = b""
while True:
    r, _, _ = select.select([master, sys.stdin], [], [], 0.2)
    if sys.stdin in r and not sys.stdin.readline():
        break
    if master in r:
        chunk = os.read(master, 64)
        if not chunk:
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            cmd = line.decode("ascii", "replace").strip()
            if cmd == "?":
                os.write(master, b"MUEKRU-BAND 1\n")
            elif cmd:
                print(cmd, flush=True)
                os.write(master, b"OK\n")
