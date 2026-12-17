#!/bin/sh
# Start the device station: the MueKru app plus the Wi-Fi camera and the Wio Terminal.
#
#   ./scripts/station.sh                 on port 8790, open to the two devices on this Wi-Fi
#   ./scripts/station.sh --simulated     any option of app/server.py works here too
#   PORT=8795 ./scripts/station.sh       another port (put the same one in the firmware's secrets.h)
#   HOST=127.0.0.1 ./scripts/station.sh  this laptop only (stand-in devices, no real ones)
#
# Other machines on the Wi-Fi can only do the two device check-ins. Add --open-lan to let
# them open the pages too; the app has no login, so do that on your own hotspot only.
set -eu
cd "$(dirname "$0")/.."

PORT="${PORT:-8790}"
HOST="${HOST:-0.0.0.0}"
if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi
[ "$PY" = python3 ] && echo "No .venv here: the app runs, but the live hand check needs mediapipe and opencv."

if curl -fs "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
  echo "Something already answers on port $PORT (the demo app?). Stop it first, or pick another port:"
  echo "  PORT=8795 ./scripts/station.sh"
  exit 1
fi

IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
echo "This laptop on the Wi-Fi: ${IP:-not connected}"
echo "Trainer's page:           http://127.0.0.1:$PORT/devices"
exec "$PY" app/station.py --host "$HOST" --port "$PORT" "$@"
